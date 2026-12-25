// 7FA4 Chat Server — zero-dependency HTTP API & PWA host (Node >=22.5.0)
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import {
  openDb,
  close as closeDb,
  formatUser,
  formatChatRow,
  ensureDefaultGroup,
  ensureWatches,
  watchFlags,
  setWatch,
  ensureWatchForUser,
} from './db.js'
import {
  clientHashPassword,
  generateSessionToken,
  hashPasswordAsync,
  isLegacyMd5,
  parseCookies,
  sha256Hex,
  validateNewPassword,
  verifyPasswordAsync,
} from './auth.js'
import {
  applySecurityHeaders,
  clearCookie,
  contentDispositionAttachment,
  readJsonBody,
  sendError,
  sendJson,
  sendText,
  safeParseUrl,
  setCookie,
} from './http-utils.js'
import { createRateLimiter, getClientIp } from './middleware/rate-limit.js'
import { applyCors, verifyOrigin } from './middleware/security.js'
import { createFileHandlers } from './files.js'
import { createToolStore } from './tools.js'
import { createAdmin } from './admin.js'
import { createWebHandler } from './routes/web.js'

const USERNAME_RE = /^[a-zA-Z0-9_.-]{2,32}$/
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const FILE_URL_RE = /^\/api\/files\/[a-f0-9]{32}$/
const SESSION_GC_INTERVAL_MS = 60 * 60 * 1000
const KEEP_ALIVE_TIMEOUT_MS = 65 * 1000
const HEADERS_TIMEOUT_MS = 66 * 1000
const REQUEST_TIMEOUT_MS = 300 * 1000

function roleName(n) {
  if (n === 'Owner' || n === 'Administrator' || n === 'Member') return n
  const num = Number(n)
  if (num === 2) return 'Owner'
  if (num === 1) return 'Administrator'
  return 'Member'
}

