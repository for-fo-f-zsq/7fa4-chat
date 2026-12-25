// SQLite database layer using Node built-in node:sqlite DatabaseSync (zero dependencies)
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations, SCHEMA_VERSION } from './db/migrations.js'

const VALID_CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'])

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex')
}

export function gcExpiredSessions(db, nowSec = Math.floor(Date.now() / 1000)) {
  const res = db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowSec)
  return Number(res?.changes || 0)
}

export function deleteSession(db, token) {
  if (!token || typeof token !== 'string') return 0
  const res = db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token))
  return Number(res?.changes || 0)
}

export function deleteSessionByHash(db, tokenHash) {
  if (!tokenHash || typeof tokenHash !== 'string') return 0
  const res = db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
  return Number(res?.changes || 0)
}

export function checkpoint(db, mode = 'TRUNCATE') {
  const normalized = String(mode || 'TRUNCATE').toUpperCase()
  const safeMode = VALID_CHECKPOINT_MODES.has(normalized) ? normalized : 'TRUNCATE'
  return db.prepare(`PRAGMA wal_checkpoint(${safeMode})`).get()
}

export function close(db) {
  if (!db || typeof db.close !== 'function') return
  try {
    db.close()
  } catch {
    // Idempotent close.
  }
}

export function generateInviteCode() {
  return crypto.randomBytes(9).toString('base64url')
}

export function createInviteCode(db, options = {}) {
  const code = String(options.code || '').trim() || generateInviteCode()
  const maxUses = options.maxUses === undefined ? 1 : Math.max(0, Math.floor(Number(options.maxUses) || 0))
  const createdBy = options.createdBy === undefined || options.createdBy === null ? null : Number(options.createdBy)
  const expiresAt = options.expiresAt === undefined || options.expiresAt === null || Number(options.expiresAt) <= 0
    ? null
    : Math.floor(Number(options.expiresAt))
  const createdAt = options.createdAt === undefined ? Math.floor(Date.now() / 1000) : Math.floor(Number(options.createdAt))
  const note = String(options.note || '').slice(0, 200)

  db.prepare(`
    INSERT INTO invite_codes (code, max_uses, uses, created_by, expires_at, created_at, note)
    VALUES (?, ?, 0, ?, ?, ?, ?)
  `).run(code, maxUses, createdBy, expiresAt, createdAt, note)

  return db.prepare('SELECT * FROM invite_codes WHERE code = ?').get(code)
}

export function consumeInviteCode(db, code, nowSec = Math.floor(Date.now() / 1000)) {
  const trimmed = String(code || '').trim()
  if (!trimmed) return null
  const res = db.prepare(`
    UPDATE invite_codes
    SET uses = uses + 1
    WHERE code = ?
      AND (max_uses IS NULL OR max_uses <= 0 OR uses < max_uses)
      AND (expires_at IS NULL OR expires_at <= 0 OR expires_at > ?)
  `).run(trimmed, nowSec)
  if (Number(res?.changes || 0) !== 1) return null
  return db.prepare('SELECT * FROM invite_codes WHERE code = ?').get(trimmed) || null
}

export function listInviteCodes(db) {
  return db.prepare('SELECT * FROM invite_codes ORDER BY created_at DESC, code ASC').all()
}

export function deleteInviteCode(db, code) {
  const trimmed = String(code || '').trim()
  if (!trimmed) return false
  const res = db.prepare('DELETE FROM invite_codes WHERE code = ?').run(trimmed)
  return Number(res?.changes || 0) > 0
}

export function openDb(cfg) {
  const uploadDir = cfg.uploadDir || cfg.uploadsDir
  const toolsDir = cfg.toolsDir || cfg.packagesDir
  fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true })
  if (uploadDir) fs.mkdirSync(uploadDir, { recursive: true })
  if (toolsDir) fs.mkdirSync(toolsDir, { recursive: true })

  const db = new DatabaseSync(cfg.dbPath)
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;
  `)

  runMigrations(db)

  Object.defineProperty(db, '__defaultGroupTitle', {
    value: cfg.defaultGroupTitle || 'General',
    writable: true,
    enumerable: false,
    configurable: true,
  })

  // Attach convenience instance methods matching the shared contract.
  db.gcExpiredSessions = (nowSec) => gcExpiredSessions(db, nowSec)
  db.deleteSession = (token) => deleteSession(db, token)
  db.deleteSessionByHash = (tokenHash) => deleteSessionByHash(db, tokenHash)
  db.checkpoint = (mode) => checkpoint(db, mode)
  db.createInviteCode = (options) => createInviteCode(db, options)
  db.consumeInviteCode = (code, nowSec) => consumeInviteCode(db, code, nowSec)
  db.listInviteCodes = () => listInviteCodes(db)
  db.deleteInviteCode = (code) => deleteInviteCode(db, code)

  return db
}

export const openDatabase = openDb
export { runMigrations, SCHEMA_VERSION }

// Convert graduation year to academic grade label (school year rolls over in August/September).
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

export function ensureDefaultGroup(db, title) {
  const existing = db.prepare('SELECT id FROM groups ORDER BY id ASC LIMIT 1').get()
  if (existing) return existing.id
  const groupTitle = String(title || db.__defaultGroupTitle || 'General').trim() || 'General'
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare('INSERT INTO groups (title, mute, created_at) VALUES (?, 0, ?)').run(groupTitle, now)
  const gid = Number(info.lastInsertRowid)
  const users = db.prepare('SELECT id, is_admin FROM users ORDER BY id ASC').all()
  const addMember = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
  for (const u of users) {
    addMember.run(gid, u.id, u.is_admin ? 2 : 0)
  }
  return gid
}

// Self-watch is implicit (watchFlags returns true/true); inter-user watches are explicit opt-in rows.
export function ensureWatches() {}

export function ensureWatchForUser() {}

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

export function watchFlags(db, viewerId, targetId) {
  if (!viewerId || !targetId) return { watchee: false, watcher: false }
  if (viewerId === targetId) return { watchee: true, watcher: true }
  const watched = !!db.prepare('SELECT 1 FROM watches WHERE watcher_id = ? AND watchee_id = ?').get(viewerId, targetId)
  const watching = !!db.prepare('SELECT 1 FROM watches WHERE watcher_id = ? AND watchee_id = ?').get(targetId, viewerId)
  return { watchee: watched, watcher: watching }
}
