#!/usr/bin/env node
// User & invite management CLI for 7fa4-chat-server
//
// Commands:
//   create <username> [--nickname <name>] [--real-name <name>] [--email <email>] [--admin] [--password-stdin | --password <pw>]
//   passwd <username> [--password-stdin | --password <pw>]
//   promote <username>
//   demote <username>
//   ban <username> [--days <n> | --hours <n> | --minutes <n> | --until <unixSec> | --forever]
//   unban <username>
//   delete <username>
//   list
//   invite-create [--code <code>] [--max-uses <n>] [--days <n>] [--note <text>]
//   invite-list
//   invite-delete <code>
//
// Password input precedence:
//   1. --password-stdin
//   2. USER_PASS environment variable
//   3. --password <pw> (prints warning; avoid on shared hosts)
//   4. Interactive hidden TTY prompt (with confirmation)

import fs from 'node:fs'
import process from 'node:process'
import { loadConfig } from '../src/config.js'
import {
  openDb,
  close,
  ensureDefaultGroup,
  createInviteCode,
  listInviteCodes,
  deleteInviteCode,
} from '../src/db.js'
import {
  clientHashPassword,
  hashPasswordAsync,
  validateNewPassword,
} from '../src/auth.js'
import { safeJoin } from '../src/http-utils.js'

const FOREVER_BAN_TIMESTAMP = 4102444800 // 2100-01-01T00:00:00Z

const VALUE_FLAGS = new Set([
  '--nickname',
  '--real-name',
  '--email',
  '--password',
  '--days',
  '--hours',
  '--minutes',
  '--until',
  '--code',
  '--max-uses',
  '--note',
])

function parseCliArgs(argv) {
  const positionals = []
  const options = Object.create(null)
  const flags = new Set()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=')
      if (eqIdx > 0) {
        const key = arg.slice(0, eqIdx)
        options[key] = arg.slice(eqIdx + 1)
      } else if (VALUE_FLAGS.has(arg)) {
        if (i + 1 >= argv.length) {
          throw new Error(`Option ${arg} requires a value`)
        }
        options[arg] = argv[++i]
      } else {
        flags.add(arg)
      }
    } else {
      positionals.push(arg)
    }
  }
  return { positionals, options, flags }
}

function readStdinAll() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    const stdout = process.stdout
    if (!stdin.isTTY) {
      return reject(new Error('Interactive prompt requires a TTY. Use --password-stdin or USER_PASS.'))
    }

    let value = ''
    const prevRaw = stdin.isRaw
    stdout.write(label)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')

    function cleanup() {
      stdin.removeListener('data', onData)
      try {
        stdin.setRawMode(Boolean(prevRaw))
      } catch {
        // ignore
      }
      stdin.pause()
    }

    function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdout.write('\n')
          cleanup()
          return resolve(value)
        }
        if (ch === '\u0003') {
          stdout.write('\n')
          cleanup()
          return reject(new Error('Aborted'))
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) value = value.slice(0, -1)
          continue
        }
        if (ch >= ' ') {
          value += ch
        }
      }
    }

    stdin.on('data', onData)
  })
}

async function resolvePassword(options, flags, { confirm = true } = {}) {
  let password
  if (flags.has('--password-stdin')) {
    const raw = await readStdinAll()
    password = raw.replace(/\r?\n$/, '')
  } else if (typeof process.env.USER_PASS === 'string' && process.env.USER_PASS.length > 0) {
    password = process.env.USER_PASS
  } else if (Object.prototype.hasOwnProperty.call(options, '--password')) {
    console.error('Warning: --password exposes secrets in process listings/shell history. Prefer interactive prompt, --password-stdin, or USER_PASS.')
    password = String(options['--password'])
  } else {
    password = await promptHidden('Password: ')
    if (confirm) {
      const again = await promptHidden('Confirm password: ')
      if (password !== again) {
        throw new Error('Passwords do not match')
      }
    }
  }

  const check = validateNewPassword(password)
  if (!check.ok) {
    throw new Error(check.error)
  }
  return password
}

async function hashUserPassword(cfg, rawPassword) {
  const input = cfg.legacyMd5Compat ? clientHashPassword(rawPassword) : rawPassword
  return hashPasswordAsync(input)
}

function getUserByName(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username)
}

function formatIsoOrDash(unixSec) {
  const n = Number(unixSec || 0)
  if (!Number.isFinite(n) || n <= 0) return '-'
  if (n >= FOREVER_BAN_TIMESTAMP) return 'forever'
  return new Date(n * 1000).toISOString().replace('T', ' ').slice(0, 19) + 'Z'
}

