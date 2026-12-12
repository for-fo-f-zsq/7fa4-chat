// 用户管理 CLI：添加/重置固定种子账号、列出用户，并自动加入默认全体群
import { loadConfig } from '../src/config.js'
import { openDatabase, ensureDefaultGroup } from '../src/db.js'
import { clientHashPassword, hashForStorage } from '../src/auth.js'

const [, , cmd, ...args] = process.argv
const cfg = loadConfig()
const db = openDatabase(cfg)
const defaultGid = ensureDefaultGroup(db)

if (cmd === 'add') {
  const [username, password, nickname = '', isAdminFlag = '0'] = args
  if (!username || !password) {
    console.error('用法: node scripts/manage-users.mjs add <username> <password> [nickname] [isAdmin:0|1]')
    process.exit(1)
  }
  const hashed = hashForStorage(clientHashPassword(password))
  const isAdmin = isAdminFlag === '1' || isAdminFlag === 'true' ? 1 : 0
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
  let uid
  if (existing) {
    db.prepare('UPDATE users SET password_hash = ?, nickname = COALESCE(NULLIF(?, ""), nickname), is_admin = ? WHERE id = ?')
      .run(hashed, nickname, isAdmin, existing.id)
    uid = existing.id
    console.log(`已更新用户: ${username} (id=${uid})`)
  } else {
    const now = Math.floor(Date.now() / 1000)
    const info = db.prepare('INSERT INTO users (username, password_hash, nickname, real_name, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(username, hashed, nickname || username, nickname || username, isAdmin, now)
    uid = Number(info.lastInsertRowid)
    console.log(`已创建用户: ${username} (id=${uid})`)
  }
  db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
    .run(defaultGid, uid, isAdmin ? 2 : 0)
} else if (cmd === 'list') {
  const rows = db.prepare('SELECT id, username, nickname, is_admin, created_at FROM users ORDER BY id ASC').all()
  console.table(rows)
} else {
  console.log('用法: node scripts/manage-users.mjs <add|list> ...')
}
db.close()
