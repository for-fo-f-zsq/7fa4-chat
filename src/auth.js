// Password hashing, validation, and session token utilities (zero dependencies)
// - Clients may submit legacy md5(raw + 'syzoj2_xxx') when LEGACY_MD5_COMPAT is enabled.
// - Server stores a salted scrypt hash (scrypt$<saltHex>$<derivedHex>) in both sync and async APIs.
import crypto from 'node:crypto'

const SCRYPT_KEYLEN = 64
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 }
const LEGACY_MD5_RE = /^[a-f0-9]{32}$/i

export const MIN_PASSWORD_LENGTH = 6
export const MAX_PASSWORD_LENGTH = 128

export function md5Hex(input) {
  return crypto.createHash('md5').update(String(input)).digest('hex')
}

export function isLegacyMd5(input) {
  return typeof input === 'string' && LEGACY_MD5_RE.test(input)
}

export function clientHashPassword(rawPassword) {
  return md5Hex(String(rawPassword) + 'syzoj2_xxx')
}

export function hashForStorage(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex')
  return `scrypt$${salt}$${derived}`
}

export const hashPassword = hashForStorage

export function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, SCRYPT_KEYLEN, SCRYPT_PARAMS, (err, derived) => {
      if (err) return reject(err)
      resolve(`scrypt$${salt}$${derived.toString('hex')}`)
    })
  })
}

function parseScryptHash(stored) {
  if (!stored || typeof stored !== 'string') return null
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return null
  const [, salt, hex] = parts
  if (!salt || !hex || hex.length % 2 !== 0) return null
  try {
    const expected = Buffer.from(hex, 'hex')
    if (expected.length === 0) return null
    return { salt, expected }
  } catch {
    return null
  }
}

export function verifyPassword(password, stored) {
  const parsed = parseScryptHash(stored)
  if (!parsed) return false
  try {
    const actual = crypto.scryptSync(String(password), parsed.salt, parsed.expected.length, SCRYPT_PARAMS)
    return parsed.expected.length === actual.length && crypto.timingSafeEqual(parsed.expected, actual)
  } catch {
    return false
  }
}

export function verifyPasswordAsync(password, stored) {
  const parsed = parseScryptHash(stored)
  if (!parsed) return Promise.resolve(false)
  return new Promise((resolve) => {
    crypto.scrypt(String(password), parsed.salt, parsed.expected.length, SCRYPT_PARAMS, (err, actual) => {
      if (err) return resolve(false)
      try {
        resolve(parsed.expected.length === actual.length && crypto.timingSafeEqual(parsed.expected, actual))
      } catch {
        resolve(false)
      }
    })
  })
}

export function validateNewPassword(pw) {
  if (typeof pw !== 'string') {
    return { ok: false, error: 'Password must be a string' }
  }
  if (pw.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` }
  }
  if (pw.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters` }
  }
  return { ok: true }
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex')
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex')
}

export function parseCookies(cookieHeader) {
  const map = Object.create(null)
  if (!cookieHeader || typeof cookieHeader !== 'string') return map
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (!k) continue
    try {
      map[k] = decodeURIComponent(v)
    } catch {
      map[k] = v
    }
  }
  return map
}
