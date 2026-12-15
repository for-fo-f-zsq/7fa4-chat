// 浏览器侧引擎后端：在网页里复刻桌面主进程引擎（src/main/engine）的 RPC / 事件契约。
//
// 为什么要有它：前端同步逻辑已经全部收口到「引擎单通道」（src/composables/chat/usePollingSync.js
// 只认 bridge.js 的 RPC 与 oj-* 事件）。网页版不重写一套 Vue store 写入逻辑，而是让浏览器里的
// 这个模块按同样的语义发请求、发同样的事件，由 src/engine/apply.js 统一落 store。
//
// 对齐关系（以主进程引擎 src/main/engine 的事件 / 调度语义为准）：
// - oj-status：连接状态对象；oj-info：/chat/info 原始响应；oj-token：{remain,total,timeLimit}
// - oj-chats：{seq,kind,id,chats,page,initial[,totalFetched]}；id=0 表示全局拉取
// - oj-initial-done：{ok,totalFetched}；oj-notices：{notices,updatedAt}
// - oj-notice-updated：{id,field,value}；oj-relogin：{state[,lastError]}；oj-error：{scope,code,message}
//
// 网络与定时器全部可注入，便于在 node（无 DOM）里用 fake fetch / fake timers 做单测；
// 浏览器里由 src/platform/web-bootstrap.js 用真实 fetch/timers 创建并装进 bridge.js。

const DEFAULT_POLL_MS = 1000
const HIDDEN_POLL_MS = 10000
const FAILED_POLL_MS = 10000
const DEFAULT_TIME_LIMIT = 2400
const TOKEN_INTERVAL_MS = 15000
// 固定轮次节拍（与主进程引擎 src/main/engine 一致，网页/桌面共用同一套行为）：
// 每轮：target-times + 通知；每 5 轮：info（以及随之触发的 users）；提示词额度续期仍按 15s。
const INFO_EVERY_ROUNDS = 5
const NOTICES_EVERY_ROUNDS = 1
const DEFAULT_TAKE = 10
const PAGE_TAKE = 100
const MAX_PAGES = 200
const INITIAL_TAKE = 100
// 网页版是「轻客户端」（与旧 electron web-api 语义一致）：刷新不主动回补历史，
// 列表每类只拉最新 10 条，增量更新每个目标最多 2 页 ×16 条；
// 更早历史只由用户上滑分页显式触发。否则每次刷新都会把几千条历史重新走一遍网络。
const WEB_INITIAL_TAKE = 10
const WEB_PULL_TAKE = 16
const WEB_PULL_MAX_PAGES = 2
const MAX_PULLS_PER_TICK = 8
const MAX_MSG_LENGTH = 102400
const SEND_TIMEOUT_MS = 60000
const FAIL_COUNT_THRESHOLD = 3

function nowDefault() {
  return Date.now()
}

function normalizePoll(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_MS
  return Math.max(200, Math.min(60000, Math.floor(n)))
}

function isDue(last, interval, now) {
  // 用 == null 而不是 !last：注入时钟从 0 开始的单测里 lastInfoAt=0 是合法基线。
  return last == null || now - last >= interval
}

function chatSendTime(chat) {
  const t = Number(chat && (chat.send_time || chat.time))
  return Number.isFinite(t) ? t : 0
}

/** 毫秒时间戳 → `/chat/chat` 的 end_time 秒参数（与主进程引擎一致：floor(ms/1000)+1）。 */
function endTimeSeconds(ms) {
  const n = Number(ms)
  return Math.floor(Math.max(0, Number.isFinite(n) ? n : 0) / 1000) + 1
}

function messageKindOf(kind) {
  return kind === 'group' ? 'group' : 'user'
}

function isGroupKind(kind) {
  return kind === 'group'
}

function failResult(message, code) {
  const r = { success: false, message: message || '请求失败' }
  if (code) r.code = code
  return r
}

/**
 * 创建浏览器引擎后端。
 *
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] 兼容 window.fetch 的注入点
 * @param {Function} [options.now] 毫秒时钟
 * @param {Function} [options.setTimeoutImpl]
 * @param {Function} [options.clearTimeoutImpl]
 * @param {string} [options.baseUrl] 同源部署时留空；单测可传 'http://oj.test'
 * @param {Function} [options.getBaseUrl] 动态返回 baseUrl（如 Android 切换服务器）
 * @param {string} [options.scope] `/chat/target-times` 的 scope 参数（与旧网页版一致，可留空）
 * @param {boolean|Function} [options.fullCrawl] 为 true（或返回 true 的函数，start 时解析）时启用桌面端全量首爬（3 类 take=100）并轮询全部会话
 */
