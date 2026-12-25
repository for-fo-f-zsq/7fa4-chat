// HTTP request/response, security headers, safe path, and atomic file helpers (zero dependencies)
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export function makeError(status, message, code = undefined) {
  const err = new Error(message)
  err.status = status
  if (code) err.code = code
  err.expose = true
  return err
}

export function applySecurityHeaders(res) {
  if (!res || res.headersSent) return
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()')
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(text)
}

export function sendError(res, statusOrErr, message, code) {
  if (res.headersSent || res.writableEnded) return
  if (statusOrErr && typeof statusOrErr === 'object') {
    const status = Number.isInteger(statusOrErr.status) ? statusOrErr.status : 500
    const errMsg = statusOrErr.expose ? statusOrErr.message : (message || 'Internal Server Error')
    const payload = { success: false, error: errMsg }
    if (statusOrErr.code && statusOrErr.expose) payload.code = statusOrErr.code
    return sendJson(res, status, payload)
  }
  const status = Number.isInteger(statusOrErr) ? statusOrErr : 500
  const payload = { success: false, error: message || 'Error' }
  if (code) payload.code = code
  return sendJson(res, status, payload)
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

function formatCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`]
  parts.push(`Path=${options.path || '/'}`)
  if (options.httpOnly !== false) parts.push('HttpOnly')
  const sameSite = options.sameSite || 'Lax'
  if (sameSite) parts.push(`SameSite=${sameSite}`)
  if (options.maxAge !== undefined && Number.isFinite(options.maxAge)) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`)
  }
  if (options.secure) parts.push('Secure')
  if (options.domain) parts.push(`Domain=${options.domain}`)
  return parts.join('; ')
}

function appendSetCookie(res, cookie) {
  const existing = res.getHeader('Set-Cookie')
  if (!existing) {
    res.setHeader('Set-Cookie', cookie)
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookie])
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookie])
  }
}

export function setCookie(res, name, value, options = {}) {
  const cookie = formatCookie(name, value, options)
  if (res && typeof res.setHeader === 'function') appendSetCookie(res, cookie)
  return cookie
}

export function clearCookie(res, name, options = {}) {
  return setCookie(res, name, '', { ...options, maxAge: 0 })
}

export function safeParseUrl(req) {
  const rawUrl = typeof req?.url === 'string' && req.url.length > 0 ? req.url : '/'
  const rawHost = String(req?.headers?.host || '').trim()
  const safeHost = /^[a-zA-Z0-9.\-:\[\]]+$/.test(rawHost) ? rawHost : '127.0.0.1'
  try {
    return new URL(rawUrl, `http://${safeHost}`)
  } catch {
    try {
      return new URL(rawUrl, 'http://127.0.0.1')
    } catch {
      return new URL('/', 'http://127.0.0.1')
    }
  }
}

export function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        reject(makeError(413, `Payload exceeds maximum size of ${maxBytes} bytes`, 'PAYLOAD_TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export async function readJsonBody(req, maxBytesOrOptions = 2 * 1024 * 1024, maybeOptions = {}) {
  let maxBytes = 2 * 1024 * 1024
  let opts = maybeOptions || {}
  if (typeof maxBytesOrOptions === 'object' && maxBytesOrOptions !== null) {
    opts = maxBytesOrOptions
    if (Number.isFinite(opts.maxBytes)) maxBytes = opts.maxBytes
  } else if (Number.isFinite(maxBytesOrOptions)) {
    maxBytes = maxBytesOrOptions
  }

  const allowForm = opts.allowForm === true
  const rawCt = String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase()
  const isJsonCt = rawCt === 'application/json' || rawCt.endsWith('+json')
  const isFormCt = rawCt === 'application/x-www-form-urlencoded'

  if (rawCt && !isJsonCt && !(allowForm && isFormCt)) {
    throw makeError(415, `Unsupported Content-Type: ${rawCt}`, 'UNSUPPORTED_MEDIA_TYPE')
  }

  const buf = await readBodyBuffer(req, maxBytes)
  const raw = buf.toString('utf8').replace(/^\uFEFF/, '').trim()
  if (!raw) return {}

  if (allowForm && isFormCt) {
    return Object.fromEntries(new URLSearchParams(raw))
  }

  try {
    return JSON.parse(raw)
  } catch {
    throw makeError(400, 'Invalid JSON body', 'INVALID_JSON')
  }
}

export function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file'))
    .replace(/[\r\n\0"\\/:*?<>|]/g, '_')
    .trim()
  return base.slice(0, 120) || 'file'
}

export function contentDispositionAttachment(name) {
  const safe = sanitizeFilename(name)
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}

export function contentDispositionInline(name) {
  const safe = sanitizeFilename(name)
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_')
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}

function isInsideOrEqual(target, base) {
  return target === base || target.startsWith(base + path.sep)
}

function findNearestExisting(p) {
  let current = p
  while (true) {
    if (fs.existsSync(current)) return current
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export function safeJoin(baseDir, relPath) {
  if (typeof baseDir !== 'string' || !baseDir) return null
  if (typeof relPath !== 'string' || !relPath) return null
  if (relPath.includes('\0')) return null

  const normalized = relPath.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null

  const resolvedBase = path.resolve(baseDir)
  const target = path.resolve(resolvedBase, normalized)
  if (!target.startsWith(resolvedBase + path.sep)) return null

  // Symlink escape guard: verify realpath of target or its nearest existing ancestor.
  let realBase = resolvedBase
  if (fs.existsSync(resolvedBase)) {
    try {
      realBase = fs.realpathSync(resolvedBase)
    } catch {
      return null
    }
  }
  const existing = findNearestExisting(target)
  if (existing) {
    try {
      const realExisting = fs.realpathSync(existing)
      if (!isInsideOrEqual(realExisting, realBase)) return null
    } catch {
      return null
    }
  }

  return target
}

function tempSiblingPath(filePath) {
  const suffix = crypto.randomBytes(6).toString('hex')
  return `${filePath}.${suffix}.tmp`
}

export async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath)
  await fsp.mkdir(dir, { recursive: true })
  const tmpPath = tempSiblingPath(filePath)
  let handle = null
  try {
    handle = await fsp.open(tmpPath, 'w')
    await handle.writeFile(data)
    await handle.sync()
    await handle.close()
    handle = null
    await fsp.rename(tmpPath, filePath)
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {})
    }
    await fsp.unlink(tmpPath).catch(() => {})
    throw err
  }
}

export function atomicWriteFileSync(filePath, data) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = tempSiblingPath(filePath)
  let fd = null
  try {
    fd = fs.openSync(tmpPath, 'w')
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close failure during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore unlink failure during cleanup.
    }
    throw err
  }
}

// Legacy helper retained for compatibility until callers migrate to src/tools.js.
export function listToolPackages(packagesDir, { includeDisabled = false } = {}) {
  const indexPath = path.join(packagesDir, 'catalog.json')
  if (fs.existsSync(indexPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
      const raw = Array.isArray(data)
        ? data
        : (Array.isArray(data.items) ? data.items : (Array.isArray(data.tools) ? data.tools : []))
      return includeDisabled ? raw : raw.filter((t) => t && t.enabled !== false)
    } catch {
      return []
    }
  }
  return []
}
