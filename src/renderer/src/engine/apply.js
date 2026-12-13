// 引擎事件 / RPC 结果 → store 的应用层（纯函数 + 一个可注入依赖的 chats applier）。
//
// 这里只做「数据形状转换 + store 副作用」，不碰网络：传输在 engine/bridge.js，
// 装配与生命周期在 composables/chat/usePollingSync.js 的原生分支。
// 之所以单独抽出来：oj-chats 事件与 oj-fetch-chats RPC 返回的消息必须走同一套入库/未读/通知逻辑，
// 避免两处行为漂移（旧实现里这段逻辑内联在 usePollingSync.fetchMessages 中）。

import { store } from '../store.js'
import { ingestMessage, markMsgDirty } from '../utils/chatSync.js'
import { parseNoticesPayload } from '../utils/notices.js'

/**
 * oj-chats 事件带全局单调 seq（引擎侧递增）。按 seq 丢弃重复 / 过期事件：
 * SSE 断线重连、RPC 拉取与自动轮询交叉时可能收到旧事件，重复应用会重复计数未读。
 */
export function createSeqGuard() {
  let lastSeq = 0
  return function accept(payload) {
    const seq = payload && Number(payload.seq)
    if (!Number.isFinite(seq) || seq <= 0) return true
    if (seq <= lastSeq) return false
    lastSeq = seq
    return true
  }
}

/**
 * 聊天记录入库器：与 usePollingSync.fetchMessages 的逐条处理保持一致
 * （已知消息只补 store.messages、未知消息算未读/通知、当前会话清零）。
 *
 * deps: { isCurrentConvo, getSetting, notifications, persistence }
 * 返回 applyChats(chats, { kind }) → { inserted, oldestSendTime, maxSendTime, count }
 */
export function createChatsApplier({ isCurrentConvo, getSetting, notifications, persistence }) {
  return async function applyChats(chats, { kind = 'user' } = {}) {
    const list = Array.isArray(chats) ? chats : []
    const persistKind = kind === 'group' ? 'group' : 'user'
    let inserted = false
    let oldestSendTime = null
    let maxSendTime = 0
    for (const c of list) {
      if (!c || c.id == null) continue
      const sendTime = Number(c.send_time) || 0
      if (oldestSendTime === null || sendTime < oldestSendTime) oldestSendTime = sendTime
      if (sendTime > maxSendTime) maxSendTime = sendTime
      const isSelfMsg = Number(c.sender_id) === Number(store.self && store.self.uid)
      // 引擎的 user 事件把「别人发我」与「我发给别人」合并成同一类，这里按发送者判定会话对象；
      // RPC 拉取（user / send_user）同样适用，不需要分支。
      const target = persistKind === 'group'
        ? store.groups[c.receiver_id]
        : (isSelfMsg
          ? (store.users[c.receiver_id] || store.users[c.sender_id])
          : store.users[c.sender_id])
      if (!target) continue
      if (sendTime && sendTime > (target.lastSendTime || 0)) target.lastSendTime = sendTime
      const known = Array.isArray(target.message_ids) && target.message_ids.includes(c.id)
      const targetConvoId = persistKind === 'group'
        ? c.receiver_id
        : (isSelfMsg ? c.receiver_id : c.sender_id)
      const isCurrentPageBefore = isCurrentConvo(persistKind, targetConvoId)
      if (isCurrentPageBefore) {
        target.unread = 0
        if (persistKind === 'group') target.mentioned = false
      }
      if (known) {
        // 已知消息但本地 store 缺失（例如重载后持久化未命中）：补入库，不算新消息。
        if (!store.messages[c.id]) {
          ingestMessage(target, c)
          markMsgDirty(persistKind, targetConvoId)
        }
        continue
      }
      const msgContent = c.content
      const ing = ingestMessage(target, c)
      // 新消息计数以引擎 payload.totalFetched 为准（usePollingSync 统一写入 store.fetchNewCount），
      // 这里再自增会与 totalFetched 叠加导致首爬进度显示 2×。
      markMsgDirty(persistKind, targetConvoId)
      inserted = true
      if (ing.kind === 'vote' || ing.kind === 'react') continue
      if (!store.initializing) {
        await notifications.notifyIncomingMessage({
          chatType: persistKind,
          targetId: targetConvoId,
          senderId: c.sender_id,
          msgContent,
          setting: getSetting(),
          isCurrentPage: isCurrentPageBefore,
        })
      }
      // await 期间用户可能已切入 / 切出该会话，必须实时重判未读（与旧轮询实现一致）。
      const isCurrentPageNow = isCurrentConvo(persistKind, targetConvoId)
      if (isCurrentPageNow) {
        target.unread = 0
        if (persistKind === 'group') target.mentioned = false
      } else if (!isSelfMsg) {
        target.unread = (target.unread || 0) + 1
        if (persistKind === 'group') {
          try {
            const msgObj = JSON.parse(msgContent)
            if (msgObj.mentions && (msgObj.mentions.includes(store.self.uid) || msgObj.mentions.includes('all'))) {
              target.mentioned = true
            }
          } catch {}
        }
      }
    }
    notifications.updateBadgeCount()
    if (inserted) persistence.scheduleSave?.()
    return { inserted, oldestSendTime, maxSendTime, count: list.length }
  }
}

