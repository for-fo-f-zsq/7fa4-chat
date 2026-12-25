import { pickReusableObject } from '../../../store.js'
import { rpcMaybe, engineFetchChats } from '../../../engine/bridge.js'

/**
 * 群成员列表浅比较：(原 /chat/info 每 2 轮就会来一次，成员没变时不能让群对象换引用)
 */
export function sameMemberList(a, b) {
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
export function reuseGroupObject(old, patch) {
  if (!old) return patch
  if (Array.isArray(patch.users) && sameMemberList(old.users, patch.users)) {
    patch.users = old.users
  }
  return pickReusableObject(old, patch)
}

/**
 * 会话历史加载与当前会话辅助（RPC → 与 oj-chats 事件共用的入库器）。
 */
export function createConvoLoader({
  store,
  isEngine,
  isCurrentConvo,
  webExhausted,
  applyEngineChats,
  setConnStatus,
}) {
  function convoTarget(kind, id) {
    return kind === 'group' ? store.groups[id] : store.users[id]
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

  return {
    isCurrentConvo,
    setActiveConversation,
    fetchMessagesEngine,
    loadConversationLite,
    loadOlderLite,
  }
}
