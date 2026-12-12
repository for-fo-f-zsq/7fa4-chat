// 密码与会话工具：
//   - 客户端 /api/login 提交的是 md5(raw + 'syzoj2_xxx')；
//   - 服务端在其上再套一层随机盐 scrypt 存储，既兼容现有客户端零改动，也避免弱哈希落库。
import crypto from 'node:crypto'

export function clientHashPassword(rawPassword) {
  return crypto.createHash('md5').update(String(rawPassword) + 'syzoj2_xxx').digest('hex')
}

export function hashForStorage(clientPasswordHash) {
  const salt = crypto.randomBytes(16).toString('hex')
  const derived = crypto.scryptSync(String(clientPasswordHash), salt, 64).toString('hex')
  return `scrypt$${salt}$${derived}`
}

export function verifyPassword(clientPasswordHash, stored) {
  if (!stored || typeof stored !== 'string') return false
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const [, salt, hex] = parts
  try {
    const expected = Buffer.from(hex, 'hex')
    const actual = crypto.scryptSync(String(clientPasswordHash), salt, expected.length)
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
  } catch {
    return false
  }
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
    try {
      map[k] = decodeURIComponent(v)
    } catch {
      map[k] = v
    }
  }
  return map
}
