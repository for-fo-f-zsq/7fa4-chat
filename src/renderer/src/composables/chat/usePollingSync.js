import { reactive, computed, watch } from 'vue'
import { store, updateConnStatus } from '../../store.js'
import { setRanklistReady } from '../../utils/users.js'
// 桌面端唯一数据通道：主进程 OJ 引擎（RPC + SSE 事件）。
// web / Android 的 HTTP 轮询（safeFetch / tryLogin、/chat/chat、/chat/info、/chat/target-times …）已整体移除，
// 增量、回补、token 续期、通知刷新、可见性降频全部由 主进程调度器负责，渲染层只消费事件。
import {
  isEngineMode,
  rpcMaybe,
  ensureEngineStarted,
  restartEngine,
  engineInfo,
  engineSnapshot,
  engineReconnect,
} from '../../engine/bridge.js'
import {
  createChatsApplier,
  applyStatus as applyEngineStatus,
  applyToken as applyEngineToken,
  applyNotices as applyEngineNotices,
  applyNoticeUpdated as applyEngineNoticeUpdated,
  applyRelogin as applyEngineRelogin,
  applyError as applyEngineError,
} from '../../engine/apply.js'
import { recordEvent, recordStage, recordStatus } from '../../engine/diagnostics.js'
import { getRuntimeProfile, hasCap } from '../../platform/capabilities.js'
import { createEngineEvents } from './polling/engineEvents.js'
import { createConvoLoader } from './polling/convoLoader.js'
import { createInfoSync } from './polling/infoSync.js'
import { resetChatStore, performLogout } from './polling/sessionReset.js'

let activePollingApi = null

export function triggerReconnectNow() {
  return activePollingApi?.reconnectNow?.()
}

export function triggerCheckConnection() {
  return activePollingApi?.checkConnection?.()
}

/**
 * 桌面端连接状态、引擎事件装配与历史记录补拉、退出清理。
 * 所有数据同步都来自主进程引擎事件，这里不再有定时器 / fetch 轮询。
 */