function printUsage() {
  console.log(`Usage:
  node scripts/manage-users.mjs create <username> [--nickname <name>] [--real-name <name>] [--email <email>] [--admin] [--password-stdin | --password <pw>]
  node scripts/manage-users.mjs passwd <username> [--password-stdin | --password <pw>]
  node scripts/manage-users.mjs promote <username>
  node scripts/manage-users.mjs demote <username>
  node scripts/manage-users.mjs ban <username> [--days <n> | --hours <n> | --minutes <n> | --until <unixSec> | --forever]
  node scripts/manage-users.mjs unban <username>
  node scripts/manage-users.mjs delete <username>
  node scripts/manage-users.mjs list
  node scripts/manage-users.mjs invite-create [--code <code>] [--max-uses <n>] [--days <n>] [--note <text>]
  node scripts/manage-users.mjs invite-list
  node scripts/manage-users.mjs invite-delete <code>

Password sources (in priority order):
  --password-stdin, USER_PASS env var, --password (deprecated warning), interactive hidden prompt.`)
}

function parsePositiveNumber(raw, label) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${label} must be a positive number`)
  }
  return n
}

async function main() {
  const [, , cmd, ...rest] = process.argv
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage()
    process.exit(0)
  }

  const { positionals, options, flags } = parseCliArgs(rest)
  const cfg = loadConfig()
  const db = openDb(cfg)

  try {
    const defaultGid = ensureDefaultGroup(db, cfg.defaultGroupTitle)

    switch (cmd) {
      case 'create': {
        const username = String(positionals[0] || '').trim()
        if (!username) {
          throw new Error('Missing <username>. Usage: manage-users.mjs create <username> [options]')
        }
        if (getUserByName(db, username)) {
          throw new Error(`User already exists: ${username}`)
        }
        const password = await resolvePassword(options, flags, { confirm: true })
        const hashed = await hashUserPassword(cfg, password)
        const nickname = String(options['--nickname'] || username).trim() || username
        const realName = String(options['--real-name'] || nickname).trim()
        const email = String(options['--email'] || '').trim()
        const isAdmin = flags.has('--admin') ? 1 : 0
        const now = Math.floor(Date.now() / 1000)

        const info = db.prepare(`
          INSERT INTO users (username, password_hash, nickname, real_name, email, is_admin, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(username, hashed, nickname, realName, email, isAdmin, now)
        const uid = Number(info.lastInsertRowid)
        db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, ?, 0)')
          .run(defaultGid, uid, isAdmin ? 2 : 0)

        console.log(`Created user "${username}" (id=${uid}, admin=${Boolean(isAdmin)})`)
        break
      }

      case 'passwd': {
        const username = String(positionals[0] || '').trim()
        if (!username) {
          throw new Error('Missing <username>. Usage: manage-users.mjs passwd <username> [options]')
        }
        const user = getUserByName(db, username)
        if (!user) throw new Error(`User not found: ${username}`)

        const password = await resolvePassword(options, flags, { confirm: true })
        const hashed = await hashUserPassword(cfg, password)
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashed, user.id)
        const revoked = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id)
        console.log(`Updated password for "${username}" (id=${user.id}), revoked ${Number(revoked?.changes || 0)} session(s)`)
        break
      }

      case 'promote': {
        const username = String(positionals[0] || '').trim()
        if (!username) throw new Error('Missing <username>')
        const user = getUserByName(db, username)
        if (!user) throw new Error(`User not found: ${username}`)

        db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(user.id)
        db.prepare('INSERT INTO group_members (group_id, user_id, type, mute) VALUES (?, ?, 2, 0) ON CONFLICT(group_id, user_id) DO UPDATE SET type = 2')
          .run(defaultGid, user.id)
        console.log(`Promoted "${username}" (id=${user.id}) to admin`)
        break
      }

      case 'demote': {
        const username = String(positionals[0] || '').trim()
        if (!username) throw new Error('Missing <username>')
        const user = getUserByName(db, username)
        if (!user) throw new Error(`User not found: ${username}`)

        db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(user.id)
        db.prepare('UPDATE group_members SET type = 0 WHERE group_id = ? AND user_id = ? AND type = 2')
          .run(defaultGid, user.id)
        console.log(`Demoted "${username}" (id=${user.id}) from admin`)
        break
      }

      case 'ban': {
        const username = String(positionals[0] || '').trim()
        if (!username) throw new Error('Missing <username>')
        const user = getUserByName(db, username)
        if (!user) throw new Error(`User not found: ${username}`)

        const now = Math.floor(Date.now() / 1000)
        let until = FOREVER_BAN_TIMESTAMP
        if (options['--until'] !== undefined) {
          until = Math.floor(parsePositiveNumber(options['--until'], '--until'))
        } else if (options['--days'] !== undefined) {
          until = now + Math.floor(parsePositiveNumber(options['--days'], '--days') * 86400)
        } else if (options['--hours'] !== undefined) {
          until = now + Math.floor(parsePositiveNumber(options['--hours'], '--hours') * 3600)
        } else if (options['--minutes'] !== undefined) {
          until = now + Math.floor(parsePositiveNumber(options['--minutes'], '--minutes') * 60)
        } else if (flags.has('--forever')) {
          until = FOREVER_BAN_TIMESTAMP
        }

        db.prepare('UPDATE users SET ban_chat_time = ? WHERE id = ?').run(until, user.id)
        const revoked = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id)
        console.log(`Banned "${username}" (id=${user.id}) until ${formatIsoOrDash(until)}, revoked ${Number(revoked?.changes || 0)} session(s)`)
        break
      }

      case 'unban': {
        const username = String(positionals[0] || '').trim()
        if (!username) throw new Error('Missing <username>')
        const user = getUserByName(db, username)
        if (!user) throw new Error(`User not found: ${username}`)

        db.prepare('UPDATE users SET ban_chat_time = 0 WHERE id = ?').run(user.id)
        console.log(`Unbanned "${username}" (id=${user.id})`)
        break
      }

      case 'delete': {
        const username = String(positionals[0] || '').trim()
        if (!username) throw new Error('Missing <username>')
        const user = getUserByName(db, username)
        if (!user) throw new Error(`User not found: ${username}`)

        const userFiles = db.prepare('SELECT storage_name FROM files WHERE uploader_id = ?').all(user.id)
        db.exec('BEGIN IMMEDIATE')
        try {
          db.prepare('DELETE FROM files WHERE uploader_id = ?').run(user.id)
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id)
          db.prepare('DELETE FROM users WHERE id = ?').run(user.id)
          db.exec('COMMIT')
        } catch (err) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw err
        }

        let removedFiles = 0
        const uploadDir = cfg.uploadDir || cfg.uploadsDir
        if (uploadDir) {
          for (const row of userFiles) {
            if (!row?.storage_name) continue
            try {
              const target = safeJoin(uploadDir, row.storage_name)
              if (fs.existsSync(target)) {
                fs.unlinkSync(target)
                removedFiles += 1
              }
            } catch {
              // Skip invalid or missing paths safely
            }
          }
        }
        console.log(`Deleted user "${username}" (id=${user.id}) and removed ${removedFiles} uploaded file(s)`)
        break
      }

      case 'list': {
        const now = Math.floor(Date.now() / 1000)
        const rows = db.prepare(`
          SELECT id, username, nickname, is_admin, ban_chat_time, created_at
          FROM users
          ORDER BY id ASC
        `).all()
        if (rows.length === 0) {
          console.log('(no users)')
          break
        }
        console.table(rows.map((r) => ({
          id: r.id,
          username: r.username,
          nickname: r.nickname,
          admin: Boolean(r.is_admin),
          banned_until: r.ban_chat_time > now ? formatIsoOrDash(r.ban_chat_time) : '-',
          created_at: formatIsoOrDash(r.created_at),
        })))
        break
      }

      case 'invite-create': {
        const maxUses = options['--max-uses'] !== undefined
          ? Math.floor(parsePositiveNumber(options['--max-uses'], '--max-uses'))
          : 1
        const expiresAt = options['--days'] !== undefined
          ? Math.floor(Date.now() / 1000) + Math.floor(parsePositiveNumber(options['--days'], '--days') * 86400)
          : null
        const row = createInviteCode(db, {
          code: options['--code'] || '',
          maxUses,
          expiresAt,
          note: options['--note'] || '',
        })
        console.log(`Created invite code: ${row.code} (max_uses=${row.max_uses}, expires=${formatIsoOrDash(row.expires_at)})`)
        break
      }

      case 'invite-list': {
        const rows = listInviteCodes(db)
        if (rows.length === 0) {
          console.log('(no invite codes)')
          break
        }
        console.table(rows.map((r) => ({
          code: r.code,
          uses: `${r.uses}/${r.max_uses || 'unlimited'}`,
          expires_at: formatIsoOrDash(r.expires_at),
          note: r.note || '',
          created_at: formatIsoOrDash(r.created_at),
        })))
        break
      }

      case 'invite-delete': {
        const code = String(positionals[0] || '').trim()
        if (!code) throw new Error('Missing <code>')
        const deleted = deleteInviteCode(db, code)
        if (!deleted) {
          throw new Error(`Invite code not found: ${code}`)
        }
        console.log(`Deleted invite code: ${code}`)
        break
      }

      default:
        console.error(`Unknown command: ${cmd}`)
        printUsage()
        process.exitCode = 1
    }
  } finally {
    close(db)
  }
}

main().catch((err) => {
  console.error(`Error: ${err?.message || err}`)
  process.exit(1)
})
