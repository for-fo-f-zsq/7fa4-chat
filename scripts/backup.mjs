#!/usr/bin/env node
// Online SQLite backup & restore CLI for 7fa4-chat-server
// Usage:
//   node scripts/backup.mjs backup [destDir]
//   node scripts/backup.mjs restore <backupDir> [--force]
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from '../src/config.js'

function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

function sqlStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function dirStats(dirPath) {
  let files = 0
  let bytes = 0
  if (!fs.existsSync(dirPath)) return { files, bytes }
  const stack = [dirPath]
  while (stack.length > 0) {
    const cur = stack.pop()
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        files += 1
        bytes += fs.statSync(full).size
      }
    }
  }
  return { files, bytes }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function resolvePaths(cfg) {
  const dataDir = path.resolve(cfg.dataDir || './data')
  const dbPath = path.resolve(cfg.dbPath || path.join(dataDir, 'chat.db'))
  const uploadsDir = path.resolve(cfg.uploadDir || cfg.uploadsDir || path.join(dataDir, 'uploads'))
  const packagesDir = path.resolve(cfg.toolsDir || cfg.packagesDir || path.join(dataDir, 'packages'))
  const rootDir = path.resolve(cfg.root || process.cwd())
  return { rootDir, dataDir, dbPath, uploadsDir, packagesDir }
}

function printUsage() {
  console.log(`Usage:
  node scripts/backup.mjs backup [destDir]
  node scripts/backup.mjs restore <backupDir> [--force]

Examples:
  node scripts/backup.mjs backup
  node scripts/backup.mjs backup ./backups/pre-upgrade
  node scripts/backup.mjs restore ./backups/pre-upgrade --force`)
}

function runBackup(destArg) {
  const cfg = loadConfig()
  const { rootDir, dbPath, uploadsDir, packagesDir } = resolvePaths(cfg)

  if (!fs.existsSync(dbPath)) {
    console.error(`Error: database file not found at ${dbPath}`)
    process.exit(1)
  }

  const destDir = destArg
    ? path.resolve(destArg)
    : path.join(rootDir, 'backups', `backup-${formatTimestamp()}`)

  if (fs.existsSync(destDir) && fs.readdirSync(destDir).length > 0) {
    console.error(`Error: destination directory already exists and is not empty: ${destDir}`)
    process.exit(1)
  }
  fs.mkdirSync(destDir, { recursive: true })

  const outDbPath = path.join(destDir, 'chat.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 10000;')
    db.exec(`VACUUM INTO ${sqlStringLiteral(outDbPath)};`)
  } finally {
    db.close()
  }

  const outUploadsDir = path.join(destDir, 'uploads')
  const hasUploads = fs.existsSync(uploadsDir)
  if (hasUploads) {
    fs.cpSync(uploadsDir, outUploadsDir, { recursive: true, preserveTimestamps: true })
  }

  const outPackagesDir = path.join(destDir, 'packages')
  const hasPackages = fs.existsSync(packagesDir)
  if (hasPackages) {
    fs.cpSync(packagesDir, outPackagesDir, { recursive: true, preserveTimestamps: true })
  }

  const dbSize = fs.statSync(outDbPath).size
  const uploadsStats = hasUploads ? dirStats(outUploadsDir) : { files: 0, bytes: 0 }
  const packagesStats = hasPackages ? dirStats(outPackagesDir) : { files: 0, bytes: 0 }

  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    dbFile: 'chat.db',
    dbBytes: dbSize,
    uploadsIncluded: hasUploads,
    uploads: uploadsStats,
    packagesIncluded: hasPackages,
    packages: packagesStats,
  }
  fs.writeFileSync(path.join(destDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  const totalBytes = dbSize + uploadsStats.bytes + packagesStats.bytes
  console.log(`Backup complete: ${destDir}`)
  console.log(`  database: chat.db (${formatBytes(dbSize)})`)
  console.log(`  uploads:  ${hasUploads ? `${uploadsStats.files} file(s), ${formatBytes(uploadsStats.bytes)}` : 'skipped (not present)'}`)
  console.log(`  packages: ${hasPackages ? `${packagesStats.files} file(s), ${formatBytes(packagesStats.bytes)}` : 'skipped (not present)'}`)
  console.log(`  total:    ${formatBytes(totalBytes)}`)
}

function replaceDirectory(srcDir, targetDir) {
  const parent = path.dirname(targetDir)
  fs.mkdirSync(parent, { recursive: true })
  const suffix = crypto.randomBytes(6).toString('hex')
  const stagingDir = path.join(parent, `.${path.basename(targetDir)}.restore-${suffix}`)
  const oldDir = path.join(parent, `.${path.basename(targetDir)}.old-${suffix}`)

  fs.cpSync(srcDir, stagingDir, { recursive: true, preserveTimestamps: true })
  let movedOld = false
  try {
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, oldDir)
      movedOld = true
    }
    fs.renameSync(stagingDir, targetDir)
    if (movedOld) {
      fs.rmSync(oldDir, { recursive: true, force: true })
    }
  } catch (err) {
    if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true })
    if (movedOld && !fs.existsSync(targetDir) && fs.existsSync(oldDir)) {
      fs.renameSync(oldDir, targetDir)
    }
    throw err
  }
}

