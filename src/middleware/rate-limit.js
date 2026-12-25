// Bounded in-memory rate limiter with TTL sweep and LRU eviction (zero dependencies)

export function createRateLimiter({ max = 10, windowMs = 600000, maxKeys = 10000 } = {}) {
  const limit = Number.isFinite(max) ? Math.floor(max) : 10
  const windowDuration = Number.isFinite(windowMs) ? Math.floor(windowMs) : 600000
  const cap = Number.isFinite(maxKeys) && maxKeys > 0 ? Math.floor(maxKeys) : 10000
  const enabled = limit > 0 && windowDuration > 0
  const entries = new Map()

  function sweep(now = Date.now()) {
    for (const [key, rec] of entries) {
      if (now >= rec.resetAt) entries.delete(key)
    }
  }

  let sweepTimer = null
  if (enabled) {
    const intervalMs = Math.max(10000, Math.min(windowDuration, 60000))
    sweepTimer = setInterval(() => sweep(), intervalMs)
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref()
  }

  function touch(key, rec) {
    entries.delete(key)
    entries.set(key, rec)
  }

  function evictIfNeeded(now) {
    if (entries.size < cap) return
    sweep(now)
    while (entries.size >= cap) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined) break
      entries.delete(oldestKey)
    }
  }

  function normalizeKey(key) {
    return String(key ?? '')
  }

  function formatResult(allowed, count, resetAt, now) {
    const remaining = Math.max(0, limit - count)
    const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000))
    return { allowed, remaining, resetAt, retryAfterSec }
  }

  function check(key) {
    if (!enabled) {
      return { allowed: true, remaining: Infinity, resetAt: 0, retryAfterSec: 0 }
    }
    const k = normalizeKey(key)
    const now = Date.now()
    const rec = entries.get(k)
    if (!rec || now >= rec.resetAt) {
      if (rec) entries.delete(k)
      return { allowed: true, remaining: limit, resetAt: now + windowDuration, retryAfterSec: 0 }
    }
    touch(k, rec)
    return formatResult(rec.count < limit, rec.count, rec.resetAt, now)
  }

  function consume(key) {
    if (!enabled) {
      return { allowed: true, remaining: Infinity, resetAt: 0, retryAfterSec: 0 }
    }
    const k = normalizeKey(key)
    const now = Date.now()
    let rec = entries.get(k)
    if (!rec || now >= rec.resetAt) {
      if (rec) entries.delete(k)
      evictIfNeeded(now)
      rec = { count: 1, resetAt: now + windowDuration }
      entries.set(k, rec)
      return formatResult(rec.count <= limit, rec.count, rec.resetAt, now)
    }
    rec.count += 1
    touch(k, rec)
    return formatResult(rec.count <= limit, rec.count, rec.resetAt, now)
  }

  function reset(key) {
    entries.delete(normalizeKey(key))
  }

  function dispose() {
    if (sweepTimer) {
      clearInterval(sweepTimer)
      sweepTimer = null
    }
    entries.clear()
  }

  return { check, consume, reset, dispose }
}

function normalizeIp(ip) {
  const trimmed = String(ip || '').trim()
  if (!trimmed) return 'unknown'
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed
}

export function getClientIp(req, trustProxy = false) {
  if (trustProxy) {
    const xff = req?.headers?.['x-forwarded-for']
    if (typeof xff === 'string' && xff.trim() !== '') {
      const first = xff.split(',')[0].trim()
      if (first) return normalizeIp(first)
    }
  }
  const remote = req?.socket?.remoteAddress || req?.connection?.remoteAddress || ''
  return normalizeIp(remote)
}