/**
 * oj-status → connStatus / store.online / store.netError。
 * 事件里的字段名与主进程 src/main/engine/status.js 的 toJson 输出一致。
 */
export function applyStatus(payload, setConnStatus) {
  if (!payload) return
  if (typeof payload.online === 'boolean') store.online = payload.online
  const patch = {}
  if (payload.state) patch.state = payload.state
  if (typeof payload.online === 'boolean') patch.online = payload.online
  if (typeof payload.apiReachable === 'boolean') patch.apiReachable = payload.apiReachable
  if (typeof payload.sessionValid === 'boolean') patch.sessionValid = payload.sessionValid
  if (payload.failCount != null) patch.failCount = Number(payload.failCount) || 0
  if (payload.latencyMs != null) patch.latencyMs = Number(payload.latencyMs) || 0
  if (payload.lastSyncAt != null) patch.lastSyncAt = Number(payload.lastSyncAt) || 0
  patch.lastError = payload.lastError || ''
  // netError 只用于“确实连不上”的横幅提示；引擎在初始同步/重连期间的 state 可能是
  // connecting/reconnecting，但链路本身是通的，不能因此闪出“未连接”。
  store.netError = payload.online === false || payload.apiReachable === false || payload.sessionValid === false
  // 采样式更新：连接状态面板的 events/hourly 只记录有意义的变化，避免每 2 秒刷一条。
  setConnStatus(patch, { sample: true, title: payload.state === 'ok' ? undefined : payload.lastError || undefined })
}

/** oj-token → token 面板（remain/total/timeLimit）。 */
export function applyToken(payload, onTokenInfo) {
  if (!payload) return
  const remain = Number(payload.remain) || 0
  const total = Number(payload.total) || remain
  onTokenInfo?.({ remain, total, timeLimit: payload.timeLimit })
}

/**
 * 通知列表应用：与 useNotices.fetchNotices 相同的合并口径
 * （保留本地自测通知 _isTest，其余整表替换）。
 */
export function applyNotices(rawList, { silent = true, onError } = {}) {
  const payload = Array.isArray(rawList) ? rawList : { notices: rawList }
  const parsed = parseNoticesPayload(payload)
  if (parsed.ok) {
    const localTests = (store.notices || []).filter((n) => n._isTest && !n.noticed && !n.checked)
    store.notices = [...localTests, ...parsed.notices]
  } else if (!silent) {
    onError?.('获取通知失败')
  }
  return parsed
}

/** oj-notice-updated → 就地更新单条通知的 checked / noticed。 */
export function applyNoticeUpdated(payload) {
  if (!payload || payload.id == null) return
  const nid = Number(payload.id)
  const field = payload.field
  if (!Number.isFinite(nid) || (field !== 'checked' && field !== 'noticed')) return
  const target = (Array.isArray(store.notices) ? store.notices : []).find((n) => Number(n.id) === nid)
  if (target) target[field] = payload.value !== false
}

/** oj-relogin → 连接状态（引擎内部已负责冷却/重试，渲染层只映射状态）。 */
export function applyRelogin(payload, setConnStatus) {
  if (!payload) return
  if (payload.state === 'ok') {
    setConnStatus({
      sessionValid: true,
      apiReachable: true,
      retryCooldownUntil: 0,
      lastError: '',
      state: 'connecting',
    }, { sample: 'force', title: '自动重连成功' })
    return
  }
  if (payload.state === 'cooldown') {
    setConnStatus({
      sessionValid: false,
      retryCooldownUntil: Number(payload.retryAt) || 0,
      lastError: payload.lastError || '',
      state: 'reconnecting',
    }, { sample: 'force', title: '等待自动重连' })
    return
  }
  setConnStatus({
    sessionValid: false,
    state: 'rejected',
    lastError: payload.lastError || '自动重连被拒绝',
  }, { sample: 'force', title: '自动重连被拒绝' })
}

/** oj-error → 错误文案落到连接状态（不改 sessionValid，交给 oj-status 判定）。 */
export function applyError(payload, setConnStatus) {
  if (!payload) return
  const patch = { lastError: payload.message || '引擎请求失败' }
  if (payload.code === 'network') {
    patch.apiReachable = false
    if (typeof navigator !== 'undefined') patch.online = navigator.onLine
  } else if (payload.code === 'not_logged_in' || payload.code === 'session_invalid') {
    patch.apiReachable = true
    patch.sessionValid = false
  }
  setConnStatus(patch, { sample: true })
}
