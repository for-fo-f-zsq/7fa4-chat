// SQLite 数据库层（使用 Node 22 内置 node:sqlite DatabaseSync，零外部依赖）
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openDatabase(cfg) {
  fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true })
  fs.mkdirSync(cfg.uploadsDir, { recursive: true })
  fs.mkdirSync(cfg.packagesDir, { recursive: true })

  const db = new DatabaseSync(cfg.dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      real_name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      school TEXT NOT NULL DEFAULT '',
      grade_class TEXT NOT NULL DEFAULT '',
      graduate_year INTEGER NOT NULL DEFAULT 0,
      seat TEXT NOT NULL DEFAULT '',
      is_admin INTEGER NOT NULL DEFAULT 0,
      ban_chat_time INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      mute INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS group_members (
      group_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      type INTEGER NOT NULL DEFAULT 0,
      mute INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, user_id),
      FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_id INTEGER NOT NULL,
      receiver_type TEXT NOT NULL,
      receiver_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      send_time INTEGER NOT NULL,
      token_free INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_chats_target_time
      ON chats(receiver_type, receiver_id, send_time DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_chats_sender_time
      ON chats(sender_id, receiver_type, receiver_id, send_time DESC, id DESC);

    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      uploader_id INTEGER NOT NULL,
      receiver_type TEXT NOT NULL,
      receiver_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      storage_name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_files_target
      ON files(receiver_type, receiver_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_user
      ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS watches (
      watcher_id INTEGER NOT NULL,
      watchee_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (watcher_id, watchee_id),
      FOREIGN KEY (watcher_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (watchee_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS admin_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id INTEGER NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notice_reads (
      notice_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0,
      read_flag INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (notice_id, user_id)
    );
  `)

  try {
    db.exec('ALTER TABLE users ADD COLUMN graduate_year INTEGER NOT NULL DEFAULT 0;')
  } catch {
    // 已存在则忽略
  }

  return db
}

export function formatUser(row) {
  if (!row) return null
  return {
    id: row.id,
    username: row.username,
    uid: row.username,
    email: row.email || '',
    nickname: row.nickname || row.username,
    information: '',
    real_name: row.real_name || row.nickname || row.username,
    pinyin: '',
    id_card: '',
    phone: '',
    school: row.school || '',
    school_short: row.school || '',
    school_oifc: '',
    graduate_year: Number(row.graduate_year) || 0,
    grade_class: row.grade_class || '',
    head_teacher: '',
    teacher: '',
    seat: row.seat || '',
    dorm: '',
    sex: 0,
    is_admin: !!row.is_admin,
  }
}

export function formatChatRow(row) {
  return {
    id: row.id,
    sender_id: row.sender_id,
    receiver_type: row.receiver_type,
    receiver_id: row.receiver_id,
    content: row.content,
    send_time: row.send_time,
    token_free: row.token_free ? 1 : 0,
  }
}

export function ensureDefaultGroup(db) {
  const existing = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()
  if (existing) return existing.id
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare('INSERT INTO groups (title, mute, created_at) VALUES (?, 0, ?)').run('全体群', now)
  const gid = Number(info.lastInsertRowid)
  const users = db.prepare('SELECT id, is_admin FROM users ORDER BY id ASC').all()
  const addMember = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
  for (const u of users) {
    addMember.run(gid, u.id, u.is_admin ? 2 : 0)
  }
  return gid
}

/**
 * 关注关系：watcher_id 关注 watchee_id。
 * 客户端语义：`watchee` = 我关注了对方，`watcher` = 对方关注了我（互关才允许私聊）。
 * 默认全互关，保持老行为；管理员可在后台关掉任意一条边。
 */
export function ensureWatches(db) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM watches').get()
  if (Number(count?.n || 0) > 0) return
  seedAllWatches(db)
}

export function seedAllWatches(db) {
  const now = Math.floor(Date.now() / 1000)
  const users = db.prepare('SELECT id FROM users ORDER BY id ASC').all()
  const insert = db.prepare('INSERT OR IGNORE INTO watches (watcher_id, watchee_id, created_at) VALUES (?, ?, ?)')
  for (const a of users) {
    for (const b of users) {
      if (a.id === b.id) continue
      insert.run(a.id, b.id, now)
    }
  }
}

/** 新用户入场时与所有人互相关注（等价于既有部署的默认行为）。 */
export function ensureWatchForUser(db, userId) {
  const now = Math.floor(Date.now() / 1000)
  const others = db.prepare('SELECT id FROM users WHERE id <> ?').all(userId)
  const insert = db.prepare('INSERT OR IGNORE INTO watches (watcher_id, watchee_id, created_at) VALUES (?, ?, ?)')
  for (const o of others) {
    insert.run(userId, o.id, now)
    insert.run(o.id, userId, now)
  }
}

export function setWatch(db, watcherId, watcheeId, enabled) {
  if (enabled) {
    db.prepare('INSERT OR IGNORE INTO watches (watcher_id, watchee_id, created_at) VALUES (?, ?, ?)')
      .run(watcherId, watcheeId, Math.floor(Date.now() / 1000))
  } else {
    db.prepare('DELETE FROM watches WHERE watcher_id = ? AND watchee_id = ?').run(watcherId, watcheeId)
  }
}

/** 返回 { watchee, watcher } 两个布尔量，供 /chat/info 与 /chat/users 按查看者展开。 */
export function watchFlags(db, viewerId, targetId) {
  if (!viewerId || !targetId || viewerId === targetId) return { watchee: false, watcher: false }
  const watched = !!db.prepare('SELECT 1 FROM watches WHERE watcher_id = ? AND watchee_id = ?').get(viewerId, targetId)
  const watching = !!db.prepare('SELECT 1 FROM watches WHERE watcher_id = ? AND watchee_id = ?').get(targetId, viewerId)
  return { watchee: watched, watcher: watching }
}
