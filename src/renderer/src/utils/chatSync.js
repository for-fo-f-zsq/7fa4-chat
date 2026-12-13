// 网络请求封装、登录接口、消息入库与持久化脏区标记
import { store } from '../store.js'
import { engineLogin, engineSend, isEngineMode } from '../engine/bridge.js'
import { parseMsgContent } from './format.js'
import { getMaxMsgLength, compressBase64Image } from './media.js'
import {
  compareVoteOrder,
  consumeOrphanPoll,
  judgeVote,
  mergeOrphanVote,
  mergeVoteIntoPoll,
  parsePoll,
  parseVote,
} from './poll.js'
import {
  consumeOrphanReactions,
  mergeOrphanReaction,
  mergeReactionIntoMap,
  parseReaction,
} from './reaction.js'

export function normalizeFree(v) {
  return v === true || v === 1 || v === '1'
}

export async function tryLogin(user, pwd) {
  // 登录走 主进程引擎（cookie 由引擎 cookie jar 持有，反代注入），渲染层不再直连 /api/login。
  try {
    // pwd 已是 md5(raw + 'syzoj2_xxx')（见 LoginView），引擎 oj-login 直接使用。
    const data = await engineLogin(user, pwd)
    if (data && data.error_code !== undefined) return data
    if (data && data._netError) {
      return { error_code: -2, message: '无法连接服务器，请检查网络或在顶部切换服务器线路' }
    }
    if (data && (data.message || data.err?.message)) {
      return { error_code: -3, message: data.message || data.err.message }
    }
    return { error_code: -1 }
  } catch (e) {
    if (e && (e.code === 'timeout' || e.code === 'network' || e.code === 'no-engine')) {
      return { error_code: -2, message: '无法连接服务器，请检查网络或在顶部切换服务器线路' }
    }
    return { error_code: -3, message: (e && e.message) || '登录失败' }
  }
}

// ===== 消息持久化脏区（唯一保存通道的增量标记，带版本号防并发写盘期间漏脏标） =====
const dirtyMsgVersions = new Map()
let dirtyMsgSeq = 0
// 记录本端主动发送产生的新消息 ID，仅用于识别“刚发出一条消息需要滚到底部”，避免历史补拉误触回底
const ownSentMsgIds = new Set()

export function markOwnSentMsg(id) {
  if (id == null) return
  ownSentMsgIds.add(id)
  if (ownSentMsgIds.size > 200) {
    const oldest = ownSentMsgIds.values().next().value
    if (oldest !== undefined) ownSentMsgIds.delete(oldest)
  }
}

export function consumeOwnSentMsg(id) {
  if (id == null || !ownSentMsgIds.has(id)) return false
  ownSentMsgIds.delete(id)
  return true
}

export function markMsgDirty(kind, cid) {
  dirtyMsgVersions.set(`${kind}:${cid}`, ++dirtyMsgSeq)
}

export function peekDirtyMsgSnapshot() {
  if (!dirtyMsgVersions.size) return null
  return new Map(dirtyMsgVersions)
}

export function clearDirtyMsgSnapshot(snap) {
  if (!snap) return
  let remaining = false
  for (const [k, ver] of snap) {
    if (dirtyMsgVersions.get(k) === ver) dirtyMsgVersions.delete(k)
    else if (dirtyMsgVersions.has(k)) remaining = true
  }
  return remaining
}

export function peekDirtyMsgKeys() {
  if (!dirtyMsgVersions.size) return null
  return [...dirtyMsgVersions.keys()]
}

export function clearDirtyMsgKeys(keysOrSnap) {
  if (!keysOrSnap) return
  if (keysOrSnap instanceof Map) {
    clearDirtyMsgSnapshot(keysOrSnap)
    return
  }
  for (const k of keysOrSnap) dirtyMsgVersions.delete(k)
}

export function clearAllDirtyMsgKeys() {
  dirtyMsgVersions.clear()
}