function runRestore(backupArg, flags) {
  if (!backupArg) {
    console.error('Error: missing <backupDir> argument')
    printUsage()
    process.exit(1)
  }

  const force = flags.has('--force')
  const backupDir = path.resolve(backupArg)
  const srcDbPath = path.join(backupDir, 'chat.db')

  if (!fs.existsSync(backupDir) || !fs.existsSync(srcDbPath)) {
    console.error(`Error: invalid backup directory (missing chat.db): ${backupDir}`)
    process.exit(1)
  }

  // Verify SQLite integrity before modifying target data
  const checkDb = new DatabaseSync(srcDbPath, { readOnly: true })
  try {
    const row = checkDb.prepare('PRAGMA integrity_check;').get()
    const result = row ? Object.values(row)[0] : ''
    if (result !== 'ok') {
      console.error(`Error: backup database failed integrity_check: ${result}`)
      process.exit(1)
    }
  } finally {
    checkDb.close()
  }

  const cfg = loadConfig()
  const { dbPath, uploadsDir, packagesDir } = resolvePaths(cfg)

  if (fs.existsSync(dbPath) && !force) {
    console.error(`Error: target database already exists at ${dbPath}`)
    console.error('Stop the server first, then re-run with --force to overwrite.')
    process.exit(1)
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const suffix = crypto.randomBytes(6).toString('hex')
  const tmpDbPath = `${dbPath}.restore-${suffix}`
  fs.copyFileSync(srcDbPath, tmpDbPath)
  try {
    // Remove stale WAL/SHM sidecar files before swapping database
    for (const ext of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${ext}`
      if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true })
    }
    fs.renameSync(tmpDbPath, dbPath)
  } catch (err) {
    if (fs.existsSync(tmpDbPath)) fs.rmSync(tmpDbPath, { force: true })
    throw err
  }

  const srcUploadsDir = path.join(backupDir, 'uploads')
  if (fs.existsSync(srcUploadsDir)) {
    replaceDirectory(srcUploadsDir, uploadsDir)
  }

  const srcPackagesDir = path.join(backupDir, 'packages')
  if (fs.existsSync(srcPackagesDir)) {
    replaceDirectory(srcPackagesDir, packagesDir)
  }

  console.log(`Restore complete from ${backupDir}`)
  console.log(`  database: ${dbPath}`)
  console.log(`  uploads:  ${fs.existsSync(srcUploadsDir) ? uploadsDir : 'not included in backup (unchanged)'}`)
  console.log(`  packages: ${fs.existsSync(srcPackagesDir) ? packagesDir : 'not included in backup (unchanged)'}`)
  console.log('Restart the server process to serve the restored data.')
}

const [, , cmd, ...rest] = process.argv
const flags = new Set(rest.filter((arg) => arg.startsWith('--')))
const positional = rest.filter((arg) => !arg.startsWith('--'))

if (cmd === 'backup') {
  runBackup(positional[0])
} else if (cmd === 'restore') {
  runRestore(positional[0], flags)
} else {
  printUsage()
  process.exit(cmd ? 1 : 0)
}
