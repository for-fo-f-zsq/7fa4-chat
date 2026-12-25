// Web / Android engine backend: assembles core/* pure-ESM modules and preserves
// the exact RPC & oj-* event contract expected by src/renderer/src/engine/bridge.js.
//
// Supported strategies:
// - 'web-lite' (default): baseline-only initial sync + active-convo incremental pull + oj-times for list ordering.
// - 'android-full': full-crawl initial sync when baselines are empty + full-convo incremental pull + optional baseline persistence.
//
// All network, timer, storage, and image-proxy dependencies are injectable for Node unit testing.

import { LIMITS, normalizePoll } from './core/protocol.js'
import { createHttpClient } from './core/http-client.js'
import { splitBaselines } from './core/sync-state.js'
import { failResult, createStatusTracker } from './web/web-engine-status.js'
import { createBaselinesAdapter } from './web/web-engine-baselines.js'
import { createWebSync } from './web/web-engine-sync.js'
import { createWebRpcHandlers } from './web/web-engine-rpc.js'

const nowDefault = () => Date.now()

/**
 * Create the Web / Android engine backend.
 *
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] fetch-compatible HTTP implementation
 * @param {Function} [options.httpFetch] alias for fetchImpl
 * @param {Function} [options.imageProxyFetch] optional custom fetcher for cross-origin image-proxy (e.g. CapacitorHttp)
 * @param {Function} [options.now] millisecond clock
 * @param {Function} [options.setTimeoutImpl]
 * @param {Function} [options.clearTimeoutImpl]
 * @param {string} [options.baseUrl] static base URL (empty for same-origin web deployments)
 * @param {Function} [options.getBaseUrl] dynamic base URL resolver (e.g. Android server switcher)
 * @param {string} [options.scope] optional /chat/target-times scope param
 * @param {'web-lite'|'android-full'|Function} [options.strategy] sync strategy (or async resolver)
 * @param {boolean|Function} [options.fullCrawl] legacy alias: true -> 'android-full', false -> 'web-lite'
 * @param {{ loadBaselines?: Function, saveBaselines?: Function, clearBaselines?: Function }} [options.baselineStorage]
 */
