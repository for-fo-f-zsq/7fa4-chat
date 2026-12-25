// Server configuration loader (zero dependencies)
// Precedence: built-in defaults < optional JSON config file < environment variables < explicit overrides
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VALID_REGISTRATION_MODES = new Set(['closed', 'invite', 'open'])

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key)
}

function parseIntAllowZero(value, fallback) {
  if (value === undefined || value === null || typeof value === 'boolean') return fallback
  const raw = String(value).trim()
  if (raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function envInt(name, fallback, env = process.env) {
  if (!hasOwn(env, name)) return fallback
  return parseIntAllowZero(env[name], fallback)
}

function parseBool(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  const raw = String(value).trim().toLowerCase()
  if (raw === '') return fallback
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  return fallback
}

function parseCookieSecure(value, fallback = 'auto') {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  const raw = String(value).trim().toLowerCase()
  if (raw === '' || raw === 'auto') return 'auto'
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false
  return fallback
}

function parseList(value, fallback = []) {
  if (Array.isArray(value)) {
    return value.map((s) => String(s || '').trim()).filter(Boolean)
  }
  if (value === undefined || value === null) return [...fallback]
  const raw = String(value).trim()
  if (raw === '') return []
  return raw.split(',').map((s) => s.trim()).filter(Boolean)
}

function normalizeOrigins(list) {
  return parseList(list).map((origin) => origin.replace(/\/+$/, ''))
}

function resolvePath(base, value, fallback) {
  if (typeof value === 'string' && value.trim() !== '') {
    return path.resolve(base, value.trim())
  }
  return fallback
}

function loadConfigFile(explicitPath) {
  if (explicitPath) {
    const abs = path.resolve(explicitPath)
    const raw = fs.readFileSync(abs, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Config file must contain a JSON object: ${abs}`)
    }
    return parsed
  }
  const defaultPath = path.join(ROOT, 'config.json')
  if (!fs.existsSync(defaultPath)) return {}
  const raw = fs.readFileSync(defaultPath, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Config file must contain a JSON object: ${defaultPath}`)
  }
  return parsed
}

function normalizeRegistrationMode(value, fallback = 'closed') {
  const mode = String(value ?? '').trim().toLowerCase()
  return VALID_REGISTRATION_MODES.has(mode) ? mode : fallback
}

function pick(overrides, env, envKeys, fileCfg, fileKeys, fallback) {
  for (const k of fileKeys) {
    if (hasOwn(overrides, k) && overrides[k] !== undefined) return { value: overrides[k], source: 'override' }
  }
  for (const k of envKeys) {
    if (hasOwn(env, k) && env[k] !== undefined) return { value: env[k], source: 'env' }
  }
  for (const k of fileKeys) {
    if (hasOwn(fileCfg, k) && fileCfg[k] !== undefined) return { value: fileCfg[k], source: 'file' }
  }
  return { value: fallback, source: 'default' }
}

export function loadConfig(overrides = {}) {
  const env = process.env
  const explicitConfigPath = overrides.configPath || env.CONFIG_PATH || ''
  const fileCfg = loadConfigFile(explicitConfigPath)

  const host = String(pick(overrides, env, ['HOST'], fileCfg, ['host'], '127.0.0.1').value || '127.0.0.1').trim()
  const rawPort = pick(overrides, env, ['PORT'], fileCfg, ['port'], 8090).value
  const port = parseIntAllowZero(rawPort, 8090)

  const serverId = String(pick(overrides, env, ['SERVER_ID'], fileCfg, ['serverId'], 'self-hosted').value ?? 'self-hosted').trim() || 'self-hosted'
  const serverName = String(pick(overrides, env, ['SERVER_NAME'], fileCfg, ['serverName'], '7FA4 Chat Server').value ?? '7FA4 Chat Server').trim() || '7FA4 Chat Server'
  const serverDescription = String(pick(overrides, env, ['SERVER_DESCRIPTION'], fileCfg, ['serverDescription'], '').value ?? '').trim()
  const publicOrigin = String(pick(overrides, env, ['PUBLIC_ORIGIN'], fileCfg, ['publicOrigin'], '').value ?? '').trim().replace(/\/+$/, '')

  const dataDirVal = pick(overrides, env, ['DATA_DIR'], fileCfg, ['dataDir'], path.join(ROOT, 'data')).value
  const dataDir = resolvePath(ROOT, String(dataDirVal || ''), path.join(ROOT, 'data'))

  const dbPathVal = pick(overrides, env, ['DB_PATH'], fileCfg, ['dbPath'], '').value
  const dbPath = resolvePath(dataDir, String(dbPathVal || ''), path.join(dataDir, 'chat.db'))

  const uploadDirVal = pick(overrides, env, ['UPLOAD_DIR', 'UPLOADS_DIR'], fileCfg, ['uploadDir', 'uploadsDir'], '').value
  const uploadDir = resolvePath(dataDir, String(uploadDirVal || ''), path.join(dataDir, 'uploads'))

  const toolsDirVal = pick(overrides, env, ['TOOLS_DIR', 'PACKAGES_DIR'], fileCfg, ['toolsDir', 'packagesDir'], '').value
  const toolsDir = resolvePath(dataDir, String(toolsDirVal || ''), path.join(dataDir, 'packages'))

  const webDirVal = pick(overrides, env, ['WEB_DIR'], fileCfg, ['webDir'], path.join(ROOT, 'web')).value
  const webDir = resolvePath(ROOT, String(webDirVal || ''), path.join(ROOT, 'web'))

  // Empty string explicitly disables root redirect.
  const rootRedirectPicked = pick(overrides, env, ['ROOT_REDIRECT'], fileCfg, ['rootRedirect'], '/web/')
  const rootRedirect = rootRedirectPicked.value === null || rootRedirectPicked.value === undefined
    ? ''
    : String(rootRedirectPicked.value).trim()

  const registrationMode = normalizeRegistrationMode(
    pick(overrides, env, ['REGISTRATION_MODE'], fileCfg, ['registrationMode'], 'closed').value,
    'closed',
  )
  const defaultGroupTitle = String(
    pick(overrides, env, ['DEFAULT_GROUP_TITLE'], fileCfg, ['defaultGroupTitle'], 'General').value ?? 'General',
  ).trim() || 'General'

  const adminBootstrapUser = String(
    pick(overrides, env, ['ADMIN_BOOTSTRAP_USER'], fileCfg, ['adminBootstrapUser'], '').value ?? '',
  ).trim()
  const adminBootstrapPass = String(
    pick(overrides, env, ['ADMIN_BOOTSTRAP_PASS'], fileCfg, ['adminBootstrapPass'], '').value ?? '',
  )

  const defaultSessionTtlMs = 30 * 24 * 60 * 60 * 1000
  let sessionTtlMs = defaultSessionTtlMs
  if (hasOwn(overrides, 'sessionTtlMs') && overrides.sessionTtlMs !== undefined) {
    sessionTtlMs = parseIntAllowZero(overrides.sessionTtlMs, defaultSessionTtlMs)
  } else if (hasOwn(overrides, 'sessionTtlSec') && overrides.sessionTtlSec !== undefined) {
    sessionTtlMs = parseIntAllowZero(overrides.sessionTtlSec, 30 * 24 * 3600) * 1000
  } else if (hasOwn(env, 'SESSION_TTL_DAYS')) {
    sessionTtlMs = envInt('SESSION_TTL_DAYS', 30, env) * 24 * 60 * 60 * 1000
  } else if (hasOwn(env, 'SESSION_TTL_SEC')) {
    sessionTtlMs = envInt('SESSION_TTL_SEC', 30 * 24 * 3600, env) * 1000
  } else if (hasOwn(fileCfg, 'sessionTtlMs')) {
    sessionTtlMs = parseIntAllowZero(fileCfg.sessionTtlMs, defaultSessionTtlMs)
  } else if (hasOwn(fileCfg, 'sessionTtlDays')) {
    sessionTtlMs = parseIntAllowZero(fileCfg.sessionTtlDays, 30) * 24 * 60 * 60 * 1000
  }

  const cookieName = String(pick(overrides, env, ['COOKIE_NAME'], fileCfg, ['cookieName'], 'login').value || 'login').trim() || 'login'
  const cookieSecurePicked = pick(
    overrides,
    env,
    ['COOKIE_SECURE', 'SECURE_COOKIE'],
    fileCfg,
    ['cookieSecure', 'secureCookie'],
    'auto',
  )
  const cookieSecure = parseCookieSecure(cookieSecurePicked.value, 'auto')

  const lengthLimit = parseIntAllowZero(
    pick(overrides, env, ['LENGTH_LIMIT'], fileCfg, ['lengthLimit'], 102400).value,
    102400,
  )
  const fileLimit = parseIntAllowZero(
    pick(overrides, env, ['FILE_LIMIT'], fileCfg, ['fileLimit'], 10 * 1024 * 1024).value,
    10 * 1024 * 1024,
  )
  const toolMaxZipBytes = parseIntAllowZero(
    pick(overrides, env, ['TOOL_MAX_ZIP_BYTES'], fileCfg, ['toolMaxZipBytes'], 64 * 1024 * 1024).value,
    64 * 1024 * 1024,
  )

  const tokenMax = parseIntAllowZero(
    pick(overrides, env, ['TOKEN_MAX', 'TOKEN_COUNT'], fileCfg, ['tokenMax', 'tokenCount'], 100).value,
    100,
  )
  let tokenWindowMs = 60000
  if (hasOwn(overrides, 'tokenWindowMs') && overrides.tokenWindowMs !== undefined) {
    tokenWindowMs = parseIntAllowZero(overrides.tokenWindowMs, 60000)
  } else if (hasOwn(env, 'TOKEN_WINDOW_SEC')) {
    tokenWindowMs = envInt('TOKEN_WINDOW_SEC', 60, env) * 1000
  } else if (hasOwn(fileCfg, 'tokenWindowMs')) {
    tokenWindowMs = parseIntAllowZero(fileCfg.tokenWindowMs, 60000)
  } else if (hasOwn(fileCfg, 'tokenWindowSec')) {
    tokenWindowMs = parseIntAllowZero(fileCfg.tokenWindowSec, 60) * 1000
  }

  const timeLimit = parseIntAllowZero(
    pick(overrides, env, ['TIME_LIMIT'], fileCfg, ['timeLimit'], 2400).value,
    2400,
  )

  const enforceDmWatches = parseBool(
    pick(overrides, env, ['ENFORCE_DM_WATCHES'], fileCfg, ['enforceDmWatches'], false).value,
    false,
  )
  const anonToolCatalog = parseBool(
    pick(overrides, env, ['ANON_TOOL_CATALOG'], fileCfg, ['anonToolCatalog'], true).value,
    true,
  )
  const legacyMd5Compat = parseBool(
    pick(overrides, env, ['LEGACY_MD5_COMPAT'], fileCfg, ['legacyMd5Compat'], true).value,
    true,
  )
  const corsAllowedOrigins = normalizeOrigins(
    pick(overrides, env, ['CORS_ALLOWED_ORIGINS'], fileCfg, ['corsAllowedOrigins'], []).value,
  )
  const trustProxy = parseBool(
    pick(overrides, env, ['TRUST_PROXY'], fileCfg, ['trustProxy'], false).value,
    false,
  )

  const enableTools = parseBool(
    pick(overrides, env, ['ENABLE_TOOLS'], fileCfg, ['enableTools'], true).value,
    true,
  )
  const enableAdmin = parseBool(
    pick(overrides, env, ['ENABLE_ADMIN'], fileCfg, ['enableAdmin'], true).value,
    true,
  )
  const enableWeb = parseBool(
    pick(overrides, env, ['ENABLE_WEB'], fileCfg, ['enableWeb'], true).value,
    true,
  )

  const capsPicked = pick(overrides, env, ['CAPS'], fileCfg, ['caps'], undefined)
  let caps
  if (capsPicked.source !== 'default' && capsPicked.value !== undefined && String(capsPicked.value).trim() !== '') {
    caps = [...new Set(parseList(capsPicked.value))]
  } else {
    caps = ['files', 'users']
    if (registrationMode === 'open' || registrationMode === 'invite') {
      caps.push('registration')
    }
    if (enableTools) {
      caps.push('tools')
    }
  }

  const loginRateLimit = parseIntAllowZero(
    pick(overrides, env, ['LOGIN_RATE_MAX'], fileCfg, ['loginRateLimit', 'loginRateMax'], 10).value,
    10,
  )
  let loginRateWindowMs = 600000
  if (hasOwn(overrides, 'loginRateWindowMs') && overrides.loginRateWindowMs !== undefined) {
    loginRateWindowMs = parseIntAllowZero(overrides.loginRateWindowMs, 600000)
  } else if (hasOwn(env, 'LOGIN_RATE_WINDOW_SEC')) {
    loginRateWindowMs = envInt('LOGIN_RATE_WINDOW_SEC', 600, env) * 1000
  } else if (hasOwn(fileCfg, 'loginRateWindowMs')) {
    loginRateWindowMs = parseIntAllowZero(fileCfg.loginRateWindowMs, 600000)
  } else if (hasOwn(fileCfg, 'loginRateWindowSec')) {
    loginRateWindowMs = parseIntAllowZero(fileCfg.loginRateWindowSec, 600) * 1000
  }

  return {
    root: ROOT,
    host,
    port,
    serverId,
    serverName,
    serverDescription,
    publicOrigin,
    dataDir,
    dbPath,
    uploadDir,
    uploadsDir: uploadDir,
    toolsDir,
    packagesDir: toolsDir,
    webDir,
    rootRedirect,
    registrationMode,
    defaultGroupTitle,
    adminBootstrapUser,
    adminBootstrapPass,
    sessionTtlMs,
    sessionTtlSec: Math.floor(sessionTtlMs / 1000),
    cookieName,
    cookieSecure,
    secureCookie: cookieSecure === true,
    lengthLimit,
    fileLimit,
    toolMaxZipBytes,
    tokenMax,
    tokenCount: tokenMax,
    tokenWindowMs,
    timeLimit,
    enforceDmWatches,
    anonToolCatalog,
    legacyMd5Compat,
    corsAllowedOrigins,
    trustProxy,
    caps,
    enableTools,
    enableAdmin,
    enableWeb,
    loginRateLimit,
    loginRateWindowMs,
  }
}

export { envInt }
