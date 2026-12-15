import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createChatServer } from '../src/server.js'
import { clientHashPassword, hashForStorage } from '../src/auth.js'
import { ensureDefaultGroup, graduateYearToGrade } from '../src/db.js'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '7fa4-server-test-'))
// 网页版（/web/）静态托管夹具：index / 哈希资源 / PWA 入口 / 目录外机密文件
const webDir = path.join(tmpDir, 'web')
fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true })
fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>web</title>')
fs.writeFileSync(path.join(webDir, 'assets', 'app-abc123.js'), 'console.log(1)')
fs.writeFileSync(path.join(webDir, 'manifest.webmanifest'), '{}')
fs.writeFileSync(path.join(webDir, 'sw.js'), '// sw')
fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'top-secret')
const { server, db, cfg } = createChatServer({
  port: 0,
  host: '127.0.0.1',
  dataDir: tmpDir,
  dbPath: path.join(tmpDir, 'chat.db'),
  uploadsDir: path.join(tmpDir, 'uploads'),
  packagesDir: path.join(tmpDir, 'packages'),
  webDir,
  secureCookie: false,
})

const now = Math.floor(Date.now() / 1000)
const u1 = Number(db.prepare('INSERT INTO users (username, password_hash, nickname, real_name, is_admin, created_at) VALUES (?, ?, ?, ?, 1, ?)')
  .run('alice', hashForStorage(clientHashPassword('pass1')), 'Alice', 'Alice', now).lastInsertRowid)
const u2 = Number(db.prepare('INSERT INTO users (username, password_hash, nickname, real_name, is_admin, created_at) VALUES (?, ?, ?, ?, 0, ?)')
  .run('bob', hashForStorage(clientHashPassword('pass2')), 'Bob', 'Bob', now).lastInsertRowid)
const gid = ensureDefaultGroup(db)
db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, 2, 0)').run(gid, u1)
db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, 0, 0)').run(gid, u2)
db.prepare('UPDATE users SET graduate_year = ?, grade_class = ? WHERE id = ?').run(2028, '2班', u1)

// 年级换算：8 月切换学年，0/非法年份返回空串（不能误标成「毕业」）
assert.equal(graduateYearToGrade(2028, new Date('2026-12-16T12:00:00')), '高二')
assert.equal(graduateYearToGrade(2028, new Date('2026-08-01T12:00:00')), '高一')
assert.equal(graduateYearToGrade(2028, new Date('2026-09-01T12:00:00')), '高二')
assert.equal(graduateYearToGrade(2025, new Date('2026-12-16T12:00:00')), '大二')
assert.equal(graduateYearToGrade(0, new Date('2026-12-16T12:00:00')), '')
assert.equal(graduateYearToGrade(1900, new Date('2026-12-16T12:00:00')), '毕业')

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

