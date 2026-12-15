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
      information TEXT NOT NULL DEFAULT '',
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
  try {
    db.exec("ALTER TABLE users ADD COLUMN information TEXT NOT NULL DEFAULT '';")
  } catch {
    // 已存在则忽略
  }

  return db
}

// 与客户端 utils/users.js 的年级判定保持一致：按学年（8 月起算）把毕业年份换算成当前年级。
// 接口只下发年级文本（与 OJ 的 `grade` 字段一致），graduate_year 仍只保存在库/管理端。
const GRADE_LABELS = ['小四', '小五', '小六', '初一', '初二', '初三', '高一', '高二', '高三', '大一', '大二', '大三', '大四', '毕业']

export function graduateYearToGrade(graduateYear, now = new Date()) {
  const year = Number(graduateYear)
  if (!Number.isSafeInteger(year) || year < 1900 || year > 2100) return ''
  const academicYear = Math.max(2025, now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1)
  const index = academicYear + 9 - year
  if (index < 0) return ''
  return GRADE_LABELS[Math.min(index, GRADE_LABELS.length - 1)]
}

export function formatUser(row) {
  if (!row) return null
  return {
    id: row.id,
    username: row.username,
    uid: row.username,
    email: row.email || '',
    nickname: row.nickname || row.username,
    information: row.information || '',
    real_name: row.real_name || '',
    pinyin: '',
    id_card: '',
    phone: '',
    school: row.school || '',
    school_short: row.school || '',
    school_oifc: '',
    grade: graduateYearToGrade(row.graduate_year),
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
 * 客户端语义：`watchee` = 我关注了对方，`watcher` = 对方关注了我；
 * 私聊发帖要求「对方关注了我」（watcher=true），见 useChatNavigation.js 的 inputDisabled。
 * 默认策略：每个人「关注自己」是隐式的（watchFlags 直接返回 true/true），不落库、不改数据；
 * 用户之间默认零关注，需要时再由用户或管理员显式加边。
 */
export function ensureWatches() {
  // 默认关注是隐式规则，启动时不写 watches 表。
}

/** 兼容旧调用点：新用户默认只关注自己（隐式），不写库。 */
export function ensureWatchForUser() {}

/** 管理员在后台显式点「补齐全员互关」时才使用：两两互相关注。 */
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
  if (!viewerId || !targetId) return { watchee: false, watcher: false }
  // 默认关注自己：查看自己恒为 true/true，属于隐式规则，不查库也不写库。
  if (viewerId === targetId) return { watchee: true, watcher: true }
  const watched = !!db.prepare('SELECT 1 FROM watches WHERE watcher_id = ? AND watchee_id = ?').get(viewerId, targetId)
  const watching = !!db.prepare('SELECT 1 FROM watches WHERE watcher_id = ? AND watchee_id = ?').get(targetId, viewerId)
  return { watchee: watched, watcher: watching }
}
