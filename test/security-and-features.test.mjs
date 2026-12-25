import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { clientHashPassword, hashForStorage, sha256Hex } from '../src/auth.js'
import { createApp } from '../src/server.js'
import { crc32 } from '../src/tools.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeTempDir(prefix = '7fa4-sec-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sha256BufHex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8')
    const rawData = item.data !== undefined
      ? (Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8'))
      : Buffer.alloc(0)
    const method = item.deflate ? 8 : 0
    const compData = item.deflate ? zlib.deflateRawSync(rawData) : rawData
    const crc = item.corruptCrc ? ((crc32(rawData) ^ 0xffffffff) >>> 0) : crc32(rawData)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compData.length, 18)
    local.writeUInt32LE(rawData.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    localParts.push(local, nameBuf, compData)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(item.versionMadeBy ?? 20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compData.length, 20)
    cd.writeUInt32LE(rawData.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(item.externalAttrs ?? 0, 38)
    cd.writeUInt32LE(offset, 42)

    centralParts.push(cd, nameBuf)
    offset += local.length + nameBuf.length + compData.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

function sendRawHttp(port, requestText) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(requestText)
    })
    let raw = ''
    socket.on('data', (chunk) => { raw += chunk.toString('utf8') })
    socket.on('end', () => resolve(raw))
    socket.on('error', reject)
  })
}

function sendChunkedUpload(port, headers, chunks) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/files',
      method: 'POST',
      headers,
    }, (res) => {
      const bufs = []
      res.on('data', (c) => bufs.push(c))
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs).toString('utf8') })
      })
    })
    req.on('error', (err) => {
      // Server closes connection after sending 413; ignore late reset if response already arriving
      reject(err)
    })
    let idx = 0
    const writeNext = () => {
      if (req.destroyed) return
      if (idx >= chunks.length) {
        req.end()
        return
      }
      req.write(chunks[idx++], () => {
        setTimeout(writeNext, 5)
      })
    }
    writeNext()
  })
}

function cookieFrom(res) {
  const raw = res.headers.get('set-cookie')
  assert.ok(raw, 'expected Set-Cookie header')
  return raw.split(';')[0]
}

async function login(base, username, password) {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: clientHashPassword(password) }),
  })
  const json = await res.json()
  assert.equal(json.error_code, 1, `login failed for ${username}: ${JSON.stringify(json)}`)
  return cookieFrom(res)
}