export function createWebEngine(options = {}) {
  const httpFetch = options.httpFetch || options.fetchImpl || ((url, init) => fetch(url, init))
  const imageProxyFetch = typeof options.imageProxyFetch === 'function' ? options.imageProxyFetch : null
  const now = options.now || nowDefault
  const setTimeoutImpl = options.setTimeoutImpl || ((fn, delay) => setTimeout(fn, delay))
  const clearTimeoutImpl = options.clearTimeoutImpl || ((id) => clearTimeout(id))
  const scope = options.scope || ''

  const strategyOption = options.strategy
  const fullCrawlOption = options.fullCrawl
  let strategy = strategyOption === 'android-full'
    ? 'android-full'
    : (strategyOption === 'web-lite' ? 'web-lite' : (fullCrawlOption ? 'android-full' : 'web-lite'))

  const isFullStrategy = () => strategy === 'android-full'

  const client = createHttpClient({
    httpFetch,
    baseUrl: options.baseUrl,
    getBaseUrl: options.getBaseUrl,
    scope,
    now,
  })

  const state = {
    running: false,
    disposed: false,
    hidden: false,
    pollInterval: LIMITS.DEFAULT_POLL_MS,
    failCount: 0,
    online: true,
    apiReachable: true,
    sessionValid: false,
    latencyMs: 0,
    lastSyncAt: 0,
    lastError: '',
    connState: 'connecting',
    self: null,
    selfUid: 0,
    infoRaw: null,
    infoFp: '',
    token: null,
    timeLimit: LIMITS.DEFAULT_TIME_LIMIT,
    lengthLimit: LIMITS.MAX_MSG_LENGTH,
    initialDone: false,
    initialFetchCount: 0,
    forceFull: false,
    forceTick: false,
    lastSendTimes: new Map(), // 'u:<id>' / 'g:<id>' -> sec
    sameSecond: new Map(),
    backfill: new Set(),
    delivered: new Set(),
    seq: 0,
    timerId: null,
    infoRefreshTimer: null,
    active: null,
    pendingInitial: false,
    round: 0,
    lastInfoAt: null,
    infoNeedsRetry: false,
    lastTokenAt: null,
    lastNoticesAt: null,
    notices: [],
    noticesSig: '',
    noticesUpdatedAt: 0,
  }

  const subscribers = new Set()
  let tickPromise = Promise.resolve()

  function emit(name, payload) {
    for (const handler of subscribers) {
      try {
        handler(name, payload)
      } catch (e) {
        console.error(`[web-engine] 事件处理失败 ${name}：`, e)
      }
    }
  }

  function emitError(scopeName, code, message) {
    emit('oj-error', {
      scope: scopeName,
      code: code || 'network',
      message: message || '请求失败',
    })
  }

  const status = createStatusTracker({ state, now, emit, emitError })
  const baselines = createBaselinesAdapter({ state, baselineStorage: options.baselineStorage })
  const sync = createWebSync({ state, client, now, emit, emitError, status, baselines, isFullStrategy })

  const { connStatusJson, emitStatus, noteSuccess, noteNetworkError, noteSessionInvalid, applyInfo } = status

  // ===== Tracked timers & scheduler =====

  function cancelTimer() {
    if (state.timerId != null) {
      clearTimeoutImpl(state.timerId)
      state.timerId = null
    }
  }

  function clearInfoRefreshTimer() {
    if (state.infoRefreshTimer != null) {
      clearTimeoutImpl(state.infoRefreshTimer)
      state.infoRefreshTimer = null
    }
  }

  function scheduleInfoRefresh(delay = LIMITS.INFO_REFRESH_DEBOUNCE_MS) {
    clearInfoRefreshTimer()
    state.infoRefreshTimer = setTimeoutImpl(() => {
      state.infoRefreshTimer = null
      if (state.running && !state.disposed) {
        void sync.refreshInfoQuiet().catch(() => {})
      }
    }, Math.max(0, Number(delay) || 0))
  }

  function nextDelay() {
    if (!state.running) return 0
    if (state.failCount >= LIMITS.FAIL_COUNT_THRESHOLD) return LIMITS.FAILED_POLL_MS
    if (state.hidden) return Math.max(state.pollInterval, LIMITS.HIDDEN_POLL_MS)
    return state.pollInterval
  }

  function scheduleNext(delay) {
    if (!state.running || state.disposed) return
    state.timerId = setTimeoutImpl(() => {
      state.timerId = null
      if (!state.running || state.disposed) return
      tickPromise = sync.runTick()
        .catch((e) => console.warn('[web-engine] tick 失败：', e))
        .then(() => {
          if (!state.running || state.disposed) return
          const immediate = state.forceTick
          state.forceTick = false
          scheduleNext(immediate ? 0 : nextDelay())
        })
    }, Math.max(0, delay))
  }

  function reschedule(immediate) {
    cancelTimer()
    if (!state.running || state.disposed) return
    scheduleNext(immediate ? 0 : nextDelay())
  }

  async function resolveStrategy() {
    if (typeof strategyOption === 'function') {
      const s = await strategyOption()
      strategy = s === 'android-full' ? 'android-full' : 'web-lite'
      return strategy
    }
    if (strategyOption === 'android-full' || strategyOption === 'web-lite') {
      strategy = strategyOption
      return strategy
    }
    if (typeof fullCrawlOption === 'function') {
      strategy = (await fullCrawlOption()) ? 'android-full' : 'web-lite'
      return strategy
    }
    strategy = fullCrawlOption ? 'android-full' : 'web-lite'
    return strategy
  }

  // ===== Lifecycle =====

  function clearSessionData() {
    state.active = null
    state.pendingInitial = true
    state.initialDone = false
    state.forceFull = false
    state.forceTick = false
    state.delivered.clear()
    state.lastSendTimes.clear()
    state.sameSecond.clear()
    state.backfill.clear()
    state.infoRaw = null
    state.infoFp = ''
    state.self = null
    state.selfUid = 0
    state.token = null
    state.notices = []
    state.noticesSig = ''
    state.noticesUpdatedAt = 0
    state.failCount = 0
    state.lastError = ''
  }

  function resetForStart() {
    cancelTimer()
    clearInfoRefreshTimer()
    clearSessionData()
    state.initialFetchCount = 0
    state.lastInfoAt = null
    state.infoNeedsRetry = false
    state.lastTokenAt = null
    state.lastNoticesAt = null
    state.timeLimit = LIMITS.DEFAULT_TIME_LIMIT
    state.lengthLimit = LIMITS.MAX_MSG_LENGTH
    state.round = 0
  }

  function snapshot() {
    const self = state.self || (state.infoRaw && state.infoRaw.user) || null
    return {
      self,
      status: connStatusJson(),
      token: state.token,
      lastSendTimes: splitBaselines(state.lastSendTimes),
      ranklistLoaded: false,
      initialDone: state.initialDone,
      initialFetchCount: state.initialFetchCount,
      seq: state.seq,
    }
  }

  async function start(args = {}) {
    if (state.disposed) return failResult('引擎已释放', 'internal')
    const rawPoll = args && typeof args === 'object'
      ? (args.pollInterval != null ? args.pollInterval : args.pollIntervalMs)
      : args
    const forceFull = !!(args && typeof args === 'object' && args.forceFull)
    state.pollInterval = normalizePoll(rawPoll)

    // Idempotent oj-start: re-emit oj-info & oj-initial-done without resetting active session.
    if (state.running && !forceFull) {
      emitStatus()
      if (state.infoRaw) emit('oj-info', state.infoRaw)
      if (state.initialDone) {
        emit('oj-initial-done', { ok: true, totalFetched: state.initialFetchCount })
      }
      return { success: true, state: connStatusJson(), snapshot: snapshot() }
    }

    if (forceFull) {
      cancelTimer()
      clearInfoRefreshTimer()
      if (state.selfUid) await baselines.clear(state.selfUid)
      state.lastSendTimes.clear()
      state.sameSecond.clear()
      state.backfill.clear()
      state.delivered.clear()
      state.forceFull = true
      state.initialDone = false
      state.initialFetchCount = 0
      state.pendingInitial = true
      state.running = true
      emitStatus()
      reschedule(true)
      return { success: true, state: connStatusJson(), snapshot: snapshot() }
    }

    resetForStart()
    await resolveStrategy()
    state.running = false
    state.online = false
    state.apiReachable = false
    state.sessionValid = false
    state.latencyMs = 0
    state.connState = 'connecting'
    emitStatus()

    let probe
    try {
      probe = await client.fetchInfo()
    } catch (e) {
      probe = { ok: false, code: 'network', message: (e && e.message) || '网络错误' }
    }
    if (!probe.ok) {
      if (probe.code === 'session_invalid') {
        state.running = false
        noteSessionInvalid(probe.message, 'init')
        emit('oj-relogin', { state: 'rejected', lastError: probe.message })
        return { success: true, reason: 'not_logged_in' }
      }
      state.running = true
      noteNetworkError(probe.message)
      emitError('init', probe.code === 'network' ? 'network' : 'bad_response', probe.message)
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
    clearInfoRefreshTimer()
    if (isFullStrategy() && state.lastSendTimes.size > 0) void baselines.persist()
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
    reschedule(!state.hidden)
    return { success: true }
  }

  function setActive(args = {}) {
    const kind = args.kind === 'group' ? 'group' : args.kind === 'user' ? 'user' : null
    const id = kind && args.id != null ? Number(args.id) : null
    state.active = id ? { kind, id } : null
    return { success: true }
  }

  function setPollInterval(pollInterval) {
    state.pollInterval = normalizePoll(pollInterval)
    reschedule(false)
    return { success: true }
  }

  async function login({ username, md5pwd } = {}) {
    const data = await client.login({ username, md5pwd })
    if (data && data.error_code === 1) {
      state.sessionValid = true
      state.apiReachable = true
      state.failCount = 0
      state.lastError = ''
      state.connState = 'ok'
      const infoRes = await client.fetchInfo()
      if (infoRes.ok) applyInfo(infoRes.data)
      emitStatus()
    }
    return data || { error_code: -1 }
  }

  async function logout() {
    try { await client.logout() } catch { /* ignore server logout error */ }
    cancelTimer()
    clearInfoRefreshTimer()
    if (state.selfUid) await baselines.clear(state.selfUid)
    state.running = false
    clearSessionData()
    state.sessionValid = false
    state.connState = 'connecting'
    emitStatus()
    return { success: true }
  }

  // ===== RPC dispatch & subscription =====

  const handlers = createWebRpcHandlers({
    state,
    client,
    now,
    emit,
    status,
    sync,
    imageProxyFetch,
    scheduleInfoRefresh,
    reschedule,
    lifecycle: { start, stop, setVisibility, setActive, setPollInterval, login, logout, snapshot },
  })

  async function rpc(method, args = {}) {
    const handler = handlers[method]
    if (!handler) return failResult(`网页版引擎不支持 RPC ${method}`, 'unsupported')
    try {
      return await handler(args || {})
    } catch (e) {
      const err = { code: 'network', message: (e && e.message) || `RPC ${method} 失败` }
      noteNetworkError(err.message)
      return failResult(err.message, err.code)
    }
  }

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
    try { onOpen?.() } catch (e) { onError?.(e) }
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
    start,
    nextDelay,
    isRunning: () => state.running,
    whenIdle: () => tickPromise,
    snapshot,
    dispose() {
      state.disposed = true
      state.running = false
      cancelTimer()
      clearInfoRefreshTimer()
      subscribers.clear()
    },
  }
}