export function createWebEngine(options = {}) {
  const fetchImpl = options.fetchImpl || ((url, init) => fetch(url, init))
  const now = options.now || nowDefault
  const setTimeoutImpl = options.setTimeoutImpl || ((fn, delay) => setTimeout(fn, delay))
  const clearTimeoutImpl = options.clearTimeoutImpl || ((id) => clearTimeout(id))
  const staticBaseUrl = String(options.baseUrl || '').replace(/\/+$/, '')
  const getBaseUrl = typeof options.getBaseUrl === 'function' ? options.getBaseUrl : null
  const scope = options.scope || ''
const fullCrawlOption = options.fullCrawl
let fullCrawl = !!fullCrawlOption

  const state = {
    running: false,
    hidden: false,
    pollInterval: DEFAULT_POLL_MS,
    failCount: 0,
    online: true,
    apiReachable: true,
    sessionValid: false,
    latencyMs: 0,
    lastSyncAt: 0,
    lastError: '',
    connState: 'connecting',
    self: null,
    infoRaw: null,
    token: null,
    initialDone: false,
    initialFetchCount: 0,
    lastSendTimes: { user: {}, group: {} },
    sameSecond: { user: {}, group: {} },
    delivered: new Set(),
    seq: 0,
    timerId: null,
    // 当前打开的会话（{kind,id}）。网页版只对当前会话拉消息，其它会话只更新列表时间基线，
    // 与旧 Electron 网页版（usePollingSync 的 isCurrentConvo 分支）一致。
    active: null,
    pendingInitial: false,
    round: 0,
    lastInfoAt: null,
    lastTokenAt: null,
    lastNoticesAt: null,
    noticesSig: '',
  }

  const subscribers = new Set()
  let tickPromise = Promise.resolve()

  function apiUrl(path) {
    const base = getBaseUrl ? String(getBaseUrl() || '').replace(/\/+$/, '') : staticBaseUrl
    return `${base}${path}`
  }

  function emit(name, payload) {
    for (const handler of subscribers) {
      try {
        handler(name, payload)
      } catch (e) {
        console.error(`[web-engine] 事件处理失败 ${name}：`, e)
      }
    }
  }

  function connStatusJson() {
    return {
      online: state.online,
      state: state.connState,
      apiReachable: state.apiReachable,
      sessionValid: state.sessionValid,
      failCount: state.failCount,
      latencyMs: state.latencyMs,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
    }
  }

  function emitStatus() {
    emit('oj-status', connStatusJson())
  }

  function noteSuccess(latency) {
    state.failCount = 0
    state.online = true
    state.apiReachable = true
    state.sessionValid = true
    state.latencyMs = Math.max(0, Math.round(latency || 0))
    state.lastSyncAt = now()
    state.lastError = ''
    state.connState = 'ok'
    emitStatus()
  }

  function noteNetworkError(message) {
    state.failCount += 1
    // 与桌面端 status.rs 一致：连续失败 3 次以内算「波动/重连中」，超过才判定网络断开。
    state.online = state.failCount < FAIL_COUNT_THRESHOLD
    state.apiReachable = false
    state.sessionValid = false
    state.latencyMs = 0
    state.lastError = message || '网络错误'
    state.connState = state.online ? 'reconnecting' : 'offline'
    emitStatus()
  }

  function noteSessionInvalid(message) {
    const wasValid = state.sessionValid
    state.apiReachable = true
    state.sessionValid = false
    state.latencyMs = 0
    state.lastError = message || '登录已失效'
    if (state.connState !== 'rejected') state.connState = 'reconnecting'
    emitStatus()
    // 只在「由有效变失效」时发一次 relogin，避免每秒 tick 都把横幅重新弹一遍。
    if (wasValid) emit('oj-relogin', { state: 'rejected', lastError: state.lastError })
  }

  function applyInfo(raw) {
    state.infoRaw = raw
    if (raw && raw.user && typeof raw.user === 'object') state.self = raw.user
    state.sessionValid = true
    state.apiReachable = true
    state.online = true
    state.lastInfoAt = now()
    emit('oj-info', raw)
  }

  function applyToken(token) {
    state.token = { remain: token.remain, total: token.total, timeLimit: token.timeLimit }
    state.lastTokenAt = now()
    emit('oj-token', state.token)
  }

  function tokenFromResponse(data) {
    if (!data || data.remain_token_count == null) return null
    const remain = Number(data.remain_token_count) || 0
    const used = Number(data.used_token_count) || 0
    return { remain, total: remain + used, timeLimit: Number(data.time_limit) || DEFAULT_TIME_LIMIT }
  }

  /** 统一请求：网络失败/非 JSON 都转成 {ok:false}，不抛异常（与引擎 RPC 的失败语义一致）。 */
  async function requestJson(path, init = {}) {
    let res
    try {
      res = await fetchImpl(apiUrl(path), { credentials: 'include', ...init })
    } catch (e) {
      return { ok: false, code: 'network', message: (e && e.message) || '网络请求失败' }
    }
    if (!res || !res.ok) {
      const status = res && res.status
      if (status === 401 || status === 403) return { ok: false, code: 'session_invalid', message: `HTTP ${status}` }
      return { ok: false, code: 'network', message: `HTTP ${status || '请求失败'}` }
    }
    let data
    try {
      data = await res.json()
    } catch {
      return { ok: false, code: 'bad_response', message: '服务端响应不是 JSON' }
    }
    return { ok: true, data, res }
  }

  /** 业务失败统一处理：session_invalid → 状态机；其它 → 网络错误采样。 */
  function handleFailure(result) {
    if (!result) return failResult('请求失败')
    if (result.code === 'session_invalid') {
      noteSessionInvalid(result.message)
      return failResult(result.message, 'session_invalid')
    }
    noteNetworkError(result.message)
    return failResult(result.message, result.code === 'network' ? 'network' : 'bad_response')
  }

  // ===== OJ 接口 =====

  async function fetchChatPage(kindParam, cid, endSec, take) {
    const qs = new URLSearchParams()
    qs.set('type', kindParam)
    qs.set('end_time', String(endSec))
    qs.set('take', String(take))
    if (cid != null) qs.set('target_id', String(cid))
    const result = await requestJson(`/chat/chat?${qs.toString()}`)
    if (!result.ok) return result
    const data = result.data
    if (!data || data.success === false) {
      return { ok: false, code: 'bad_response', message: (data && data.message) || '拉取聊天记录失败' }
    }
    return { ok: true, chats: Array.isArray(data.chats) ? data.chats : [] }
  }

  /**
   * 翻页拉取（与 src/main/engine 同规则）：
   * 首屏 take 由调用方定，后续页默认 PAGE_TAKE=100，最多 maxPages 页；
   * 同秒溢出（next_end_sec >= cur_end_sec）时停止并置 hasMore。
   * 网页版通过 nextTake/maxPages 收紧翻页预算（见 WEB_PULL_* 常量）。
   */
  async function collectMessages({ kindParam, cid, endMs, take, allowPage, onPage, maxPages = MAX_PAGES, nextTake = PAGE_TAKE }) {
    const chats = []
    let oldest = null
    let pageTake = Math.min(Math.max(1, Number(take) || DEFAULT_TAKE), PAGE_TAKE)
    let endSec = endTimeSeconds(endMs == null ? now() : endMs)
    let pages = 0
    let hasMore = false
    while (pages < maxPages) {
      const page = await fetchChatPage(kindParam, cid, endSec, pageTake)
      if (!page.ok) return { error: page, chats, oldestSendTime: oldest, hasMore }
      pages += 1
      const list = page.chats
      if (onPage) onPage(list)
      for (const chat of list) {
        chats.push(chat)
        const t = chatSendTime(chat)
        if (t && (oldest == null || t < oldest)) oldest = t
      }
      hasMore = list.length >= pageTake
      if (!allowPage || list.length < pageTake) break
      let pageMin = null
      for (const chat of list) {
        const t = chatSendTime(chat)
        if (!t) continue
        if (pageMin == null || t < pageMin) pageMin = t
      }
      if (pageMin == null) {
        hasMore = true
        break
      }
      const nextEndSec = pageMin + 1
      if (nextEndSec >= endSec) {
        hasMore = true
        break
      }
      endSec = nextEndSec
      pageTake = nextTake
    }
    return { chats, oldestSendTime: oldest, hasMore, pages }
  }

  async function fetchInfo() {
    const result = await requestJson('/chat/info')
    if (!result.ok) {
      // 未登录时 OJ 常把 /chat/info 重定向到登录页（返回 HTML），JSON 解析失败即视为会话失效。
      if (result.code === 'bad_response') {
        return { error: { code: 'session_invalid', message: '未登录或登录已失效' } }
      }
      return { error: result }
    }
    const data = result.data
    if (!data || data.success === false) {
      return { error: { code: 'session_invalid', message: (data && (data.message || data.error)) || '未登录或登录已失效' } }
    }
    return { data }
  }

  async function refreshInfoQuiet() {
    const t0 = now()
    const r = await fetchInfo()
    if (r.error) {
      if (r.error.code === 'session_invalid') noteSessionInvalid(r.error.message)
      else noteNetworkError(r.error.message)
      return null
    }
    applyInfo(r.data)
    noteSuccess(now() - t0)
    return r.data
  }

  async function fetchTokenRaw() {
    const result = await requestJson('/chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'none' }),
    })
    if (!result.ok) return { error: result }
    const token = tokenFromResponse(result.data)
    if (!token) return { error: { code: 'bad_response', message: '续期响应缺少 remain_token_count' } }
    return { token }
  }

  async function refreshTokenQuiet() {
    const r = await fetchTokenRaw()
    if (r.error) {
      if (r.error.code === 'session_invalid') noteSessionInvalid(r.error.message)
      else noteNetworkError(r.error.message)
      return null
    }
    applyToken(r.token)
    return r.token
  }

  function normalizeNotices(data) {
    if (Array.isArray(data)) return data
    if (data && Array.isArray(data.notices)) return data.notices
    return []
  }

  async function refreshNoticesQuiet() {
    const result = await requestJson('/notices')
    if (!result.ok) {
      if (result.code === 'session_invalid') noteSessionInvalid(result.message)
      else noteNetworkError(result.message)
      return null
    }
    const notices = normalizeNotices(result.data)
    state.lastNoticesAt = now()
    const sig = JSON.stringify(notices)
    if (sig === state.noticesSig) return notices
    state.noticesSig = sig
    emit('oj-notices', { notices, updatedAt: new Date(now()).toISOString() })
    return notices
  }

  async function fetchTargetTimes(info) {
    const root = info || state.infoRaw
    if (!root) return { ok: true, users: {}, groups: {} }
    const userIds = Array.isArray(root.friends) ? root.friends.map((u) => Number(u && (u.id || u.uid))).filter(Boolean) : []
    const groupIds = Array.isArray(root.groups) ? root.groups.map((g) => Number(g && (g.id || g.gid))).filter(Boolean) : []
    const qs = new URLSearchParams()
    if (groupIds.length) qs.set('group_ids', groupIds.join(','))
    if (userIds.length) qs.set('user_ids', userIds.join(','))
    if (scope) qs.set('scope', scope)
    const result = await requestJson(`/chat/target-times?${qs.toString()}`)
    if (!result.ok) return result
    const data = result.data || {}
    if (data.success === false) return { ok: false, code: 'bad_response', message: data.message || '拉取会话时间失败' }
    return {
      ok: true,
      users: data.users && typeof data.users === 'object' ? data.users : {},
      groups: data.groups && typeof data.groups === 'object' ? data.groups : {},
    }
  }

  function collectTargetChanges(raw, kindName) {
    const base = state.lastSendTimes[kindName]
    const same = state.sameSecond[kindName]
    const changed = []
    for (const key of Object.keys(raw || {})) {
      const id = Number(key)
      const sec = Number(raw[key]) || 0
      if (!id || !sec) continue
      const prev = base[id]
      if (prev == null) {
        base[id] = sec
        continue
      }
      if (sec > prev) {
        changed.push({ id, sec, base: prev })
        continue
      }
      if (sec === prev) {
        // 同一秒可能又来了新消息：每个目标只补拉一次，避免空转。
        if (!same[id]) {
          same[id] = true
          changed.push({ id, sec, base: prev })
        }
        continue
      }
      // 服务端时间回退：重置基线，避免永远拉不到新消息。
      base[id] = sec
    }
    return changed
  }

  function takeNewChats(list) {
    const fresh = []
    for (const chat of list || []) {
      const id = chat && chat.id
      if (id != null) {
        if (state.delivered.has(id)) continue
        state.delivered.add(id)
      }
      fresh.push(chat)
    }
    return fresh
  }

  async function pullTarget(kindName, id, sec) {
    const kindParam = kindName === 'group' ? 'group' : 'user'
    const kinds = kindParam === 'group' ? ['group'] : ['user', 'send_user']
    const combined = []
    for (const k of kinds) {
      const r = await collectMessages({
        kindParam: k,
        cid: id,
        endMs: Math.max(0, sec) * 1000,
        take: WEB_PULL_TAKE,
        allowPage: true,
        maxPages: fullCrawl ? MAX_PAGES : WEB_PULL_MAX_PAGES,
        nextTake: fullCrawl ? PAGE_TAKE : WEB_PULL_TAKE,
      })
      if (r.error) return r.error
      combined.push(...r.chats)
    }
    if (combined.length) {
      emit('oj-chats', {
        seq: ++state.seq,
        kind: isGroupKind(kindName) ? 'group' : 'user',
        id: 0,
        chats: combined,
        page: 'new',
        initial: false,
      })
    }
    return null
  }

  /** 记录当前打开的会话：只有它会拉消息，其它目标仅更新 lastSendTime。 */
  function setActive(args = {}) {
    const kind = args.kind === 'group' ? 'group' : args.kind === 'user' ? 'user' : null
    const id = kind && args.id != null ? Number(args.id) : null
    state.active = id ? { kind, id } : null
    return { success: true }
  }

  async function applyTimes(changes) {
    const budget = changes.slice(0, MAX_PULLS_PER_TICK)
    const times = []
    for (const change of budget) {
      const kindName = change.kind
      const active = state.active
      const isActive = !!active && active.kind === kindName && Number(active.id) === Number(change.id)
      if (!fullCrawl && !isActive) {
        // 非当前会话：只推进时间基线并通知前端排序，不拉消息（旧网页版行为）。
        state.lastSendTimes[kindName][change.id] = change.sec
        times.push({ kind: kindName === 'group' ? 'group' : 'user', id: change.id, sec: change.sec })
        continue
      }
      const err = await pullTarget(kindName, change.id, change.sec)
      if (err) {
        if (err.code === 'session_invalid') noteSessionInvalid(err.message)
        else noteNetworkError(err.message)
        return false
      }
      state.lastSendTimes[kindName][change.id] = change.sec
      noteSuccess(0)
    }
    if (times.length) emit('oj-times', { times })
    return true
  }

  /**
   * 首屏（轻量）：先 info → 建 target-times 基线 → 三类会话各拉最新 10 条（流式发 oj-chats）→ oj-initial-done。
   * 网页版刻意不回补历史：刷新只重建列表预览，打开会话时才按需拉 30 条。
   */
  async function runInitialSync() {
    const t0 = now()
    const info = await fetchInfo()
    if (info.error) {
      if (info.error.code === 'session_invalid') {
        noteSessionInvalid(info.error.message)
      } else {
        noteNetworkError(info.error.message)
      }
      state.pendingInitial = true
      state.initialDone = false
      emit('oj-initial-done', { ok: false, totalFetched: 0 })
      return
    }
    applyInfo(info.data)
    noteSuccess(now() - t0)

    const times = await fetchTargetTimes(info.data)
    if (times.ok) {
      collectTargetChanges(times.users, 'user')
      collectTargetChanges(times.groups, 'group')
    } else if (times.code === 'session_invalid') {
      noteSessionInvalid(times.message)
    } else {
      noteNetworkError(times.message)
    }

    if (fullCrawl) {
      let allOk = true
      const crawlKinds = [
        ['user', 'user'],
        ['send_user', 'user'],
        ['group', 'group'],
      ]
      for (const [chatKind, eventKind] of crawlKinds) {
        const r = await collectMessages({
          kindParam: chatKind,
          cid: null,
          endMs: now(),
          take: INITIAL_TAKE,
          allowPage: true,
          onPage(list) {
            const fresh = takeNewChats(list)
            if (!fresh.length) return
            state.initialFetchCount += fresh.length
            emit('oj-chats', {
              seq: ++state.seq,
              kind: eventKind,
              id: 0,
              chats: fresh,
              page: 'new',
              initial: true,
              totalFetched: state.initialFetchCount,
            })
          },
        })
        if (r.error) {
          if (r.error.code === 'session_invalid') {
            noteSessionInvalid(r.error.message)
            state.pendingInitial = true
            state.initialDone = false
            emit('oj-initial-done', { ok: false, totalFetched: state.initialFetchCount })
            return
          }
          allOk = false
          noteNetworkError(r.error.message)
        }
      }
      if (!allOk) {
        state.lastSendTimes = { user: {}, group: {} }
        state.sameSecond = { user: {}, group: {} }
      }
      state.lastInfoAt = state.lastInfoAt == null ? now() : state.lastInfoAt
      state.initialDone = true
      state.pendingInitial = false
      emit('oj-initial-done', { ok: allOk, totalFetched: state.initialFetchCount })
      return
    }

    // 网页版首屏不拉任何消息：只建 target-times 基线，并把各会话 lastSendTime 推给前端用于列表排序。
    // 打开会话时由渲染层调用 loadConversationLite 按需拉 30 条（与旧 Electron 网页版一致）。
    const timeList = []
    for (const kindName of ['user', 'group']) {
      for (const [id, sec] of Object.entries(state.lastSendTimes[kindName])) {
        timeList.push({ kind: kindName, id: Number(id), sec: Number(sec) })
      }
    }
    if (timeList.length) emit('oj-times', { times: timeList })
    state.lastInfoAt = state.lastInfoAt == null ? now() : state.lastInfoAt
    state.initialDone = true
    state.pendingInitial = false
    emit('oj-initial-done', { ok: true, totalFetched: 0 })
  }

  // ===== 调度 =====

  function nextDelay() {
    if (!state.running) return 0
    if (state.failCount >= FAIL_COUNT_THRESHOLD) return FAILED_POLL_MS
    if (state.hidden) return Math.max(state.pollInterval, HIDDEN_POLL_MS)
    return state.pollInterval
  }

  function cancelTimer() {
    if (state.timerId != null) {
      clearTimeoutImpl(state.timerId)
      state.timerId = null
    }
  }

  function scheduleNext(delay) {
    if (!state.running) return
    state.timerId = setTimeoutImpl(() => {
      state.timerId = null
      if (!state.running) return
      tickPromise = runTick()
        .catch((e) => console.warn('[web-engine] tick 失败：', e))
        .then(() => {
          if (state.running) scheduleNext(nextDelay())
        })
    }, Math.max(0, delay))
  }

  function reschedule(immediate) {
    cancelTimer()
    if (!state.running) return
    scheduleNext(immediate ? 0 : nextDelay())
  }

  async function runTick() {
    if (!state.running) return
    if (state.pendingInitial) {
      try {
        await runInitialSync()
      } catch (e) {
        // 首屏同步异常也必须收口：否则 pendingInitial 一直为 true，启动遮罩永不消失。
        console.warn('[web-engine] 首屏同步失败：', e)
        state.pendingInitial = false
        state.initialDone = true
        emit('oj-initial-done', { ok: false, totalFetched: 0 })
      }
      return
    }
    state.round += 1

    // 1) 先按 target-times 增量拉新消息（与主进程引擎调度器同顺序：先拉时间，再补 info/token/notices）。
    if (state.infoRaw) {
      const t0 = now()
      const times = await fetchTargetTimes(state.infoRaw)
      if (times.ok) {
        noteSuccess(now() - t0)
        const userChanges = collectTargetChanges(times.users, 'user')
        const groupChanges = collectTargetChanges(times.groups, 'group')
        const changes = [
          ...userChanges.map((c) => ({ ...c, kind: 'user' })),
          ...groupChanges.map((c) => ({ ...c, kind: 'group' })),
        ]
        if (changes.length && !(await applyTimes(changes))) return
      } else if (times.code === 'session_invalid') {
        noteSessionInvalid(times.message)
        return
      } else {
        noteNetworkError(times.message)
        return
      }
    }

    // 2) info 每 5 轮刷新一次；没有基线或上次失败则下一轮继续重试；连续失败 3 次时跳过 token/notices，避免雪崩。
    if (
      state.failCount >= FAIL_COUNT_THRESHOLD ||
      !state.infoRaw ||
      state.infoNeedsRetry ||
      state.round % INFO_EVERY_ROUNDS === 0
    ) {
      state.infoNeedsRetry = (await refreshInfoQuiet()) == null
    }
    if (state.failCount < FAIL_COUNT_THRESHOLD && isDue(state.lastTokenAt, TOKEN_INTERVAL_MS, now())) {
      await refreshTokenQuiet()
    }
    if (state.failCount < FAIL_COUNT_THRESHOLD && state.round % NOTICES_EVERY_ROUNDS === 0) {
      await refreshNoticesQuiet()
    }
  }

  // ===== 生命周期 / RPC =====

  function resetForStart() {
    cancelTimer()
    state.active = null
    state.pendingInitial = true
    state.initialDone = false
    state.initialFetchCount = 0
    state.delivered.clear()
    state.lastSendTimes = { user: {}, group: {} }
    state.sameSecond = { user: {}, group: {} }
    state.lastInfoAt = null
    state.infoNeedsRetry = false
    state.lastTokenAt = null
    state.lastNoticesAt = null
    state.noticesSig = ''
    state.infoRaw = null
    state.self = null
    state.token = null
    state.failCount = 0
    state.lastError = ''
  }

  async function start(args = {}) {
    state.pollInterval = normalizePoll(args.pollInterval != null ? args.pollInterval : args.pollIntervalMs)
    resetForStart()
    // Android：本地库为空时才做全量首爬；有缓存则只建 target-times 基线 + 按需拉当前会话。
    fullCrawl = typeof fullCrawlOption === 'function' ? !!(await fullCrawlOption()) : !!fullCrawlOption
    state.running = false
    state.online = false
    state.apiReachable = false
    state.sessionValid = false
    state.latencyMs = 0
    state.connState = 'connecting'
    emitStatus()

    // 探测登录态：浏览器也能从 /chat/info 是否返回 JSON 判断会话是否有效。
    let probe
    try {
      probe = await fetchInfo()
    } catch (e) {
      probe = { error: { code: 'network', message: (e && e.message) || '网络错误' } }
    }
    if (probe.error) {
      if (probe.error.code === 'session_invalid') {
        state.running = false
        noteSessionInvalid(probe.error.message)
        emit('oj-relogin', { state: 'rejected', lastError: probe.error.message })
        return { success: true, reason: 'not_logged_in' }
      }
      // 网络暂时不可用：照常启动，让调度器按失败重试并驱动重连横幅。
      state.running = true
      noteNetworkError(probe.error.message)
      reschedule(true)
      return { success: true, state: connStatusJson() }
    }

    applyInfo(probe.data)
    state.running = true
    state.sessionValid = true
    noteSuccess(0)
    reschedule(true)
    return { success: true, state: connStatusJson() }
  }

  function stop() {
    state.running = false
    cancelTimer()
    state.online = false
    state.apiReachable = false
    state.sessionValid = false
    state.latencyMs = 0
    state.connState = 'connecting'
    emitStatus()
    return { success: true }
  }

  function setVisibility(hidden) {
    state.hidden = !!hidden
    // 隐藏时立即按降频后的间隔重排；回到前台立即补一轮。
    reschedule(!state.hidden)
    return { success: true }
  }

  function setPollInterval(pollInterval) {
    state.pollInterval = normalizePoll(pollInterval)
    reschedule(false)
    return { success: true }
  }

  async function login({ username, md5pwd } = {}) {
    const body = new URLSearchParams()
    body.set('username', String(username || ''))
    body.set('password', String(md5pwd || ''))
    let res
    try {
      res = await fetchImpl(apiUrl('/api/login'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      })
    } catch (e) {
      return { error_code: -2, message: (e && e.message) || '网络异常' }
    }
    let data = null
    try {
      data = await res.json()
    } catch {
      return { error_code: -2, message: '登录响应异常' }
    }
    if (data && data.error_code === 1) {
      state.sessionValid = true
      state.apiReachable = true
      state.failCount = 0
      state.lastError = ''
      state.connState = 'ok'
      // 登录成功后立刻拉一次 info，让 snapshot 能给出 self（useChatLifecycle 依赖）。
      const info = await fetchInfo()
      if (!info.error) applyInfo(info.data)
      emitStatus()
    }
    return data || { error_code: -1 }
  }

  async function logout() {
    try {
      await fetchImpl(apiUrl('/logout'), { method: 'POST', credentials: 'include' })
    } catch {
      /* 服务端登出失败不影响本地状态重置 */
    }
    cancelTimer()
    state.running = false
    state.active = null
    state.pendingInitial = true
    state.initialDone = false
    state.delivered.clear()
    state.lastSendTimes = { user: {}, group: {} }
    state.sameSecond = { user: {}, group: {} }
    state.infoRaw = null
    state.self = null
    state.token = null
    state.noticesSig = ''
    state.failCount = 0
    state.lastError = ''
    state.sessionValid = false
    state.connState = 'connecting'
    emitStatus()
    return { success: true }
  }

  function snapshot() {
    const self = state.self || (state.infoRaw && state.infoRaw.user) || null
    return {
      self,
      status: connStatusJson(),
      token: state.token,
      lastSendTimes: { user: { ...state.lastSendTimes.user }, group: { ...state.lastSendTimes.group } },
      ranklistLoaded: false,
      initialDone: state.initialDone,
      initialFetchCount: state.initialFetchCount,
      seq: state.seq,
    }
  }

  async function info() {
    const r = await fetchInfo()
    if (r.error) {
      if (r.error.code === 'session_invalid') noteSessionInvalid(r.error.message)
      else noteNetworkError(r.error.message)
      return failResult(r.error.message, r.error.code)
    }
    applyInfo(r.data)
    return r.data
  }

  async function fetchChats(args = {}) {
    const kind = args.kind
    if (kind !== 'user' && kind !== 'group' && kind !== 'send_user') {
      return failResult('未知的会话类型：' + String(kind))
    }
    const cid = args.cid == null ? null : Number(args.cid)
    const take = Math.min(Math.max(1, Number(args.take) || DEFAULT_TAKE), PAGE_TAKE)
    const r = await collectMessages({
      kindParam: kind,
      cid,
      endMs: args.endMs == null ? now() : args.endMs,
      take,
      allowPage: args.allowPage !== false,
    })
    if (r.error) return handleFailure(r.error)
    const eventKind = kind === 'group' ? 'group' : 'user'
    if (r.chats.length) {
      emit('oj-chats', {
        seq: ++state.seq,
        kind: eventKind,
        id: cid == null ? 0 : cid,
        chats: r.chats,
        page: 'older',
        initial: false,
      })
    }
    return {
      success: true,
      chats: r.chats,
      oldestSendTime: r.oldestSendTime,
      hasMore: r.hasMore,
    }
  }

  async function send(args = {}) {
    // 参数名与 bridge.engineSend / rpc.rs 的 oj-send 对齐：{ type, targetId, msgObj }。
    // msgObj 在 bridge 里已被 JSON.stringify 成字符串；这里同时兼容对象形态与旧测试直接传 kind/cid/content。
    const kind = args.type || args.kind
    if (kind !== 'user' && kind !== 'group' && kind !== 'send_user') {
      return failResult('未知的会话类型：' + String(kind))
    }
    const cid = args.targetId != null ? Number(args.targetId) : args.cid == null ? null : Number(args.cid)
    let content = args.msgObj != null ? args.msgObj : args.content
    if (content == null) content = ''
    if (typeof content !== 'string') {
      const inner = content && typeof content === 'object' && content.content != null ? content.content : content
      content = typeof inner === 'string' ? inner : JSON.stringify(inner)
    }
    if (content.length > MAX_MSG_LENGTH) return failResult('消息内容过长')
    const t0 = now()
    const result = await requestJson('/chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: kind, target_id: cid, content }),
    })
    if (!result.ok) return handleFailure(result)
    const data = result.data || {}
    if (data.success === false) {
      const serverMsg = data.message
        || (data.err && typeof data.err === 'object' ? data.err.message : (typeof data.err === 'string' ? data.err : ''))
        || (data.error && typeof data.error === 'object' ? data.error.message : (typeof data.error === 'string' ? data.error : ''))
        || data.error_message
        || data.msg
      return failResult(serverMsg || '发送失败', 'bad_response')
    }
    const chats = Array.isArray(data.chats) ? data.chats : data.chat ? [data.chat] : []
    const token = tokenFromResponse(data)
    if (chats.length) {
      emit('oj-chats', {
        seq: ++state.seq,
        kind: kind === 'group' ? 'group' : 'user',
        id: cid == null ? 0 : cid,
        chats,
        page: 'new',
        initial: false,
      })
      // 自己发的消息立刻推进基线，避免下一轮 target-times 把它再拉一次。
      const first = chats[0]
      const peerId = kind === 'group' ? cid : Number(first && (first.receiver_id || first.sender_id))
      const sec = chatSendTime(first)
      if (peerId && sec) {
        const kindName = kind === 'group' ? 'group' : 'user'
        if (sec > (state.lastSendTimes[kindName][peerId] || 0)) state.lastSendTimes[kindName][peerId] = sec
      }
    }
    if (token) applyToken(token)
    noteSuccess(now() - t0)
    return { success: true, chats, token }
  }

  async function refreshToken() {
    const r = await fetchTokenRaw()
    if (r.error) return handleFailure(r.error)
    applyToken(r.token)
    return r.token
  }

  async function fetchNotices(args = {}) {
    const result = await requestJson('/notices')
    if (!result.ok) return handleFailure(result)
    const notices = normalizeNotices(result.data)
    state.lastNoticesAt = now()
    const sig = JSON.stringify(notices)
    if (sig !== state.noticesSig || args.silent === false) {
      state.noticesSig = sig
      emit('oj-notices', { notices, updatedAt: new Date(now()).toISOString() })
    }
    return { success: true, notices }
  }

  async function setNotice(args = {}) {
    const id = Number(args.id)
    const field = args.field === 'noticed' ? 'noticed' : 'checked'
    if (!id) return failResult('通知 id 无效')
    const flag = args.value ? '1' : ''
    let res
    try {
      res = await fetchImpl(apiUrl(`/notice/${id}/${field}/${flag}`), { credentials: 'include' })
    } catch (e) {
      return handleFailure({ code: 'network', message: (e && e.message) || '网络错误' })
    }
    if (!res || !res.ok) {
      return handleFailure({ code: res && (res.status === 401 || res.status === 403) ? 'session_invalid' : 'network', message: `HTTP ${res && res.status}` })
    }
    emit('oj-notice-updated', { id, field, value: !!args.value })
    return { success: true }
  }

  async function reconnect() {
    // 与桌面端 onReconnect 一致：立即回到 connecting，等一次真实探测结果再更新。
    state.failCount = 0
    state.online = false
    state.apiReachable = false
    state.sessionValid = false
    state.latencyMs = 0
    state.lastError = ''
    state.connState = 'connecting'
    emitStatus()
    reschedule(true)
    return { success: true, status: connStatusJson() }
  }

  async function ranklist(args = {}) {
    const page = Math.max(1, Number(args.page) || 1)
    let res
    try {
      res = await fetchImpl(apiUrl(`/ranklist?page=${page}`), { credentials: 'include' })
    } catch (e) {
      return handleFailure({ code: 'network', message: (e && e.message) || '网络错误' })
    }
    if (!res || !res.ok) {
      return handleFailure({ code: res && (res.status === 401 || res.status === 403) ? 'session_invalid' : 'network', message: `HTTP ${res && res.status}` })
    }
    let html = ''
    try {
      html = await res.text()
    } catch {
      return handleFailure({ code: 'bad_response', message: '排行榜响应读取失败' })
    }
    const parsed = parseRanklist(html, page)
    if (parsed.error) return handleFailure(parsed.error)
    return { success: true, users: parsed.users, page, hasNext: parsed.hasNext }
  }

  async function groupAction(body) {
    const result = await requestJson('/chat/group', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    if (!result.ok) return handleFailure(result)
    if (result.data && result.data.success === false) return failResult(result.data.message || result.data.err || '操作失败', 'bad_response')
    // 群操作会改变会话结构：延迟一拍刷新 info（与主进程引擎的 600ms 去抖刷新对应）。
    setTimeoutImpl(() => {
      if (state.running) refreshInfoQuiet()
    }, 600)
    return result.data || { success: true }
  }

  async function addFriend(args = {}) {
    const uid = Number(args.uid)
    if (!uid) return failResult('uid 无效')
    const result = await requestJson(`/user/${uid}/friend/json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: args.q || '' }),
    })
    if (!result.ok) return handleFailure(result)
    return result.data || { success: true }
  }

  async function fetchUsers() {
    const result = await requestJson('/chat/users')
    if (!result.ok) return handleFailure(result)
    const data = result.data
    if (!data || data.success === false) {
      return failResult((data && (data.message || data.error)) || '拉取用户列表失败', 'bad_response')
    }
    return { success: true, users: Array.isArray(data.users) ? data.users : [] }
  }

  // 与主进程 rpcEditProfile / client.editProfile 同语义：表单提交，兼容自建后端 JSON 与官方 OJ 的 user_edit HTML。
  async function editProfile(args = {}) {
    const uid = Number(args.uid) || Number(state.self && state.self.id) || 0
    if (!(uid > 0)) return failResult('oj-edit-profile 缺少 uid', 'invalid_args')
    const params = new URLSearchParams()
    if (args.nickname !== undefined) params.set('nickname', String(args.nickname))
    if (args.information !== undefined) params.set('information', String(args.information))
    if (args.email !== undefined) params.set('email', String(args.email))
    if (args.newPasswordHash) {
      params.set('old_password', String(args.oldPasswordHash || ''))
      params.set('new_password', String(args.newPasswordHash))
    }
    let res
    try {
      res = await fetchImpl(apiUrl(`/user/${uid}/edit`), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      })
    } catch (e) {
      return handleFailure({ code: 'network', message: (e && e.message) || '保存失败' })
    }
    if (res.status === 401 || res.status === 403) {
      return handleFailure({ code: 'session_invalid', message: `保存失败（HTTP ${res.status}）` })
    }
    const ctype = String((res.headers && res.headers.get('content-type')) || '').toLowerCase()
    if (ctype.includes('application/json')) {
      let data = null
      try {
        data = await res.json()
      } catch {
        return failResult('保存响应解析失败', 'bad_response')
      }
      if (!res.ok || !data || data.success === false) {
        return failResult((data && (data.error || data.message)) || `保存失败（HTTP ${res.status}）`, 'bad_request')
      }
      return { success: true, user: data.user || null, passwordChanged: !!data.passwordChanged }
    }
    // 官方 OJ 渲染 HTML（user_edit.ejs）：提取 .ui.error.message 文本，为空即成功。
    let text = ''
    try {
      text = await res.text()
    } catch {
      return failResult('保存响应读取失败', 'bad_response')
    }
    if (!res.ok) return failResult(`保存失败（HTTP ${res.status}）`, 'bad_request')
    const m = text.match(/class="ui\s+error\s+message"[^>]*>([\s\S]*?)<\/div>/i)
    if (m) {
      const cleaned = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      if (cleaned) return failResult(cleaned, 'bad_request')
    }
    return { success: true, user: null, passwordChanged: !!args.newPasswordHash }
  }

  async function imageProxy(args = {}) {
    const url = String(args.url || '')
    if (!url) return { ok: false, error: 'url 为空' }
    // 同源图片浏览器本来就能直接加载，不需要代理；跨域图片交给 <img> 的原始 URL。
    const sameOrigin = url.startsWith('/') || (typeof location !== 'undefined' && url.startsWith(location.origin))
    if (sameOrigin) return { ok: true, dataUrl: url }
    return { ok: false, error: '跨域图片无法在浏览器内代理' }
  }

  // ===== RPC 分发（方法名与 主进程引擎 RPC 的 oj_dispatch 保持一致） =====

  const handlers = {
    'oj-start': (args) => start(args),
    'oj-stop': () => stop(),
    'oj-set-visibility': (args) => setVisibility(args.hidden),
    // 网页版轻量策略：渲染层告知当前打开的会话，引擎只对它拉消息。
    'oj-set-active': (args) => setActive(args),
    'oj-set-poll-interval': (args) => setPollInterval(args.ms != null ? args.ms : args.pollInterval),
    'oj-login': (args) => login(args),
    'oj-logout': () => logout(),
    'oj-snapshot': () => snapshot(),
    'oj-info': () => info(),
    'oj-fetch-chats': (args) => fetchChats(args),
    'oj-send': (args) => send(args),
    'oj-send-token-refresh': () => refreshToken(),
    'oj-notices-fetch': (args) => fetchNotices(args),
    'oj-notice-set': (args) => setNotice(args),
    'oj-reconnect': () => reconnect(),
    'oj-ranklist': (args) => ranklist(args),
    'oj-group-action': (args) => groupAction(args.body),
    'oj-friends': (args) => addFriend(args),
    'oj-users': () => fetchUsers(),
    'oj-edit-profile': (args) => editProfile(args),
    'image-proxy': (args) => imageProxy(args),
    // 网页版没有 webstore 文件，导出返回 null 让调用方跳过即可。
    'webstore-export': async () => null,
  }

  async function rpc(method, args = {}) {
    const handler = handlers[method]
    if (!handler) {
      // 未知方法只作为业务失败返回，不能标记成网络故障：可选能力缺失不应拖垮整体连接状态。
      return failResult(`网页版引擎不支持 RPC ${method}`, 'unsupported')
    }
    try {
      return await handler(args || {})
    } catch (e) {
      const err = { code: 'network', message: (e && e.message) || `RPC ${method} 失败` }
      noteNetworkError(err.message)
      return failResult(err.message, err.code)
    }
  }

  /** 订阅引擎事件：与 bridge.js 的 subscribeEngine 语义一致，返回 close（带 ready）。 */
  function subscribe(handler, { onOpen, onError } = {}) {
    if (typeof handler !== 'function') {
      const close = () => {}
      close.ready = Promise.resolve()
      return close
    }
    let closed = false
    const wrapped = (name, payload) => {
      if (closed) return
      try {
        handler(name, payload)
      } catch (e) {
        console.error(`[web-engine] 事件处理失败 ${name}：`, e)
      }
    }
    subscribers.add(wrapped)
    try {
      onOpen?.()
    } catch (e) {
      onError?.(e)
    }
    const close = () => {
      if (closed) return
      closed = true
      subscribers.delete(wrapped)
    }
    close.ready = Promise.resolve()
    return close
  }

  return {
    rpc,
    subscribe,
    // 供单测与调试使用：直接触发一次启动，等价于 rpc('oj-start')。
    start,
    nextDelay,
    isRunning: () => state.running,
    whenIdle: () => tickPromise,
    snapshot,
    dispose() {
      state.running = false
      cancelTimer()
      subscribers.clear()
    },
  }
}

/** 解析 OJ 排行榜 HTML（主进程引擎在 ranklist.js 用零依赖 parser 做同一件事）。 */
function parseRanklist(html, page) {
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
  // 分页：pager 里出现 page=N+1 或「下一页」就认为还有；没有 pager 时按本页是否有数据判断。
  const hasNext = new RegExp(`[?&]page=${page + 1}(?:[^0-9]|$)`).test(text) || /下一页/.test(text) || (users.length > 0 && !/[?&]page=/.test(text))
  return { users, hasNext }
}

function stripTags(html) {
  return String(html).replace(/<[^>]*>/g, '')
}
