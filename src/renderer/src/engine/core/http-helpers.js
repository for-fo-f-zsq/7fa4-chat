// Pure helper utilities for OJ / self-hosted chat HTTP client.
// Zero Node/Electron/network dependencies.

import { LIMITS } from './protocol.js'

export const IMAGE_EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

const PRIVATE_HOST_RE = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|::1|\[::1\])/i

export function isPrivateHost(hostname) {
  if (!hostname) return true
  const h = String(hostname).toLowerCase()
  if (PRIVATE_HOST_RE.test(h)) return true
  const m = h.match(/^172\.(\d{1,3})\./)
  if (m) {
    const second = Number(m[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

export function tokenFromResponse(data) {
  if (!data || data.remain_token_count == null) return null
  const remain = Number(data.remain_token_count) || 0
  const used = Number(data.used_token_count) || 0
  return {
    remain,
    total: remain + used,
    timeLimit: Number(data.time_limit) || LIMITS.DEFAULT_TIME_LIMIT,
  }
}

export function normalizeNotices(data) {
  if (Array.isArray(data)) return data
  if (data && Array.isArray(data.notices)) return data.notices
  return []
}

export function extractServerErrorMessage(data, fallback) {
  if (data && typeof data === 'object') {
    const msg = data.message
      || (data.err && typeof data.err === 'object' ? data.err.message : (typeof data.err === 'string' ? data.err : ''))
      || (data.error && typeof data.error === 'object' ? data.error.message : (typeof data.error === 'string' ? data.error : ''))
      || data.error_message
      || data.msg
      || ''
    if (msg) return String(msg)
  }
  return fallback
}

function stripTags(html) {
  return String(html).replace(/<[^>]*>/g, '')
}

/** Parse OJ /ranklist?page=N HTML into user entries. */
export function parseRanklist(html, page) {
  const text = String(html || '')
  const hasUserLink = /\/user\/\d+/.test(text)
  if (!hasUserLink && /name=["']username["']|请先登录/i.test(text)) {
    return { error: { code: 'session_invalid', message: '排行榜需要登录' } }
  }
  const users = []
  const rows = text.split(/<tr[\s>]/i).slice(1)
  for (const row of rows) {
    const uidMatch = row.match(/href=["']\/user\/(\d+)["']/i)
    if (!uidMatch) continue
    const uid = Number(uidMatch[1])
    if (!uid) continue
    const cell = (name) => {
      const re = new RegExp(`<td[^>]*class=["'][^"']*\\b${name}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/td>`, 'i')
      const m = row.match(re)
      return m ? stripTags(m[1]).trim() : ''
    }
    const username = cell('username')
    const nickname = cell('nickname')
    if (!username && !nickname) continue
    users.push({
      uid,
      username,
      nickname,
      grade: cell('grade'),
      score: Number(cell('score')) || 0,
      seat: cell('seat'),
    })
  }
  const hasNext = new RegExp(`[?&]page=${page + 1}(?:[^0-9]|$)`).test(text)
    || /下一页/.test(text)
    || (users.length > 0 && !/[?&]page=/.test(text))
  return { users, hasNext }
}

/** Decode base64 string (with optional data: prefix) to Uint8Array without Node Buffer. */
export function decodeBase64ToBytes(base64Data) {
  let raw = String(base64Data || '')
  const commaIdx = raw.indexOf(',')
  if (raw.startsWith('data:') && commaIdx !== -1) {
    raw = raw.slice(commaIdx + 1)
  }
  raw = raw.replace(/\s+/g, '')
  if (!raw) return new Uint8Array(0)
  if (typeof atob === 'function') {
    const binary = atob(raw)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  }
  if (typeof globalThis.Buffer === 'function') {
    return Uint8Array.from(globalThis.Buffer.from(raw, 'base64'))
  }
  throw new Error('当前环境不支持 base64 解码')
}

/** Encode Uint8Array to base64 string without Node Buffer. */
export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0)
  if (typeof btoa === 'function') {
    let binary = ''
    const chunkSize = 0x8000
    for (let i = 0; i < arr.length; i += chunkSize) {
      binary += String.fromCharCode(...arr.subarray(i, i + chunkSize))
    }
    return btoa(binary)
  }
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(arr).toString('base64')
  }
  throw new Error('当前环境不支持 base64 编码')
}

export function makeTimeoutSignal(timeoutMs) {
  const ms = Number(timeoutMs) || 0
  if (ms <= 0) return undefined
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
  } catch {
    /* ignore and fall through */
  }
  return undefined
}

export function formatFetchError(err) {
  const message = err && (err.name === 'TimeoutError' || err.name === 'AbortError')
    ? '请求超时'
    : ((err && err.message) || '网络请求失败')
  return { ok: false, code: 'network', message }
}

export function resolveUploadBytes({ data, base64Data, maxBytes }) {
  let bytes
  try {
    if (data instanceof Uint8Array) bytes = data
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data)
    else bytes = decodeBase64ToBytes(base64Data != null ? base64Data : data)
  } catch {
    return { error: { ok: false, code: 'invalid_args', message: '无效的文件数据' } }
  }
  if (!bytes.length) return { error: { ok: false, code: 'invalid_args', message: '不能上传空文件' } }
  if (Number(maxBytes) > 0 && bytes.length > Number(maxBytes)) {
    return { error: { ok: false, code: 'invalid_args', message: `文件超过 ${Number(maxBytes)} 字节上限` } }
  }
  return { bytes }
}

export function resolveImageMime(contentTypeHeader, pathname) {
  let mime = String(contentTypeHeader || '').split(';')[0].trim()
  if (!mime || !mime.startsWith('image/')) {
    const ext = String(pathname || '').split('.').pop().toLowerCase()
    mime = IMAGE_EXT_MIME[ext] || ''
  }
  return mime
}

export function extractEditFormError(html) {
  const m = String(html || '').match(/class="ui\s+error\s+message"[^>]*>([\s\S]*?)<\/div>/i)
  if (!m) return ''
  return m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}