async function withServer(overrides, fn) {
  const tmpDir = makeTempDir()
  const app = createApp({
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    dbPath: path.join(tmpDir, 'chat.db'),
    uploadDir: path.join(tmpDir, 'uploads'),
    toolsDir: path.join(tmpDir, 'packages'),
    webDir: path.join(tmpDir, 'web'),
    cookieSecure: false,
    ...overrides,
  })
  const started = await app.start()
  try {
    await fn({ ...started, app, tmpDir, base: started.url, port: started.address.port })
  } finally {
    await started.shutdown()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function seedUser(db, { username, password, isAdmin = 0, nickname = '' }) {
  const now = Math.floor(Date.now() / 1000)
  const id = Number(db.prepare(`
    INSERT INTO users (username, password_hash, nickname, real_name, is_admin, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(username, hashForStorage(clientHashPassword(password)), nickname || username, nickname || username, isAdmin, now).lastInsertRowid)
  const g = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()
  if (g) {
    db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
      .run(g.id, id, isAdmin ? 2 : 0)
  }
  return id
}

function runCli(scriptRel, args, { env = {}, input } = {}) {
  return execFileSync(process.execPath, [path.join(REPO_ROOT, scriptRel), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

async function testHealthReadyPublicAndMalformedHost() {
  await withServer({
    serverId: 'oss-test',
    serverName: 'Test Chat',
    serverDescription: 'Unit test instance',
    rootRedirect: '',
  }, async ({ base, port }) => {
    const hz = await fetch(`${base}/healthz`)
    assert.equal(hz.status, 200)
    assert.deepEqual(await hz.json(), { ok: true, serverId: 'oss-test' })

    const rz = await fetch(`${base}/readyz`)
    assert.equal(rz.status, 200)
    const rzJson = await rz.json()
    assert.equal(rzJson.ok, true)
    assert.equal(rzJson.checks.db, true)
    assert.equal(rzJson.checks.dataDir, true)
    assert.equal(rzJson.checks.uploadDir, true)

    const pub = await fetch(`${base}/api/public/info`)
    assert.equal(pub.status, 200)
    const pubJson = await pub.json()
    assert.equal(pubJson.success, true)
    assert.equal(pubJson.server.id, 'oss-test')
    assert.equal(pubJson.server.name, 'Test Chat')
    assert.equal(pubJson.server.description, 'Unit test instance')
    assert.equal(pubJson.registration_mode, 'closed')
    assert.ok(Array.isArray(pubJson.caps))
    assert.equal(typeof pubJson.limit.file_limit, 'number')

    // Disabled rootRedirect returns public info JSON at /
    const rootRes = await fetch(`${base}/`)
    assert.equal(rootRes.status, 200)
    assert.equal((await rootRes.json()).server.id, 'oss-test')

    // Malformed Host headers must return 400 Bad Request
    for (const badHost of ['bad host', 'evil.com/path', 'a:b:c', '[::1', 'user@evil.com', 'host?q=1']) {
      const raw = await sendRawHttp(port, `GET /healthz HTTP/1.1\r\nHost: ${badHost}\r\nConnection: close\r\n\r\n`)
      const statusLine = raw.split('\r\n')[0]
      assert.match(statusLine, /^HTTP\/1\.1 400\b/, `Expected 400 for Host=${JSON.stringify(badHost)}, got ${statusLine}`)
    }
    const okRaw = await sendRawHttp(port, `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
    assert.match(okRaw.split('\r\n')[0], /^HTTP\/1\.1 200\b/)
  })
}

async function testRegistrationModes() {
  // closed mode -> 403
  await withServer({ registrationMode: 'closed' }, async ({ base }) => {
    const res = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'newbie', password: 'password123' }),
    })
    assert.equal(res.status, 403)
  })

  // invite mode -> missing code 400, bad password must NOT burn code, valid consumes atomically
  await withServer({ registrationMode: 'invite' }, async ({ base, db }) => {
    const invite = db.createInviteCode({ code: 'INVITE1', maxUses: 1, note: 'one-shot' })
    assert.equal(invite.uses, 0)

    const noCode = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u_nocode', password: 'password123' }),
    })
    assert.equal(noCode.status, 400)

    const badPw = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u_short', password: '123', invite_code: 'INVITE1' }),
    })
    assert.equal(badPw.status, 400)
    assert.equal(db.prepare('SELECT uses FROM invite_codes WHERE code = ?').get('INVITE1').uses, 0)

    const okRes = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u_invited', password: 'password123', invite_code: 'INVITE1' }),
    })
    assert.equal(okRes.status, 201)
    assert.equal((await okRes.json()).user.username, 'u_invited')
    assert.equal(db.prepare('SELECT uses FROM invite_codes WHERE code = ?').get('INVITE1').uses, 1)

    const reused = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'u_second', password: 'password123', invite_code: 'INVITE1' }),
    })
    assert.equal(reused.status, 403)
  })

  // open mode -> creates user and sets session cookie
  await withServer({ registrationMode: 'open' }, async ({ base }) => {
    const pub = await (await fetch(`${base}/api/public/info`)).json()
    assert.ok(pub.caps.includes('registration'))

    const res = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'openuser', password: 'password123', nickname: 'Open' }),
    })
    assert.equal(res.status, 201)
    const cookie = cookieFrom(res)
    const info = await fetch(`${base}/chat/info`, { headers: { Cookie: cookie } })
    assert.equal(info.status, 200)
  })
}