function roleCode(r) {
  if (r === 'Owner' || Number(r) === 2) return 2
  if (r === 'Administrator' || Number(r) === 1) return 1
  return 0
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function isDirWritable(dirPath) {
  if (!dirPath) return false
  try {
    fs.accessSync(dirPath, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

function isSafeRedirectTarget(target) {
  return typeof target === 'string' && target.length > 0 && !/[\r\n\0]/.test(target)
}

function isValidHostHeader(rawHost) {
  if (rawHost === undefined) return true
  if (typeof rawHost !== 'string') return false
  if (rawHost.length === 0 || /[\s/\\@?#]/.test(rawHost)) return false
  if (!/^[a-zA-Z0-9.\-:\[\]]+$/.test(rawHost)) return false
  try {
    const u = new URL(`http://${rawHost}`)
    return !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash && u.hostname.length > 0
  } catch {
    return false
  }
}

export function createApp(overrides = {}) {
  const cfg = loadConfig(overrides)
  const db = openDb(cfg)
  ensureDefaultGroup(db, cfg.defaultGroupTitle)
  ensureWatches(db)

  const toolStore = createToolStore({ config: cfg, db })
  const serveWeb = createWebHandler(cfg)

  const loginIpLimiter = createRateLimiter({
    max: cfg.loginRateLimit,
    windowMs: cfg.loginRateWindowMs,
    maxKeys: 10000,
  })
  const loginUserLimiter = createRateLimiter({
    max: cfg.loginRateLimit,
    windowMs: cfg.loginRateWindowMs,
    maxKeys: 10000,
  })
  const registerIpLimiter = createRateLimiter({
    max: cfg.loginRateLimit > 0 ? Math.max(cfg.loginRateLimit * 2, 20) : 0,
    windowMs: cfg.loginRateWindowMs,
    maxKeys: 10000,
  })

  // Optional idempotent admin bootstrap (never logs passwords)
  let bootstrapPromise = Promise.resolve()
  async function ensureBootstrapAdmin() {
    const username = cfg.adminBootstrapUser
    const password = cfg.adminBootstrapPass
    if (!username || !password) return
    if (!USERNAME_RE.test(username)) {
      console.warn('[server] ADMIN_BOOTSTRAP_USER has invalid format; skipping bootstrap')
      return
    }
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
    if (existing) return
    const pwCheck = validateNewPassword(password)
    if (!pwCheck.ok) {
      console.warn(`[server] ADMIN_BOOTSTRAP_PASS invalid (${pwCheck.error}); skipping bootstrap`)
      return
    }
    const hashInput = cfg.legacyMd5Compat ? clientHashPassword(password) : password
    const passwordHash = await hashPasswordAsync(hashInput)
    const createdAt = nowSec()
    db.exec('BEGIN IMMEDIATE')
    try {
      const again = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
      if (!again) {
        const info = db.prepare(`
          INSERT INTO users (username, password_hash, nickname, real_name, is_admin, created_at)
          VALUES (?, ?, ?, ?, 1, ?)
        `).run(username, passwordHash, username, username, createdAt)
        const uid = Number(info.lastInsertRowid)
        const defaultGroup = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()
        if (defaultGroup) {
          db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, 2, 0)')
            .run(defaultGroup.id, uid)
        }
        console.log(`[server] bootstrap admin created: ${username}`)
      }
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      console.error('[server] bootstrap admin failed:', err?.message || err)
    }
  }
  if (cfg.adminBootstrapUser && cfg.adminBootstrapPass) {
    bootstrapPromise = ensureBootstrapAdmin()
  }

  // Periodic expired-session garbage collection
  try { db.gcExpiredSessions(nowSec()) } catch {}
  const gcIntervalMs = Number.isFinite(overrides.sessionGcIntervalMs) && overrides.sessionGcIntervalMs > 0
    ? Math.floor(overrides.sessionGcIntervalMs)
    : SESSION_GC_INTERVAL_MS
  const gcTimer = setInterval(() => {
    try {
      db.gcExpiredSessions(nowSec())
    } catch (err) {
      console.error('[server] session GC error:', err?.message || err)
    }
  }, gcIntervalMs)
  if (typeof gcTimer.unref === 'function') gcTimer.unref()

  function isSecureRequest(req) {
    if (cfg.cookieSecure === true) return true
    if (cfg.cookieSecure === false) return false
    if (req?.socket?.encrypted) return true
    if (cfg.trustProxy) {
      const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
      if (xfProto === 'https') return true
    }
    return false
  }

  function makeCookieString(value, maxAgeSec, req) {
    const parts = [
      `${cfg.cookieName}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
    ]
    if (isSecureRequest(req)) parts.push('Secure')
    return parts.join('; ')
  }

  function setSessionCookie(res, token, req) {
    setCookie(res, cfg.cookieName, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      maxAge: cfg.sessionTtlSec,
      secure: isSecureRequest(req),
    })
  }

  function clearSessionCookie(res, req) {
    clearCookie(res, cfg.cookieName, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: isSecureRequest(req),
    })
  }

  function getSessionUser(req) {
    const cookies = parseCookies(req.headers.cookie)
    const token = cookies[cfg.cookieName]
    if (!token) return null
    const tokenHash = sha256Hex(token)
    const row = db.prepare(`
      SELECT u.*
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(tokenHash, nowSec())
    return row || null
  }

  function createSessionForUser(userId) {
    const token = generateSessionToken()
    const createdAt = nowSec()
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sha256Hex(token), userId, createdAt + cfg.sessionTtlSec, createdAt)
    return token
  }

  async function verifyUserPassword(submitted, storedHash) {
    if (await verifyPasswordAsync(submitted, storedHash)) return true
    if (cfg.legacyMd5Compat && !isLegacyMd5(submitted)) {
      return verifyPasswordAsync(clientHashPassword(submitted), storedHash)
    }
    return false
  }

  function computeTokenState(userId) {
    if (cfg.tokenMax <= 0 || cfg.tokenWindowMs <= 0) {
      return { used: 0, remain: 0, total: 0, unlimited: true }
    }
    const windowSec = Math.max(1, Math.floor(cfg.tokenWindowMs / 1000))
    const windowStart = nowSec() - windowSec
    const row = db.prepare(`
      SELECT COUNT(*) AS used
      FROM chats
      WHERE sender_id = ? AND token_free = 0 AND send_time >= ?
    `).get(userId, windowStart)
    const used = Math.max(0, Number(row?.used || 0))
    const remain = Math.max(0, cfg.tokenMax - used)
    return { used, remain, total: cfg.tokenMax, unlimited: false }
  }

  function buildLimitPayload() {
    return {
      length_limit: cfg.lengthLimit,
      token_count: cfg.tokenMax,
      token_max: cfg.tokenMax,
      token_window_ms: cfg.tokenWindowMs,
      time_limit: cfg.timeLimit,
      file_limit: cfg.fileLimit,
    }
  }

  function buildPublicInfoPayload() {
    return {
      success: true,
      server: {
        id: cfg.serverId,
        name: cfg.serverName,
        description: cfg.serverDescription,
      },
      caps: cfg.caps,
      registration_mode: cfg.registrationMode,
      limit: {
        length_limit: cfg.lengthLimit,
        file_limit: cfg.fileLimit,
        token_max: cfg.tokenMax,
        token_window_ms: cfg.tokenWindowMs,
      },
    }
  }

  function getUserGroups(userId) {
    const memberRows = db.prepare('SELECT group_id FROM group_members WHERE user_id = ?').all(userId)
    if (!memberRows.length) return []
    const gids = memberRows.map((r) => r.group_id)
    const placeholders = gids.map(() => '?').join(',')
    const groups = db.prepare(`SELECT * FROM groups WHERE id IN (${placeholders}) ORDER BY id ASC`).all(...gids)
    const members = db.prepare(`SELECT * FROM group_members WHERE group_id IN (${placeholders})`).all(...gids)
    const byGroup = new Map()
    for (const m of members) {
      if (!byGroup.has(m.group_id)) byGroup.set(m.group_id, [])
      byGroup.get(m.group_id).push({ user_id: m.user_id, type: roleName(m.type), mute: m.mute })
    }
    return groups.map((g) => ({
      id: g.id,
      title: g.title,
      mute: g.mute,
      users: byGroup.get(g.id) || [],
    }))
  }

  function getGroupMembership(groupId, userId) {
    return db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId) || null
  }

  function isGroupMember(groupId, userId) {
    return !!getGroupMembership(groupId, userId)
  }

  function canAccessFile(fileRow, user) {
    if (!fileRow || !user) return false
    const userId = Number(user.id)
    if (fileRow.uploader_id === userId) return true
    if (fileRow.receiver_type === 'User') {
      return fileRow.receiver_id === userId
    }
    if (fileRow.receiver_type === 'Group') {
      return isGroupMember(fileRow.receiver_id, userId)
    }
    return false
  }

  const fileHandlers = createFileHandlers({
    config: cfg,
    db,
    getUser: getSessionUser,
    checkAcl: canAccessFile,
  })

  const admin = createAdmin({
    db,
    cfg,
    config: cfg,
    nowSec,
    getSessionUser,
    makeCookie: makeCookieString,
    clearCookie: clearSessionCookie,
    ensureWatchForUser,
    toolStore,
    deleteSession: (token) => db.deleteSession(token),
    inviteHelpers: {
      createInviteCode: (opts) => db.createInviteCode(opts),
      consumeInviteCode: (code, now) => db.consumeInviteCode(code, now),
      listInviteCodes: () => db.listInviteCodes(),
      deleteInviteCode: (code) => db.deleteInviteCode(code),
    },
  })

  function logAdminAudit(actor, action, target, detail) {
    db.prepare(`
      INSERT INTO admin_logs (actor_id, actor_name, action, target, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(actor?.id || 0, actor?.username || 'system', String(action), String(target || ''), String(detail || ''), nowSec())
  }

  async function handleLogin(req, res, body) {
    const username = String(body?.username || '').trim()
    const password = String(body?.password || '')
    const ipKey = `ip:${getClientIp(req, cfg.trustProxy)}`
    const userKey = `user:${username.toLowerCase()}`

    const ipCheck = loginIpLimiter.check(ipKey)
    const userCheck = username ? loginUserLimiter.check(userKey) : { allowed: true, retryAfterSec: 0 }
    if (!ipCheck.allowed || !userCheck.allowed) {
      const retryAfter = Math.max(ipCheck.retryAfterSec || 0, userCheck.retryAfterSec || 0, 1)
      return sendJson(
        res,
        429,
        { success: false, error_code: 1003, error: 'Too many login attempts', message: 'Too many login attempts' },
        { 'Retry-After': String(retryAfter) },
      )
    }

    if (!username || !password) {
      return sendJson(res, 200, { error_code: 1002, message: '请输入用户名和密码' })
    }

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username)
    if (!user) {
      loginIpLimiter.consume(ipKey)
      loginUserLimiter.consume(userKey)
      return sendJson(res, 200, { error_code: 1001, message: '用户不存在' })
    }

    const ok = await verifyUserPassword(password, user.password_hash)
    if (!ok) {
      loginIpLimiter.consume(ipKey)
      loginUserLimiter.consume(userKey)
      return sendJson(res, 200, { error_code: 1002, message: '密码错误' })
    }

    loginUserLimiter.reset(userKey)
    const token = createSessionForUser(user.id)
    setSessionCookie(res, token, req)
    return sendJson(res, 200, { error_code: 1 })
  }

  async function handleRegister(req, res, body) {
    if (cfg.registrationMode === 'closed') {
      return sendJson(res, 403, { success: false, error: 'Registration is closed' })
    }

    const ipKey = `reg:${getClientIp(req, cfg.trustProxy)}`
    const rl = registerIpLimiter.consume(ipKey)
    if (!rl.allowed) {
      return sendJson(
        res,
        429,
        { success: false, error: 'Too many registration attempts' },
        { 'Retry-After': String(Math.max(1, rl.retryAfterSec)) },
      )
    }

    const username = String(body?.username || '').trim()
    const password = body?.password
    const nickname = String(body?.nickname || '').trim()
    const email = String(body?.email || '').trim()
    const inviteCode = String(body?.invite_code ?? body?.inviteCode ?? body?.code ?? '').trim()

    if (!USERNAME_RE.test(username)) {
      return sendJson(res, 400, {
        success: false,
        error: 'Username must be 2-32 characters (letters, numbers, _, ., -)',
      })
    }
    const pwCheck = validateNewPassword(password)
    if (!pwCheck.ok) {
      return sendJson(res, 400, { success: false, error: pwCheck.error })
    }
    if (nickname.length > 15) {
      return sendJson(res, 400, { success: false, error: 'Nickname must be at most 15 characters' })
    }
    if (email && (email.length > 120 || !EMAIL_RE.test(email))) {
      return sendJson(res, 400, { success: false, error: 'Invalid email address' })
    }
    if (cfg.registrationMode === 'invite' && !inviteCode) {
      return sendJson(res, 400, { success: false, error: 'Invite code is required' })
    }

    const existsBefore = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
    if (existsBefore) {
      return sendJson(res, 409, { success: false, error: 'Username already exists' })
    }

    const hashInput = cfg.legacyMd5Compat ? clientHashPassword(password) : password
    const passwordHash = await hashPasswordAsync(hashInput)
    const createdAt = nowSec()

    let newUserId = null
    db.exec('BEGIN IMMEDIATE')
    try {
      const dup = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
      if (dup) {
        db.exec('ROLLBACK')
        return sendJson(res, 409, { success: false, error: 'Username already exists' })
      }
      if (cfg.registrationMode === 'invite') {
        const consumed = db.consumeInviteCode(inviteCode, createdAt)
        if (!consumed) {
          db.exec('ROLLBACK')
          return sendJson(res, 403, { success: false, error: 'Invalid or expired invite code' })
        }
      }
      const info = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, email, is_admin, created_at)
        VALUES (?, ?, ?, ?, 0, ?)
      `).run(username, passwordHash, nickname || username, email, createdAt)
      newUserId = Number(info.lastInsertRowid)
      const defaultGroup = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()
      if (defaultGroup) {
        db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, 0, 0)')
          .run(defaultGroup.id, newUserId)
      }
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      if (String(err?.message || '').includes('UNIQUE')) {
        return sendJson(res, 409, { success: false, error: 'Username already exists' })
      }
      throw err
    }

    const createdUser = db.prepare('SELECT * FROM users WHERE id = ?').get(newUserId)
    const token = createSessionForUser(newUserId)
    setSessionCookie(res, token, req)
    return sendJson(res, 201, {
      success: true,
      user: formatUser(createdUser),
    })
  }

  function handleLogout(req, res) {
    const cookies = parseCookies(req.headers.cookie)
    const token = cookies[cfg.cookieName]
    if (token) {
      db.deleteSession(token)
    }
    clearSessionCookie(res, req)
    return sendJson(res, 200, { success: true })
  }

  function handleAddFriend(req, res, user, body) {
    const q = String(body?.q ?? '').trim()
    if (!q) return sendJson(res, 200, { success: false, err: { message: '缺少目标用户' } })
    const target = /^\d+$/.test(q)
      ? db.prepare('SELECT * FROM users WHERE id = ?').get(Number(q))
      : db.prepare('SELECT * FROM users WHERE username = ?').get(q)
    if (!target) return sendJson(res, 200, { success: false, err: { message: '用户不存在' } })
    setWatch(db, user.id, target.id, true)
    return sendJson(res, 200, { success: true })
  }

  async function handleEditProfile(req, res, user, targetId, body) {
    const tid = Number(targetId)
    if (!Number.isFinite(tid) || tid <= 0) {
      return sendJson(res, 400, { success: false, error: '无效的用户 ID' })
    }
    if (tid !== Number(user.id) && !user.is_admin) {
      return sendJson(res, 403, { success: false, error: '您没有权限修改此用户的资料' })
    }
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(tid)
    if (!target) return sendJson(res, 404, { success: false, error: '无此用户' })

    const updates = []
    const args = []
    const changedFields = []

    if (body && body.nickname !== undefined) {
      const nick = String(body.nickname || '').trim()
      if (nick.length > 15) return sendJson(res, 200, { success: false, error: '昵称长度不能超过 15 个字符' })
      updates.push('nickname = ?')
      args.push(nick)
      changedFields.push('nickname')
    }
    if (body && body.information !== undefined) {
      const info = String(body.information || '').trim()
      if (info.length > 500) return sendJson(res, 200, { success: false, error: '个性签名长度不能超过 500 个字符' })
      updates.push('information = ?')
      args.push(info)
      changedFields.push('information')
    }
    if (body && body.email !== undefined) {
      const email = String(body.email || '').trim()
      if (email.length > 120) return sendJson(res, 200, { success: false, error: '邮箱长度过长' })
      if (email && !EMAIL_RE.test(email)) {
        return sendJson(res, 200, { success: false, error: '邮箱格式不正确' })
      }
      updates.push('email = ?')
      args.push(email)
      changedFields.push('email')
    }

    let passwordChanged = false
    const hasNewPwd = body && body.new_password !== undefined && body.new_password !== null && String(body.new_password) !== ''
    if (hasNewPwd) {
      const newPwd = body.new_password
      const pwCheck = validateNewPassword(newPwd)
      if (!pwCheck.ok) {
        return sendJson(res, 400, { success: false, error: pwCheck.error })
      }
      const oldPwd = body && body.old_password ? String(body.old_password) : ''
      if (!user.is_admin || tid === Number(user.id)) {
        if (!oldPwd || !(await verifyUserPassword(oldPwd, target.password_hash))) {
          return sendJson(res, 200, { success: false, error: '旧密码错误' })
        }
      }
      const hashInput = cfg.legacyMd5Compat && !isLegacyMd5(newPwd)
        ? clientHashPassword(newPwd)
        : newPwd
      const passwordHash = await hashPasswordAsync(hashInput)
      updates.push('password_hash = ?')
      args.push(passwordHash)
      changedFields.push('password')
      passwordChanged = true
    }

    if (updates.length) {
      args.push(tid)
      db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...args)
    }
    if (passwordChanged) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(tid)
    }
    if (user.is_admin && tid !== Number(user.id) && changedFields.length) {
      logAdminAudit(
        user,
        'user.edit',
        String(tid),
        JSON.stringify({ fields: changedFields, passwordChanged }),
      )
    }

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(tid)
    return sendJson(res, 200, {
      success: true,
      passwordChanged,
      user: formatUser(updated),
    })
  }

  function handleChatUsers(req, res, viewer) {
    const rows = db.prepare('SELECT * FROM users ORDER BY id ASC').all()
    const users = rows.map((u) => {
      const f = formatUser(u)
      delete f.email
      delete f.phone
      delete f.id_card
      delete f.dorm
      return { ...f, ...watchFlags(db, viewer?.id, u.id) }
    })
    return sendJson(res, 200, { success: true, users })
  }

  function handleChatInfo(req, res, user) {
    const allUsers = db.prepare('SELECT * FROM users ORDER BY id ASC').all()
    const friends = allUsers.map((u) => ({
      ...formatUser(u),
      ...watchFlags(db, user.id, u.id),
    }))
    const tok = computeTokenState(user.id)
    return sendJson(res, 200, {
      success: true,
      server: { id: cfg.serverId, name: cfg.serverName, description: cfg.serverDescription },
      caps: cfg.caps,
      registration_mode: cfg.registrationMode,
      user: formatUser(user),
      limit: buildLimitPayload(),
      remain_token_count: tok.remain,
      used_token_count: tok.used,
      groups: getUserGroups(user.id),
      friends,
    })
  }

  function handleChatGet(req, res, user, url) {
    const type = String(url.searchParams.get('type') || '')
    const targetId = url.searchParams.get('target_id') ? Number(url.searchParams.get('target_id')) : null
    const endTime = Number(url.searchParams.get('end_time')) || (nowSec() + 1)
    const takeRaw = Number(url.searchParams.get('take')) || 50
    const take = Math.max(1, Math.min(100, Math.floor(takeRaw)))

    let rows = []
    if (type === 'group') {
      if (targetId != null) {
        if (!isGroupMember(targetId, user.id)) return sendJson(res, 200, { success: true, chats: [] })
        rows = db.prepare(`
          SELECT * FROM chats
          WHERE receiver_type = 'Group' AND receiver_id = ? AND send_time < ?
          ORDER BY send_time DESC, id DESC LIMIT ?
        `).all(targetId, endTime, take)
      } else {
        const gids = db.prepare('SELECT group_id FROM group_members WHERE user_id = ?').all(user.id).map((r) => r.group_id)
        if (!gids.length) return sendJson(res, 200, { success: true, chats: [] })
        const ph = gids.map(() => '?').join(',')
        rows = db.prepare(`
          SELECT * FROM chats
          WHERE receiver_type = 'Group' AND receiver_id IN (${ph}) AND send_time < ?
          ORDER BY send_time DESC, id DESC LIMIT ?
        `).all(...gids, endTime, take)
      }
    } else if (type === 'user') {
      if (targetId != null) {
        rows = db.prepare(`
          SELECT * FROM chats
          WHERE receiver_type = 'User' AND receiver_id = ? AND sender_id = ? AND send_time < ?
          ORDER BY send_time DESC, id DESC LIMIT ?
        `).all(user.id, targetId, endTime, take)
      } else {
        rows = db.prepare(`
          SELECT * FROM chats
          WHERE receiver_type = 'User' AND receiver_id = ? AND send_time < ?
          ORDER BY send_time DESC, id DESC LIMIT ?
        `).all(user.id, endTime, take)
      }
    } else if (type === 'send_user') {
      if (targetId != null) {
        rows = db.prepare(`
          SELECT * FROM chats
          WHERE receiver_type = 'User' AND sender_id = ? AND receiver_id = ? AND send_time < ?
          ORDER BY send_time DESC, id DESC LIMIT ?
        `).all(user.id, targetId, endTime, take)
      } else {
        rows = db.prepare(`
          SELECT * FROM chats
          WHERE receiver_type = 'User' AND sender_id = ? AND send_time < ?
          ORDER BY send_time DESC, id DESC LIMIT ?
        `).all(user.id, endTime, take)
      }
    } else {
      return sendJson(res, 200, { success: false, err: { message: '无效的消息类型' } })
    }
    return sendJson(res, 200, { success: true, chats: rows.map(formatChatRow) })
  }

  function handleChatPost(req, res, user, body) {
    const type = String(body?.type || '')
    if (type === 'none') {
      const tok = computeTokenState(user.id)
      return sendJson(res, 200, {
        success: true,
        remain_token_count: tok.remain,
        used_token_count: tok.used,
      })
    }
    if (user.ban_chat_time && nowSec() <= user.ban_chat_time) {
      return sendJson(res, 200, { success: false, err: { message: '你当前被禁止发言' } })
    }

    const targetId = Number(body?.target_id)
    const content = typeof body?.content === 'string' ? body.content : JSON.stringify(body?.content || '')
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return sendJson(res, 200, { success: false, err: { message: '无效的发送对象' } })
    }
    if (Buffer.byteLength(content, 'utf8') > cfg.lengthLimit) {
      return sendJson(res, 200, {
        success: false,
        err: { message: `消息过长，上限 ${cfg.lengthLimit} 字节` },
      })
    }
    try {
      const parsed = JSON.parse(content)
      if (parsed && parsed.type === 'file' && parsed.url && !String(parsed.data || '').trim()) {
        if (typeof parsed.url !== 'string' || !FILE_URL_RE.test(parsed.url)) {
          return sendJson(res, 200, {
            success: false,
            err: { message: '非法的文件地址：仅允许本站上传的文件' },
          })
        }
      }
    } catch {}

    const receiverType = type === 'group' ? 'Group' : (type === 'user' || type === 'send_user' ? 'User' : '')
    if (!receiverType) {
      return sendJson(res, 200, { success: false, err: { message: '无效的消息类型' } })
    }

    if (receiverType === 'Group') {
      const groupRow = db.prepare('SELECT id, mute FROM groups WHERE id = ?').get(targetId)
      if (!groupRow) {
        return sendJson(res, 200, { success: false, err: { message: '群组不存在' } })
      }
      const member = getGroupMembership(targetId, user.id)
      if (!member) {
        return sendJson(res, 200, { success: false, err: { message: '你不是该群成员' } })
      }
      if (member.mute) {
        return sendJson(res, 200, { success: false, err: { message: '你已被该群禁言' } })
      }
      if (groupRow.mute && roleCode(member.type) < 1) {
        return sendJson(res, 200, { success: false, err: { message: '该群已开启全员禁言' } })
      }
    }

    if (receiverType === 'User') {
      const peer = db.prepare('SELECT id FROM users WHERE id = ?').get(targetId)
      if (!peer) {
        return sendJson(res, 200, { success: false, err: { message: '目标用户不存在' } })
      }
      if (cfg.enforceDmWatches && targetId !== user.id && !user.is_admin) {
        const peerWatchesSender = db.prepare('SELECT 1 FROM watches WHERE watcher_id = ? AND watchee_id = ?')
          .get(targetId, user.id)
        if (!peerWatchesSender) {
          return sendJson(res, 200, { success: false, err: { message: '对方未关注你，无法发送私聊消息' } })
        }
      }
    }

    const tokBefore = computeTokenState(user.id)
    if (!tokBefore.unlimited && tokBefore.remain <= 0) {
      const windowSec = Math.max(1, Math.floor(cfg.tokenWindowMs / 1000))
      return sendJson(res, 200, {
        success: false,
        err: { message: `发言太快了，请稍等（${windowSec}s 内最多 ${cfg.tokenMax} token）` },
      })
    }

    const sentAt = nowSec()
    const info = db.prepare(`
      INSERT INTO chats (sender_id, receiver_type, receiver_id, content, send_time, token_free)
      VALUES (?, ?, ?, ?, ?, 0)
    `).run(user.id, receiverType, targetId, content, sentAt)
    const chat = formatChatRow(db.prepare('SELECT * FROM chats WHERE id = ?').get(Number(info.lastInsertRowid)))
    const tokAfter = computeTokenState(user.id)
    return sendJson(res, 200, {
      success: true,
      chat,
      chats: [chat],
      remain_token_count: tokAfter.remain,
      used_token_count: tokAfter.used,
    })
  }

  function handleTargetTimes(req, res, user) {
    const users = {}
    const recvRows = db.prepare(`
      SELECT sender_id AS peer, MAX(send_time) AS t
      FROM chats WHERE receiver_type = 'User' AND receiver_id = ?
      GROUP BY sender_id
    `).all(user.id)
    const sendRows = db.prepare(`
      SELECT receiver_id AS peer, MAX(send_time) AS t
      FROM chats WHERE receiver_type = 'User' AND sender_id = ?
      GROUP BY receiver_id
    `).all(user.id)
    for (const r of [...recvRows, ...sendRows]) {
      const k = String(r.peer)
      if (!users[k] || r.t > users[k]) users[k] = r.t
    }
    const groups = {}
    const gids = db.prepare('SELECT group_id FROM group_members WHERE user_id = ?').all(user.id).map((r) => r.group_id)
    if (gids.length) {
      const ph = gids.map(() => '?').join(',')
      const gRows = db.prepare(`
        SELECT receiver_id AS gid, MAX(send_time) AS t
        FROM chats WHERE receiver_type = 'Group' AND receiver_id IN (${ph})
        GROUP BY receiver_id
      `).all(...gids)
      for (const r of gRows) groups[String(r.gid)] = r.t
    }
    return sendJson(res, 200, { success: true, users, groups })
  }

  function buildGroupPayload(gid) {
    const g = db.prepare('SELECT * FROM groups WHERE id = ?').get(gid)
    if (!g) return null
    const members = db.prepare('SELECT * FROM group_members WHERE group_id = ?').all(gid)
    return {
      id: g.id,
      title: g.title,
      mute: g.mute,
      users: members.map((m) => ({
        group_id: m.group_id,
        user_id: m.user_id,
        type: roleName(m.type),
        mute: m.mute,
      })),
    }
  }

  function handleGroupAction(req, res, user, body) {
    const type = String(body?.type || '')
    const now = nowSec()
    const fail = (message, status = 200) => sendJson(res, status, { success: false, err: { message } })

    if (user.ban_chat_time && now <= user.ban_chat_time) {
      return fail('你当前被禁止使用聊天功能。')
    }

    if (type === 'setup' || type === 'create') {
      const title = String(body?.title || body?.name || '').trim()
      if (!title) return fail('群名称不能为空。', 400)

      const memberIds = []
      if (body?.users !== undefined) {
        if (!Array.isArray(body.users)) {
          return fail('users 必须是数组。', 400)
        }
        const seen = new Set([Number(user.id)])
        for (const rawUid of body.users) {
          const uid = Number(rawUid)
          if (!Number.isInteger(uid) || uid <= 0) {
            return fail(`无效的用户 ID: ${String(rawUid)}`, 400)
          }
          if (!seen.has(uid)) {
            seen.add(uid)
            memberIds.push(uid)
          }
        }
        if (memberIds.length > 0) {
          const ph = memberIds.map(() => '?').join(',')
          const existingRows = db.prepare(`SELECT id FROM users WHERE id IN (${ph})`).all(...memberIds)
          const existingSet = new Set(existingRows.map((r) => Number(r.id)))
          const missing = memberIds.filter((id) => !existingSet.has(id))
          if (missing.length > 0) {
            return fail(`用户不存在: ${missing.join(', ')}`, 400)
          }
        }
      }

      let gid
      db.exec('BEGIN IMMEDIATE')
      try {
        const info = db.prepare('INSERT INTO groups (title, mute, created_at) VALUES (?, 0, ?)').run(title, now)
        gid = Number(info.lastInsertRowid)
        const add = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
        add.run(gid, user.id, roleCode('Owner'))
        for (const uid of memberIds) {
          add.run(gid, uid, roleCode('Member'))
        }
        db.exec('COMMIT')
      } catch (err) {
        try { db.exec('ROLLBACK') } catch {}
        throw err
      }

      const userGroup = getGroupMembership(gid, user.id)
      const group = buildGroupPayload(gid)
      return sendJson(res, 200, {
        success: true,
        group,
        group_id: gid,
        source_user_group: userGroup ? { ...userGroup, type: roleName(userGroup.type) } : null,
        target_user_group: null,
      })
    }

    const gid = Number(body?.group_id)
    if (!Number.isFinite(gid) || gid <= 0) return fail('群组不存在，无法进行操作。')
    const groupRow = db.prepare('SELECT * FROM groups WHERE id = ?').get(gid)
    if (!groupRow) return fail('群组不存在，无法进行操作。')

    // Never silently auto-join site admins into groups; explicit membership is required.
    const userGroup = getGroupMembership(gid, user.id)
    if (!userGroup) {
      return fail(`你不在群组${gid}中，无法进行操作。`)
    }

    const myRole = roleName(userGroup.type)
    const targetId = body?.target_id != null ? Number(body.target_id) : null
    if (targetId && targetId === user.id) return fail('操作人不能操作自己。')
    const targetUg = targetId ? getGroupMembership(gid, targetId) : null
    const targetRole = targetUg ? roleName(targetUg.type) : null

    if (type === 'leave') {
      const countRow = db.prepare('SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?').get(gid)
      if (myRole === 'Owner' && Number(countRow?.n || 0) !== 1) {
        return fail('群组中还有其他人，群主必须转让或踢出其他所有人后才能离开。')
      }
      db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(gid, user.id)
    } else if (type === 'give_owner') {
      if (myRole !== 'Owner') return fail('只有群主可以转让群主。')
      if (!targetUg) return fail(`用户${targetId}不在群组中。`)
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('UPDATE group_members SET type = ? WHERE group_id = ? AND user_id = ?').run(roleCode('Owner'), gid, targetId)
        db.prepare('UPDATE group_members SET type = ? WHERE group_id = ? AND user_id = ?').run(roleCode('Member'), gid, user.id)
        db.exec('COMMIT')
      } catch (err) {
        try { db.exec('ROLLBACK') } catch {}
        throw err
      }
    } else if (type === 'add_administrator') {
      if (myRole !== 'Owner') return fail('只有群主可以设置管理员。')
      if (!targetUg) return fail(`用户${targetId}不在群组中。`)
      db.prepare('UPDATE group_members SET type = ? WHERE group_id = ? AND user_id = ?').run(roleCode('Administrator'), gid, targetId)
    } else if (type === 'del_administrator') {
      if (myRole !== 'Owner') return fail('只有群主可以取消管理员。')
      if (!targetUg) return fail(`用户${targetId}不在群组中。`)
      db.prepare('UPDATE group_members SET type = ? WHERE group_id = ? AND user_id = ?').run(roleCode('Member'), gid, targetId)
    } else if (type === 'add_member' || type === 'invite') {
      if (myRole !== 'Owner' && myRole !== 'Administrator') return fail('只有群主或管理员可以加人。')
      if (targetUg) return fail(`用户${targetId}已经在群组中了。`)
      if (!(targetId > 0) || !db.prepare('SELECT id FROM users WHERE id = ?').get(targetId)) {
        return fail(`用户${targetId}不存在。`, 400)
      }
      db.prepare('INSERT INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)').run(gid, targetId, roleCode('Member'))
    } else if (type === 'del_member') {
      if (!targetUg) return fail(`用户${targetId}不在群组中，不能踢出。`)
      if (targetRole === 'Owner') return fail('不能踢出群主。')
      if (targetRole === 'Administrator' && myRole !== 'Owner') return fail('只有群主可以踢出管理员。')
      if (myRole !== 'Owner' && myRole !== 'Administrator') return fail('只有群主和管理员可以踢人。')
      db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(gid, targetId)
    } else if (type === 'mute_member') {
      if (!targetUg) return fail(`用户${targetId}不在群组中，不能禁言。`)
      if (targetRole === 'Owner') return fail('不能禁言群主。')
      if (targetRole === 'Administrator' && myRole !== 'Owner') return fail('只有群主可以禁言管理员。')
      if (myRole !== 'Owner' && myRole !== 'Administrator') return fail('只有群主和管理员可以禁言。')
      db.prepare('UPDATE group_members SET mute = ? WHERE group_id = ? AND user_id = ?').run(body.mute ? 1 : 0, gid, targetId)
    } else if (type === 'mute_group') {
      if (myRole !== 'Owner' && myRole !== 'Administrator') return fail('只有群主和管理员可以禁言。')
      db.prepare('UPDATE groups SET mute = ? WHERE id = ?').run(body.mute ? 1 : 0, gid)
    } else if (type === 'set_title' || type === 'rename') {
      if (myRole !== 'Owner' && myRole !== 'Administrator') return fail('只有群主和管理员可以修改群名。')
      const title = String(body?.title || body?.name || '').trim()
      if (!title) return fail('群名不能为空。', 400)
      db.prepare('UPDATE groups SET title = ? WHERE id = ?').run(title, gid)
    } else {
      return fail(`不支持的群操作: ${type}`, 400)
    }

    const group = buildGroupPayload(gid)
    const nextMyUg = getGroupMembership(gid, user.id)
    const nextTargetUg = targetId ? getGroupMembership(gid, targetId) : null
    return sendJson(res, 200, {
      success: true,
      group,
      source_user_group: nextMyUg ? { ...nextMyUg, type: roleName(nextMyUg.type) } : null,
      target_user_group: nextTargetUg ? { ...nextTargetUg, type: roleName(nextTargetUg.type) } : null,
    })
  }

  function handleNoticesList(req, res, user) {
    const rows = db.prepare(`
      SELECT n.*, COALESCE(r.confirmed, 0) AS confirmed, COALESCE(r.read_flag, 0) AS read_flag
      FROM notices n
      LEFT JOIN notice_reads r ON r.notice_id = n.id AND r.user_id = ?
      ORDER BY n.id DESC LIMIT 50
    `).all(user.id)
    const notices = rows.map((n) => ({
      id: n.id,
      user_id: user.id,
      date: Number(n.created_at) || 0,
      title: n.title || '',
      content: n.content || '',
      notice_text: n.title && n.content ? `${n.title}：${n.content}` : (n.title || n.content || ''),
      jump_url: '',
      checked: !!n.confirmed,
      noticed: !!n.read_flag,
    }))
    return sendJson(res, 200, { success: true, notices })
  }

  function handleNoticeUpdate(req, res, user, nidRaw, rawField, rawVal) {
    const nid = Number(nidRaw)
    if (!Number.isInteger(nid) || nid <= 0) {
      return sendJson(res, 400, { success: false, error: 'Invalid notice ID' })
    }
    const col = (rawField === 'checked' || rawField === 'confirm') ? 'confirmed' : 'read_flag'
    const val = rawVal === '1' ? 1 : 0
    db.prepare(`
      INSERT INTO notice_reads (notice_id, user_id, confirmed, read_flag)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(notice_id, user_id) DO UPDATE SET ${col} = excluded.${col}
    `).run(nid, user.id, col === 'confirmed' ? val : 0, col === 'read_flag' ? val : 0)
    if (req.method === 'GET') {
      return sendText(res, 200, 'ok', 'text/plain; charset=utf-8', { Deprecation: 'true' })
    }
    return sendJson(res, 200, { success: true })
  }

  function handleToolsCatalog(req, res) {
    const items = toolStore.getPublicCatalog()
    return sendJson(res, 200, { success: true, serverId: cfg.serverId, items, tools: items })
  }

  function handleToolDetail(req, res, toolId) {
    const found = toolStore.getPublicCatalog().find((t) => t && t.id === toolId)
    if (!found) return sendJson(res, 404, { success: false, error: '工具不存在' })
    return sendJson(res, 200, { success: true, tool: found, ...found })
  }

  function handleToolDownload(req, res, toolId) {
    const found = toolStore.getPublicCatalog().find((t) => t && t.id === toolId)
    if (!found) return sendJson(res, 404, { success: false, error: '工具不存在' })
    const pkgPath = toolStore.getPackagePath(found.id, found.version)
    if (!pkgPath) return sendJson(res, 404, { success: false, error: '工具包文件缺失' })
    let stat
    try {
      stat = fs.statSync(pkgPath)
      if (!stat.isFile()) return sendJson(res, 404, { success: false, error: '工具包文件缺失' })
    } catch {
      return sendJson(res, 404, { success: false, error: '工具包文件缺失' })
    }
    const headers = {
      'Content-Type': 'application/zip',
      'Content-Length': stat.size,
      'Content-Disposition': contentDispositionAttachment(`${found.id}-${found.version || 'latest'}.zip`),
      'X-Content-Type-Options': 'nosniff',
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, headers)
      return res.end()
    }
    const stream = fs.createReadStream(pkgPath)
    const onClose = () => {
      if (!stream.destroyed) stream.destroy()
    }
    res.once('close', onClose)
    stream.once('open', () => {
      if (res.destroyed) {
        stream.destroy()
        return
      }
      res.writeHead(200, headers)
      pipeline(stream, res, () => {
        res.removeListener('close', onClose)
      })
    })
    stream.once('error', () => {
      res.removeListener('close', onClose)
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 500, { success: false, error: '读取工具包失败' })
      } else if (!res.destroyed) {
        res.destroy()
      }
    })
  }

  const server = http.createServer(async (req, res) => {
    try {
      applySecurityHeaders(res)
      if (applyCors(req, res, cfg)) return
      if (!verifyOrigin(req, cfg)) {
        return sendJson(res, 403, { success: false, error: 'Origin not allowed' })
      }
      if (!isValidHostHeader(req.headers.host)) {
        return sendJson(res, 400, { success: false, error: 'Malformed Host header' })
      }

      const url = safeParseUrl(req)
      const p = url.pathname
      const method = (req.method || 'GET').toUpperCase()

      if (p === '/' && (method === 'GET' || method === 'HEAD')) {
        if (isSafeRedirectTarget(cfg.rootRedirect)) {
          res.writeHead(302, { Location: cfg.rootRedirect, 'Cache-Control': 'no-store' })
          return res.end()
        }
        return sendJson(res, 200, buildPublicInfoPayload())
      }

      if (p === '/web' || p.startsWith('/web/')) {
        return serveWeb(req, res, p, url.search)
      }

      if (p === '/healthz' && (method === 'GET' || method === 'HEAD')) {
        try {
          db.prepare('SELECT 1 AS ok').get()
        } catch {
          return sendJson(res, 503, { ok: false, error: 'database unavailable' })
        }
        if (method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          return res.end()
        }
        return sendJson(res, 200, { ok: true, serverId: cfg.serverId })
      }

      if (p === '/readyz' && (method === 'GET' || method === 'HEAD')) {
        let dbOk = false
        try {
          db.prepare('SELECT 1 AS ok').get()
          dbOk = true
        } catch {
          dbOk = false
        }
        const dataDirOk = isDirWritable(cfg.dataDir)
        const uploadDirOk = isDirWritable(cfg.uploadDir)
        const ok = dbOk && dataDirOk && uploadDirOk
        const status = ok ? 200 : 503
        if (method === 'HEAD') {
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          return res.end()
        }
        return sendJson(res, status, {
          ok,
          serverId: cfg.serverId,
          checks: { db: dbOk, dataDir: dataDirOk, uploadDir: uploadDirOk },
        })
      }

      if (p === '/api/public/info' && method === 'GET') {
        return sendJson(res, 200, buildPublicInfoPayload())
      }

      if (p === '/api/login' && method === 'POST') {
        const body = await readJsonBody(req)
        return await handleLogin(req, res, body)
      }

      if (p === '/api/register' && method === 'POST') {
        const body = await readJsonBody(req)
        return await handleRegister(req, res, body)
      }

      if (p === '/admin' || p === '/admin/') {
        if (!cfg.enableAdmin) return sendText(res, 404, 'Not Found')
        if (method === 'GET' || method === 'HEAD') return admin.handlePage(req, res)
      }
      if (p.startsWith('/api/admin/')) {
        if (!cfg.enableAdmin) return sendJson(res, 404, { success: false, error: 'Admin panel disabled' })
        return await admin.handleApi(req, res, url)
      }

      if (p === '/logout' && (method === 'GET' || method === 'POST')) {
        return handleLogout(req, res)
      }

      // Tool store routes (optional anonymous access controlled by config.anonToolCatalog)
      if (p === '/api/tools/catalog' || p.startsWith('/api/tools/')) {
        if (!cfg.enableTools) {
          return sendJson(res, 404, { success: false, error: 'Tools store disabled' })
        }
        if (!cfg.anonToolCatalog && !getSessionUser(req)) {
          return sendJson(res, 401, { success: false, error: '未登录或登录已失效' })
        }
        if (p === '/api/tools/catalog' && method === 'GET') {
          return handleToolsCatalog(req, res)
        }
        const toolDlMatch = p.match(/^\/api\/tools\/([a-zA-Z0-9_-]+)\/download$/)
        if (toolDlMatch && (method === 'GET' || method === 'HEAD')) {
          return handleToolDownload(req, res, toolDlMatch[1])
        }
        const toolDetailMatch = p.match(/^\/api\/tools\/([a-zA-Z0-9_-]+)$/)
        if (toolDetailMatch && method === 'GET') {
          return handleToolDetail(req, res, toolDetailMatch[1])
        }
        return sendJson(res, 404, { success: false, error: 'Not Found' })
      }

      // Authenticated routes below
      const user = getSessionUser(req)
      if (!user) {
        return sendJson(res, 401, { success: false, error: '未登录或登录已失效' })
      }

      if (p === '/chat/info' && method === 'GET') return handleChatInfo(req, res, user)
      if (p === '/chat/users' && method === 'GET') return handleChatUsers(req, res, user)
      if (/^\/user\/\d+\/friend\/json$/.test(p) && method === 'POST') {
        const body = await readJsonBody(req)
        return handleAddFriend(req, res, user, body)
      }
      const editMatch = p.match(/^\/user\/(\d+)\/edit$/)
      if (editMatch && method === 'POST') {
        const body = await readJsonBody(req, { allowForm: true })
        return await handleEditProfile(req, res, user, editMatch[1], body)
      }
      if (p === '/chat/chat' && method === 'GET') return handleChatGet(req, res, user, url)
      if (p === '/chat/chat' && method === 'POST') {
        const body = await readJsonBody(req)
        return handleChatPost(req, res, user, body)
      }
      if (p === '/chat/target-times' && method === 'GET') return handleTargetTimes(req, res, user)
      if (p === '/chat/group' && method === 'POST') {
        const body = await readJsonBody(req)
        return handleGroupAction(req, res, user, body)
      }
      if (p === '/notices' && method === 'GET') {
        return handleNoticesList(req, res, user)
      }
      const noticeUpdateMatch = p.match(/^\/notice\/(\d+)\/(checked|noticed|confirm|read)(?:\/(1|0)?)?$/)
      if (noticeUpdateMatch && (method === 'POST' || method === 'GET')) {
        return handleNoticeUpdate(req, res, user, noticeUpdateMatch[1], noticeUpdateMatch[2], noticeUpdateMatch[3])
      }
      if (p === '/api/files' && method === 'POST') {
        return await fileHandlers.handleUpload(req, res, url)
      }
      const fileMatch = p.match(/^\/api\/files\/([a-f0-9]{32})$/)
      if (fileMatch && (method === 'GET' || method === 'HEAD')) {
        return fileHandlers.handleDownload(req, res, fileMatch[1])
      }

      return sendJson(res, 404, { success: false, error: 'Not Found' })
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        if (!res.destroyed) res.destroy()
        return
      }
      if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
        return sendError(res, err)
      }
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, { success: false, error: 'Payload too large' })
      }
      if (err instanceof SyntaxError) {
        return sendJson(res, 400, { success: false, error: 'Invalid JSON body' })
      }
      console.error('[server] unhandled error:', err)
      return sendJson(res, 500, { success: false, error: 'Internal Server Error', err: { message: 'Internal Server Error' } })
    }
  })

  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
  server.headersTimeout = HEADERS_TIMEOUT_MS
  server.requestTimeout = REQUEST_TIMEOUT_MS

  let shutdownPromise = null
  function shutdown() {
    if (shutdownPromise) return shutdownPromise
    shutdownPromise = (async () => {
      clearInterval(gcTimer)
      loginIpLimiter.dispose()
      loginUserLimiter.dispose()
      registerIpLimiter.dispose()
      if (typeof admin.dispose === 'function') admin.dispose()

      await bootstrapPromise.catch(() => {})

      if (server.listening) {
        await new Promise((resolve) => {
          server.close(() => resolve())
          if (typeof server.closeIdleConnections === 'function') {
            server.closeIdleConnections()
          }
        })
      }

      try {
        db.checkpoint('TRUNCATE')
      } catch {
        // Ignore checkpoint error during shutdown (e.g. DB already closed).
      }
      closeDb(db)
    })()
    return shutdownPromise
  }

  async function start() {
    await bootstrapPromise
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(cfg.port, cfg.host)
    })
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : cfg.port
    const url = `http://${cfg.host}:${port}`
    return { server, db, cfg, config: cfg, address, url, shutdown }
  }

  return {
    server,
    db,
    cfg,
    config: cfg,
    toolStore,
    fileHandlers,
    admin,
    ready: bootstrapPromise,
    start,
    shutdown,
  }
}

export const createChatServer = createApp

export async function startServer(overrides = {}) {
  const app = createApp(overrides)
  const started = await app.start()

  let stopping = false
  const onSignal = (signal) => {
    if (stopping) return
    stopping = true
    console.log(`[server] received ${signal}, shutting down gracefully...`)
    app.shutdown().then(
      () => process.exit(0),
      (err) => {
        console.error('[server] shutdown error:', err)
        process.exit(1)
      },
    )
  }

  process.once('SIGTERM', () => onSignal('SIGTERM'))
  process.once('SIGINT', () => onSignal('SIGINT'))

  return started
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  startServer()
    .then(({ cfg, url }) => {
      console.log(
        `[server] listening on ${url} (serverId=${cfg.serverId}, registration=${cfg.registrationMode}, token=${cfg.tokenMax}/${Math.floor(cfg.tokenWindowMs / 1000)}s, fileLimit=${Math.round(cfg.fileLimit / 1048576)}MB)`,
      )
    })
    .catch((err) => {
      console.error('[server] failed to start:', err)
      process.exit(1)
    })
}
