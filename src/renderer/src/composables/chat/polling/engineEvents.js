import {
  subscribeEngine,
  engineSnapshot,
  engineSetVisibility,
} from '../../../engine/bridge.js'
import { createSeqGuard } from '../../../engine/apply.js'
import { recordEvent, recordStage } from '../../../engine/diagnostics.js'

/**
 * 推断首爬阶段标签（用于启动遮罩文案与诊断日志）。
 */
export function inferCrawlPhase(payload, selfUid) {
  if (!payload) return '消息'
  if (payload.kind === 'group') return '群聊'
  const first = Array.isArray(payload.chats) && payload.chats[0]
  const uid = Number(selfUid)
  if (first && uid && Number(first.sender_id) === uid) return '已发私信'
  return '私信'
}

/**
 * 引擎事件订阅、等待器、计时器跟踪、可见性唤醒与首爬批次队列。
 */
export function createEngineEvents({
  store,
  isEngine,
  applyEngineChats,
  onEvent,
  onInfo,
}) {
  const acceptEngineSeq = createSeqGuard()
  let engineUnsub = null
  let engineLastInfo = null
  let engineInfoWaiter = null
  let engineInitialDone = false
  let engineInitialDoneResolver = null
  let engineChatsQueue = Promise.resolve()
  let engineWaitTimers = []
  let crawlPageCount = 0
  let visibilityHandler = null

  function trackTimer(timer) {
    engineWaitTimers.push(timer)
    return timer
  }

  function cancelTimers() {
    for (const t of engineWaitTimers) clearTimeout(t)
    engineWaitTimers = []
  }

  function onEngineInfo(payload) {
    if (!payload || !payload.success) return
    engineLastInfo = payload
    recordEvent('oj-info', `好友 ${(payload.friends || []).length} · 群 ${(payload.groups || []).length}`)
    onInfo?.(payload)
    const waiter = engineInfoWaiter
    engineInfoWaiter = null
    waiter?.resolve?.(payload)
  }

  function onEngineChats(payload) {
    if (!payload) return
    if (!acceptEngineSeq(payload)) return
    const kind = payload.kind === 'group' ? 'group' : 'user'
    if (store.initializing) {
      crawlPageCount += 1
      const phase = inferCrawlPhase(payload, store.self && store.self.uid)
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

  function ensureSubscribed() {
    if (!isEngine) return Promise.resolve()
    if (!engineUnsub) engineUnsub = subscribeEngine(onEvent)
    return engineUnsub.ready || Promise.resolve()
  }

  function unsubscribe() {
    if (engineUnsub) {
      engineUnsub()
      engineUnsub = null
    }
  }

  /** 等来自引擎的 oj-info（初始同步 / 条件刷新都会推）。fresh=true 时忽略缓存。 */
  function waitInfo(timeoutMs = 8000, { fresh = false } = {}) {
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
      const timer = trackTimer(setTimeout(() => finish(null), timeoutMs))
      engineInfoWaiter = { resolve: finish }
    })
  }

  /**
   * 等引擎完成首次全量爬取（oj-initial-done 或 oj-snapshot.initialDone === true）。
   * 只有全部 3 个 type 爬完并入库后才解除 store.initializing。
   * @param {{ allowSnapshot?: boolean }} opts allowSnapshot=false 时只认本会话的 oj-initial-done 事件：
   *   快照里的 initialDone 可能是上一次运行遗留的 true，用它放行会让 ranklist 在首爬期间开跑。
   */
  async function waitInitialDone(timeoutMs = 120000, { allowSnapshot = true } = {}) {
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
      const timer = trackTimer(setTimeout(() => {
        recordStage('同步消息超时', '已等待 120 秒，继续进入主界面')
        recordEvent('timeout', 'waitEngineInitialDone 120s')
        finish(false)
      }, timeoutMs))
      engineInitialDoneResolver = (doneOk) => finish(doneOk !== false)
    })
    await engineChatsQueue
    return ok
  }

  function cancelWaiters() {
    cancelTimers()
    const waiter = engineInfoWaiter
    engineInfoWaiter = null
    waiter?.resolve?.(null)
    const initial = engineInitialDoneResolver
    engineInitialDoneResolver = null
    initial?.()
  }

  function resetInitialState() {
    engineInitialDone = false
    crawlPageCount = 0
    engineChatsQueue = Promise.resolve()
  }

  // 窗口可见性交给主进程调度器：隐藏时降频，回到前台立即补一轮。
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

  return {
    onEngineInfo,
    onEngineChats,
    onEngineInitialDone,
    ensureSubscribed,
    unsubscribe,
    waitInfo,
    waitInitialDone,
    cancelWaiters,
    resetInitialState,
    bindVisibilityWake,
    unbindVisibilityWake,
    getLastInfo: () => engineLastInfo,
    setLastInfo: (info) => { engineLastInfo = info },
  }
}