async function testLoginRateLimiting() {
  await withServer({ loginRateLimit: 3, loginRateWindowMs: 60000 }, async ({ base, db }) => {
    seedUser(db, { username: 'target', password: 'correct-password' })

    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'target', password: 'wrong' }),
      })
      assert.equal(res.status, 200)
      assert.equal((await res.json()).error_code, 1002)
    }

    const blocked = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'target', password: clientHashPassword('correct-password') }),
    })
    assert.equal(blocked.status, 429)
    const retryAfter = Number(blocked.headers.get('retry-after'))
    assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1)
  })
}

async function testAdminLogoutPurgeInvitesAndNotices() {
  await withServer({}, async ({ base, db }) => {
    const adminId = seedUser(db, { username: 'root', password: 'rootpassword', isAdmin: 1 })
    const userId = seedUser(db, { username: 'member', password: 'memberpassword', isAdmin: 0 })
    const gRow = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()

    const admLogin = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'root', password: 'rootpassword' }),
    })
    assert.equal(admLogin.status, 200)
    const admCookie = cookieFrom(admLogin)
    const admToken = admCookie.slice(admCookie.indexOf('=') + 1)
    const ah = { Cookie: admCookie, 'Content-Type': 'application/json' }

    // Seed messages in both Group and User namespaces
    const now = Math.floor(Date.now() / 1000)
    db.prepare('INSERT INTO chats (sender_id, receiver_type, receiver_id, content, send_time, token_free) VALUES (?, ?, ?, ?, ?, 0)')
      .run(adminId, 'Group', gRow.id, '{"type":"text","content":"gm"}', now)
    db.prepare('INSERT INTO chats (sender_id, receiver_type, receiver_id, content, send_time, token_free) VALUES (?, ?, ?, ?, ?, 0)')
      .run(adminId, 'User', userId, '{"type":"text","content":"dm"}', now)

    // Purge validation: reject All+target and unknown type with 400
    const badAllTarget = await fetch(`${base}/api/admin/messages/purge`, {
      method: 'POST',
      headers: ah,
      body: JSON.stringify({ type: 'All', target: gRow.id }),
    })
    assert.equal(badAllTarget.status, 400)

    const badType = await fetch(`${base}/api/admin/messages/purge`, {
      method: 'POST',
      headers: ah,
      body: JSON.stringify({ type: 'Channel' }),
    })
    assert.equal(badType.status, 400)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, 2)

    const purgeGroup = await fetch(`${base}/api/admin/messages/purge`, {
      method: 'POST',
      headers: ah,
      body: JSON.stringify({ type: 'Group', target: gRow.id }),
    })
    assert.equal(purgeGroup.status, 200)
    assert.equal((await purgeGroup.json()).deleted, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, 1)

    // Invites CRUD
    const invCreate = await fetch(`${base}/api/admin/invites`, {
      method: 'POST',
      headers: ah,
      body: JSON.stringify({ code: 'TEAM_2026', max_uses: 5, note: 'team invite' }),
    })
    assert.equal(invCreate.status, 200)
    const invCreatedJson = await invCreate.json()
    assert.equal(invCreatedJson.invite.code, 'TEAM_2026')
    assert.equal(invCreatedJson.invite.active, true)

    const invList = await (await fetch(`${base}/api/admin/invites`, { headers: ah })).json()
    assert.equal(invList.invites.length, 1)
    assert.equal(invList.invites[0].code, 'TEAM_2026')

    const invDel = await fetch(`${base}/api/admin/invites/TEAM_2026/delete`, {
      method: 'POST',
      headers: ah,
      body: '{}',
    })
    assert.equal(invDel.status, 200)
    assert.equal((await (await fetch(`${base}/api/admin/invites`, { headers: ah })).json()).invites.length, 0)

    // Notices: create -> GET /notices -> POST /notice/:id/checked/1 -> deprecated GET compat
    const noticeCreate = await fetch(`${base}/api/admin/notices`, {
      method: 'POST',
      headers: ah,
      body: JSON.stringify({ title: 'Maint', content: 'Window at 02:00' }),
    })
    assert.equal(noticeCreate.status, 200)
    const nid = (await noticeCreate.json()).id

    const userCookie = await login(base, 'member', 'memberpassword')
    const noticesBefore = await (await fetch(`${base}/notices`, { headers: { Cookie: userCookie } })).json()
    assert.equal(noticesBefore.notices.length, 1)
    assert.equal(noticesBefore.notices[0].checked, false)
    assert.equal(noticesBefore.notices[0].noticed, false)

    const checkPost = await fetch(`${base}/notice/${nid}/checked/1`, {
      method: 'POST',
      headers: { Cookie: userCookie },
    })
    assert.equal(checkPost.status, 200)
    assert.equal((await checkPost.json()).success, true)

    const checkGet = await fetch(`${base}/notice/${nid}/noticed/1`, {
      method: 'GET',
      headers: { Cookie: userCookie },
    })
    assert.equal(checkGet.status, 200)
    assert.equal(checkGet.headers.get('deprecation'), 'true')

    const noticesAfter = await (await fetch(`${base}/notices`, { headers: { Cookie: userCookie } })).json()
    assert.equal(noticesAfter.notices[0].checked, true)
    assert.equal(noticesAfter.notices[0].noticed, true)

    // Admin logout revokes DB session row
    const tokenHash = sha256Hex(decodeURIComponent(admToken))
    assert.ok(db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(tokenHash))
    const logoutRes = await fetch(`${base}/api/admin/logout`, {
      method: 'POST',
      headers: { Cookie: admCookie },
    })
    assert.equal(logoutRes.status, 200)
    assert.equal(db.prepare('SELECT 1 FROM sessions WHERE token_hash = ?').get(tokenHash), undefined)
    assert.equal((await fetch(`${base}/api/admin/me`, { headers: { Cookie: admCookie } })).status, 401)
  })
}

