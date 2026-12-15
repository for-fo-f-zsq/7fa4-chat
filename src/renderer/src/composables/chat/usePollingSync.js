import { reactive, computed, watch } from 'vue'
import {
  store,
  updateConnStatus,
  resetConnStatusHistory,
  assignChanged,
  pickReusableObject,
  syncKeyedCollection,
} from '../../store.js'
import { clearPendingVotes } from '../../utils/poll.js'
import { setRanklistReady, stopRanklistFetch, usersJson } from '../../utils/users.js'
import { setMaxMsgLength } from '../../utils/media.js'
import { resetNoticeState } from './useNotices.js'
// 桌面端唯一数据通道：主进程 OJ 引擎（RPC + SSE 事件）。
// web / Android 的 HTTP 轮询（safeFetch / tryLogin、/chat/chat、/chat/info、/chat/target-times …）已整体移除，
// 增量、回补、token 续期、通知刷新、可见性降频全部由 主进程调度器负责，渲染层只消费事件。
import {
  isEngineMode,
  subscribeEngine,
  rpcMaybe,
  ensureEngineStarted,
  restartEngine,
  markEngineStopped,
  engineFetchChats,
  engineInfo,
  engineUsers,
  engineSnapshot,
  engineReconnect,
  engineLogout,
  engineStop,
  engineSetVisibility,
} from '../../engine/bridge.js'
import {
  createSeqGuard,
  createChatsApplier,
  applyStatus as applyEngineStatus,
  applyToken as applyEngineToken,
  applyNotices as applyEngineNotices,
  applyNoticeUpdated as applyEngineNoticeUpdated,
  applyRelogin as applyEngineRelogin,
  applyError as applyEngineError,
} from '../../engine/apply.js'
import { recordEvent, recordStage, recordStatus } from '../../engine/diagnostics.js'
import { isWebBrowser, isSelfHostedWeb } from '../../utils/env.js'

let activePollingApi = null

/**
 * 群成员列表浅比较：(原 /chat/info 每 2 轮就会来一次，成员没变时不能让群对象换引用)
 */
function sameMemberList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) {
    const x = a[i]
    const y = b[i]
    if (!x || !y) return false
    if (x.user_id !== y.user_id || x.type !== y.type || x.mute !== y.mute) return false
  }
  return true
}

/**
 * 会话对象「无变化就复用旧引用」的补丁：
 * next 里除 users（群成员数组）外都是标量，users 需要先按内容决定能否复用，
 * 否则每次引擎推 info 都会因为新数组让所有群会话项重渲染。
 */
function reuseGroupObject(old, patch) {
  if (!old) return patch
  if (Array.isArray(patch.users) && sameMemberList(old.users, patch.users)) {
    patch.users = old.users
  }
  return pickReusableObject(old, patch)
}

export function triggerReconnectNow() {
  return activePollingApi?.reconnectNow?.()
}

export function triggerCheckConnection() {
  return activePollingApi?.checkConnection?.()
}

/**
 * 桌面端连接状态、引擎事件装配与历史记录补拉、退出清理。
 * 所有数据同步都来自 主进程引擎事件，这里不再有定时器 / fetch 轮询。
 */
