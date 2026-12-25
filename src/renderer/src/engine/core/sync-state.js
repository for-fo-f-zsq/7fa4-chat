// Pure-ESM sync state algorithms shared by Web & Android engines.
// Aligned with src/main/engine/sync.js and fingerprints from src/main/engine/index.js.

import { chatSendTime, baselineKey, parseBaselineKey } from './protocol.js'

/** Target baseline key ('u:<id>' / 'g:<id>'). */
export function keyOf(kind, id) {
  return baselineKey(kind, id)
}

/** Message id (supports id or chat_id). */
export function chatId(chat) {
  const id = Number(chat && (chat.id != null ? chat.id : chat.chat_id))
  return Number.isFinite(id) ? id : 0
}

/**
 * Compute target-times changes using Map-based lastSendTimes and sameSecond.
 * Matches src/main/engine/sync.js collectChanges semantics:
 * - id <= 0 || sec <= 0 -> skip
 * - sec < prev -> stale response, ignore
 * - sec === prev -> ignore if seed/prev===0/sameSecond[key]===sec, else mark sameSecond and emit change
 * - sec > prev -> if seed only record baseline, else emit change (fresh = prev === 0)
 */
export function collectChanges({ lastSendTimes, sameSecond, users, groups, seed = false }) {
  const changes = []
  const apply = (raw, kind) => {
    if (!raw || typeof raw !== 'object') return
    for (const rawKey of Object.keys(raw)) {
      const id = Number(rawKey)
      const sec = Number(raw[rawKey]) || 0
      if (!(id > 0) || !(sec > 0)) continue
      const key = keyOf(kind, id)
      const prev = Number(lastSendTimes.get(key)) || 0
      if (sec < prev) continue
      if (sec === prev) {
        if (seed || prev === 0 || sameSecond.get(key) === sec) continue
        sameSecond.set(key, sec)
        changes.push({ kind, id, key, sec, fresh: false })
        continue
      }
      if (seed) {
        lastSendTimes.set(key, sec)
        continue
      }
      changes.push({ kind, id, key, sec, fresh: prev === 0 })
    }
  }
  apply(users, 'user')
  apply(groups, 'group')
  return changes
}

/** Keep only chats with send_time >= since. */
export function filterSince(chats, since) {
  const base = Number(since) || 0
  if (!base) return Array.isArray(chats) ? chats.slice() : []
  const out = []
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (chatSendTime(chat) >= base) out.push(chat)
  }
  return out
}

/** Deduplicate by chat id and sort ascending by send_time. */
export function mergeChats(lists) {
  const seen = new Set()
  const out = []
  for (const list of Array.isArray(lists) ? lists : [lists]) {
    for (const chat of Array.isArray(list) ? list : []) {
      const id = chatId(chat)
      if (id) {
        if (seen.has(id)) continue
        seen.add(id)
      }
      out.push(chat)
    }
  }
  out.sort((a, b) => chatSendTime(a) - chatSendTime(b))
  return out
}

/** Maximum send_time (seconds) across chats, or 0 if empty. */
export function maxSendTime(chats) {
  let max = 0
  for (const chat of Array.isArray(chats) ? chats : []) {
    const t = chatSendTime(chat)
    if (t > max) max = t
  }
  return max
}

/** Deduplicate chats against delivered Set while preserving input order. */
export function takeNewChats(delivered, chats) {
  const out = []
  for (const chat of Array.isArray(chats) ? chats : []) {
    const id = chatId(chat)
    if (id) {
      if (delivered.has(id)) continue
      delivered.add(id)
    }
    out.push(chat)
  }
  return out
}

/** Extract { userIds, groupIds } from /chat/info response. */
export function extractTargetIds(infoRaw) {
  const root = infoRaw || {}
  const friends = Array.isArray(root.friends)
    ? root.friends
    : Array.isArray(root.user && root.user.friends)
      ? root.user.friends
      : []
  const groups = Array.isArray(root.groups) ? root.groups : []
  const userIds = []
  const groupIds = []
  for (const f of friends) {
    const id = Number(f && (f.id != null ? f.id : f.uid))
    if (id > 0) userIds.push(id)
  }
  for (const g of groups) {
    const id = Number(g && (g.id != null ? g.id : g.gid))
    if (id > 0) groupIds.push(id)
  }
  return { userIds, groupIds }
}

/**
 * Infer peer id after sending a message (to advance baseline safely).
 * - group: targetId
 * - user: if sender === selfUid, return receiver; otherwise sender; fallback targetId.
 */
export function peerIdOf(chat, kind, targetId, selfUid) {
  if (kind === 'group') return Number(targetId) || 0
  const sender = Number(chat && (chat.sender_id != null ? chat.sender_id : chat.sender))
  const receiver = Number(chat && (chat.receiver_id != null ? chat.receiver_id : chat.receiver))
  if (Number(selfUid) && sender === Number(selfUid)) return receiver || Number(targetId) || 0
  return sender || Number(targetId) || 0
}