async function testChatMuteDmWatchesAndGroupGuards() {
  await withServer({ enforceDmWatches: true }, async ({ base, db }) => {
    const adminId = seedUser(db, { username: 'admin', password: 'password123', isAdmin: 1 })
    const aliceId = seedUser(db, { username: 'alice', password: 'password123', isAdmin: 0 })
    const bobId = seedUser(db, { username: 'bob', password: 'password123', isAdmin: 0 })

    const adminCookie = await login(base, 'admin', 'password123')
    const aliceCookie = await login(base, 'alice', 'password123')

    // Reject non-existent user IDs with 400 (no FK 500)
    const badGroup = await fetch(`${base}/chat/group`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'setup', title: 'BadGroup', users: [999999] }),
    })
    assert.equal(badGroup.status, 400)
    assert.equal((await badGroup.json()).success, false)

    // Valid group created by alice (without admin)
    const goodGroup = await fetch(`${base}/chat/group`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'setup', title: 'AliceBob', users: [bobId] }),
    })
    assert.equal(goodGroup.status, 200)
    const gid = (await goodGroup.json()).group_id

    // No silent admin auto-join when site admin tries to act on a group they are not in
    const adminAct = await fetch(`${base}/chat/group`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'set_title', group_id: gid, title: 'Hijacked' }),
    })
    assert.equal((await adminAct.json()).success, false)
    assert.equal(db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(gid, adminId), undefined)

    // Group mute blocks regular member
    db.prepare('UPDATE groups SET mute = 1 WHERE id = ?').run(gid)
    const bobCookie = await login(base, 'bob', 'password123')
    const mutedGroupSend = await (await fetch(`${base}/chat/chat`, {
      method: 'POST',
      headers: { Cookie: bobCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'group', target_id: gid, content: '{"type":"text","content":"hi"}' }),
    })).json()
    assert.equal(mutedGroupSend.success, false)

    // Owner still allowed while group mute is on, until member mute is set
    const ownerSend = await (await fetch(`${base}/chat/chat`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'group', target_id: gid, content: '{"type":"text","content":"notice"}' }),
    })).json()
    assert.equal(ownerSend.success, true)

    db.prepare('UPDATE groups SET mute = 0 WHERE id = ?').run(gid)
    db.prepare('UPDATE group_members SET mute = 1 WHERE group_id = ? AND user_id = ?').run(gid, bobId)
    const mutedMemberSend = await (await fetch(`${base}/chat/chat`, {
      method: 'POST',
      headers: { Cookie: bobCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'group', target_id: gid, content: '{"type":"text","content":"blocked"}' }),
    })).json()
    assert.equal(mutedMemberSend.success, false)

    // DM watch enforcement
    const dmBlocked = await (await fetch(`${base}/chat/chat`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', target_id: bobId, content: '{"type":"text","content":"dm"}' }),
    })).json()
    assert.equal(dmBlocked.success, false)

    db.prepare('INSERT INTO watches (watcher_id, watchee_id, created_at) VALUES (?, ?, ?)').run(bobId, aliceId, Math.floor(Date.now() / 1000))
    const dmAllowed = await (await fetch(`${base}/chat/chat`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', target_id: bobId, content: '{"type":"text","content":"dm ok"}' }),
    })).json()
    assert.equal(dmAllowed.success, true)
  })
}

