// Pure-ESM HTTP client for OJ / self-hosted chat APIs.
// Zero Node/Electron dependencies; accepts pluggable httpFetch and getBaseUrl().

import {
  LIMITS,
  chatSendTime,
  endTimeSeconds,
  utf8ByteLength,
} from './protocol.js'
import {
  isPrivateHost,
  tokenFromResponse,
  normalizeNotices,
  extractServerErrorMessage,
  parseRanklist,
  bytesToBase64,
  makeTimeoutSignal,
  formatFetchError,
  resolveUploadBytes,
  resolveImageMime,
  extractEditFormError,
} from './http-helpers.js'

export {
  IMAGE_EXT_MIME,
  isPrivateHost,
  tokenFromResponse,
  normalizeNotices,
  parseRanklist,
  decodeBase64ToBytes,
  bytesToBase64,
} from './http-helpers.js'

/**
 * Create a pure-ESM HTTP client for the OJ / self-hosted chat backend.
 *
 * @param {object} [options]
 * @param {Function} [options.httpFetch] Pluggable fetch implementation
 * @param {Function} [options.fetchImpl] Alias for httpFetch
 * @param {Function} [options.getBaseUrl] Dynamic base URL resolver
 * @param {string} [options.baseUrl] Static base URL (empty string for same-origin)
 * @param {string} [options.scope] Optional scope param for /chat/target-times
 * @param {string} [options.credentials] Fetch credentials option (default 'include')
 * @param {Function} [options.now] Millisecond clock (default Date.now)
 */
