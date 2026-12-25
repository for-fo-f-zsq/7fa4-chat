// SQLite schema migrations driven by PRAGMA user_version (zero dependencies)

function addColumnIfMissing(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all()
  if (cols.some((c) => c.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`)
}

export const MIGRATIONS = [
  {
    version: 1,
    name: 'baseline_schema',
    up(db) {
      db.exec(`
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

      // Seamlessly upgrade pre-migration databases that had user_version = 0.
      addColumnIfMissing(db, 'users', 'graduate_year', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'users', 'information', "TEXT NOT NULL DEFAULT ''")
    },
  },
  {
    version: 2,
    name: 'indexes_and_invite_codes',
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_watches_watchee
          ON watches(watchee_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_expires
          ON sessions(expires_at);
        CREATE INDEX IF NOT EXISTS idx_files_uploader
          ON files(uploader_id);
        CREATE INDEX IF NOT EXISTS idx_admin_logs_created
          ON admin_logs(created_at);

        CREATE TABLE IF NOT EXISTS invite_codes (
          code TEXT PRIMARY KEY,
          max_uses INTEGER NOT NULL DEFAULT 1,
          uses INTEGER NOT NULL DEFAULT 0,
          created_by INTEGER,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          note TEXT NOT NULL DEFAULT ''
        );
      `)
    },
  },
]

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

export function runMigrations(db) {
  const row = db.prepare('PRAGMA user_version').get()
  const currentVersion = Number(row?.user_version || 0)

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure when transaction is already closed.
      }
      throw new Error(`Migration v${migration.version} (${migration.name}) failed: ${err.message}`, { cause: err })
    }
  }

  return SCHEMA_VERSION
}