async function testFilesStreamingRangeAndDispositions() {
  await withServer({ fileLimit: 1024 }, async ({ base, port, db, tmpDir }) => {
    seedUser(db, { username: 'alice', password: 'password123' })
    const gRow = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()
    const cookie = await login(base, 'alice', 'password123')

    // Upload audio -> inline + Range 206 / HEAD / 416
    const audioBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
    const audioUp = await fetch(`${base}/api/files`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'audio/mpeg',
        'X-Target-Type': 'group',
        'X-Target-Id': String(gRow.id),
        'X-File-Name': 'voice.mp3',
      },
      body: audioBytes,
    })
    assert.equal(audioUp.status, 200)
    const audioMeta = await audioUp.json()
    assert.equal(audioMeta.disposition, 'inline')

    const fullAudio = await fetch(`${base}${audioMeta.url}`, { headers: { Cookie: cookie } })
    assert.equal(fullAudio.status, 200)
    assert.equal(fullAudio.headers.get('accept-ranges'), 'bytes')
    assert.match(fullAudio.headers.get('content-disposition'), /^inline;/)
    assert.equal(fullAudio.headers.get('x-content-type-options'), 'nosniff')

    const rangeRes = await fetch(`${base}${audioMeta.url}`, {
      headers: { Cookie: cookie, Range: 'bytes=5-14' },
    })
    assert.equal(rangeRes.status, 206)
    assert.equal(rangeRes.headers.get('content-range'), `bytes 5-14/${audioBytes.length}`)
    assert.equal(rangeRes.headers.get('content-length'), '10')
    assert.equal(await rangeRes.text(), '56789abcde')

    const headRange = await fetch(`${base}${audioMeta.url}`, {
      method: 'HEAD',
      headers: { Cookie: cookie, Range: 'bytes=0-3' },
    })
    assert.equal(headRange.status, 206)
    assert.equal(headRange.headers.get('content-length'), '4')
    assert.equal(await headRange.text(), '')

    const suffixRange = await fetch(`${base}${audioMeta.url}`, {
      headers: { Cookie: cookie, Range: 'bytes=-4' },
    })
    assert.equal(suffixRange.status, 206)
    assert.equal(await suffixRange.text(), 'wxyz')

    const badRange = await fetch(`${base}${audioMeta.url}`, {
      headers: { Cookie: cookie, Range: 'bytes=999-1000' },
    })
    assert.equal(badRange.status, 416)
    assert.equal(badRange.headers.get('content-range'), `bytes */${audioBytes.length}`)

    // SVG and HTML must be attachment + nosniff
    for (const [name, mime, content] of [
      ['evil.svg', 'image/svg+xml', '<svg onload="alert(1)"/>'],
      ['page.html', 'text/html', '<h1>hi</h1>'],
    ]) {
      const up = await (await fetch(`${base}/api/files`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': mime,
          'X-Target-Type': 'group',
          'X-Target-Id': String(gRow.id),
          'X-File-Name': name,
        },
        body: content,
      })).json()
      assert.equal(up.disposition, 'attachment')
      const dl = await fetch(`${base}${up.url}`, { headers: { Cookie: cookie } })
      assert.equal(dl.status, 200)
      assert.match(dl.headers.get('content-disposition'), /^attachment;/)
      assert.equal(dl.headers.get('x-content-type-options'), 'nosniff')
    }

    // Declared Content-Length over cap -> 413
    const overLen = await fetch(`${base}/api/files`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/octet-stream',
        'X-Target-Type': 'group',
        'X-Target-Id': String(gRow.id),
        'X-File-Name': 'big.bin',
      },
      body: Buffer.alloc(1500, 0x41),
    })
    assert.equal(overLen.status, 413)

    // Streaming chunked upload over cap (no Content-Length) -> 413 and no leftover temp files
    const chunkRes = await sendChunkedUpload(port, {
      Cookie: cookie,
      'Content-Type': 'application/octet-stream',
      'X-Target-Type': 'group',
      'X-Target-Id': String(gRow.id),
      'X-File-Name': 'stream-big.bin',
      'Transfer-Encoding': 'chunked',
    }, [Buffer.alloc(600, 0x42), Buffer.alloc(600, 0x43)])
    assert.equal(chunkRes.status, 413)

    const leftovers = fs.readdirSync(path.join(tmpDir, 'uploads')).filter((f) => f.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })
}