try {
  // 1) healthz
  const h = await (await fetch(`${base}/healthz`)).json()
  assert.equal(h.ok, true)
  assert.equal(h.serverId, 'forfof-chat')

  // 2) 未登录访问 /chat/info → 401
  assert.equal((await fetch(`${base}/chat/info`)).status, 401)

  // 3) 登录
  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: clientHashPassword('pass1') }),
  })
  const loginJson = await loginRes.json()
  assert.equal(loginJson.error_code, 1)
  const cookie = loginRes.headers.get('set-cookie').split(';')[0]

  // 4) /chat/info 返回 server / caps / limit / friends / groups
  const info = await (await fetch(`${base}/chat/info`, { headers: { Cookie: cookie } })).json()
  assert.equal(info.success, true)
  assert.equal(info.server.id, 'forfof-chat')
  assert.deepEqual(info.caps, ['files', 'users'])
  const usersResp = await (await fetch(`${base}/chat/users`, { headers: { Cookie: cookie } })).json()
  assert.equal(usersResp.success, true)
  assert.equal(usersResp.users.length, 2)
  assert.equal(usersResp.users[0].username, 'alice')
  // 与 OJ 对齐：接口下发 grade 文本，不再暴露原始 graduate_year
  assert.equal(usersResp.users[0].grade, graduateYearToGrade(2028))
  assert.equal('graduate_year' in usersResp.users[0], false)
  assert.equal(usersResp.users[1].grade, '')
  assert.equal(info.user.grade, graduateYearToGrade(2028))
  assert.equal('graduate_year' in info.user, false)
  assert.equal(info.friends.find((f) => f.username === 'alice').grade, graduateYearToGrade(2028))
  assert.equal(info.friends.find((f) => f.username === 'alice').grade_class, '2班')
  assert.equal(info.limit.token_count, 100)
  assert.equal(info.limit.file_limit, 10 * 1024 * 1024)
  // 默认包含自己（恒为 true/true）以及其他用户
  assert.equal(info.friends.length, 2)
  const selfFriend = info.friends.find((f) => f.username === 'alice')
  const bobFriend = info.friends.find((f) => f.username === 'bob')
  assert.equal(selfFriend.watchee, true)
  assert.equal(selfFriend.watcher, true)
  assert.equal(bobFriend.watchee, false)
  assert.equal(bobFriend.watcher, false)
  // 默认关注自己：查看自己恒为 true/true（隐式，不落库）
  assert.equal(usersResp.users[0].watchee, true)
  assert.equal(usersResp.users[0].watcher, true)
  assert.equal(info.groups.length, 1)

  // 4b) 修改个人资料（POST /user/:id/edit，支持 form-urlencoded）
  const editBody = new URLSearchParams({ nickname: 'AliceNew', information: 'hello world', email: 'alice@example.com' })
  const editResp = await (await fetch(`${base}/user/${info.user.id}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: editBody.toString(),
  })).json()
  assert.equal(editResp.success, true)
  assert.equal(editResp.user.nickname, 'AliceNew')
  assert.equal(editResp.user.information, 'hello world')
  assert.equal(editResp.user.email, 'alice@example.com')

  // 5) 发消息 + 拉消息 + target-times
  const sendJson = await (await fetch(`${base}/chat/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ type: 'group', target_id: gid, content: JSON.stringify({ type: 'text', content: 'hello tc' }) }),
  })).json()
  assert.equal(sendJson.success, true)
  assert.equal(sendJson.remain_token_count, 99)

  const listJson = await (await fetch(`${base}/chat/chat?type=group&target_id=${gid}&take=10`, { headers: { Cookie: cookie } })).json()
  assert.equal(listJson.success, true)
  assert.equal(listJson.chats.length, 1)

  const tt = await (await fetch(`${base}/chat/target-times`, { headers: { Cookie: cookie } })).json()
  assert.equal(tt.success, true)
  assert.ok(tt.groups[String(gid)] > 0)

  // 6) 上传与下载文件
  const payload = Buffer.from('binary-test-12345')
  const upJson = await (await fetch(`${base}/api/files`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'text/plain',
      'X-Target-Type': 'group',
      'X-Target-Id': String(gid),
      'X-File-Name': encodeURIComponent('测试.txt'),
    },
    body: payload,
  })).json()
  assert.equal(upJson.success, true)
  assert.equal(upJson.size, payload.length)
  assert.match(upJson.url, /^\/api\/files\/[a-f0-9]{32}$/)

  const dlRes = await fetch(`${base}${upJson.url}`, { headers: { Cookie: cookie } })
  assert.equal(dlRes.status, 200)
  assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), payload)

  // 7) 工具商店目录
  const cat = await (await fetch(`${base}/api/tools/catalog`)).json()
  assert.equal(cat.success, true)
  assert.deepEqual(cat.items, [])

  // 8) 管理后台：鉴权边界
  assert.equal((await fetch(`${base}/api/admin/me`)).status, 401)
  const bobLogin = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bob', password: clientHashPassword('pass2') }),
  })
  const bobCookie = bobLogin.headers.get('set-cookie').split(';')[0]
  assert.equal((await fetch(`${base}/api/admin/me`, { headers: { Cookie: bobCookie } })).status, 403)
  assert.equal((await fetch(`${base}/api/admin/stats`, { headers: { Cookie: bobCookie } })).status, 403)
  const badPw = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'wrong-password' }),
  })
  assert.equal(badPw.status, 401)

  // 9) 管理后台：登录与读接口
  const admLogin = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'pass1' }),
  })
  assert.equal(admLogin.status, 200)
  const adm = admLogin.headers.get('set-cookie').split(';')[0]
  const ah = { Cookie: adm, 'Content-Type': 'application/json' }
  const me = await (await fetch(`${base}/api/admin/me`, { headers: ah })).json()
  assert.equal(me.user.username, 'alice')
  const stats = await (await fetch(`${base}/api/admin/stats`, { headers: ah })).json()
  assert.equal(stats.stats.users, 2)
  assert.equal(stats.stats.groups, 1)
  const page = await (await fetch(`${base}/api/admin/users?page=1&limit=10`, { headers: ah })).json()
  assert.equal(page.total, 2)

  // 10) 管理后台：建用户 + 关注边增删 + 用户详情
  const created = await (await fetch(`${base}/api/admin/users`, {
    method: 'POST',
    headers: ah,
    body: JSON.stringify({ username: 'carol', password: 'carol123', nickname: 'Carol' }),
  })).json()
  assert.equal(created.success, true)
  const carol = created.id
  // 默认「自己关注自己」是隐式的，不落库：新建用户不产生任何关注边
  const seeded = await (await fetch(`${base}/api/admin/watches`, { headers: ah })).json()
  assert.equal(seeded.edges.length, 0)
  const addEdge = await (await fetch(`${base}/api/admin/watches`, {
    method: 'POST',
    headers: ah,
    body: JSON.stringify({ watcher: u1, watchee: carol, enabled: true }),
  })).json()
  assert.equal(addEdge.success, true)
  const edges = await (await fetch(`${base}/api/admin/watches`, { headers: ah })).json()
  assert.equal(edges.edges.length, 1)
  assert.ok(edges.edges.some((e) => e.watcher_id === u1 && e.watchee_id === carol && e.watchee_name === 'carol'))
  const carolChat = await (await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'carol', password: clientHashPassword('carol123') }),
  })).json()
  assert.equal(carolChat.error_code, 1)
  const dropEdge = await (await fetch(`${base}/api/admin/watches`, {
    method: 'POST',
    headers: ah,
    body: JSON.stringify({ watcher: u1, watchee: carol, enabled: false }),
  })).json()
  assert.equal(dropEdge.success, true)
  assert.equal((await (await fetch(`${base}/api/admin/watches`, { headers: ah })).json()).edges.length, 0)
  const detail = await (await fetch(`${base}/api/admin/users/${carol}`, { headers: ah })).json()
  assert.equal(detail.user.username, 'carol')

  // 11) 管理后台：封禁 / 重置密码 / 删除 / 审计
  const ban = await (await fetch(`${base}/api/admin/users/${carol}/ban`, {
    method: 'POST', headers: ah, body: JSON.stringify({ until: Math.floor(Date.now() / 1000) + 3600 }),
  })).json()
  assert.equal(ban.success, true)
  assert.equal((await (await fetch(`${base}/api/admin/users/${carol}`, { headers: ah })).json()).user.banned, true)
  const pwd = await (await fetch(`${base}/api/admin/users/${carol}/password`, {
    method: 'POST', headers: ah, body: JSON.stringify({ password: 'carol456' }),
  })).json()
  assert.equal(pwd.success, true)
  const newLogin = await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'carol', password: clientHashPassword('carol456') }),
  })).json()
  assert.equal(newLogin.error_code, 1)
  const oldLogin = await (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'carol', password: clientHashPassword('carol123') }),
  })).json()
  assert.notEqual(oldLogin.error_code, 1)
  const del = await (await fetch(`${base}/api/admin/users/${carol}/delete`, {
    method: 'POST', headers: ah, body: JSON.stringify({ purge: true }),
  })).json()
  assert.equal(del.success, true)
  assert.equal((await (await fetch(`${base}/api/admin/users?page=1&limit=10`, { headers: ah })).json()).total, 2)
  const logs = await (await fetch(`${base}/api/admin/logs?limit=50`, { headers: ah })).json()
  const actions = logs.logs.map((l) => l.action)
  for (const a of ['user.create', 'watch.add', 'watch.remove', 'user.ban', 'user.password', 'user.delete']) {
    assert.ok(actions.includes(a), `审计缺少 ${a}`)
  }

  // 12) 网页版静态托管：/web/（同源自建后端的 PWA）
  const lab = cfg.rootRedirect
    assert.equal(lab, 'https://jx.7fa4.cn:8888/7fa4-chat/?weburl=https://chat.forfof.cloud/web')
  const web = (urlPath, init = {}) => fetch(`${base}${urlPath}`, { redirect: 'manual', ...init })
  const rootRes = await web('/')
  assert.equal(rootRes.status, 302)
  assert.equal(rootRes.headers.get('location'), lab)
  const noSlash = await web('/web?from=check')
  assert.equal(noSlash.status, 308)
  assert.equal(noSlash.headers.get('location'), '/web/?from=check')
  const idx = await web('/web/')
  assert.equal(idx.status, 200)
  assert.match(idx.headers.get('content-type'), /^text\/html/)
  assert.equal(idx.headers.get('cache-control'), 'no-cache')
  assert.match(await idx.text(), /<title>web<\/title>/)
  const hIdx = await web('/web/', { method: 'HEAD' })
  assert.equal(hIdx.status, 200)
  assert.equal(await hIdx.text(), '')
  const man = await web('/web/manifest.webmanifest')
  assert.equal(man.status, 200)
  assert.match(man.headers.get('content-type'), /^application\/manifest\+json/)
  assert.equal(man.headers.get('cache-control'), 'no-cache')
  const sw = await web('/web/sw.js')
  assert.equal(sw.status, 200)
  assert.match(sw.headers.get('content-type'), /^text\/javascript/)
  assert.equal(sw.headers.get('cache-control'), 'no-cache')
  const asset = await web('/web/assets/app-abc123.js')
  assert.equal(asset.status, 200)
  assert.match(asset.headers.get('cache-control'), /immutable/)
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await web('/web/assets/missing.js')).status, 404)
  assert.equal((await web('/web/nested/route')).status, 200)
  assert.match(await (await web('/web/nested/route')).text(), /<title>web<\/title>/)
  assert.equal((await web('/web/assets')).status, 308)
  assert.equal((await web('/web/assets/')).status, 404)
  assert.equal((await web('/web/%2e%2e%2fsecret.txt')).status, 404)
  assert.equal((await web('/web/..%5csecret.txt')).status, 404)
  assert.equal((await web('/web/', { method: 'POST' })).status, 405)
  const noWeb = await (await fetch(`${base}/chat/info`)).status
  assert.equal(noWeb, 401)

  // 13) 畸形请求体不应打挂服务
  const broken = await fetch(`${base}/api/admin/users`, { method: 'POST', headers: ah, body: '{"username":' })
  assert.equal(broken.status, 400)
  assert.equal((await fetch(`${base}/healthz`)).status, 200)

  console.log('ALL 7fa4-chat-server smoke tests PASSED')
} finally {
  server.close()
  db.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