/** 消息入库闸门（唯一入口） */
export function ingestMessage(target, c) {
  if (!target || !c || c.id == null) return { kind: 'skip', id: c && c.id }
  const obj = parseMsgContent(c.content)
  const vote = parseVote(obj)
  const free = normalizeFree(c.token_free ?? c.free)
  if (vote) {
    // 自己发出的投票消息不进 store.messages，但同样消耗 token：登记到 ownVotes，供恢复倒计时统计
    const selfUid = Number(store.self && store.self.uid)
    if (selfUid > 0 && Number(c.sender_id) === selfUid && !free) {
      const sentSec = Number(c.send_time) || 0
      const vid = String(c.id)
      if (sentSec > 0) {
        const list = Array.isArray(store.ownVotes) ? store.ownVotes : (store.ownVotes = [])
        if (!list.some((x) => x && String(x.id) === vid)) {
          list.push({ id: c.id, send_time: sentSec, free: false })
        }
      }
    }
    const pollMid = vote.poll
    const pollMsg = store.messages[pollMid]
    const uid = String(c.sender_id == null ? '' : c.sender_id).trim()
    const sentAt = Number(c.send_time) || 0
    const msgId = String(c.id)
    if (pollMsg) {
      const def = parsePoll(parseMsgContent(pollMsg.content))
      const prevMeta = (def && def.voteMeta && def.voteMeta[uid]) || null
      if (prevMeta && prevMeta.ids.indexOf(msgId) !== -1) {
        return { kind: 'vote', id: c.id, pollId: pollMid, free }
      }
      const hadVote = !!(
        def &&
        ((def.votes && Object.prototype.hasOwnProperty.call(def.votes, uid)) ||
          (def.custom && Object.prototype.hasOwnProperty.call(def.custom, uid)) ||
          (def.customVotes && Object.prototype.hasOwnProperty.call(def.customVotes, uid)))
      )
      const repeat = prevMeta ? prevMeta.n > 0 : hadVote
      const isNewer = !prevMeta
        ? !hadVote
        : compareVoteOrder(sentAt, msgId, prevMeta.t, prevMeta.id) > 0
      let nextContent = pollMsg.content
      if (isNewer) {
        const merged = mergeVoteIntoPoll(pollMsg.content, pollMid, vote, c.sender_id)
        if (merged) nextContent = merged
      }
      const mobj = parseMsgContent(nextContent)
      if (mobj && mobj.type === 'poll') {
        const vmeta = { ...(mobj.voteMeta || {}) }
        const m0 = prevMeta || vmeta[uid] || { n: 0, t: 0, id: '', ids: [] }
        vmeta[uid] = {
          n: m0.n + 1,
          t: isNewer ? (sentAt > 0 ? sentAt : m0.t) : m0.t,
          id: isNewer ? msgId : m0.id,
          ids: [...m0.ids, msgId],
        }
        mobj.voteMeta = vmeta
        if (repeat) {
          mobj.invalid = { ...(mobj.invalid || {}), [uid]: 'repeat' }
        } else if (isNewer) {
          const reason = judgeVote(def, vote.pick, vote.custom, sentAt, false, vote.customPick)
          if (reason) mobj.invalid = { ...(mobj.invalid || {}), [uid]: reason }
        }
        store.messages[pollMid] = { ...pollMsg, content: JSON.stringify(mobj) }
        delete store.messages[c.id]
      }
    } else {
      mergeOrphanVote(pollMid, vote, c.sender_id, c.id, sentAt)
    }
    return { kind: 'vote', id: c.id, pollId: pollMid, free }
  }
  const reaction = parseReaction(obj)
  if (reaction) {
    // 自己发出的扣表情消息不进 store.messages，但同样消耗 token：登记到 ownVotes，供恢复倒计时统计
    const selfUid = Number(store.self && store.self.uid)
    if (selfUid > 0 && Number(c.sender_id) === selfUid && !free) {
      const sentSec = Number(c.send_time) || 0
      const rid = String(c.id)
      if (sentSec > 0) {
        const list = Array.isArray(store.ownVotes) ? store.ownVotes : (store.ownVotes = [])
        if (!list.some((x) => x && String(x.id) === rid)) {
          list.push({ id: c.id, send_time: sentSec, free: false })
        }
      }
    }
    const targetId = reaction.target
    const targetMsg = store.messages[targetId]
    if (targetMsg) {
      const nextReactions = mergeReactionIntoMap(targetMsg.reactions, reaction.emoji, c.sender_id)
      if (nextReactions) {
        store.messages[targetId] = { ...targetMsg, reactions: nextReactions }
      }
      delete store.messages[c.id]
    } else {
      mergeOrphanReaction(targetId, reaction.emoji, c.sender_id)
    }
    return { kind: 'react', id: c.id, targetId, free }
  }
  const existingMsg = store.messages[c.id]
  const prevReactions = existingMsg && existingMsg.reactions ? existingMsg.reactions : undefined
  if (parsePoll(obj) && existingMsg) {
    const prevObj = parseMsgContent(existingMsg.content)
    const nextObj = { ...obj }
    if (prevObj && prevObj.type === 'poll') {
      if (prevObj.votes) nextObj.votes = prevObj.votes
      if (prevObj.custom) nextObj.custom = prevObj.custom
      if (prevObj.customVotes) nextObj.customVotes = prevObj.customVotes
      if (prevObj.voteMeta) nextObj.voteMeta = prevObj.voteMeta
      if (prevObj.invalid) nextObj.invalid = prevObj.invalid
    }
    const baseContent = JSON.stringify(nextObj)
    const mergedContent = consumeOrphanPoll(String(c.id), baseContent) || baseContent
    const mergedReactions = consumeOrphanReactions(c.id, prevReactions) || prevReactions
    store.messages[c.id] = mergedReactions
      ? { id: c.id, sender: c.sender_id, send_time: c.send_time, content: mergedContent, free, reactions: mergedReactions }
      : { id: c.id, sender: c.sender_id, send_time: c.send_time, content: mergedContent, free }
  } else {
    const mergedReactions = consumeOrphanReactions(c.id, prevReactions) || prevReactions
    const baseMsg = mergedReactions
      ? { id: c.id, sender: c.sender_id, send_time: c.send_time, content: c.content, free, reactions: mergedReactions }
      : { id: c.id, sender: c.sender_id, send_time: c.send_time, content: c.content, free }
    store.messages[c.id] = baseMsg
    if (parsePoll(obj)) {
      const mergedContent = consumeOrphanPoll(String(c.id), store.messages[c.id].content)
      if (mergedContent) {
        store.messages[c.id] = { ...store.messages[c.id], content: mergedContent }
      }
    }
  }
  if (Array.isArray(target.message_ids) && target.message_ids.indexOf(c.id) === -1) {
    target.message_ids.push(c.id)
  }
  return { kind: 'msg', id: c.id, free }
}