async function testToolProtocolV2Upload() {
  await withServer({}, async ({ base, db }) => {
    seedUser(db, { username: 'admin', password: 'adminpassword', isAdmin: 1 })
    const admLogin = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'adminpassword' }),
    })
    const admCookie = cookieFrom(admLogin)
    const uploadHeaders = { Cookie: admCookie, 'Content-Type': 'application/zip' }

    const entryCode = Buffer.from('console.log("hello v2");\n', 'utf8')
    const makeV2Zip = (version, { fileHash = sha256BufHex(entryCode), corruptCrc = false, extraEntries = [] } = {}) => {
      const manifest = {
        manifestVersion: 2,
        id: 'calc-tool',
        name: 'Calc Tool',
        version,
        description: 'Sample v2 tool',
        entry: 'index.js',
        permissions: ['storage:read', 'ui:toast'],
        files: {
          'index.js': { sha256: fileHash, size: entryCode.length },
        },
      }
      return buildZip([
        { name: 'manifest.json', data: JSON.stringify(manifest), deflate: true },
        { name: 'index.js', data: entryCode, deflate: true, corruptCrc },
        ...extraEntries,
      ])
    }

    // Corrupt CRC32 rejected
    const badCrcRes = await fetch(`${base}/api/admin/tools/upload`, {
      method: 'POST', headers: uploadHeaders, body: makeV2Zip('1.0.0', { corruptCrc: true }),
    })
    assert.equal(badCrcRes.status, 400)

    // ZIP-slip rejected
    const slipRes = await fetch(`${base}/api/admin/tools/upload`, {
      method: 'POST',
      headers: uploadHeaders,
      body: makeV2Zip('1.0.0', { extraEntries: [{ name: '../escape.txt', data: 'nope' }] }),
    })
    assert.equal(slipRes.status, 400)

    // SHA-256 mismatch rejected
    const badHashRes = await fetch(`${base}/api/admin/tools/upload`, {
      method: 'POST', headers: uploadHeaders, body: makeV2Zip('1.0.0', { fileHash: '0'.repeat(64) }),
    })
    assert.equal(badHashRes.status, 400)

    // Valid v2 upload succeeds
    const ok1 = await fetch(`${base}/api/admin/tools/upload`, {
      method: 'POST', headers: uploadHeaders, body: makeV2Zip('1.0.0'),
    })
    assert.equal(ok1.status, 200)
    const ok1Json = await ok1.json()
    assert.equal(ok1Json.tool.id, 'calc-tool')
    assert.equal(ok1Json.tool.manifestVersion, 2)

    // SemVer monotonicity rejects same/older version without force
    const downgrade = await fetch(`${base}/api/admin/tools/upload`, {
      method: 'POST', headers: uploadHeaders, body: makeV2Zip('1.0.0'),
    })
    assert.equal(downgrade.status, 409)

    // Higher SemVer succeeds
    const ok2 = await fetch(`${base}/api/admin/tools/upload`, {
      method: 'POST', headers: uploadHeaders, body: makeV2Zip('1.1.0-beta.1'),
    })
    assert.equal(ok2.status, 200)

    // Force overwrite works for admin
    const forced = await fetch(`${base}/api/admin/tools/upload?force=1`, {
      method: 'POST', headers: uploadHeaders, body: makeV2Zip('1.0.5'),
    })
    assert.equal(forced.status, 200)

    // Toggle off hides from public catalog
    const togOff = await fetch(`${base}/api/admin/tools/calc-tool/toggle`, {
      method: 'POST',
      headers: { Cookie: admCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(togOff.status, 200)
    assert.equal((await (await fetch(`${base}/api/tools/catalog`)).json()).items.length, 0)

    // Toggle on restores public catalog
    const togOn = await fetch(`${base}/api/admin/tools/calc-tool/toggle`, {
      method: 'POST',
      headers: { Cookie: admCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    assert.equal(togOn.status, 200)
    assert.equal((await (await fetch(`${base}/api/tools/catalog`)).json()).items.length, 1)

    // Delete with removeFile removes catalog entry
    const del = await fetch(`${base}/api/admin/tools/calc-tool/delete`, {
      method: 'POST',
      headers: { Cookie: admCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ removeFile: true }),
    })
    assert.equal(del.status, 200)
    assert.equal((await (await fetch(`${base}/api/tools/catalog`)).json()).items.length, 0)
  })
}

async function testBootstrapIdempotencyAndGracefulShutdown() {
  const tmpDir = makeTempDir('7fa4-boot-')
  const dbPath = path.join(tmpDir, 'chat.db')
  try {
    const app1 = createApp({
      port: 0,
      host: '127.0.0.1',
      dataDir: tmpDir,
      dbPath,
      adminBootstrapUser: 'bootadmin',
      adminBootstrapPass: 'boot-secret-123',
      cookieSecure: false,
    })
    const s1 = await app1.start()
    assert.equal(s1.db.prepare('SELECT COUNT(*) AS n FROM users WHERE username = ?').get('bootadmin').n, 1)
    await s1.shutdown()

    // Restart with same bootstrap env vars: must remain idempotent (still 1 user, no crash)
    const app2 = createApp({
      port: 0,
      host: '127.0.0.1',
      dataDir: tmpDir,
      dbPath,
      adminBootstrapUser: 'bootadmin',
      adminBootstrapPass: 'boot-secret-123',
      cookieSecure: false,
    })
    const s2 = await app2.start()
    assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM users WHERE username = ?').get('bootadmin').n, 1)
    await s2.shutdown()

    // Verify clean DB after graceful shutdown / WAL checkpoint
    const check = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(check.prepare('PRAGMA integrity_check;').get().integrity_check, 'ok')
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM users WHERE username = ?').get('bootadmin').n, 1)
    } finally {
      check.close()
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function testBackupRestoreAndManageUsersCli() {
  const tmpDir = makeTempDir('7fa4-cli-')
  const dataDir = path.join(tmpDir, 'data')
  const backupDir = path.join(tmpDir, 'backup')
  const env = {
    DATA_DIR: dataDir,
    DB_PATH: path.join(dataDir, 'chat.db'),
    UPLOAD_DIR: path.join(dataDir, 'uploads'),
    TOOLS_DIR: path.join(dataDir, 'packages'),
  }
  try {
    // manage-users.mjs smoke check
    const createdOut = runCli('scripts/manage-users.mjs', ['create', 'cliuser', '--admin', '--password-stdin'], {
      env,
      input: 'cli-pass-123\n',
    })
    assert.match(createdOut, /Created user "cliuser"/)

    const listOut = runCli('scripts/manage-users.mjs', ['list'], { env })
    assert.match(listOut, /cliuser/)

    runCli('scripts/manage-users.mjs', ['ban', 'cliuser', '--hours', '1'], { env })
    runCli('scripts/manage-users.mjs', ['unban', 'cliuser'], { env })
    runCli('scripts/manage-users.mjs', ['demote', 'cliuser'], { env })
    runCli('scripts/manage-users.mjs', ['promote', 'cliuser'], { env })
    const invOut = runCli('scripts/manage-users.mjs', ['invite-create', '--code', 'CLICODE', '--max-uses', '2'], { env })
    assert.match(invOut, /CLICODE/)
    assert.match(runCli('scripts/manage-users.mjs', ['invite-list'], { env }), /CLICODE/)
    runCli('scripts/manage-users.mjs', ['invite-delete', 'CLICODE'], { env })

    // Create sample upload & tool package before backup
    fs.mkdirSync(env.UPLOAD_DIR, { recursive: true })
    fs.mkdirSync(env.TOOLS_DIR, { recursive: true })
    fs.writeFileSync(path.join(env.UPLOAD_DIR, 'sample.bin'), 'backup-upload-data')
    fs.writeFileSync(path.join(env.TOOLS_DIR, 'catalog.json'), '{"items":[]}')

    // Backup
    const bkOut = runCli('scripts/backup.mjs', ['backup', backupDir], { env })
    assert.match(bkOut, /Backup complete/)
    assert.ok(fs.existsSync(path.join(backupDir, 'chat.db')))
    assert.ok(fs.existsSync(path.join(backupDir, 'backup-manifest.json')))

    // Mutate data (delete user and upload file)
    runCli('scripts/manage-users.mjs', ['delete', 'cliuser'], { env })
    fs.unlinkSync(path.join(env.UPLOAD_DIR, 'sample.bin'))
    assert.doesNotMatch(runCli('scripts/manage-users.mjs', ['list'], { env }), /cliuser/)

    // Restore refuses without --force
    assert.throws(() => runCli('scripts/backup.mjs', ['restore', backupDir], { env }))

    // Restore with --force brings back user and upload
    const rsOut = runCli('scripts/backup.mjs', ['restore', backupDir, '--force'], { env })
    assert.match(rsOut, /Restore complete/)
    assert.match(runCli('scripts/manage-users.mjs', ['list'], { env }), /cliuser/)
    assert.equal(fs.readFileSync(path.join(env.UPLOAD_DIR, 'sample.bin'), 'utf8'), 'backup-upload-data')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

const tests = [
  ['healthz/readyz/public info + malformed Host -> 400', testHealthReadyPublicAndMalformedHost],
  ['register modes (closed/invite non-burn/open)', testRegistrationModes],
  ['login IP+username rate limiting (429 + Retry-After)', testLoginRateLimiting],
  ['admin logout revocation, purge validation, invites CRUD, notices POST+GET compat', testAdminLogoutPurgeInvitesAndNotices],
  ['chat mute/member-mute, DM watch gate, group FK 400 & no admin auto-join', testChatMuteDmWatchesAndGroupGuards],
  ['files streaming 413 cap, Range/206/416, inline audio & attachment SVG/HTML', testFilesStreamingRangeAndDispositions],
  ['Tool Protocol v2 ZIP upload (CRC32, ZIP-slip, SHA-256, SemVer, toggle/delete)', testToolProtocolV2Upload],
  ['ADMIN_BOOTSTRAP idempotency & graceful shutdown/WAL checkpoint', testBootstrapIdempotencyAndGracefulShutdown],
  ['backup/restore roundtrip & manage-users CLI smoke check', testBackupRestoreAndManageUsersCli],
]

for (const [name, fn] of tests) {
  await fn()
  console.log(`PASS: ${name}`)
}
console.log(`ALL ${tests.length} security & feature test groups PASSED`)