export function createHttpClient(options = {}) {
  const httpFetch = options.httpFetch
    || options.fetchImpl
    || ((url, init) => fetch(url, init))
  const staticBaseUrl = String(options.baseUrl || '').replace(/\/+$/, '')
  const resolveBaseUrlFn = typeof options.getBaseUrl === 'function' ? options.getBaseUrl : null
  const scope = options.scope || ''
  const credentials = options.credentials !== undefined ? options.credentials : 'include'
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  const getBaseUrl = () => String(resolveBaseUrlFn ? resolveBaseUrlFn() : staticBaseUrl || '').replace(/\/+$/, '')
  const apiUrl = (path) => `${getBaseUrl()}${path}`

  async function rawFetch(path, init = {}, timeout = LIMITS.REQUEST_TIMEOUT_MS) {
    const opts = { credentials, ...init, headers: { ...(init.headers || {}) } }
    if (!opts.signal) {
      const sig = makeTimeoutSignal(timeout)
      if (sig) opts.signal = sig
    }
    try {
      return await httpFetch(apiUrl(path), opts)
    } catch (e) {
      return { __error: e }
    }
  }

  async function requestJson(path, init = {}, timeout = LIMITS.REQUEST_TIMEOUT_MS) {
    const res = await rawFetch(path, init, timeout)
    if (res && res.__error) return formatFetchError(res.__error)
    if (!res || !res.ok) {
      const status = res && res.status
      if (status === 401 || status === 403) return { ok: false, code: 'session_invalid', message: `HTTP ${status}` }
      let bodyMsg = ''
      if (res && typeof res.json === 'function') {
        try {
          bodyMsg = extractServerErrorMessage(await res.json(), '')
        } catch { /* ignore non-JSON error body */ }
      }
      return { ok: false, code: 'network', message: bodyMsg || `HTTP ${status || '请求失败'}` }
    }
    try {
      return { ok: true, data: await res.json(), res }
    } catch {
      return { ok: false, code: 'bad_response', message: '服务端响应不是 JSON' }
    }
  }

  async function requestText(path, init = {}, timeout = LIMITS.REQUEST_TIMEOUT_MS) {
    const res = await rawFetch(path, init, timeout)
    if (res && res.__error) return formatFetchError(res.__error)
    if (!res || !res.ok) {
      const status = res && res.status
      if (status === 401 || status === 403) return { ok: false, code: 'session_invalid', message: `HTTP ${status}` }
      return { ok: false, code: 'network', message: `HTTP ${status || '请求失败'}` }
    }
    try {
      return { ok: true, text: await res.text(), status: res.status }
    } catch {
      return { ok: false, code: 'bad_response', message: '响应读取失败' }
    }
  }

  // ===== OJ / Self-hosted API endpoints =====

  async function fetchInfo() {
    const r = await requestJson('/chat/info')
    if (!r.ok) {
      return r.code === 'bad_response'
        ? { ok: false, code: 'session_invalid', message: '未登录或登录已失效' }
        : r
    }
    if (!r.data || r.data.success === false) {
      return { ok: false, code: 'session_invalid', message: (r.data && (r.data.message || r.data.error)) || '未登录或登录已失效' }
    }
    return { ok: true, data: r.data }
  }

  async function fetchChatPage({ kind, cid = null, endSec, take }) {
    const qs = new URLSearchParams({ type: kind, end_time: String(endSec), take: String(take) })
    if (cid != null) qs.set('target_id', String(cid))
    const r = await requestJson(`/chat/chat?${qs.toString()}`)
    if (!r.ok) return r
    if (!r.data || r.data.success === false) {
      return { ok: false, code: 'bad_response', message: (r.data && r.data.message) || '拉取聊天记录失败' }
    }
    return { ok: true, chats: Array.isArray(r.data.chats) ? r.data.chats : [] }
  }

  async function collectMessages({
    kind,
    cid = null,
    endMs = null,
    take = LIMITS.DEFAULT_TAKE,
    allowPage = true,
    maxPages = LIMITS.MAX_PAGES,
    nextTake = LIMITS.PAGE_TAKE,
    onPage,
  } = {}) {
    const chats = []
    let oldest = null
    let pageTake = Math.min(Math.max(1, Number(take) || LIMITS.DEFAULT_TAKE), LIMITS.PAGE_TAKE)
    let endSec = endTimeSeconds(endMs == null ? now() : endMs)
    let pages = 0
    let hasMore = false
    while (pages < maxPages) {
      const page = await fetchChatPage({ kind, cid, endSec, take: pageTake })
      if (!page.ok) {
        return { ok: false, code: page.code, message: page.message, chats, oldestSendTime: oldest, hasMore, pages }
      }
      pages += 1
      const list = page.chats
      if (typeof onPage === 'function') onPage(list)
      let pageMin = null
      for (const chat of list) {
        chats.push(chat)
        const t = chatSendTime(chat)
        if (t && (oldest == null || t < oldest)) oldest = t
        if (t && (pageMin == null || t < pageMin)) pageMin = t
      }
      hasMore = list.length >= pageTake
      if (!allowPage || !hasMore) break
      if (pageMin == null || pageMin + 1 >= endSec) {
        hasMore = true
        break
      }
      endSec = pageMin + 1
      pageTake = Math.min(Math.max(1, Number(nextTake) || LIMITS.PAGE_TAKE), LIMITS.PAGE_TAKE)
    }
    return { ok: true, chats, oldestSendTime: oldest, hasMore, pages }
  }

  async function refreshToken() {
    const r = await requestJson('/chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'none' }),
    })
    if (!r.ok) return r
    const token = tokenFromResponse(r.data)
    if (!token) return { ok: false, code: 'bad_response', message: '续期响应缺少 remain_token_count' }
    return { ok: true, token }
  }

  async function fetchTargetTimes(userIds = [], groupIds = [], scopeOverride = scope) {
    const qs = new URLSearchParams()
    if (groupIds.length) qs.set('group_ids', groupIds.join(','))
    if (userIds.length) qs.set('user_ids', userIds.join(','))
    if (scopeOverride) qs.set('scope', scopeOverride)
    const r = await requestJson(`/chat/target-times?${qs.toString()}`)
    if (!r.ok) return r
    const data = r.data || {}
    if (data.success === false) {
      return { ok: false, code: 'bad_response', message: data.message || '拉取会话时间失败' }
    }
    return {
      ok: true,
      users: data.users && typeof data.users === 'object' ? data.users : {},
      groups: data.groups && typeof data.groups === 'object' ? data.groups : {},
    }
  }

  async function login({ username, md5pwd } = {}) {
    const body = new URLSearchParams({ username: String(username || ''), password: String(md5pwd || '') })
    const res = await rawFetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    if (res && res.__error) return { error_code: -2, message: (res.__error && res.__error.message) || '网络异常' }
    if (!res || !res.ok) {
      const status = res && res.status
      if (status === 401 || status === 403) return { error_code: -3, message: `HTTP ${status}` }
      return { error_code: -2, message: `HTTP ${status || '登录请求失败'}` }
    }
    try {
      return await res.json()
    } catch {
      return { error_code: -2, message: '登录响应异常' }
    }
  }

  async function logout() {
    const res = await rawFetch('/logout', { method: 'POST' })
    return !(res && (res.__error || !res.ok))
  }

  async function sendChat({ kind, targetId, content, maxBytes = LIMITS.MAX_MSG_LENGTH } = {}) {
    const text = String(content ?? '')
    const limit = Number(maxBytes) > 0 ? Number(maxBytes) : LIMITS.MAX_MSG_LENGTH
    if (utf8ByteLength(text) > limit) {
      return { ok: false, code: 'invalid_args', message: `消息内容超过 ${limit} 字节上限` }
    }
    return requestJson('/chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: kind, target_id: targetId, content: text }),
    }, LIMITS.SEND_TIMEOUT_MS)
  }

  /**
   * POST /api/files — matches src/main/engine/client.js contract:
   * headers: Content-Type, X-Target-Type, X-Target-Id, X-File-Name; body: raw Uint8Array.
   */
  async function uploadFile({ kind, targetId, name, mime, base64Data, data, maxBytes } = {}) {
    const resolved = resolveUploadBytes({ data, base64Data, maxBytes })
    if (resolved.error) return resolved.error
    const res = await rawFetch('/api/files', {
      method: 'POST',
      headers: {
        'Content-Type': mime || 'application/octet-stream',
        'X-Target-Type': kind === 'group' ? 'group' : 'user',
        'X-Target-Id': String(targetId || ''),
        'X-File-Name': encodeURIComponent(String(name || 'file')),
      },
      body: resolved.bytes,
    }, LIMITS.SEND_TIMEOUT_MS)
    if (res && res.__error) return { ok: false, code: 'network', message: (res.__error && res.__error.message) || '上传失败' }
    let payload = null
    try { payload = await res.json() } catch { payload = null }
    if (!res || !res.ok || !payload || payload.success === false) {
      const msg = extractServerErrorMessage(payload, `上传失败（HTTP ${res ? res.status : '?'}）`)
      const code = res && (res.status === 401 || res.status === 403) ? 'session_invalid' : 'network'
      return { ok: false, code, message: msg }
    }
    return { ok: true, id: payload.id, url: payload.url, name: payload.name, mime: payload.mime, size: payload.size }
  }

  async function fetchNotices() {
    const r = await requestJson('/notices')
    return r.ok ? { ok: true, notices: normalizeNotices(r.data) } : r
  }

  const setNotice = ({ id, field, value }) => requestText(`/notice/${Number(id)}/${field}/${value ? '1' : ''}`)

  const groupAction = (body) => requestJson('/chat/group', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })

  const addFriend = ({ uid, q }) => requestJson(`/user/${Number(uid)}/friend/json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: String(q || '') }),
  })

  async function fetchUsers() {
    const r = await requestJson('/chat/users')
    if (!r.ok) return r
    const data = r.data || {}
    if (data.success === false) {
      return { ok: false, code: 'bad_response', message: data.message || '获取用户列表失败' }
    }
    return { ok: true, users: Array.isArray(data.users) ? data.users : [] }
  }

  async function editProfile({ uid, nickname, information, email, oldPasswordHash, newPasswordHash }) {
    const params = new URLSearchParams()
    if (nickname !== undefined) params.set('nickname', String(nickname))
    if (information !== undefined) params.set('information', String(information))
    if (email !== undefined) params.set('email', String(email))
    if (newPasswordHash) {
      params.set('old_password', String(oldPasswordHash || ''))
      params.set('new_password', String(newPasswordHash))
    }
    const res = await rawFetch(`/user/${Number(uid)}/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    }, LIMITS.SEND_TIMEOUT_MS)
    if (res && res.__error) return { ok: false, code: 'network', message: (res.__error && res.__error.message) || '保存失败' }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: 'session_invalid', message: `保存失败（HTTP ${res.status}）` }
    }
    const ctype = String((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '').toLowerCase()
    if (ctype.includes('application/json')) {
      let data = null
      try { data = await res.json() } catch { return { ok: false, code: 'bad_response', message: '保存响应解析失败' } }
      if (!res.ok || !data || data.success === false) {
        return { ok: false, code: 'bad_request', message: (data && (data.error || data.message)) || `保存失败（HTTP ${res.status}）` }
      }
      return { ok: true, user: data.user || null, passwordChanged: !!data.passwordChanged }
    }
    let text = ''
    try { text = await res.text() } catch { return { ok: false, code: 'bad_response', message: '保存响应读取失败' } }
    if (!res.ok) return { ok: false, code: 'bad_request', message: `保存失败（HTTP ${res.status}）` }
    const cleaned = extractEditFormError(text)
    if (cleaned) return { ok: false, code: 'bad_request', message: cleaned }
    return { ok: true, user: null, passwordChanged: !!newPasswordHash }
  }

  const fetchRanklistPage = (page) => requestText(`/ranklist?page=${Math.max(1, Number(page) || 1)}`, {}, LIMITS.RANKLIST_TIMEOUT_MS)

  /**
   * Fetch a remote image as a data URL using an optional custom fetcher (e.g. CapacitorHttp).
   * Enforces http/https scheme, private-host guard, and IMAGE_MAX_BYTES cap.
   */
  async function fetchImageAsDataUrl(url, { fetchOverride } = {}) {
    let parsed
    try { parsed = new URL(String(url || '')) } catch { return { ok: false, error: 'url 无效' } }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, error: '仅支持 http/https 图片' }
    if (isPrivateHost(parsed.hostname)) return { ok: false, error: '拒绝内网地址' }
    const runner = typeof fetchOverride === 'function' ? fetchOverride : httpFetch
    let direct
    try {
      const opts = { headers: { Accept: 'image/*,*/*' } }
      const sig = makeTimeoutSignal(LIMITS.IMAGE_TIMEOUT_MS)
      if (sig) opts.signal = sig
      direct = await runner(String(url), opts)
    } catch (e) {
      return { ok: false, error: (e && e.message) || '图片拉取失败' }
    }
    if (direct && typeof direct.dataUrl === 'string') return direct
    if (!direct || !direct.ok) return { ok: false, error: `HTTP ${(direct && direct.status) || '请求失败'}` }
    const contentType = (direct.headers && typeof direct.headers.get === 'function' && direct.headers.get('content-type')) || ''
    const mime = resolveImageMime(contentType, parsed.pathname)
    if (!mime) return { ok: false, error: '响应不是图片' }
    let bytes
    try {
      bytes = new Uint8Array(await direct.arrayBuffer())
    } catch (e) {
      return { ok: false, error: (e && e.message) || '图片读取失败' }
    }
    if (bytes.length > LIMITS.IMAGE_MAX_BYTES) return { ok: false, error: '图片超过 16MB 上限' }
    return { ok: true, dataUrl: `data:${mime};base64,${bytesToBase64(bytes)}` }
  }

  return {
    getBaseUrl,
    apiUrl,
    rawFetch,
    requestJson,
    requestText,
    fetchInfo,
    fetchChatPage,
    collectMessages,
    refreshToken,
    fetchTargetTimes,
    login,
    logout,
    sendChat,
    uploadFile,
    fetchNotices,
    setNotice,
    groupAction,
    addFriend,
    fetchUsers,
    editProfile,
    fetchRanklistPage,
    fetchImageAsDataUrl,
    tokenFromResponse,
    normalizeNotices,
    parseRanklist,
    extractServerErrorMessage,
    utf8ByteLength,
  }
}
