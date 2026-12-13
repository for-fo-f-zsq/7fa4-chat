// 消息扣表情（Reaction）协议与聚合工具：
//   - 底层为独立隐藏动作消息：{ type: 'react', target: <msgId>, emoji: '<QQ表情code>', op: 'add' }
//   - 仅支持 qqface-data.js 中的官方 QQ 表情（通过 QUANCODE 严格校验）。
//   - 业务规则：扣上后不支持取消，只能追加；同一个人对同一条消息扣同一个表情幂等去重。
//   - 数据直接落在目标消息对象 store.messages[targetId].reactions 上：{ '/赞': ['991', '1002'] }，
//     随既有消息持久化指纹机制自动落盘，无需改动 SQLite schema。

import { QUANCODE, qqfaceUrl } from '../qqface-data.js'

export const DEFAULT_QUICK_REACTIONS = ['/变形', '/惊吓', '/略略略', '/撇嘴', '/惊讶', '/疑问']

const orphanReactions = new Map() // targetId(string) -> Map<emojiCode, Set<uidStr>>
const MAX_ORPHAN_TARGETS = 500

export function resolveQqface(raw) {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  if (!key) return null
  return QUANCODE.get(key) || QUANCODE.get(key.startsWith('/') ? key : '/' + key) || null
}

/**
 * 解析一条扣表情动作消息；非法或非 QQ 表情一律返回 null。
 * @returns {{ target: string|number, emoji: string, op: 'add' } | null}
 */
export function parseReaction(obj) {
  if (!obj || typeof obj !== 'object' || obj.type !== 'react') return null
  const target = obj.target
  if (target == null || target === '') return null
  const op = obj.op == null ? 'add' : String(obj.op)
  if (op !== 'add') return null
  const face = resolveQqface(obj.emoji)
  if (!face) return null
  return { target, emoji: face.code, op: 'add' }
}

/**
 * 生成发送用的扣表情消息 JSON 字符串；非 QQ 表情返回 null。
 */
export function makeReactionContent(targetId, emoji) {
  if (targetId == null || targetId === '') return null
  const face = resolveQqface(emoji)
  if (!face) return null
  return JSON.stringify({
    type: 'react',
    target: targetId,
    emoji: face.code,
    op: 'add',
  })
}

/**
 * 将 (emojiCode, senderUid) 幂等并入 reactions map。
 * 若已存在则返回 null（表示无变化），否则返回浅拷贝的新对象（触发 Vue 响应式与持久化指纹变更）。
 */
export function mergeReactionIntoMap(reactions, emojiCode, senderUid) {
  const face = resolveQqface(emojiCode)
  const uid = String(senderUid == null ? '' : senderUid).trim()
  if (!face || !uid) return null
  const code = face.code
  const cur = reactions && typeof reactions === 'object' ? reactions : {}
  const prevList = Array.isArray(cur[code]) ? cur[code].map(String) : []
  if (prevList.includes(uid)) return null
  return {
    ...cur,
    [code]: [...prevList, uid],
  }
}

export function mergeOrphanReaction(targetId, emojiCode, senderUid) {
  const key = String(targetId == null ? '' : targetId)
  const face = resolveQqface(emojiCode)
  const uid = String(senderUid == null ? '' : senderUid).trim()
  if (!key || !face || !uid) return
  if (!orphanReactions.has(key) && orphanReactions.size >= MAX_ORPHAN_TARGETS) {
    const oldest = orphanReactions.keys().next().value
    if (oldest !== undefined) orphanReactions.delete(oldest)
  }
  let byEmoji = orphanReactions.get(key)
  if (!byEmoji) {
    byEmoji = new Map()
    orphanReactions.set(key, byEmoji)
  }
  let uids = byEmoji.get(face.code)
  if (!uids) {
    uids = new Set()
    byEmoji.set(face.code, uids)
  }
  uids.add(uid)
}

export function consumeOrphanReactions(targetId, baseReactions) {
  const key = String(targetId == null ? '' : targetId)
  const byEmoji = orphanReactions.get(key)
  if (!byEmoji) return null
  orphanReactions.delete(key)
  let next = baseReactions && typeof baseReactions === 'object' ? baseReactions : null
  for (const [code, uids] of byEmoji) {
    for (const uid of uids) {
      const merged = mergeReactionIntoMap(next, code, uid)
      if (merged) next = merged
    }
  }
  return next
}

export function hasUserReacted(reactions, emojiCode, uid) {
  const face = resolveQqface(emojiCode)
  const uidStr = String(uid == null ? '' : uid).trim()
  if (!face || !uidStr || !reactions || typeof reactions !== 'object') return false
  const list = reactions[face.code]
  return Array.isArray(list) && list.map(String).includes(uidStr)
}

/**
 * 将消息上的 reactions map 转为气泡下方渲染数组。
 */
export function aggregateReactions(reactions, selfUid) {
  if (!reactions || typeof reactions !== 'object') return []
  const selfStr = String(selfUid == null ? '' : selfUid).trim()
  const items = []
  for (const [code, rawUsers] of Object.entries(reactions)) {
    const face = resolveQqface(code)
    if (!face || !Array.isArray(rawUsers) || !rawUsers.length) continue
    const seen = new Set()
    const users = []
    for (const u of rawUsers) {
      const s = String(u == null ? '' : u).trim()
      if (!s || seen.has(s)) continue
      seen.add(s)
      users.push(s)
    }
    if (!users.length) continue
    items.push({
      code: face.code,
      name: face.name,
      file: face.file,
      url: qqfaceUrl(face.file),
      count: users.length,
      reacted: selfStr ? seen.has(selfStr) : false,
      users,
    })
  }
  items.sort((a, b) => b.count - a.count)
  return items
}