export function usePollingSync({
  getPage,
  getSetting,
  persistence,
  notifications,
  postGroup,
  onTokenInfo,
}) {
  const isEngine = isEngineMode()
  let enginePollIntervalStop = null
  let lastLoggedStatusState = ''
  let lastInfoAt = 0
  let infoLoopRunning = false
  let initialSynced = false
  let failCount = 0

  // 兼容接口：webExhausted 表示引擎已确认该会话没有更早历史；webLoadingOlder 表示补拉进行中。
  const webExhausted = reactive(new Set())
  const webLoadingOlder = new Set()

  const setConnStatus = (patch, opts) => updateConnStatus(patch, opts)
  const isCurrentConvo = (kind, id) => {
    const { pageType, pageId } = getPage()
    return pageId != null && Number(pageId) === Number(id) && pageType === kind
  }

  const applyEngineChats = createChatsApplier({
    isCurrentConvo,
    getSetting,
    notifications,
    persistence,
  })
  const infoSync = createInfoSync({ store, isEngine, isCurrentConvo, persistence, postGroup })
  const convoLoader = createConvoLoader({
    store,
    isEngine,
    isCurrentConvo,
    webExhausted,
    applyEngineChats,
    setConnStatus,
  })
  const engineEvents = createEngineEvents({
    store,
    isEngine,
    applyEngineChats,
    onEvent: handleEngineEvent,
    onInfo: (payload) => {
      lastInfoAt = Date.now()
      void infoSync.update(payload)
    },
  })

  function handleEngineEvent(name, payload) {
    switch (name) {
      case 'oj-status': {
        recordStatus(payload)
        const st = (payload && payload.state) || ''
        if (st && st !== lastLoggedStatusState) {
          lastLoggedStatusState = st
          recordEvent('oj-status', st + (payload.lastError ? ` (${payload.lastError})` : ''))
        }
        applyEngineStatus(payload, setConnStatus)
        // /chat/users 不随每轮 oj-status ok 拉取；两个引擎都在每 5 轮的 oj-info 里触发 update() → fetchServerUserList()。
        break
      }
      case 'oj-info': engineEvents.onEngineInfo(payload); break
      case 'oj-chats': engineEvents.onEngineChats(payload); break
      case 'oj-times': {
        // 网页版：非当前会话只有时间变化，用它更新列表排序（不拉消息）。
        for (const t of (payload && payload.times) || []) {
          if (!t || !t.id) continue
          const target = t.kind === 'group' ? store.groups?.[t.id] : store.users?.[t.id]
          if (target && t.sec > (target.lastSendTime || 0)) target.lastSendTime = t.sec
        }
        break
      }
      case 'oj-initial-done': engineEvents.onEngineInitialDone(payload); break
      case 'oj-token': applyEngineToken(payload, onTokenInfo); break
      case 'oj-notices': applyEngineNotices(payload && payload.notices, { silent: true }); break
      case 'oj-notice-updated': applyEngineNoticeUpdated(payload); break
      case 'oj-relogin':
        recordEvent('oj-relogin', (payload && payload.lastError) || '会话失效')
        applyEngineRelogin(payload, setConnStatus)
        break
      case 'oj-error':
        recordEvent('oj-error', (payload && payload.message) || '引擎错误')
        applyEngineError(payload, setConnStatus)
        break
      default: break
    }
  }

  async function refreshNotices(opts = {}) {
    if (!store.logined) {
      store.notices = (store.notices || []).filter((n) => n._isTest && !n.noticed && !n.checked)
      return { ok: false, notices: [] }
    }
    const r = await rpcMaybe('oj-notices-fetch', { silent: opts.silent !== false })
    if (r && r.success) return applyEngineNotices(r.notices, { silent: opts.silent !== false })
    return { ok: false, notices: store.notices || [] }
  }

  async function runInitialSync(infoResult) {
    await infoSync.update(infoResult)
    lastInfoAt = Date.now()
    setConnStatus({
      lastInfoAt,
      lastSyncAt: Date.now(),
      state: 'ok',
      sessionValid: true,
      apiReachable: true,
      failCount: 0,
      lastError: '',
    }, { sample: 'force', forceEvent: true, title: '初始同步完成' })
    recordStage('同步历史消息', '等待引擎推送消息批次…')
    // 网页版首屏只做 info + target-times 基线，不等待「全量爬取完成」事件；
    // 桌面：只认本会话的 oj-initial-done，不认快照遗留的 initialDone（否则 ranklist 会抢首爬）。
    const initialOk = !getRuntimeProfile().isNative ? true : await engineEvents.waitInitialDone(120000, { allowSnapshot: false })
    store.initializing = false
    if (initialOk) recordStage('初始同步完成')
    if (hasCap('canFetchUsers')) {
      setRanklistReady(false)
      void infoSync.fetchServerUserList()
    } else {
      setRanklistReady(true)
    }
  }

  async function startInfoLoop(prefetchedInfo = null) {
    if (!isEngine || !store.logined || infoLoopRunning) return
    infoLoopRunning = true
    failCount = 0
    initialSynced = false
    lastLoggedStatusState = ''
    store.fetchNewCount = 0
    setRanklistReady(false)
    engineEvents.resetInitialState()
    engineEvents.bindVisibilityWake()
    await engineEvents.ensureSubscribed()
    if (!infoLoopRunning) { store.initializing = false; return }
    enginePollIntervalStop = watch(
      () => store.setting && store.setting.pollInterval,
      (ms) => {
        if (store.logined && ms) rpcMaybe('oj-set-poll-interval', { ms: Number(ms) || 1000 })
      },
    )
    try {
      recordStage('启动同步引擎')
      await ensureEngineStarted({ pollInterval: getSetting().pollInterval })
      if (!infoLoopRunning) { store.initializing = false; return }
      recordStage('等待服务端首轮数据')
      const hasFullInfo = prefetchedInfo && prefetchedInfo.success &&
        (Array.isArray(prefetchedInfo.friends) || Array.isArray(prefetchedInfo.groups))
      const info = hasFullInfo ? prefetchedInfo : await engineEvents.waitInfo()
      if (!infoLoopRunning) { store.initializing = false; return }
      if (info && info.success) {
        failCount = 0
        store.netError = false
        store.online = true
        await runInitialSync(info)
        initialSynced = true
        refreshNotices({ silent: true })
      } else {
        failCount = 1
        recordStage('等待服务端响应超时', '已等待 8 秒')
        store.netError = true
        setConnStatus({
          failCount,
          online: navigator.onLine,
          apiReachable: false,
          sessionValid: true,
          state: navigator.onLine ? 'reconnecting' : 'offline',
          lastError: '等待 主进程引擎同步超时',
        })
        store.initializing = false
      }
    } catch (e) {
      failCount = 1
      recordStage('引擎启动失败', (e && e.message) || '')
      store.netError = true
      setConnStatus({
        failCount,
        online: navigator.onLine,
        apiReachable: false,
        state: navigator.onLine ? 'reconnecting' : 'offline',
        lastError: (e && e.message) || '引擎启动失败',
      })
      store.initializing = false
    }
  }

  const canLoadOlder = computed(() => {
    const { pageType, pageId } = getPage()
    if (pageId == null) return false
    return !webExhausted.has((pageType === 'group' ? 'g:' : 'u:') + pageId)
  })

  /** 兼容接口：引擎模式下唤醒由主进程调度器内部完成。 */
  function wakePoll() {}

  function resetInfoTimestamp() {
    lastInfoAt = 0
    setConnStatus({ retryCooldownUntil: 0 })
  }

  function stopPolling() {
    engineEvents.unsubscribe()
    if (enginePollIntervalStop) {
      enginePollIntervalStop()
      enginePollIntervalStop = null
    }
    engineEvents.cancelWaiters()
    infoLoopRunning = false
    engineEvents.unbindVisibilityWake()
    wakePoll()
  }

  async function checkConnection() {
    setConnStatus({ online: navigator.onLine })
    const snap = await engineSnapshot()
    if (snap && snap.status) {
      applyEngineStatus({ ...snap.status, lastError: snap.status.lastError || '' }, setConnStatus)
      if (snap.status.state === 'ok') {
        lastInfoAt = Date.now()
        failCount = 0
        store.netError = false
        store.online = true
      }
    } else {
      store.netError = true
      setConnStatus({
        state: navigator.onLine ? 'reconnecting' : 'offline',
        online: navigator.onLine,
        apiReachable: false,
        lastError: '主进程引擎未响应',
      }, { sample: 'force' })
    }
    return { ...(store.connStatus || {}) }
  }

  async function reconnectNow() {
    resetInfoTimestamp()
    setConnStatus({
      state: 'connecting',
      online: navigator.onLine,
      lastError: '',
    }, { forceEvent: true, title: '手动发起重连' })
    const r = await engineReconnect()
    if (r && r.status) {
      applyEngineStatus(r.status, setConnStatus)
    } else {
      setConnStatus({
        state: navigator.onLine ? 'reconnecting' : 'offline',
        online: navigator.onLine,
        apiReachable: false,
        lastError: '重连失败',
      }, { sample: 'force' })
    }
    if (!initialSynced && infoLoopRunning) {
      const info = await engineEvents.waitInfo(8000, { fresh: true })
      if (info && info.success) {
        await runInitialSync(info)
        initialSynced = true
      }
    }
    return { ok: store.connStatus?.state === 'ok', connStatus: { ...(store.connStatus || {}) } }
  }

  async function refreshInfo() {
    const info = await engineInfo()
    if (info && info.success) {
      engineEvents.setLastInfo(info)
      lastInfoAt = Date.now()
      await infoSync.update(info)
      return info
    }
    const cached = engineEvents.getLastInfo()
    if (cached) await infoSync.update(cached)
    return cached
  }

  /** 清缓存重载：清空本地 store 后显式重启引擎（触发一轮完整初始同步并重推事件）。 */
  async function clearCacheAndReload() {
    store.initializing = true
    store.fetchNewCount = 0
    persistence.resetLoadedUid()
    setRanklistReady(false)
    engineEvents.resetInitialState()
    try {
      resetChatStore(store)
      webExhausted.clear()
      await engineEvents.ensureSubscribed()
      await restartEngine({ pollInterval: getSetting().pollInterval, forceFull: true })
      const info = await engineEvents.waitInfo(8000, { fresh: true })
      if (info && info.success) {
        await runInitialSync(info)
        initialSynced = true
        refreshNotices({ silent: true })
      }
    } catch (e) {
      console.warn('[engine] 清缓存重载失败：', e)
    } finally {
      store.initializing = false
    }
  }

  function logout(toLogin = false, clearCred = false) {
    return performLogout({
      store,
      persistence,
      webExhausted,
      stopPolling,
      setConnStatus,
      toLogin,
      clearCred,
    })
  }

  const api = {
    webExhausted,
    webLoadingOlder,
    canLoadOlder,
    startInfoLoop,
    stopPolling,
    wakePoll,
    resetInfoTimestamp,
    loadConversationLite: convoLoader.loadConversationLite,
    setActiveConversation: convoLoader.setActiveConversation,
    loadOlderLite: convoLoader.loadOlderLite,
    reconnectNow,
    checkConnection,
    refreshInfo,
    clearCacheAndReload,
    logout,
  }
  activePollingApi = api
  return api
}