export function usePollingSync({
  getPage,
  getSetting,
  persistence,
  notifications,
  postGroup,
  onTokenInfo,
}) {
  // 引擎模式判定：桌面端下恒为 true；浏览器里仅为防御性早退（不启动引擎事件装配）。
  const isEngine = isEngineMode()

  // ===== 主进程引擎事件 → store =====
  // 事件是唯一数据源：oj-info 复用下面的 update()，oj-chats 走 applyEngineChats，
  // 其余（status/token/notices/relogin/error）走 engine/apply.js 的纯函数。
  const acceptEngineSeq = createSeqGuard()
  const applyEngineChats = createChatsApplier({
    isCurrentConvo,
    getSetting,
    notifications,
    persistence,
  })
  let engineUnsub = null
  let engineLastInfo = null
  let engineInfoWaiter = null
  let engineInitialDone = false
  let engineInitialDoneResolver = null
  let engineChatsQueue = Promise.resolve()
  let enginePollIntervalStop = null
  let engineWaitTimers = []
  let crawlPageCount = 0
  let lastLoggedStatusState = ''

  function engineTrackTimer(timer) {
    engineWaitTimers.push(timer)
    return timer
  }

  function engineCancelTimers() {
    for (const t of engineWaitTimers) clearTimeout(t)
    engineWaitTimers = []
  }

  function onEngineInfo(payload) {
    if (!payload || !payload.success) return
    engineLastInfo = payload
    lastInfoAt = Date.now()
    recordEvent('oj-info', `好友 ${(payload.friends || []).length} · 群 ${(payload.groups || []).length}`)
    update(payload)
    const waiter = engineInfoWaiter
    engineInfoWaiter = null
    waiter?.resolve?.(payload)
  }

  function inferCrawlPhase(payload) {
    if (!payload) return '消息'
    if (payload.kind === 'group') return '群聊'
    const first = Array.isArray(payload.chats) && payload.chats[0]
    const selfUid = Number(store.self && store.self.uid)
    if (first && selfUid && Number(first.sender_id) === selfUid) return '已发私信'
    return '私信'
  }

  function onEngineChats(payload) {
    if (!payload) return
    if (!acceptEngineSeq(payload)) return
    const kind = payload.kind === 'group' ? 'group' : 'user'
    if (store.initializing) {
      crawlPageCount += 1
      const phase = inferCrawlPhase(payload)
      const batchLen = Array.isArray(payload.chats) ? payload.chats.length : 0
      const mode = payload.initial ? '全量首爬' : '增量补齐'
      const total = typeof payload.totalFetched === 'number' ? payload.totalFetched : store.fetchNewCount + batchLen
      if (store.initializing && total > store.fetchNewCount) {
        store.fetchNewCount = total
      }
      recordStage('同步历史消息', `${mode} · ${phase} 第 ${crawlPageCount} 批（${total} 条）`)
      recordEvent('oj-chats', `${phase} +${batchLen} 条（累计 ${total}）`)
    }
    engineChatsQueue = engineChatsQueue.then(async () => {
      await applyEngineChats(payload.chats || [], { kind })
    }).catch((e) => {
      console.warn('[engine] applyEngineChats failed:', e)
    })
  }

  function onEngineInitialDone(payload) {
    const ok = !payload || payload.ok !== false
    const total = payload && typeof payload.totalFetched === 'number' ? payload.totalFetched : store.fetchNewCount
    recordEvent('oj-initial-done', ok ? `完成 · ${total} 条` : `部分失败 · ${total} 条`)
    if (!ok) {
      recordStage('初始同步部分失败', '部分历史消息可能未完整拉取')
    }
    engineInitialDone = true
    const resolver = engineInitialDoneResolver
    engineInitialDoneResolver = null
    resolver?.(ok)
  }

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
        // 网页版 /chat/users 跟随每 5 轮一次的 oj-info（update 内触发），不在每轮 oj-status ok 时各拉一次。
        if (!isWebBrowser() && store.logined && store.serverCaps.includes('users') && payload && payload.state === 'ok') {
          void fetchServerUserList()
        }
        break
      }
      case 'oj-info': onEngineInfo(payload); break
      case 'oj-chats': onEngineChats(payload); break
      case 'oj-times': {
        // 网页版：非当前会话只有时间变化，用它更新列表排序（不拉消息）。
        for (const t of (payload && payload.times) || []) {
          if (!t || !t.id) continue
          const target = t.kind === 'group' ? store.groups?.[t.id] : store.users?.[t.id]
          if (target && t.sec > (target.lastSendTime || 0)) target.lastSendTime = t.sec
        }
        break
      }
      case 'oj-initial-done': onEngineInitialDone(payload); break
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

  function ensureEngineSubscribed() {
    if (!isEngine) return Promise.resolve()
    if (!engineUnsub) engineUnsub = subscribeEngine(handleEngineEvent)
    return engineUnsub.ready || Promise.resolve()
  }

  /** 等来自引擎的 oj-info（初始同步 / 条件刷新都会推）。fresh=true 时忽略缓存。 */
  function waitEngineInfo(timeoutMs = 8000, { fresh = false } = {}) {
    if (!fresh && engineLastInfo) return Promise.resolve(engineLastInfo)
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        engineInfoWaiter = null
        clearTimeout(timer)
        engineWaitTimers = engineWaitTimers.filter((t) => t !== timer)
        resolve(value)
      }
      const timer = engineTrackTimer(setTimeout(() => finish(null), timeoutMs))
      engineInfoWaiter = { resolve: finish }
    })
  }

  /**
   * 等引擎完成首次全量爬取（oj-initial-done 或 oj-snapshot.initialDone === true）。
   * 只有全部 3 个 type 爬完并入库后才解除 store.initializing。
   * @param {{ allowSnapshot?: boolean }} opts allowSnapshot=false 时只认本会话的 oj-initial-done 事件：
   *   快照里的 initialDone 可能是上一次运行遗留的 true，用它放行会让 ranklist 在首爬期间开跑。
   */
  async function waitEngineInitialDone(timeoutMs = 120000, { allowSnapshot = true } = {}) {
    if (engineInitialDone) {
      await engineChatsQueue
      return true
    }
    if (allowSnapshot) {
      try {
        const snap = await engineSnapshot()
        if (snap && snap.initialDone) {
          engineInitialDone = true
          await engineChatsQueue
          return true
        }
      } catch {}
    }
    if (engineInitialDone) {
      await engineChatsQueue
      return true
    }
    const ok = await new Promise((resolve) => {
      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        engineInitialDoneResolver = null
        clearTimeout(timer)
        engineWaitTimers = engineWaitTimers.filter((t) => t !== timer)
        resolve(result)
      }
      const timer = engineTrackTimer(setTimeout(() => {
        recordStage('同步消息超时', '已等待 120 秒，继续进入主界面')
        recordEvent('timeout', 'waitEngineInitialDone 120s')
        finish(false)
      }, timeoutMs))
      engineInitialDoneResolver = (doneOk) => finish(doneOk !== false)
    })
    await engineChatsQueue
    return ok
  }

  function cancelEngineWaiters() {
    engineCancelTimers()
    const waiter = engineInfoWaiter
    engineInfoWaiter = null
    waiter?.resolve?.(null)
    const initial = engineInitialDoneResolver
    engineInitialDoneResolver = null
    initial?.()
  }

  // 通知：引擎 RPC + 与旧实现一致的合并口径。
  async function refreshNotices(opts = {}) {
    if (!store.logined) {
      store.notices = (store.notices || []).filter((n) => n._isTest && !n.noticed && !n.checked)
      return { ok: false, notices: [] }
    }
    const r = await rpcMaybe('oj-notices-fetch', { silent: opts.silent !== false })
    if (r && r.success) return applyEngineNotices(r.notices, { silent: opts.silent !== false })
    return { ok: false, notices: store.notices || [] }
  }

  /** 初始同步收尾：info 已应用（update），再等引擎初始聊天事件到达。 */
  let userListFetching = false
  async function fetchServerUserList() {
    if (!store.serverCaps.includes('users') || userListFetching) return
    userListFetching = true
    try {
      const data = isEngine
        ? await engineUsers()
        : await (await fetch('/chat/users', { credentials: 'include' })).json()
      if (!data || data.success === false || !Array.isArray(data.users)) return
      const nextIds = new Set()
      for (const u of data.users) {
        if (!u || u.id == null) continue
        const key = String(u.id)
        nextIds.add(key)
        const nextEntry = {
          name: u.real_name || '',
          nickname: u.nickname || u.username || '',
          username: u.username || '',
          email: u.email || '',
          information: u.information || '',
          school: u.school || '',
          school_short: u.school_short || '',
          grade_class: u.grade_class || '',
          grade: u.grade || '',
          graduate_year: u.graduate_year || 0,
          head_teacher: u.head_teacher || '',
          teacher: u.teacher || '',
          seat: u.seat || '',
          dorm: u.dorm || '',
          sex: u.sex || 0,
          is_admin: !!u.is_admin,
        }
        const prev = usersJson[u.id]
        if (
          !prev ||
          prev.name !== nextEntry.name ||
          prev.nickname !== nextEntry.nickname ||
          prev.username !== nextEntry.username ||
          prev.email !== nextEntry.email ||
          prev.information !== nextEntry.information ||
          prev.school !== nextEntry.school ||
          prev.school_short !== nextEntry.school_short ||
          prev.grade_class !== nextEntry.grade_class ||
          prev.grade !== nextEntry.grade ||
          prev.graduate_year !== nextEntry.graduate_year ||
          prev.seat !== nextEntry.seat ||
          prev.dorm !== nextEntry.dorm ||
          prev.sex !== nextEntry.sex ||
          prev.is_admin !== nextEntry.is_admin
        ) {
          usersJson[u.id] = nextEntry
        }
      }
      for (const k of Object.keys(usersJson)) {
        if (!nextIds.has(k)) delete usersJson[k]
      }
      store.userListLoaded = true
    } catch (e) {
      console.warn('[users] 拉取 /chat/users 失败:', e && e.message)
    } finally {
      userListFetching = false
    }
  }

  async function runInitialSync(infoResult) {
    await update(infoResult)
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
    // 网页版首屏只做 info + target-times 基线，不等待引擎「全量爬取完成」事件；
    // 若等它，事件时机/引擎 RPC 异常时启动遮罩会永远不消失（用户实测卡在「正在加载消息…」）。
    // 桌面：只认本会话的 oj-initial-done，不认快照遗留的 initialDone（否则 ranklist 会抢首爬）。
    const initialOk = isWebBrowser() ? true : await waitEngineInitialDone(120000, { allowSnapshot: false })
    store.initializing = false
    if (initialOk) recordStage('初始同步完成')
    // 若后端支持 'users' 能力，改拉 GET /chat/users 替代 OJ 的 ranklist 爬取。
    if (store.serverCaps.includes('users')) {
      setRanklistReady(false)
      void fetchServerUserList()
    } else {
      setRanklistReady(true)
    }
  }

  /**
   * 启动：订阅事件 → 幂等 oj-start（登录后只启动一次）→ 等初始 info/聊天事件。
   * 之后没有渲染层轮询循环：增量、回补、token 续期、通知刷新、可见性降频全部由 主进程调度器负责。
   * （原 startEngineInfoLoop 已合并到此函数。）
   */
  async function startInfoLoop(prefetchedInfo = null) {
    if (!isEngine) return
    if (!store.logined) return
    if (infoLoopRunning) return
    infoLoopRunning = true
    failCount = 0
    initialSynced = false
    // 上一次登录/重连遗留的 initial 记账必须清空，否则本次初始同步会提前放行未读/通知。
    engineInitialDone = false
    crawlPageCount = 0
    lastLoggedStatusState = ''
    store.fetchNewCount = 0
    // 首爬未完成前不许爬 ranklist（旧 Electron 口径）；清的状态在 runInitialSync 尾部恢复。
    setRanklistReady(false)
    engineChatsQueue = Promise.resolve()
    bindVisibilityWake()
    await ensureEngineSubscribed()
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
      const info = hasFullInfo ? prefetchedInfo : await waitEngineInfo()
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

  /** 拉聊天记录：RPC → 与 oj-chats 事件共用的入库器。 */
  async function fetchMessagesEngine(type, end, take, allowPage, targetId) {
    const r = await engineFetchChats({
      kind: type,
      cid: targetId == null ? null : Number(targetId),
      endMs: Number(end) || Date.now(),
      take: Number(take) || 10,
      allowPage: !!allowPage,
    })
    if (!r || r.success === false) {
      if (r && r.success === false) setConnStatus({ lastError: r.message || '拉取聊天记录失败' }, { sample: true })
      return null
    }
    const kind = type === 'group' ? 'group' : 'user'
    const applied = await applyEngineChats(r.chats || [], { kind })
    setConnStatus({
      online: true,
      apiReachable: true,
      sessionValid: true,
      lastSyncAt: Date.now(),
      lastError: '',
    }, { sample: true })
    return {
      inserted: applied.inserted,
      caughtUp: !applied.inserted,
      oldestSendTime: applied.oldestSendTime != null ? applied.oldestSendTime : (r.oldestSendTime || null),
      maxSendTime: applied.maxSendTime,
      count: applied.count,
      hasMore: !!r.hasMore,
    }
  }

  let lastInfoAt = 0
  let infoLoopRunning = false
  let initialSynced = false
  let failCount = 0

  // 兼容接口：桌面端历史翻页仍以这两个集合与导航层协作（useChatNavigation.loadOlderFromEngine）。
  // web 轮询已移除，webExhausted 的语义收窄为「引擎已确认该会话没有更早历史」，用于阻止重复 RPC；
  // webLoadingOlder 仍表示「某个会话的补拉正在进行」。
  const webExhausted = reactive(new Set())
  const webLoadingOlder = new Set()

  function setConnStatus(patch, opts) {
    updateConnStatus(patch, opts)
  }

  const canLoadOlder = computed(() => {
    const { pageType, pageId } = getPage()
    if (pageId == null) return false
    const prefix = pageType === 'group' ? 'g:' : 'u:'
    return !webExhausted.has(prefix + pageId)
  })

  /** 兼容接口：引擎模式下唤醒由 主进程调度器内部完成，渲染层无需唤醒任何轮询。 */
  function wakePoll() {}

  function resetInfoTimestamp() {
    lastInfoAt = 0
    setConnStatus({ retryCooldownUntil: 0 })
  }

  function stopPolling() {
    if (engineUnsub) {
      engineUnsub()
      engineUnsub = null
    }
    if (enginePollIntervalStop) {
      enginePollIntervalStop()
      enginePollIntervalStop = null
    }
    cancelEngineWaiters()
    infoLoopRunning = false
    unbindVisibilityWake()
    wakePoll()
  }

  function convoTarget(kind, id) {
    return kind === 'group' ? store.groups[id] : store.users[id]
  }

  function isCurrentConvo(kind, id) {
    const { pageType, pageId } = getPage()
    return pageId != null && Number(pageId) === Number(id) && pageType === kind
  }

  function oldestKnownSec(kind, id) {
    const t = convoTarget(kind, id)
    if (!t || !Array.isArray(t.message_ids)) return 0
    let min = 0
    for (const mid of t.message_ids) {
      const m = store.messages[mid]
      const sec = m && (m.send_time || m.time)
      if (sec && (!min || sec < min)) min = sec
    }
    return min
  }

  /** 网页版轻量策略：把「当前打开的会话」告诉引擎，只有它会拉消息。 */
  function setActiveConversation(kind, id) {
    if (!isEngine) return
    try {
      rpcMaybe('oj-set-active', { kind: kind || null, id: id == null ? null : Number(id) })
    } catch {
      /* 引擎未就绪时忽略：打开会话本身会走 loadConversationLite 拉取 */
    }
  }

  async function loadConversationLite(kind, id) {
    const end = Date.now()
    const key = `${kind === 'group' ? 'group' : 'user'}:${id}`
    setActiveConversation(kind, id)
    store.loadingConvoKey = key
    try {
      if (kind === 'group') {
        await fetchMessagesEngine('group', end, 30, false, id)
        return
      }
      await fetchMessagesEngine('user', end, 30, false, id)
      await fetchMessagesEngine('send_user', end, 30, false, id)
    } finally {
      if (store.loadingConvoKey === key) store.loadingConvoKey = ''
    }
  }

  async function loadOlderOne(type, id, oldest) {
    let take = 30
    let res = await fetchMessagesEngine(type, oldest * 1000, take, false, id)
    if (res && !res.inserted && res.count >= take && res.oldestSendTime != null && res.oldestSendTime >= oldest) {
      take = 100
      res = await fetchMessagesEngine(type, oldest * 1000, take, false, id)
    }
    return res
  }

  async function loadOlderLite(kind, id) {
    const key = (kind === 'group' ? 'g:' : 'u:') + id
    if (webExhausted.has(key)) return false
    const oldest = oldestKnownSec(kind, id)
    if (!oldest) {
      webExhausted.add(key)
      return false
    }
    const results = kind === 'group'
      ? [await loadOlderOne('group', id, oldest)]
      : [await loadOlderOne('user', id, oldest), await loadOlderOne('send_user', id, oldest)]
    if (results.some((r) => r === null)) return true
    const got = results.some((r) => r && r.inserted)
    if (!got) webExhausted.add(key)
    return got
  }

  // 窗口可见性交给 主进程调度器：隐藏时降频，回到前台立即补一轮。
  let visibilityHandler = null

  function bindVisibilityWake() {
    if (visibilityHandler || typeof document === 'undefined') return
    visibilityHandler = () => {
      engineSetVisibility(document.hidden)
    }
    document.addEventListener('visibilitychange', visibilityHandler)
  }

  function unbindVisibilityWake() {
    if (!visibilityHandler || typeof document === 'undefined') return
    document.removeEventListener('visibilitychange', visibilityHandler)
    visibilityHandler = null
  }

  async function update(result) {
    if (!result || !result.user) return
    if (result.server && result.server.id) {
      const sid = String(result.server.id)
      store.serverId = sid
      if (isEngine && typeof window !== 'undefined' && typeof window.api?.syncServerId === 'function') {
        void window.api.syncServerId(sid)
      }
    }
    if (result.server && result.server.name) store.serverName = String(result.server.name)
    store.serverCaps = Array.isArray(result.caps) ? result.caps : []
    const fileLimit = Number(result.limit?.file_limit ?? result.limit?.fileLimit)
    store.fileLimit = Number.isFinite(fileLimit) && fileLimit > 0 ? fileLimit : 0
    if (store.serverCaps.includes('users')) {
      void fetchServerUserList()
    }
    if (result.limit && typeof result.limit === 'object') {
      // 同值不换引用：token 面板/气泡不会因为每轮 info 重算一遍。
      store.tokenLimit = pickReusableObject(store.tokenLimit, result.limit)
      const lenLimit = result.limit.length_limit ?? result.limit.lengthLimit
      if (lenLimit != null) setMaxMsgLength(lenLimit)
    }
    assignChanged(store.self, {
      ...result.user,
      uid: result.user.id,
      username: result.user.uid,
      student_no: result.user.username,
      nickname: result.user.nickname,
      realname: result.user.real_name,
      school: result.user.school,
      seat: result.user.seat,
    })
    try {
      localStorage.setItem('7fa4_self', JSON.stringify({
        uid: result.user.id,
        username: result.user.uid,
        nickname: result.user.nickname,
        realname: result.user.real_name,
      }))
      localStorage.setItem('7fa4_last_uid', String(result.user.id))
    } catch {}
    const localLoaded = persistence?.loadedDataUid ? Number(persistence.loadedDataUid.value) === Number(result.user.id) : true
    const allowReconcile = !store.initializing && localLoaded

    if (Array.isArray(result.friends)) {
      const friendsMap = Object.fromEntries(result.friends
        .filter((f) => f.watchee === true || f.watcher === true)
        .map((f) => {
          const old = store.users[f.id]
          const isCur = isCurrentConvo('user', f.id)
          const pinned = !!(store.pinnedConvos?.[`user_${f.id}`] ?? (old ? old.pinned : false))
          // 无变化的好友继续用原对象：会话列表的 props/shallowCompare 才不会集体失效。
          return [f.id, pickReusableObject(old, {
            uid: f.id,
            realname: f.real_name,
            username: f.username,
            nickname: f.nickname,
            grade: f.grade,
            grade_class: f.grade_class,
            seat: f.seat,
            watchee: f.watchee === true,
            watcher: f.watcher === true,
            note: old ? old.note : '',
            message_ids: old ? old.message_ids : [],
            unread: isCur ? 0 : (old ? old.unread : 0),
            pinned,
            lastSendTime: old ? old.lastSendTime : 0,
            _fetchedAt: old ? old._fetchedAt : undefined,
          })]
        }))
      const reconcileFriends = allowReconcile && !(result.friends.length === 0 && Object.keys(store.users).length > 0)
      if (reconcileFriends) {
        const hiddenUsers = {}
        for (const [key, u] of Object.entries(store.users)) {
          // 被设置隐藏、且不在好友列表里的会话仍然保留在 store 中。
          if (u.show === false && !friendsMap[u.uid]) hiddenUsers[key] = u
        }
        // 原地增量同步：容器对象 identity 不变、未变化的会话保持原引用，
        // 只有真正新增/变化的键才会触发会话列表与未读角标重算。
        syncKeyedCollection(store.users, { ...friendsMap, ...hiddenUsers })
      } else {
        // 首轮/恢复未完成/异常空列表：仅 upsert，不删除本地已有会话。
        for (const [k, v] of Object.entries(friendsMap)) {
          if (store.users[k] !== v) store.users[k] = v
        }
      }
    }

    if (Array.isArray(result.groups)) {
      const newGroupIds = new Set(result.groups.map((g) => g.id))
      const nextGroups = Object.fromEntries(result.groups.map((g) => {
        const old = store.groups[g.id]
        const isCur = isCurrentConvo('group', g.id)
        const pinned = !!(store.pinnedConvos?.[`group_${g.id}`] ?? (old ? old.pinned : false))
        return [g.id, reuseGroupObject(old, {
          gid: g.id,
          name: g.title,
          mute: g.mute,
          users: g.users.map(({ user_id, type, mute }) => ({ user_id, type, mute })),
          message_ids: old ? old.message_ids : [],
          unread: isCur ? 0 : (old ? old.unread : 0),
          pinned,
          mentioned: isCur ? false : (old ? old.mentioned : false),
          exited: false,
          blocked: old ? old.blocked : false,
          lastSendTime: old ? old.lastSendTime : 0,
        })]
      }))
      const reconcileGroups = allowReconcile && !(result.groups.length === 0 && Object.keys(store.groups).length > 0)
      for (const [gid, oldGroup] of Object.entries(store.groups)) {
        if (!newGroupIds.has(Number(gid))) {
          // 首轮/恢复未完成/异常空列表时不误标 exited: true。
          if (reconcileGroups) assignChanged(oldGroup, { exited: true })
          nextGroups[gid] = oldGroup
        }
      }
      for (const [gid, newGroup] of Object.entries(nextGroups)) {
        if (newGroup.blocked && !newGroup.exited) {
          try {
            const r = await postGroup({ type: 'leave', group_id: Number(gid), target_id: 0 })
            if (r && r.success) newGroup.exited = true
            else newGroup.blocked = false
          } catch {
            newGroup.blocked = false
          }
        }
      }
      syncKeyedCollection(store.groups, nextGroups)
    }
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
      // 引擎重连会重跑初始同步并重推 oj-info / oj-chats(initial)。
      const info = await waitEngineInfo(8000, { fresh: true })
      if (info && info.success) {
        await runInitialSync(info)
        initialSynced = true
      }
    }
    return { ok: store.connStatus?.state === 'ok', connStatus: { ...(store.connStatus || {}) } }
  }

  async function refreshInfo() {
    // 群操作/加好友后立即拉一次最新 /chat/info（<1s），避免干等 主进程调度器 60s 周期刷新。
    const info = await engineInfo()
    if (info && info.success) {
      engineLastInfo = info
      lastInfoAt = Date.now()
      await update(info)
      return info
    }
    if (engineLastInfo) await update(engineLastInfo)
    return engineLastInfo
  }

  /** 清缓存重载：清空本地 store 后显式重启引擎（触发一轮完整初始同步并重推事件）。 */
  async function clearCacheAndReload() {
    store.initializing = true
    store.fetchNewCount = 0
    crawlPageCount = 0
    persistence.resetLoadedUid()
    engineInitialDone = false
    setRanklistReady(false)
    engineChatsQueue = Promise.resolve()
    try {
      store.users = {}
      store.groups = {}
      store.messages = {}
      store.stickers = []
      store.drafts = {}
      store.mutedConvos = {}
      store.hiddenConvos = {}
      store.pinnedConvos = {}
      store.ownVotes = []
      webExhausted.clear()
      await ensureEngineSubscribed()
      await restartEngine({ pollInterval: getSetting().pollInterval, forceFull: true })
      const info = await waitEngineInfo(8000, { fresh: true })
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

  async function logout(toLogin = false, clearCred = false) {
    stopPolling()
    persistence.resetLoadedUid()
    setRanklistReady(false)
    webExhausted.clear()
    await new Promise((r) => setTimeout(r, 100))
    await persistence.flushData()
    persistence.clearDirtyState?.()
    try {
      // 退出由 主进程引擎清会话（cookie jar）并停事件循环；oj-logout 失败也继续本地清理。
      try { await engineLogout() } catch {}
      try { await engineStop() } catch {}
      markEngineStopped()
    } finally {
      try { await window.api.clearSessionCookies() } catch {}
    }
    const s = await window.api.loadSetting()
    if (clearCred) {
      s.keepLogin = false
      s.loginUsername = ''
      s.loginPassword = ''
      if (s.credentialsByServer && s.serverId && s.credentialsByServer[s.serverId]) {
        delete s.credentialsByServer[s.serverId]
      }
    }
    await window.api.saveSetting(s)
    try {
      localStorage.removeItem('7fa4_logined')
      localStorage.removeItem('7fa4_self')
      localStorage.removeItem('7fa4_last_uid')
    } catch {}
    Object.assign(store, {
      self: { uid: null, username: null, nickname: null, realname: null },
      users: {},
      groups: {},
      messages: {},
      stickers: [],
      drafts: {},
      mutedConvos: {},
      hiddenConvos: {},
      pinnedConvos: {},
      ownVotes: [],
      notices: [],
    })
    resetNoticeState()
    clearPendingVotes()
    store.logined = false
    store.netError = false
    store.online = navigator.onLine
    setConnStatus({
      state: 'ok',
      online: store.online,
      apiReachable: true,
      sessionValid: false,
      failCount: 0,
      retryCooldownUntil: 0,
      lastError: '',
    })
    resetConnStatusHistory()
    store.guestMode = !toLogin
    // 网页版不提供应用内登录：退出即离开本应用，回到 OJ 登录页（由 OJ 管理会话）。
    if (isWebBrowser()) {
      // 自建后端网页版没有 OJ 的 /login 页面，退出/重登回到应用内登录页或游客态。
      if (!isSelfHostedWeb()) location.href = '/login'
    }
  }

  const api = {
    webExhausted,
    webLoadingOlder,
    canLoadOlder,
    startInfoLoop,
    stopPolling,
    wakePoll,
    resetInfoTimestamp,
    loadConversationLite,
    setActiveConversation,
    loadOlderLite,
    reconnectNow,
    checkConnection,
    refreshInfo,
    clearCacheAndReload,
    logout,
  }
  activePollingApi = api
  return api
}
