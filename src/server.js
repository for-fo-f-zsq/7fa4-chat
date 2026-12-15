// 7fa4-chat-server 主服务：对齐 oj_web/modules/chat.js 协议并扩展 server.id / caps / 10MB files / 独立工具目录
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { loadConfig } from './config.js'
import { openDatabase, formatUser, formatChatRow, ensureDefaultGroup, ensureWatches, watchFlags, setWatch, ensureWatchForUser } from './db.js'
import { createAdmin } from './admin.js'
import { generateSessionToken, hashForStorage, parseCookies, sha256Hex, verifyPassword } from './auth.js'
import {
  contentDispositionAttachment,
  listToolPackages,
  readBodyBuffer,
  readJsonBody,
  safeJoin,
  sanitizeFilename,
  sendJson,
  sendText,
} from './http-utils.js'

export function createChatServer(customConfig = {}) {
  const cfg = { ...loadConfig(), ...customConfig }
  const db = openDatabase(cfg)
  ensureDefaultGroup(db)
  ensureWatches(db)

  function nowSec() {
    return Math.floor(Date.now() / 1000)
  }

  function makeCookie(value, maxAgeSec) {
    const parts = [
      `${cfg.cookieName}=${encodeURIComponent(value)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSec}`,
    ]
    if (cfg.secureCookie) parts.push('Secure')
    return parts.join('; ')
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

  function computeTokenState(userId) {
    // 与 oj_web/modules/chat.js 口径一致：time_limit 是整个滑动窗口秒数（如 60s 内 100 token）
    const windowStart = nowSec() - cfg.timeLimit
    const row = db.prepare(`
      SELECT COUNT(*) AS used
      FROM chats
      WHERE sender_id = ? AND token_free = 0 AND send_time >= ?
    `).get(userId, windowStart)
    const used = Math.max(0, Number(row?.used || 0))
    const remain = Math.max(0, cfg.tokenCount - used)
    return { used, remain, total: cfg.tokenCount }
  }

  function buildLimitPayload() {
    return {
      length_limit: cfg.lengthLimit,
      token_count: cfg.tokenCount,
      time_limit: cfg.timeLimit,
      file_limit: cfg.fileLimit,
    }
  }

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

  function isGroupMember(groupId, userId) {
    return !!db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId)
  }

  function canAccessFile(fileRow, userId) {
    if (!fileRow) return false
    if (fileRow.uploader_id === userId) return true
    if (fileRow.receiver_type === 'User') {
      return fileRow.receiver_id === userId
    }
    if (fileRow.receiver_type === 'Group') {
      return isGroupMember(fileRow.receiver_id, userId)
    }
    return false
  }

  function handleLogin(req, res, body) {
    const username = String(body.username || '').trim()
    const password = String(body.password || '')
    if (!username || !password) {
      return sendJson(res, 200, { error_code: 1002, message: '请输入用户名和密码' })
    }
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username)
    if (!user) return sendJson(res, 200, { error_code: 1001, message: '用户不存在' })
    if (!verifyPassword(password, user.password_hash)) {
      return sendJson(res, 200, { error_code: 1002, message: '密码错误' })
    }
    const token = generateSessionToken()
    const createdAt = nowSec()
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sha256Hex(token), user.id, createdAt + cfg.sessionTtlSec, createdAt)
    return sendJson(res, 200, { error_code: 1 }, { 'Set-Cookie': makeCookie(token, cfg.sessionTtlSec) })
  }

  function handleLogout(req, res) {
    const cookies = parseCookies(req.headers.cookie)
    const token = cookies[cfg.cookieName]
    if (token) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token))
    }
    return sendJson(res, 200, { success: true }, { 'Set-Cookie': makeCookie('', 0) })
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

  /** POST /user/:id/edit — 对齐 oj_web/modules/user.js 的个人资料修改接口（支持 JSON 与 form-urlencoded） */
  function handleEditProfile(req, res, user, targetId, body) {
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

    if (body && body.nickname !== undefined) {
      const nick = String(body.nickname || '').trim()
      if (nick.length > 15) return sendJson(res, 200, { success: false, error: '昵称长度不能超过 15 个字符' })
      updates.push('nickname = ?')
      args.push(nick)
    }
    if (body && body.information !== undefined) {
      const info = String(body.information || '').trim()
      if (info.length > 500) return sendJson(res, 200, { success: false, error: '个性签名长度不能超过 500 个字符' })
      updates.push('information = ?')
      args.push(info)
    }
    if (body && body.email !== undefined) {
      const email = String(body.email || '').trim()
      if (email.length > 120) return sendJson(res, 200, { success: false, error: '邮箱长度过长' })
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 200, { success: false, error: '邮箱格式不正确' })
      }
      updates.push('email = ?')
      args.push(email)
    }

    let passwordChanged = false
    const newPwd = body && body.new_password ? String(body.new_password) : ''
    if (newPwd) {
      const oldPwd = body && body.old_password ? String(body.old_password) : ''
      if (!user.is_admin || tid === Number(user.id)) {
        if (!oldPwd || !verifyPassword(oldPwd, target.password_hash)) {
          return sendJson(res, 200, { success: false, error: '旧密码错误' })
        }
      }
      updates.push('password_hash = ?')
      args.push(hashForStorage(newPwd))
      passwordChanged = true
    }

    if (updates.length) {
      args.push(tid)
      db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...args)
    }
    if (passwordChanged) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(tid)
    }
    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(tid)
    return sendJson(res, 200, {
      success: true,
      passwordChanged,
      user: formatUser(updated),
    })
  }

  const admin = createAdmin({ db, cfg, nowSec, getSessionUser, makeCookie, ensureWatchForUser })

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
      server: { id: cfg.serverId, name: cfg.serverName },
      caps: cfg.caps,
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
    const type = String(body.type || '')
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
    const targetId = Number(body.target_id)
    const content = typeof body.content === 'string' ? body.content : JSON.stringify(body.content || '')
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
        if (typeof parsed.url !== 'string' || !/^\/api\/files\/[a-f0-9]{32}$/.test(parsed.url)) {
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
    if (receiverType === 'Group' && !isGroupMember(targetId, user.id)) {
      return sendJson(res, 200, { success: false, err: { message: '你不是该群成员' } })
    }
    if (receiverType === 'User') {
      const peer = db.prepare('SELECT id FROM users WHERE id = ?').get(targetId)
      if (!peer) return sendJson(res, 200, { success: false, err: { message: '目标用户不存在' } })
    }
    const tokBefore = computeTokenState(user.id)
    if (tokBefore.remain <= 0) {
      return sendJson(res, 200, {
        success: false,
        err: { message: `发言太快了，请稍等（${cfg.timeLimit}s 内最多 ${cfg.tokenCount} token）` },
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
      users: members.map((m) => ({ group_id: m.group_id, user_id: m.user_id, type: roleName(m.type), mute: m.mute })),
    }
  }

  function handleGroupAction(req, res, user, body) {
    const type = String(body.type || '')
    const now = nowSec()
    const fail = (message) => sendJson(res, 200, { success: false, err: { message } })

    if (user.ban_chat_time && now <= user.ban_chat_time) {
      return fail('你当前被禁止使用聊天功能。')
    }

    let groupRow = null
    let userGroup = null

    if (type === 'setup' || type === 'create') {
      const title = String(body.title || body.name || '').trim()
      if (!title) return fail('群名称不能为空。')
      const info = db.prepare('INSERT INTO groups (title, mute, created_at) VALUES (?, 0, ?)').run(title, now)
      const gid = Number(info.lastInsertRowid)
      const add = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
      add.run(gid, user.id, roleCode('Owner'))
      if (Array.isArray(body.users)) {
        for (const uid of body.users) {
          const n = Number(uid)
          if (n > 0 && n !== user.id) add.run(gid, n, roleCode('Member'))
        }
      }
      groupRow = db.prepare('SELECT * FROM groups WHERE id = ?').get(gid)
      userGroup = db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(gid, user.id)
      const group = buildGroupPayload(gid)
      return sendJson(res, 200, {
        success: true,
        group,
        group_id: gid,
        source_user_group: userGroup ? { ...userGroup, type: roleName(userGroup.type) } : null,
        target_user_group: null,
      })
    }

    const gid = Number(body.group_id)
    if (!Number.isFinite(gid) || gid <= 0) return fail('群组不存在，无法进行操作。')
    groupRow = db.prepare('SELECT * FROM groups WHERE id = ?').get(gid)
    if (!groupRow) return fail('群组不存在，无法进行操作。')

    userGroup = db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(gid, user.id)
    if (!userGroup) {
      if (user.is_admin) {
        db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
          .run(gid, user.id, roleCode('Administrator'))
        userGroup = db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(gid, user.id)
      } else {
        return fail(`你不在群组${gid}中，无法进行操作。`)
      }
    }

    const myRole = roleName(userGroup.type)
    const targetId = body.target_id != null ? Number(body.target_id) : null
    if (targetId && targetId === user.id) return fail('操作人不能操作自己。')
    const targetUg = targetId
      ? db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(gid, targetId)
      : null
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
      db.prepare('UPDATE group_members SET type = ? WHERE group_id = ? AND user_id = ?').run(roleCode('Owner'), gid, targetId)
      db.prepare('UPDATE group_members SET type = ? WHERE group_id = ? AND user_id = ?').run(roleCode('Member'), gid, user.id)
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
        return fail(`用户${targetId}不存在。`)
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
      const title = String(body.title || body.name || '').trim()
      if (!title) return fail('群名不能为空。')
      db.prepare('UPDATE groups SET title = ? WHERE id = ?').run(title, gid)
    } else {
      return fail(`不支持的群操作: ${type}`)
    }

    const group = buildGroupPayload(gid)
    const nextMyUg = db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(gid, user.id)
    const nextTargetUg = targetId ? db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(gid, targetId) : null
    return sendJson(res, 200, {
      success: true,
      group,
      source_user_group: nextMyUg ? { ...nextMyUg, type: roleName(nextMyUg.type) } : null,
      target_user_group: nextTargetUg ? { ...nextTargetUg, type: roleName(nextTargetUg.type) } : null,
    })
  }

  async function handleFileUpload(req, res, user, url) {
    const targetType = String(req.headers['x-target-type'] || url.searchParams.get('type') || '').toLowerCase()
    const targetId = Number(req.headers['x-target-id'] || url.searchParams.get('target_id') || 0)
    let rawName = url.searchParams.get('name') || 'file'
    if (req.headers['x-file-name']) {
      try {
        rawName = decodeURIComponent(String(req.headers['x-file-name']))
      } catch {
        rawName = String(req.headers['x-file-name'])
      }
    }
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream'
    const receiverType = targetType === 'group' ? 'Group' : (targetType === 'user' || targetType === 'send_user' ? 'User' : '')
    if (!receiverType || !(targetId > 0)) {
      return sendJson(res, 400, { success: false, err: { message: '缺少有效的目标会话' } })
    }
    if (receiverType === 'Group' && !isGroupMember(targetId, user.id)) {
      return sendJson(res, 403, { success: false, err: { message: '你不是该群成员' } })
    }
    let buf
    try {
      buf = await readBodyBuffer(req, cfg.fileLimit)
    } catch (e) {
      if (e && e.code === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, { success: false, err: { message: `文件超过上限（${Math.round(cfg.fileLimit / 1048576)}MB）` } })
      }
      return sendJson(res, 400, { success: false, err: { message: '读取上传文件失败' } })
    }
    if (!buf.length) {
      return sendJson(res, 400, { success: false, err: { message: '不能上传空文件' } })
    }
    const id = crypto.randomBytes(16).toString('hex')
    const safeName = sanitizeFilename(rawName)
    const storageName = `${id}.bin`
    const filePath = safeJoin(cfg.uploadsDir, storageName)
    fs.writeFileSync(filePath, buf)
    db.prepare(`
      INSERT INTO files (id, uploader_id, receiver_type, receiver_id, name, mime, size, storage_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, user.id, receiverType, targetId, safeName, mime, buf.length, storageName, nowSec())
    return sendJson(res, 200, {
      success: true,
      id,
      url: `/api/files/${id}`,
      name: safeName,
      mime,
      size: buf.length,
    })
  }

  function handleFileDownload(req, res, user, fileId) {
    const row = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId)
    if (!row) return sendJson(res, 404, { success: false, err: { message: '文件不存在' } })
    if (!canAccessFile(row, user.id)) {
      return sendJson(res, 403, { success: false, err: { message: '无权访问该文件' } })
    }
    const filePath = safeJoin(cfg.uploadsDir, row.storage_name)
    if (!filePath || !fs.existsSync(filePath)) {
      return sendJson(res, 404, { success: false, err: { message: '文件已丢失' } })
    }
    res.writeHead(200, {
      'Content-Type': row.mime || 'application/octet-stream',
      'Content-Length': row.size,
      'Content-Disposition': contentDispositionAttachment(row.name),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    })
    fs.createReadStream(filePath).pipe(res)
  }

  function handleToolsCatalog(req, res) {
    const items = listToolPackages(cfg.packagesDir)
    return sendJson(res, 200, { success: true, serverId: cfg.serverId, items, tools: items })
  }

  function handleToolDetail(req, res, toolId) {
    const items = listToolPackages(cfg.packagesDir)
    const found = items.find((t) => t && t.id === toolId)
    if (!found) return sendJson(res, 404, { success: false, error: '工具不存在' })
    return sendJson(res, 200, { success: true, tool: found, ...found })
  }

  function handleToolDownload(req, res, toolId) {
    const items = listToolPackages(cfg.packagesDir)
    const found = items.find((t) => t && t.id === toolId)
    if (!found) return sendJson(res, 404, { success: false, error: '工具不存在' })
    const fileName = found.packageFile || `${toolId}.zip`
    const pkgPath = safeJoin(cfg.packagesDir, fileName)
    if (!pkgPath || !fs.existsSync(pkgPath)) {
      return sendJson(res, 404, { success: false, error: '工具包文件缺失' })
    }
    const stat = fs.statSync(pkgPath)
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': stat.size,
      'Content-Disposition': contentDispositionAttachment(`${toolId}-${found.version || 'latest'}.zip`),
    })
    fs.createReadStream(pkgPath).pipe(res)
  }

  // ---------- 网页版（PWA）静态托管：/web/ ----------
  // 网页版与后端同源，前端接口全部走相对路径，因此生产环境构建时须 WEB_BASE=/web/。
  const WEB_MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.map': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.7c': 'application/octet-stream',
  }

  function webCacheControl(rel) {
    const base = path.posix.basename(rel)
    // 入口与 PWA 更新入口必须每次回源校验；Vite 产物 assets/ 带内容哈希可长缓存
    if (rel === 'index.html' || base === 'sw.js' || base.endsWith('.webmanifest')) return 'no-cache'
    if (rel.startsWith('assets/')) return 'public, max-age=31536000, immutable'
    return 'public, max-age=86400'
  }

  function sendWebFile(req, res, webRoot, absPath, rel) {
    fs.stat(absPath, (err, st) => {
      if (err || !st.isFile()) {
        if (!res.headersSent) sendText(res, 404, 'Not Found')
        return
      }
      const ext = path.extname(absPath).toLowerCase()
      const headers = {
        'Content-Type': WEB_MIME[ext] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': webCacheControl(rel),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, headers)
        return res.end()
      }
      const stream = fs.createReadStream(absPath)
      stream.once('open', () => {
        if (res.destroyed) {
          stream.destroy()
          return
        }
        res.writeHead(200, headers)
        stream.pipe(res)
      })
      stream.once('error', () => {
        if (!res.headersSent) sendText(res, 500, 'Internal Server Error')
        else res.destroy()
      })
    })
  }

  function serveWeb(req, res, p, search) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD')
      return sendText(res, 405, 'Method Not Allowed')
    }
    if (p === '/web') {
      res.writeHead(308, { Location: `/web/${search}`, 'Cache-Control': 'no-store' })
      return res.end()
    }
    const webRoot = path.resolve(cfg.webDir || path.join(cfg.root, 'web'))
    const rest = p.slice('/web'.length)
    if (rest === '/' || rest === '') {
      return sendWebFile(req, res, webRoot, path.join(webRoot, 'index.html'), 'index.html')
    }
    let decoded
    try {
      decoded = decodeURIComponent(rest)
    } catch {
      return sendText(res, 400, 'Bad Request')
    }
    if (decoded.includes('\0') || decoded.includes('\\')) return sendText(res, 404, 'Not Found')
    const abs = path.resolve(webRoot, '.' + decoded)
    if (abs === webRoot || !abs.startsWith(webRoot + path.sep)) return sendText(res, 404, 'Not Found')
    const rel = path.relative(webRoot, abs).split(path.sep).join('/')
    fs.stat(abs, (err, st) => {
      if (!err && st.isDirectory()) {
        if (!decoded.endsWith('/')) {
          res.writeHead(308, { Location: `${p}/${search}`, 'Cache-Control': 'no-store' })
          return res.end()
        }
        return sendWebFile(req, res, webRoot, path.join(abs, 'index.html'), `${rel}/index.html`)
      }
      if (!err && st.isFile()) return sendWebFile(req, res, webRoot, abs, rel)
      // 带扩展名的资源缺失必须 404（不能回落 HTML）；无扩展名视为前端路由，回落 SPA 入口
      if (path.posix.extname(rel)) return sendText(res, 404, 'Not Found')
      return sendWebFile(req, res, webRoot, path.join(webRoot, 'index.html'), 'index.html')
    })
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      const p = url.pathname

      if (p === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        const target = cfg.rootRedirect || 'https://jx.7fa4.cn:8888/7fa4-chat'
        res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' })
        return res.end()
      }
      if (p === '/web' || p.startsWith('/web/')) {
        return serveWeb(req, res, p, url.search)
      }
      if (p === '/healthz' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, serverId: cfg.serverId })
      }
      if (p === '/api/login' && req.method === 'POST') {
        const body = await readJsonBody(req)
        return handleLogin(req, res, body)
      }
      // 管理后台：页面与 /api/admin/* 自带鉴权（要求登录用户 is_admin）
      if ((p === '/admin' || p === '/admin/') && req.method === 'GET') {
        return admin.handlePage(req, res)
      }
      if (p.startsWith('/api/admin/')) {
        return admin.handleApi(req, res, url)
      }
      if (p === '/logout' && (req.method === 'GET' || req.method === 'POST')) {
        return handleLogout(req, res)
      }

      // 工具商店目录接口允许登录或匿名浏览
      if (p === '/api/tools/catalog' && req.method === 'GET') {
        return handleToolsCatalog(req, res)
      }
      const toolDlMatch = p.match(/^\/api\/tools\/([a-zA-Z0-9_-]+)\/download$/)
      if (toolDlMatch && req.method === 'GET') {
        return handleToolDownload(req, res, toolDlMatch[1])
      }
      const toolDetailMatch = p.match(/^\/api\/tools\/([a-zA-Z0-9_-]+)$/)
      if (toolDetailMatch && req.method === 'GET') {
        return handleToolDetail(req, res, toolDetailMatch[1])
      }

      // 以下接口均需登录
      const user = getSessionUser(req)
      if (!user) {
        return sendJson(res, 401, { success: false, error: '未登录或登录已失效' })
      }

      if (p === '/chat/info' && req.method === 'GET') return handleChatInfo(req, res, user)
      if (p === '/chat/users' && req.method === 'GET') return handleChatUsers(req, res, user)
      // 加关注：客户端 `POST /user/:uid/friend/json`，body.q 是目标用户的 uid 或用户名
      if (/^\/user\/\d+\/friend\/json$/.test(p) && req.method === 'POST') {
        const body = await readJsonBody(req)
        return handleAddFriend(req, res, user, body)
      }
      // 修改个人资料（对齐 oj_web/modules/user.js `POST /user/:id/edit`）
      const editMatch = p.match(/^\/user\/(\d+)\/edit$/)
      if (editMatch && req.method === 'POST') {
        const body = await readJsonBody(req)
        return handleEditProfile(req, res, user, editMatch[1], body)
      }
      if (p === '/chat/chat' && req.method === 'GET') return handleChatGet(req, res, user, url)
      if (p === '/chat/chat' && req.method === 'POST') {
        const body = await readJsonBody(req)
        return handleChatPost(req, res, user, body)
      }
      if (p === '/chat/target-times' && req.method === 'GET') return handleTargetTimes(req, res, user)
      if (p === '/chat/group' && req.method === 'POST') {
        const body = await readJsonBody(req)
        return handleGroupAction(req, res, user, body)
      }
      if (p === '/notices' && req.method === 'GET') {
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
      const noticeUpdateMatch = p.match(/^\/notice\/(\d+)\/(checked|noticed|confirm|read)(?:\/(1|0)?)?$/)
      if (noticeUpdateMatch && req.method === 'GET') {
        const nid = Number(noticeUpdateMatch[1])
        const rawField = noticeUpdateMatch[2]
        const col = (rawField === 'checked' || rawField === 'confirm') ? 'confirmed' : 'read_flag'
        const val = noticeUpdateMatch[3] === '1' ? 1 : 0
        db.prepare(`
          INSERT INTO notice_reads (notice_id, user_id, confirmed, read_flag)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(notice_id, user_id) DO UPDATE SET ${col} = excluded.${col}
        `).run(nid, user.id, col === 'confirmed' ? val : 0, col === 'read_flag' ? val : 0)
        return sendText(res, 200, 'ok')
      }
      if (p === '/api/files' && req.method === 'POST') {
        return await handleFileUpload(req, res, user, url)
      }
      const fileMatch = p.match(/^\/api\/files\/([a-f0-9]{32})$/)
      if (fileMatch && req.method === 'GET') {
        return handleFileDownload(req, res, user, fileMatch[1])
      }

      return sendJson(res, 404, { success: false, error: 'Not Found' })
    } catch (err) {
      console.error('[7fa4-chat-server] error:', err)
      return sendJson(res, 500, { success: false, err: { message: '服务端内部错误' } })
    }
  })

  return { server, db, cfg }
}

// 直接运行时启动监听
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('server.js')) {
  const { server, cfg } = createChatServer()
  server.listen(cfg.port, cfg.host, () => {
    console.log(`[7fa4-chat-server] listening on http://${cfg.host}:${cfg.port} (serverId=${cfg.serverId}, token=${cfg.tokenCount}/${cfg.timeLimit}s, fileLimit=${Math.round(cfg.fileLimit / 1048576)}MB)`)
  })
}