/** Fingerprint of /chat/info structure (selfUid, friend ids, group ids). */
export function infoFingerprint(infoRaw, selfUid = 0) {
  try {
    const d = infoRaw || {}
    return JSON.stringify({
      selfUid: Number(selfUid) || 0,
      friends: (Array.isArray(d.friends) ? d.friends : []).map((f) => Number(f && (f.id != null ? f.id : f.uid)) || 0),
      groups: (Array.isArray(d.groups) ? d.groups : []).map((g) => Number(g && (g.id != null ? g.id : g.gid)) || 0),
    })
  } catch {
    return ''
  }
}

/**
 * Fingerprint of notices list including id, read, readAt, checked, noticed, date, notice_text.
 * Matches src/main/engine/index.js noticesFingerprint.
 */
export function noticesFingerprint(list) {
  try {
    return JSON.stringify((Array.isArray(list) ? list : []).map((notice) => {
      if (!notice || typeof notice !== 'object') return String(notice)
      const id = notice.id != null ? notice.id : notice.notice_id
      const read = notice.read != null ? notice.read : notice.is_read
      const readAt = notice.read_at != null ? notice.read_at : notice.readAt
      const checked = notice.checked != null ? notice.checked : ''
      const noticed = notice.noticed != null ? notice.noticed : ''
      const text = notice.notice_text != null
        ? notice.notice_text
        : (notice.noticeText != null ? notice.noticeText : '')
      const date = notice.date != null ? notice.date : ''
      return `${id}:${read == null ? '' : read}:${readAt == null ? '' : readAt}:${checked}:${noticed}:${date}:${text}`
    }))
  } catch {
    return ''
  }
}

/** Convert Map<'u:1', sec> into { user: {1: sec}, group: {2: sec} }. */
export function splitBaselines(lastSendTimes) {
  const user = {}
  const group = {}
  const entries = lastSendTimes instanceof Map
    ? lastSendTimes.entries()
    : Object.entries(lastSendTimes || {})
  for (const [key, sec] of entries) {
    const parsed = parseBaselineKey(key)
    if (!parsed) continue
    if (parsed.kind === 'group') group[parsed.id] = Number(sec) || 0
    else user[parsed.id] = Number(sec) || 0
  }
  return { user, group }
}

/** Serialize baseline Maps into persistence-friendly shape. */
export function serializeBaselines(lastSendTimes, sameSecond) {
  return {
    lastSendTimes: lastSendTimes instanceof Map ? [...lastSendTimes.entries()] : [],
    sameSecond: sameSecond instanceof Map ? [...sameSecond.entries()] : [],
  }
}

/** Restore baseline Maps from serialized entries array or legacy split object. */
export function restoreBaselines(maps, saved) {
  const { lastSendTimes, sameSecond } = maps
  if (!saved || typeof saved !== 'object') return maps
  if (Array.isArray(saved.lastSendTimes)) {
    for (const entry of saved.lastSendTimes) {
      if (!Array.isArray(entry)) continue
      const [key, sec] = entry
      const n = Number(sec) || 0
      if (key && n > 0) lastSendTimes.set(String(key), n)
    }
  } else {
    const put = (raw, kind) => {
      if (!raw || typeof raw !== 'object') return
      for (const rawKey of Object.keys(raw)) {
        const id = Number(rawKey)
        const sec = Number(raw[rawKey]) || 0
        if (id > 0 && sec > 0) lastSendTimes.set(keyOf(kind, id), sec)
      }
    }
    put(saved.lastSendTimesUser, 'user')
    put(saved.lastSendTimesGroup, 'group')
    put(saved.user, 'user')
    put(saved.group, 'group')
  }
  if (Array.isArray(saved.sameSecond)) {
    for (const entry of saved.sameSecond) {
      if (!Array.isArray(entry)) continue
      const [key, sec] = entry
      const n = Number(sec) || 0
      if (key && n > 0) sameSecond.set(String(key), n)
    }
  } else {
    const putSame = (raw, kind) => {
      if (!raw || typeof raw !== 'object') return
      for (const rawKey of Object.keys(raw)) {
        const id = Number(rawKey)
        const sec = Number(raw[rawKey]) || 0
        if (id > 0 && sec > 0) sameSecond.set(keyOf(kind, id), sec)
      }
    }
    putSame(saved.sameSecondUser, 'user')
    putSame(saved.sameSecondGroup, 'group')
  }
  return maps
}

/** Add a target key to the backfill queue. */
export function enqueueBackfill(backfill, key) {
  if (backfill && key) backfill.add(String(key))
}

/** Remove a target key from the backfill queue. */
export function dequeueBackfill(backfill, key) {
  if (backfill && key) backfill.delete(String(key))
}

/** Create fresh Map/Set sync tracking containers. */
export function createSyncMaps() {
  return {
    lastSendTimes: new Map(),
    sameSecond: new Map(),
    backfill: new Set(),
  }
}
