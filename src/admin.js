// 管理后台：页面 + /api/admin/* 接口。
// 鉴权沿用聊天会话（同一 sessions 表），但要求当前用户 is_admin；所有写操作落 admin_logs。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clientHashPassword,
  generateSessionToken,
  hashPasswordAsync,
  sha256Hex,
  validateNewPassword,
  verifyPasswordAsync,
} from './auth.js'
import {
  createInviteCode as dbCreateInviteCode,
  deleteInviteCode as dbDeleteInviteCode,
  deleteSession as dbDeleteSession,
  listInviteCodes as dbListInviteCodes,
} from './db.js'
import {
  parseCookies,
  readBodyBuffer,
  readJsonBody,
  safeJoin,
  sanitizeFilename,
  sendJson,
  sendText,
} from './http-utils.js'
import { createRateLimiter, getClientIp } from './middleware/rate-limit.js'
import { createToolStore } from './tools.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PAGE_PATH = path.join(HERE, 'admin.html')
const INVITE_CODE_RE = /^[A-Za-z0-9_-]{4,64}$/
const VALID_PURGE_TYPES = new Set(['All', 'Group', 'User'])

export function createAdmin({
  db,
  cfg,
  config,
  nowSec: customNowSec,
  getSessionUser,
  makeCookie,
  clearCookie: customClearCookie,
  ensureWatchForUser = () => {},
  toolStore: providedToolStore,
} = {}) {
  const conf = cfg || config || {}
  const nowSec = typeof customNowSec === 'function' ? customNowSec : () => Math.floor(Date.now() / 1000)
  const uploadDir = conf.uploadDir || conf.uploadsDir
  const cookieName = conf.cookieName || 'login'
  const sessionTtlSec = Number.isFinite(conf.sessionTtlSec)
    ? conf.sessionTtlSec
    : (Number.isFinite(conf.sessionTtlMs) ? Math.floor(conf.sessionTtlMs / 1000) : 30 * 24 * 3600)
  const maxToolZipBytes = Number(conf.toolMaxZipBytes) > 0 ? Number(conf.toolMaxZipBytes) : 64 * 1024 * 1024
  const tools = providedToolStore || createToolStore({ config: conf, db })

  // 登录限速：同时按 (IP + username) 和 IP 维度限流（有界内存，带自动过期清理）
  const baseMax = Number.isFinite(conf.loginRateLimit) ? conf.loginRateLimit : 10
  const baseWindowMs = Number.isFinite(conf.loginRateWindowMs) ? conf.loginRateWindowMs : 10 * 60 * 1000
  const userIpMax = baseMax > 0 ? Math.min(5, baseMax) : 0
  const userIpLimiter = createRateLimiter({ max: userIpMax, windowMs: baseWindowMs, maxKeys: 10000 })
  const ipLimiter = createRateLimiter({ max: baseMax, windowMs: baseWindowMs, maxKeys: 10000 })

  function dispose() {
    userIpLimiter.dispose()
    ipLimiter.dispose()
  }

  function log(actor, action, target, detail) {
    db.prepare(`
      INSERT INTO admin_logs (actor_id, actor_name, action, target, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(actor?.id || 0, actor?.username || 'system', String(action), String(target || ''), String(detail || ''), nowSec())
  }

  function requireAdmin(req, res) {
    const user = getSessionUser(req)
    if (!user) {
      sendJson(res, 401, { success: false, error: '未登录' })
      return null
    }
    if (!user.is_admin) {
      sendJson(res, 403, { success: false, error: '需要管理员权限' })
      return null
    }
    return user
  }

  function parseId(raw) {
    if (raw === undefined || raw === null || raw === '') return null
    const n = Number(raw)
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }

  function revokeCookieHeader(res) {
    if (typeof customClearCookie === 'function') {
      const val = customClearCookie(res)
      if (typeof val === 'string') return { 'Set-Cookie': val }
      return {}
    }
    if (typeof makeCookie === 'function') {
      return { 'Set-Cookie': makeCookie('', 0) }
    }
    return {}
  }

  function setSessionCookieHeader(token) {
    if (typeof makeCookie === 'function') {
      return { 'Set-Cookie': makeCookie(token, sessionTtlSec) }
    }
    return {}
  }

  function safeUnlinkUpload(storageName) {
    if (!uploadDir || !storageName) return
    const filePath = safeJoin(uploadDir, sanitizeFilename(storageName))
    if (!filePath) return
    try {
      fs.unlinkSync(filePath)
    } catch {
      // 文件已不存在时忽略
    }
  }

  function userSummaryRow(u) {
    const now = nowSec()
    const stats = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM chats WHERE sender_id = ?) AS sent,
        (SELECT COUNT(*) FROM files WHERE uploader_id = ?) AS files,
        (SELECT COALESCE(SUM(size),0) FROM files WHERE uploader_id = ?) AS files_size,
        (SELECT COUNT(*) FROM group_members WHERE user_id = ?) AS groups,
        (SELECT COUNT(*) FROM sessions WHERE user_id = ? AND expires_at > ?) AS sessions,
        (SELECT COUNT(*) FROM watches WHERE watcher_id = ?) AS watching,
        (SELECT COUNT(*) FROM watches WHERE watchee_id = ?) AS watched_by
    `).get(u.id, u.id, u.id, u.id, u.id, now, u.id, u.id)
    return {
      id: u.id,
      username: u.username,
      nickname: u.nickname || '',
      real_name: u.real_name || '',
      email: u.email || '',
      school: u.school || '',
      grade_class: u.grade_class || '',
      graduate_year: Number(u.graduate_year) || 0,
      seat: u.seat || '',
      is_admin: !!u.is_admin,
      ban_chat_time: Number(u.ban_chat_time) || 0,
      banned: Number(u.ban_chat_time) > now,
      created_at: Number(u.created_at) || 0,
      sent: Number(stats?.sent || 0),
      files: Number(stats?.files || 0),
      files_size: Number(stats?.files_size || 0),
      groups: Number(stats?.groups || 0),
      sessions: Number(stats?.sessions || 0),
      watching: Number(stats?.watching || 0),
      watched_by: Number(stats?.watched_by || 0),
    }
  }

  function formatInviteRow(row) {
    const now = nowSec()
    const maxUses = Number(row.max_uses) || 0
    const uses = Number(row.uses) || 0
    const expiresAt = row.expires_at ? Number(row.expires_at) : null
    const expired = expiresAt !== null && expiresAt > 0 && expiresAt <= now
    const exhausted = maxUses > 0 && uses >= maxUses
    return {
      code: row.code,
      max_uses: maxUses,
      uses,
      created_by: row.created_by ?? null,
      expires_at: expiresAt,
      created_at: Number(row.created_at) || 0,
      note: row.note || '',
      expired,
      exhausted,
      active: !expired && !exhausted,
    }
  }

  function handlePage(req, res) {
    try {
      const html = fs.readFileSync(PAGE_PATH, 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(html)
    } catch (err) {
      console.error('[admin] 页面读取失败:', err)
      sendText(res, 500, 'admin 页面缺失')
    }
  }

  async function handleApi(req, res, url) {
    try {
      await handleApiInner(req, res, url)
    } catch (err) {
      if (res.headersSent || res.writableEnded) return
      if (err && Number.isInteger(err.status)) {
        const payload = { success: false, error: err.expose === false ? '请求处理失败' : err.message }
        if (err.code && err.expose !== false) payload.code = err.code
        return sendJson(res, err.status, payload)
      }
      if (err && err.code === 'PAYLOAD_TOO_LARGE') return sendJson(res, 413, { success: false, error: '请求体过大' })
      if (err instanceof SyntaxError) return sendJson(res, 400, { success: false, error: '请求体不是合法 JSON' })
      console.error('[admin] 未处理异常:', err)
      return sendJson(res, 500, { success: false, error: '服务端内部错误' })
    }
  }

  async function handleApiInner(req, res, url) {
    const p = url.pathname.replace(/^\/api\/admin/, '') || '/'
    const method = req.method || 'GET'

    // 登录 / 登出不需要管理员身份
    if (p === '/login' && method === 'POST') {
      const body = await readJsonBody(req)
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      const ip = getClientIp(req, !!conf.trustProxy)
      const userIpKey = `${ip}|${username.toLowerCase()}`

      const ipCheck = ipLimiter.check(ip)
      const userIpCheck = userIpLimiter.check(userIpKey)
      if (!ipCheck.allowed || !userIpCheck.allowed) {
        const retryAfter = Math.max(ipCheck.retryAfterSec || 0, userIpCheck.retryAfterSec || 0, 1)
        return sendJson(
          res,
          429,
          { success: false, error: '尝试次数过多，请稍后再试' },
          { 'Retry-After': String(retryAfter) },
        )
      }

      const row = username ? db.prepare('SELECT * FROM users WHERE username = ?').get(username) : null
      const ok = row && row.is_admin && await verifyPasswordAsync(clientHashPassword(password), row.password_hash)
      if (!ok) {
        ipLimiter.consume(ip)
        userIpLimiter.consume(userIpKey)
        return sendJson(res, 401, { success: false, error: '账号或密码错误（或该账号不是管理员）' })
      }
      userIpLimiter.reset(userIpKey)
      const token = generateSessionToken()
      const now = nowSec()
      db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
        .run(sha256Hex(token), row.id, now + sessionTtlSec, now)
      log(row, 'login', `user:${row.id}`, '管理后台登录')
      return sendJson(
        res,
        200,
        { success: true, user: { id: row.id, username: row.username, nickname: row.nickname } },
        setSessionCookieHeader(token),
      )
    }

    if (p === '/logout' && method === 'POST') {
      const cookies = parseCookies(req.headers.cookie)
      const token = cookies[cookieName]
      if (token) {
        if (typeof db.deleteSession === 'function') db.deleteSession(token)
        else dbDeleteSession(db, token)
      }
      const headers = revokeCookieHeader(res)
      return sendJson(res, 200, { success: true }, headers)
    }

    const actor = requireAdmin(req, res)
    if (!actor) return

    if (p === '/me' && method === 'GET') {
      return sendJson(res, 200, {
        success: true,
        user: { id: actor.id, username: actor.username, nickname: actor.nickname },
        serverId: conf.serverId,
        serverName: conf.serverName,
        serverDescription: conf.serverDescription || '',
      })
    }

    if (p === '/stats' && method === 'GET') {
      const one = (sql, ...args) => Number(db.prepare(sql).get(...args)?.n || 0)
      const now = nowSec()
      const dayAgo = now - 86400
      return sendJson(res, 200, {
        success: true,
        stats: {
          users: one('SELECT COUNT(*) AS n FROM users'),
          admins: one('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1'),
          banned: one('SELECT COUNT(*) AS n FROM users WHERE ban_chat_time > ?', now),
          groups: one('SELECT COUNT(*) AS n FROM groups'),
          messages: one('SELECT COUNT(*) AS n FROM chats'),
          messages24h: one('SELECT COUNT(*) AS n FROM chats WHERE send_time >= ?', dayAgo),
          files: one('SELECT COUNT(*) AS n FROM files'),
          filesSize: one('SELECT COALESCE(SUM(size),0) AS n FROM files'),
          watches: one('SELECT COUNT(*) AS n FROM watches'),
          notices: one('SELECT COUNT(*) AS n FROM notices'),
          sessions: one('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?', now),
          tools: tools.getStats(),
        },
      })
    }

    // ===== 用户 =====
    if (p === '/users' && method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim()
      const page = Math.max(1, parseId(url.searchParams.get('page')) || 1)
      const limit = Math.min(200, Math.max(5, parseId(url.searchParams.get('limit')) || 50))
      const offset = (page - 1) * limit
      let where = ''
      const args = []
      if (q) {
        where = 'WHERE username LIKE ? OR nickname LIKE ? OR real_name LIKE ? OR CAST(id AS TEXT) = ?'
        args.push(`%${q}%`, `%${q}%`, `%${q}%`, q)
      }
      const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM users ${where}`).get(...args)?.n || 0)
      const rows = db.prepare(`SELECT * FROM users ${where} ORDER BY id ASC LIMIT ? OFFSET ?`).all(...args, limit, offset)
      return sendJson(res, 200, { success: true, total, page, limit, users: rows.map(userSummaryRow) })
    }

    if (p === '/users' && method === 'POST') {
      const body = await readJsonBody(req)
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      if (!/^[A-Za-z0-9_.@-]{2,32}$/.test(username)) {
        return sendJson(res, 400, { success: false, error: '用户名需为 2-32 位字母/数字/_.@-' })
      }
      const pwCheck = validateNewPassword(password)
      if (!pwCheck.ok) return sendJson(res, 400, { success: false, error: pwCheck.error })
      if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
        return sendJson(res, 409, { success: false, error: '用户名已存在' })
      }
      const pwHash = await hashPasswordAsync(clientHashPassword(password))
      const info = db.prepare(`
        INSERT INTO users (username, password_hash, nickname, real_name, email, school, grade_class, graduate_year, seat, is_admin, ban_chat_time, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        username,
        pwHash,
        String(body.nickname || username),
        String(body.real_name || ''),
        String(body.email || ''),
        String(body.school || ''),
        String(body.grade_class || ''),
        Number(body.graduate_year) || 0,
        String(body.seat || ''),
        body.is_admin ? 1 : 0,
        nowSec(),
      )
      const id = Number(info.lastInsertRowid)
      ensureWatchForUser(db, id)
      const gid = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()
      if (gid) db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, 0, 0)').run(gid.id, id)
      log(actor, 'user.create', `user:${id}`, `创建用户 ${username}`)
      return sendJson(res, 200, { success: true, id })
    }

    const userDetail = p.match(/^\/users\/(\d+)$/)
    if (userDetail) {
      const id = parseId(userDetail[1])
      const row = id ? db.prepare('SELECT * FROM users WHERE id = ?').get(id) : null
      if (!row) return sendJson(res, 200, { success: false, error: '用户不存在' })
      if (method === 'GET') {
        const peers = db.prepare(`
          SELECT CASE WHEN sender_id = ? THEN receiver_id ELSE sender_id END AS peer_id, COUNT(*) AS n
          FROM chats
          WHERE receiver_type = 'User' AND (sender_id = ? OR receiver_id = ?)
          GROUP BY peer_id ORDER BY n DESC LIMIT 20
        `).all(id, id, id)
        const groups = db.prepare(`
          SELECT g.id, g.title, m.type, m.mute FROM group_members m JOIN groups g ON g.id = m.group_id
          WHERE m.user_id = ? ORDER BY g.id ASC
        `).all(id)
        const watching = db.prepare(`
          SELECT w.watchee_id AS id, u.username, u.nickname FROM watches w JOIN users u ON u.id = w.watchee_id
          WHERE w.watcher_id = ? ORDER BY u.id ASC
        `).all(id)
        const watchedBy = db.prepare(`
          SELECT w.watcher_id AS id, u.username, u.nickname FROM watches w JOIN users u ON u.id = w.watcher_id
          WHERE w.watchee_id = ? ORDER BY u.id ASC
        `).all(id)
        const files = db.prepare('SELECT * FROM files WHERE uploader_id = ? ORDER BY created_at DESC LIMIT 50').all(id)
        const messages = db.prepare('SELECT * FROM chats WHERE sender_id = ? ORDER BY send_time DESC, id DESC LIMIT 30').all(id)
        return sendJson(res, 200, {
          success: true,
          user: userSummaryRow(row),
          peers, groups, watching, watchedBy, files, messages,
        })
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        const fields = []
        const args = []
        const strFields = ['nickname', 'real_name', 'email', 'school', 'grade_class', 'seat']
        for (const f of strFields) {
          if (body[f] !== undefined) { fields.push(`${f} = ?`); args.push(String(body[f])) }
        }
        if (body.graduate_year !== undefined) { fields.push('graduate_year = ?'); args.push(Number(body.graduate_year) || 0) }
        if (body.is_admin !== undefined) {
          if (!body.is_admin && row.is_admin && Number(db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get()?.n || 0) <= 1) {
            return sendJson(res, 400, { success: false, error: '至少保留一名管理员' })
          }
          fields.push('is_admin = ?'); args.push(body.is_admin ? 1 : 0)
        }
        if (body.ban_chat_time !== undefined) { fields.push('ban_chat_time = ?'); args.push(Number(body.ban_chat_time) || 0) }
        const newUsername = body.username !== undefined ? String(body.username).trim() : null
        if (newUsername && newUsername !== row.username) {
          if (!/^[A-Za-z0-9_.@-]{2,32}$/.test(newUsername)) return sendJson(res, 400, { success: false, error: '用户名格式不合法' })
          if (db.prepare('SELECT 1 FROM users WHERE username = ? AND id <> ?').get(newUsername, id)) {
            return sendJson(res, 409, { success: false, error: '用户名已存在' })
          }
          fields.push('username = ?'); args.push(newUsername)
        }
        if (!fields.length) return sendJson(res, 400, { success: false, error: '没有要修改的字段' })
        db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...args, id)
        log(actor, 'user.update', `user:${id}`, JSON.stringify(body).slice(0, 500))
        return sendJson(res, 200, { success: true })
      }
    }

    const userPassword = p.match(/^\/users\/(\d+)\/password$/)
    if (userPassword && method === 'POST') {
      const id = parseId(userPassword[1])
      const body = await readJsonBody(req)
      const password = String(body.password || '')
      const pwCheck = validateNewPassword(password)
      if (!pwCheck.ok) return sendJson(res, 400, { success: false, error: pwCheck.error })
      const row = id ? db.prepare('SELECT * FROM users WHERE id = ?').get(id) : null
      if (!row) return sendJson(res, 200, { success: false, error: '用户不存在' })
      const pwHash = await hashPasswordAsync(clientHashPassword(password))
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(pwHash, id)
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
      log(actor, 'user.password', `user:${id}`, `重置 ${row.username} 的密码并踢下线`)
      return sendJson(res, 200, { success: true })
    }

    const userBan = p.match(/^\/users\/(\d+)\/ban$/)
    if (userBan && method === 'POST') {
      const id = parseId(userBan[1])
      const body = await readJsonBody(req)
      const until = Number(body.until) || 0
      const row = id ? db.prepare('SELECT * FROM users WHERE id = ?').get(id) : null
      if (!row) return sendJson(res, 200, { success: false, error: '用户不存在' })
      db.prepare('UPDATE users SET ban_chat_time = ? WHERE id = ?').run(until, id)
      log(actor, until ? 'user.ban' : 'user.unban', `user:${id}`, until ? `禁言至 ${new Date(until * 1000).toISOString()}` : '解除禁言')
      return sendJson(res, 200, { success: true })
    }

    const userDelete = p.match(/^\/users\/(\d+)\/delete$/)
    if (userDelete && method === 'POST') {
      const id = parseId(userDelete[1])
      const body = await readJsonBody(req)
      const row = id ? db.prepare('SELECT * FROM users WHERE id = ?').get(id) : null
      if (!row) return sendJson(res, 200, { success: false, error: '用户不存在' })
      if (row.id === actor.id) return sendJson(res, 400, { success: false, error: '不能删除自己' })
      if (row.is_admin && Number(db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get()?.n || 0) <= 1) {
        return sendJson(res, 400, { success: false, error: '至少保留一名管理员' })
      }

      // 仅在数据库事务提交成功后再删除物理文件，避免回滚导致数据不一致
      let filesToUnlink = []
      db.exec('SAVEPOINT admin_delete_user')
      try {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
        db.prepare('DELETE FROM group_members WHERE user_id = ?').run(id)
        db.prepare('DELETE FROM watches WHERE watcher_id = ? OR watchee_id = ?').run(id, id)
        if (body.purge) {
          filesToUnlink = db.prepare('SELECT storage_name FROM files WHERE uploader_id = ?').all(id)
          db.prepare('DELETE FROM files WHERE uploader_id = ?').run(id)
          db.prepare('DELETE FROM chats WHERE sender_id = ?').run(id)
        }
        db.prepare('DELETE FROM users WHERE id = ?').run(id)
        db.exec('RELEASE admin_delete_user')
      } catch (err) {
        db.exec('ROLLBACK TO admin_delete_user; RELEASE admin_delete_user')
        throw err
      }

      for (const f of filesToUnlink) {
        safeUnlinkUpload(f.storage_name)
      }

      log(actor, 'user.delete', `user:${id}`, `删除用户 ${row.username}${body.purge ? '（连带清空消息与文件）' : ''}`)
      return sendJson(res, 200, { success: true })
    }

    // ===== 邀请码 CRUD =====
    if (p === '/invites' && method === 'GET') {
      const rows = typeof db.listInviteCodes === 'function' ? db.listInviteCodes() : dbListInviteCodes(db)
      return sendJson(res, 200, { success: true, invites: rows.map(formatInviteRow) })
    }

    if (p === '/invites' && method === 'POST') {
      const body = await readJsonBody(req)
      const customCode = body.code !== undefined && body.code !== null ? String(body.code).trim() : ''
      if (customCode && !INVITE_CODE_RE.test(customCode)) {
        return sendJson(res, 400, { success: false, error: '邀请码需为 4-64 位字母、数字、_ 或 -' })
      }
      if (customCode && db.prepare('SELECT 1 FROM invite_codes WHERE code = ?').get(customCode)) {
        return sendJson(res, 409, { success: false, error: '邀请码已存在' })
      }

      const rawMaxUses = body.max_uses ?? body.maxUses
      let maxUses = 1
      if (rawMaxUses !== undefined && rawMaxUses !== null && rawMaxUses !== '') {
        maxUses = Number(rawMaxUses)
        if (!Number.isSafeInteger(maxUses) || maxUses < 0) {
          return sendJson(res, 400, { success: false, error: 'max_uses 必须为非负整数（0 表示不限次）' })
        }
      }

      const rawExpires = body.expires_at ?? body.expiresAt
      let expiresAt = null
      if (rawExpires !== undefined && rawExpires !== null && rawExpires !== '') {
        const n = Number(rawExpires)
        if (!Number.isSafeInteger(n) || n < 0) {
          return sendJson(res, 400, { success: false, error: 'expires_at 必须为 Unix 秒级时间戳' })
        }
        expiresAt = n > 0 ? n : null
      }

      const note = String(body.note || '').trim().slice(0, 200)
      const opts = {
        code: customCode || undefined,
        maxUses,
        createdBy: actor.id,
        expiresAt,
        createdAt: nowSec(),
        note,
      }
      const created = typeof db.createInviteCode === 'function'
        ? db.createInviteCode(opts)
        : dbCreateInviteCode(db, opts)
      log(actor, 'invite.create', `invite:${created.code}`, `max_uses=${maxUses}${expiresAt ? ` expires=${expiresAt}` : ''}${note ? ` note=${note}` : ''}`)
      return sendJson(res, 200, { success: true, invite: formatInviteRow(created) })
    }

    const inviteDelete = p.match(/^\/invites\/([^/]+)\/delete$/)
    if (inviteDelete && method === 'POST') {
      let code = inviteDelete[1]
      try {
        code = decodeURIComponent(code)
      } catch {
        return sendJson(res, 400, { success: false, error: '邀请码格式非法' })
      }
      const deleted = typeof db.deleteInviteCode === 'function'
        ? db.deleteInviteCode(code)
        : dbDeleteInviteCode(db, code)
      if (!deleted) return sendJson(res, 404, { success: false, error: '邀请码不存在' })
      log(actor, 'invite.delete', `invite:${code}`, '删除邀请码')
      return sendJson(res, 200, { success: true })
    }

    // ===== 关注关系 =====
    if (p === '/watches' && method === 'GET') {
      const userId = parseId(url.searchParams.get('userId'))
      const edges = userId
        ? db.prepare(`
            SELECT w.watcher_id, w.watchee_id, w.created_at,
                   a.username AS watcher_name, b.username AS watchee_name
            FROM watches w JOIN users a ON a.id = w.watcher_id JOIN users b ON b.id = w.watchee_id
            WHERE w.watcher_id = ? OR w.watchee_id = ? ORDER BY w.watcher_id, w.watchee_id
          `).all(userId, userId)
        : db.prepare(`
            SELECT w.watcher_id, w.watchee_id, w.created_at,
                   a.username AS watcher_name, b.username AS watchee_name
            FROM watches w JOIN users a ON a.id = w.watcher_id JOIN users b ON b.id = w.watchee_id
            ORDER BY w.watcher_id, w.watchee_id LIMIT 5000
          `).all()
      return sendJson(res, 200, { success: true, edges })
    }

    if (p === '/watches' && method === 'POST') {
      const body = await readJsonBody(req)
      const watcher = parseId(body.watcher)
      const watchee = parseId(body.watchee)
      if (!watcher || !watchee || watcher === watchee) return sendJson(res, 400, { success: false, error: '参数不合法' })
      const enabled = body.enabled !== false
      const insertSql = 'INSERT OR IGNORE INTO watches (watcher_id, watchee_id, created_at) VALUES (?, ?, ?)'
      if (enabled) db.prepare(insertSql).run(watcher, watchee, nowSec())
      else db.prepare('DELETE FROM watches WHERE watcher_id = ? AND watchee_id = ?').run(watcher, watchee)
      log(actor, enabled ? 'watch.add' : 'watch.remove', `watch:${watcher}->${watchee}`, enabled ? '新增关注' : '删除关注')
      return sendJson(res, 200, { success: true })
    }

    if (p === '/watches/seed' && method === 'POST') {
      const now = nowSec()
      const users = db.prepare('SELECT id FROM users').all()
      const insert = db.prepare('INSERT OR IGNORE INTO watches (watcher_id, watchee_id, created_at) VALUES (?, ?, ?)')
      let added = 0
      for (const a of users) for (const b of users) if (a.id !== b.id) added += Number(insert.run(a.id, b.id, now).changes || 0)
      log(actor, 'watch.seed', 'all', `补齐互相关注 ${added} 条`)
      return sendJson(res, 200, { success: true, added })
    }

    // ===== 群 =====
    if (p === '/groups' && method === 'GET') {
      const rows = db.prepare(`
        SELECT g.*, (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS members,
               (SELECT COUNT(*) FROM chats c WHERE c.receiver_type = 'Group' AND c.receiver_id = g.id) AS messages
        FROM groups g ORDER BY g.id ASC
      `).all()
      return sendJson(res, 200, { success: true, groups: rows })
    }

    if (p === '/groups' && method === 'POST') {
      const body = await readJsonBody(req)
      const title = String(body.title || '').trim() || '新群'
      const members = Array.isArray(body.members) ? [...new Set(body.members.map(parseId).filter(Boolean))] : []
      for (const uid of members) {
        if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(uid)) {
          return sendJson(res, 400, { success: false, error: `成员用户不存在: ${uid}` })
        }
      }
      const info = db.prepare('INSERT INTO groups (title, mute, created_at) VALUES (?, 0, ?)').run(title, nowSec())
      const gid = Number(info.lastInsertRowid)
      const add = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
      for (const uid of members) add.run(gid, uid, 0)
      log(actor, 'group.create', `group:${gid}`, `创建群 ${title}，成员 ${members.length}`)
      return sendJson(res, 200, { success: true, id: gid })
    }

    const groupDetail = p.match(/^\/groups\/(\d+)$/)
    if (groupDetail) {
      const gid = parseId(groupDetail[1])
      const group = gid ? db.prepare('SELECT * FROM groups WHERE id = ?').get(gid) : null
      if (!group) return sendJson(res, 200, { success: false, error: '群不存在' })
      if (method === 'GET') {
        const members = db.prepare(`
          SELECT m.user_id, m.type, m.mute, u.username, u.nickname FROM group_members m
          JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY m.user_id
        `).all(gid)
        return sendJson(res, 200, { success: true, group, members })
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        const fields = []
        const args = []
        if (body.title !== undefined) { fields.push('title = ?'); args.push(String(body.title)) }
        if (body.mute !== undefined) { fields.push('mute = ?'); args.push(body.mute ? 1 : 0) }
        if (fields.length) db.prepare(`UPDATE groups SET ${fields.join(', ')} WHERE id = ?`).run(...args, gid)
        log(actor, 'group.update', `group:${gid}`, JSON.stringify(body).slice(0, 300))
        return sendJson(res, 200, { success: true })
      }
    }

    const groupMembers = p.match(/^\/groups\/(\d+)\/members$/)
    if (groupMembers && method === 'POST') {
      const gid = parseId(groupMembers[1])
      const body = await readJsonBody(req)
      const userId = parseId(body.userId)
      if (!userId) return sendJson(res, 400, { success: false, error: '缺少 userId' })
      if (body.remove) {
        db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(gid, userId)
        log(actor, 'group.member.remove', `group:${gid}`, `移除成员 ${userId}`)
      } else {
        if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) {
          return sendJson(res, 404, { success: false, error: '用户不存在' })
        }
        const role = Number(body.role) === 2 ? 2 : Number(body.role) === 1 ? 1 : 0
        db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)').run(gid, userId, role)
        db.prepare('UPDATE group_members SET type = ? WHERE group_id = ? AND user_id = ?').run(role, gid, userId)
        log(actor, 'group.member.set', `group:${gid}`, `设置成员 ${userId} 角色 ${role}`)
      }
      return sendJson(res, 200, { success: true })
    }

    const groupDelete = p.match(/^\/groups\/(\d+)\/delete$/)
    if (groupDelete && method === 'POST') {
      const gid = parseId(groupDelete[1])
      db.prepare('DELETE FROM group_members WHERE group_id = ?').run(gid)
      db.prepare('DELETE FROM groups WHERE id = ?').run(gid)
      log(actor, 'group.delete', `group:${gid}`, '解散群（保留历史消息）')
      return sendJson(res, 200, { success: true })
    }

    // ===== 消息 =====
    if (p === '/messages' && method === 'GET') {
      const type = String(url.searchParams.get('type') || 'All')
      const target = parseId(url.searchParams.get('target'))
      const q = String(url.searchParams.get('q') || '').trim()
      const limit = Math.min(200, Math.max(5, parseId(url.searchParams.get('limit')) || 50))
      const conditions = []
      const args = []
      if (type === 'Group' || type === 'User') { conditions.push('receiver_type = ?'); args.push(type) }
      if (target) { conditions.push('receiver_id = ?'); args.push(target) }
      if (q) { conditions.push('content LIKE ?'); args.push(`%${q}%`) }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
      const rows = db.prepare(`
        SELECT c.*, u.username FROM chats c LEFT JOIN users u ON u.id = c.sender_id
        ${where} ORDER BY send_time DESC, id DESC LIMIT ?
      `).all(...args, limit)
      return sendJson(res, 200, { success: true, messages: rows })
    }

    const msgDelete = p.match(/^\/messages\/(\d+)\/delete$/)
    if (msgDelete && method === 'POST') {
      const mid = parseId(msgDelete[1])
      db.prepare('DELETE FROM chats WHERE id = ?').run(mid)
      log(actor, 'message.delete', `message:${mid}`, '删除单条消息')
      return sendJson(res, 200, { success: true })
    }

    if (p === '/messages/purge' && method === 'POST') {
      const body = await readJsonBody(req)
      const rawType = typeof body.type === 'string' ? body.type.trim() : ''
      if (!VALID_PURGE_TYPES.has(rawType)) {
        return sendJson(res, 400, { success: false, error: '必须明确指定有效的 type（All / Group / User）' })
      }
      const hasTarget = body.target !== undefined && body.target !== null && String(body.target).trim() !== ''
      if (rawType === 'All' && hasTarget) {
        return sendJson(res, 400, { success: false, error: 'type 为 All 时不允许指定 target（群 ID 与用户 ID 命名空间不同）' })
      }
      let target = null
      if (hasTarget) {
        target = parseId(body.target)
        if (!target) {
          return sendJson(res, 400, { success: false, error: 'target 必须为正整数 ID' })
        }
      }

      let info
      if (rawType === 'All') {
        info = db.prepare('DELETE FROM chats').run()
        log(actor, 'message.purge', 'all', `清空全站消息 ${info.changes} 条`)
      } else if (target) {
        info = db.prepare('DELETE FROM chats WHERE receiver_type = ? AND receiver_id = ?').run(rawType, target)
        log(actor, 'message.purge', `${rawType.toLowerCase()}:${target}`, `清空会话消息 ${info.changes} 条`)
      } else {
        info = db.prepare('DELETE FROM chats WHERE receiver_type = ?').run(rawType)
        log(actor, 'message.purge', `${rawType.toLowerCase()}:all`, `清空全部${rawType === 'User' ? '私聊' : '群'}消息 ${info.changes} 条`)
      }
      return sendJson(res, 200, { success: true, deleted: Number(info.changes || 0) })
    }

    // ===== 文件 =====
    if (p === '/files' && method === 'GET') {
      const limit = Math.min(200, Math.max(5, parseId(url.searchParams.get('limit')) || 100))
      const rows = db.prepare(`
        SELECT f.*, u.username FROM files f LEFT JOIN users u ON u.id = f.uploader_id
        ORDER BY f.created_at DESC LIMIT ?
      `).all(limit)
      return sendJson(res, 200, { success: true, files: rows })
    }

    const fileDelete = p.match(/^\/files\/([a-f0-9]{32})\/delete$/)
    if (fileDelete && method === 'POST') {
      const id = fileDelete[1]
      const row = db.prepare('SELECT * FROM files WHERE id = ?').get(id)
      if (!row) return sendJson(res, 200, { success: false, error: '文件不存在' })
      db.prepare('DELETE FROM files WHERE id = ?').run(id)
      safeUnlinkUpload(row.storage_name)
      log(actor, 'file.delete', `file:${id}`, `删除文件 ${row.name}`)
      return sendJson(res, 200, { success: true })
    }

    // ===== 公告 =====
    if (p === '/notices' && method === 'GET') {
      const rows = db.prepare('SELECT * FROM notices ORDER BY id DESC LIMIT 100').all()
      return sendJson(res, 200, { success: true, notices: rows })
    }

    if (p === '/notices' && method === 'POST') {
      const body = await readJsonBody(req)
      const title = String(body.title || '').trim()
      const content = String(body.content || '').trim()
      if (!title || !content) return sendJson(res, 400, { success: false, error: '标题和内容都不能为空' })
      const info = db.prepare('INSERT INTO notices (title, content, created_at) VALUES (?, ?, ?)').run(title, content, nowSec())
      log(actor, 'notice.create', `notice:${info.lastInsertRowid}`, title)
      return sendJson(res, 200, { success: true, id: Number(info.lastInsertRowid) })
    }

    const noticeDelete = p.match(/^\/notices\/(\d+)\/delete$/)
    if (noticeDelete && method === 'POST') {
      const nid = parseId(noticeDelete[1])
      db.prepare('DELETE FROM notices WHERE id = ?').run(nid)
      log(actor, 'notice.delete', `notice:${nid}`, '删除公告')
      return sendJson(res, 200, { success: true })
    }

    // ===== 工具商店管理（Tool Protocol v2 via toolStore） =====
    if (p === '/tools' && method === 'GET') {
      return sendJson(res, 200, { success: true, tools: tools.readCatalog() })
    }

    if (p === '/tools' && method === 'POST') {
      const body = await readJsonBody(req)
      const tool = await tools.saveMetadata(body)
      log(actor, 'tool.save', `tool:${tool.id}`, `${tool.name} v${tool.version} (${tool.enabled ? '启用' : '停用'})`)
      return sendJson(res, 200, { success: true, tool })
    }

    if (p === '/tools/upload' && method === 'POST') {
      const buf = await readBodyBuffer(req, maxToolZipBytes)
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
      const requireManifest = url.searchParams.get('requireManifest') !== '0'
      const strictPermissions = url.searchParams.get('strictPermissions') === '1'
      const tool = await tools.uploadPackage(buf, {
        id: String(url.searchParams.get('id') || '').trim() || undefined,
        version: String(url.searchParams.get('version') || '').trim() || undefined,
        name: String(url.searchParams.get('name') || '').trim() || undefined,
        description: String(url.searchParams.get('description') || '').trim() || undefined,
        category: String(url.searchParams.get('category') || '').trim() || undefined,
        force,
        requireManifest,
        strictPermissions,
      })
      log(actor, 'tool.upload', `tool:${tool.id}`, `上传 ${tool.packageFile} (${tool.size} bytes, v${tool.manifestVersion})`)
      return sendJson(res, 200, { success: true, tool })
    }

    const toolToggle = p.match(/^\/tools\/([a-zA-Z0-9_-]+)\/toggle$/)
    if (toolToggle && method === 'POST') {
      const id = toolToggle[1]
      const body = await readJsonBody(req).catch(() => ({}))
      const explicitEnabled = typeof body?.enabled === 'boolean' ? body.enabled : undefined
      const tool = await tools.toggleTool(id, explicitEnabled)
      log(actor, 'tool.toggle', `tool:${id}`, tool.enabled ? '启用工具' : '停用工具')
      return sendJson(res, 200, { success: true, tool })
    }

    const toolDelete = p.match(/^\/tools\/([a-zA-Z0-9_-]+)\/delete$/)
    if (toolDelete && method === 'POST') {
      const id = toolDelete[1]
      const body = await readJsonBody(req).catch(() => ({}))
      const removed = await tools.deleteTool(id, { removeFile: !!(body && body.removeFile) })
      log(actor, 'tool.delete', `tool:${id}`, `删除工具 ${removed.name || id}${body && body.removeFile ? '（含包文件）' : ''}`)
      return sendJson(res, 200, { success: true })
    }

    // ===== 系统配置（只读，绝不暴露密钥/引导密码） =====
    if (p === '/config' && method === 'GET') {
      return sendJson(res, 200, {
        success: true,
        config: {
          serverId: conf.serverId,
          serverName: conf.serverName,
          serverDescription: conf.serverDescription || '',
          host: conf.host,
          port: conf.port,
          registrationMode: conf.registrationMode || 'closed',
          tokenCount: conf.tokenCount ?? conf.tokenMax ?? 100,
          tokenMax: conf.tokenMax ?? conf.tokenCount ?? 100,
          tokenWindowMs: conf.tokenWindowMs ?? 60000,
          timeLimit: conf.timeLimit,
          lengthLimit: conf.lengthLimit,
          fileLimit: conf.fileLimit,
          toolMaxZipBytes: maxToolZipBytes,
          sessionTtlSec,
          secureCookie: conf.cookieSecure !== undefined ? conf.cookieSecure : !!conf.secureCookie,
          rootRedirect: conf.rootRedirect || '',
          enforceDmWatches: !!conf.enforceDmWatches,
          anonToolCatalog: conf.anonToolCatalog !== false,
          enableTools: conf.enableTools !== false,
          enableAdmin: conf.enableAdmin !== false,
          enableWeb: conf.enableWeb !== false,
          loginRateLimit: baseMax,
          loginRateWindowMs: baseWindowMs,
          caps: conf.caps || [],
        },
      })
    }

    // ===== 审计日志 =====
    if (p === '/logs' && method === 'GET') {
      const limit = Math.min(500, Math.max(5, parseId(url.searchParams.get('limit')) || 100))
      const rows = db.prepare('SELECT * FROM admin_logs ORDER BY id DESC LIMIT ?').all(limit)
      return sendJson(res, 200, { success: true, logs: rows })
    }

    return sendJson(res, 404, { success: false, error: 'Not Found' })
  }

  return { handlePage, handleApi, dispose }
}
