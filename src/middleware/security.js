// CORS and CSRF Origin verification middleware (zero dependencies)

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function normalizeOrigin(origin) {
  if (typeof origin !== 'string') return ''
  const trimmed = origin.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed === 'null') return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.origin
  } catch {
    return ''
  }
}

function appendVary(res, value) {
  const existing = res.getHeader('Vary')
  if (!existing) {
    res.setHeader('Vary', value)
    return
  }
  const list = String(existing).split(',').map((s) => s.trim().toLowerCase())
  if (!list.includes(value.toLowerCase())) {
    res.setHeader('Vary', `${existing}, ${value}`)
  }
}

function getAllowedSet(config) {
  const list = Array.isArray(config?.corsAllowedOrigins) ? config.corsAllowedOrigins : []
  const set = new Set()
  for (const item of list) {
    const normalized = normalizeOrigin(item)
    if (normalized) set.add(normalized)
  }
  return set
}

function getRequestHost(req, config) {
  if (config?.trustProxy) {
    const xfHost = String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim()
    if (xfHost && /^[a-zA-Z0-9.\-:\[\]]+$/.test(xfHost)) return xfHost.toLowerCase()
  }
  const host = String(req?.headers?.host || '').trim()
  return /^[a-zA-Z0-9.\-:\[\]]+$/.test(host) ? host.toLowerCase() : ''
}

function isSameOriginUrl(urlObj, req, config) {
  const publicOrigin = normalizeOrigin(config?.publicOrigin || '')
  if (publicOrigin && urlObj.origin === publicOrigin) return true

  const reqHost = getRequestHost(req, config)
  if (!reqHost) return false
  if (urlObj.host.toLowerCase() !== reqHost) return false

  if (config?.trustProxy) {
    const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
    if (xfProto === 'http' || xfProto === 'https') {
      return urlObj.protocol === `${xfProto}:`
    }
  }
  return true
}

export function applyCors(req, res, config = {}) {
  const allowed = getAllowedSet(config)
  const rawOrigin = req?.headers?.origin
  const origin = normalizeOrigin(rawOrigin)

  if (allowed.size > 0 || rawOrigin !== undefined) {
    appendVary(res, 'Origin')
  }

  const isAllowed = origin !== '' && allowed.has(origin)
  if (isAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Target-Type, X-Target-Id, X-File-Name, X-Force, Range')
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, Content-Disposition')
  }

  if (String(req?.method || '').toUpperCase() === 'OPTIONS') {
    if (rawOrigin !== undefined && !isAllowed) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ success: false, error: 'Origin not allowed' }))
      return true
    }
    res.writeHead(204, { 'Cache-Control': 'no-store' })
    res.end()
    return true
  }

  return false
}

export function verifyOrigin(req, config = {}) {
  const method = String(req?.method || 'GET').toUpperCase()
  if (SAFE_METHODS.has(method)) return true

  // Non-cookie requests (CLI, bearer, anonymous login/register) are not vulnerable to cookie CSRF.
  if (!req?.headers?.cookie) return true

  const allowed = getAllowedSet(config)
  const rawOrigin = req.headers.origin
  if (rawOrigin !== undefined) {
    const origin = normalizeOrigin(rawOrigin)
    if (!origin) return false // Reject malformed or 'null' Origin on cookie-authenticated writes.
    if (allowed.has(origin)) return true
    try {
      return isSameOriginUrl(new URL(origin), req, config)
    } catch {
      return false
    }
  }

  const rawReferer = req.headers.referer
  if (rawReferer !== undefined && String(rawReferer).trim() !== '') {
    try {
      const refUrl = new URL(String(rawReferer))
      if (allowed.has(refUrl.origin)) return true
      return isSameOriginUrl(refUrl, req, config)
    } catch {
      return false
    }
  }

  // Neither Origin nor Referer present: allow for native/CLI/test clients (SameSite=Lax guards browsers).
  return true
}