export function applyChatToStore(r, pageType, pageId) {
  const c = r?.chat
  const free = normalizeFree(c?.token_free ?? c?.free ?? r?.token_free ?? r?.free)
  const target =
    pageType === 'user'
      ? store.users[pageId]
      : pageType === 'group'
        ? store.groups[pageId]
        : store.users[pageId] || store.groups[pageId]
  if (target && c) {
    ingestMessage(target, { ...c, free })
    markOwnSentMsg(c.id)
    markMsgDirty(pageType === 'group' ? 'group' : 'user', Number(pageId))
  }
  return {
    tokenInfo: { remain: r.remain_token_count, total: r.remain_token_count + r.used_token_count },
    free,
  }
}

export async function sendChatMessage({ type, targetId, msgObj }) {
  const maxMsgLength = getMaxMsgLength()
  let content = JSON.stringify(msgObj)
  if (
    content.length > maxMsgLength &&
    msgObj.type === 'file' &&
    msgObj.data &&
    String(msgObj.mime || '').startsWith('image/')
  ) {
    const overhead = content.length - msgObj.data.length
    const shrunk = await compressBase64Image(msgObj.data, msgObj.mime, {
      maxB64: Math.max(1024, maxMsgLength - overhead - 16),
    })
    if (shrunk?.data && shrunk.data.length < msgObj.data.length) {
      msgObj = { ...msgObj, data: shrunk.data, size: shrunk.size }
      content = JSON.stringify(msgObj)
    }
  }
  if (content.length > maxMsgLength) {
    if (msgObj.type === 'text') {
      return { success: false, err: { message: `消息过长（${content.length}/${maxMsgLength} 字符），请删减后重发` } }
    }
    if (msgObj.type === 'file' && String(msgObj.mime || '').startsWith('image/')) {
      return { success: false, err: { message: '图片压缩后仍超过发言长度限制，请换一张更小的图片。' } }
    }
    return { success: false, err: { message: `消息过长 (${content.length}/${maxMsgLength})` } }
  }
  // 发送走 主进程引擎（引擎负责反代 POST /chat/chat 并持有会话 cookie），
  // 返回值映射回 /chat/chat 的响应形状，调用方（applyChatToStore 等）无需区分平台。
  const r = await engineSend({ type, targetId: Number(targetId), msgObj })
  if (!r) return { success: false, err: { message: '发送失败（引擎无响应）' } }
  if (r.success === false) {
    return { success: false, err: { message: r.message || '发送失败' } }
  }
  const chat = Array.isArray(r.chats) ? r.chats[0] : null
  const remain = r.token && typeof r.token.remain === 'number' ? r.token.remain : undefined
  const total = r.token && typeof r.token.total === 'number' ? r.token.total : undefined
  return {
    success: true,
    chat,
    remain_token_count: remain,
    used_token_count: remain != null && total != null ? Math.max(0, total - remain) : 0,
  }
}
