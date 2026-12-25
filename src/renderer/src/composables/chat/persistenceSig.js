// 增量落盘指纹与脏状态缓存（纯内存，不参与响应式）。
// 桌面端每次 saveAll 以前都会把所有会话 JSON 深拷一遍、并把脏会话的整段历史（最多
// 1000 条，可能含 100KB 的 base64 图）重新序列化再跨 IPC。这里记住「上次落盘时的
// 会话指纹」与「已经落过的消息 id / 内容指纹」，只把真正新增/变化的部分发出去。

let saveCacheUid = null
const savedConvoSig = new Map() // 'user:101' -> 上次落盘的 meta 指纹
const savedMsgIds = new Map() // 'user:101' -> Set<已落盘 mid>
// 同一条消息会被原地重写（chatSync 合并投票 votes/custom/voteMeta、失效标记），id 不变但内容变了。
// 所以除「id 落过盘」外还要记「上次落盘时的内容指纹」，指纹变了必须重发。
// 指纹只保存紧凑哈希（长度 + 双 32 位哈希），不再在内存中保留整条消息的 JSON 字符串。
const savedMsgSig = new Map() // 'user:101' -> Map<mid, 内容指纹>
let savedPrefsSig = ''

/**
 * 轻量字符串指纹：长度 + 双 32 位哈希（FNV-1a + DJB2/imul 变体）。
 * 用于 savedMsgSig / savedConvoSig / savedPrefsSig，避免长期持有大段 JSON/base64 字符串。
 */
export function digestString(str) {
  let h1 = 0x811c9dc5
  let h2 = 5381
  const len = str.length
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2, 33) ^ c
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
}

export function msgSigOf(m) {
  try {
    const json = JSON.stringify(m)
    if (typeof json !== 'string') return null
    return digestString(json)
  } catch {
    return null
  }
}

/**
 * 对仅含原始值（或空数组）的会话元数据做零分配指纹（跳过 _fetchedAt），
 * 避免 saveAllOnce 对数千名未变更的 ranklist 用户反复执行 plainCopy + JSON.stringify。
 * 若含有嵌套对象或非空数组，返回 null 交回 JSON.stringify 路径处理。
 */
export function tryFastConvoSig(obj) {
  if (!obj || typeof obj !== 'object') return null
  let h1 = 0x811c9dc5
  let h2 = 5381
  let count = 0
  for (const k in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue
    if (k === '_fetchedAt') continue
    const v = obj[k]
    const t = typeof v
    if (t === 'function' || t === 'symbol' || t === 'undefined') continue
    if (t === 'object' && v !== null) {
      if (Array.isArray(v) && v.length === 0) {
        for (let i = 0; i < k.length; i++) {
          const c = k.charCodeAt(i)
          h1 = Math.imul(h1 ^ c, 0x01000193)
          h2 = Math.imul(h2, 33) ^ c
        }
        h1 = Math.imul(h1 ^ 0x5b5d, 0x01000193)
        h2 = Math.imul(h2, 33) ^ 0x5b5d
        count++
        continue
      }
      return null
    }
    const piece = k + ':' + t + ':' + (v === null ? 'null' : String(v)) + '\0'
    for (let i = 0; i < piece.length; i++) {
      const c = piece.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193)
      h2 = Math.imul(h2, 33) ^ c
    }
    count++
  }
  return `f:${count}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
}

export function convoSigOf(obj) {
  const fast = tryFastConvoSig(obj)
  if (fast !== null) return fast
  if (obj && typeof obj === 'object' && obj._fetchedAt !== undefined) {
    const tmp = { ...obj }
    delete tmp._fetchedAt
    return 'j:' + digestString(JSON.stringify(tmp))
  }
  return 'j:' + digestString(JSON.stringify(obj))
}

export function resetSaveCache() {
  saveCacheUid = null
  savedConvoSig.clear()
  savedMsgIds.clear()
  savedMsgSig.clear()
  savedPrefsSig = ''
}

export function ensureSaveCache(uid) {
  const key = uid == null ? '' : String(uid)
  if (saveCacheUid === key) return
  resetSaveCache()
  saveCacheUid = key
}

export function getSavedConvoSig(key) {
  return savedConvoSig.get(key)
}

export function setSavedConvoSigs(entries) {
  for (const [k, sig] of entries) savedConvoSig.set(k, sig)
}

export function getSavedPrefsSig() {
  return savedPrefsSig
}

export function setSavedPrefsSig(sig) {
  savedPrefsSig = sig
}

/**
 * 轻量 plain 拷贝：剥掉 Vue Proxy、去掉 undefined/函数（与原来的 JSON 往返同口径），
 * 但不再经过 JSON.parse —— 大段 base64 只复制字符串引用，不做二次解析。
 */
export function plainCopy(v, depth = 0) {
  if (v == null) return v
  const t = typeof v
  if (t === 'function' || t === 'symbol') return undefined
  if (t !== 'object') return v
  if (v instanceof Date) return v.toISOString()
  if (depth > 8) return v
  if (Array.isArray(v)) {
    const out = new Array(v.length)
    for (let i = 0; i < v.length; i++) {
      const c = plainCopy(v[i], depth + 1)
      out[i] = c === undefined ? null : c
    }
    return out
  }
  if (v instanceof Map || v instanceof Set) return v
  const out = {}
  for (const k in v) {
    if (!Object.prototype.hasOwnProperty.call(v, k)) continue
    const c = plainCopy(v[k], depth + 1)
    if (c !== undefined) out[k] = c
  }
  return out
}

export function sameVoteList(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x === y) continue
    if (!x || !y || x.id !== y.id || x.send_time !== y.send_time || x.free !== y.free) return false
  }
  return true
}

export function msgIdSet(key) {
  let s = savedMsgIds.get(key)
  if (!s) {
    s = new Set()
    savedMsgIds.set(key, s)
  }
  return s
}

export function markIdsSaved(key, ids) {
  if (!key || !Array.isArray(ids) || !ids.length) return
  const s = msgIdSet(key)
  for (const id of ids) s.add(id)
}

export function msgSigMap(key) {
  let m = savedMsgSig.get(key)
  if (!m) {
    m = new Map()
    savedMsgSig.set(key, m)
  }
  return m
}

export function markMsgSigSaved(key, entries) {
  if (!key || !Array.isArray(entries) || !entries.length) return
  const m = msgSigMap(key)
  for (const [mid, sig] of entries) m.set(mid, sig)
}

/** 仅按刚从本地库读到的新增批次记录指纹，避免把内存里被改写过的旧消息误标为已保存。 */
export function seedLoadedMessagesSigs(key, rows, insertedBatch) {
  const loadedIds = rows.map((m) => m && m.id).filter((id) => id != null)
  markIdsSaved(key, loadedIds)
  const seeded = []
  for (const m of rows) {
    if (!m || m.id == null || !insertedBatch[m.id]) continue
    const sig = msgSigOf(insertedBatch[m.id])
    if (sig != null) seeded.push([m.id, sig])
  }
  if (seeded.length) markMsgSigSaved(key, seeded)
}

/** 冷启动从库里恢复的数据本来就已落盘：把它们记为「已保存」，避免首轮 saveAll 全量重写。 */
export function seedSavedIdsFromStore(users, groups, messages) {
  const seed = (key, ids) => {
    markIdsSaved(key, ids)
    const sigs = []
    for (const mid of ids) {
      const m = messages[mid]
      if (!m) continue
      const sig = msgSigOf(m)
      if (sig != null) sigs.push([mid, sig])
    }
    if (sigs.length) markMsgSigSaved(key, sigs)
  }
  for (const [id, u] of Object.entries(users || {})) {
    if (!u || !Array.isArray(u.message_ids)) continue
    const ids = u.message_ids.filter((mid) => messages[mid])
    if (ids.length) seed('user:' + id, ids)
  }
  for (const [id, g] of Object.entries(groups || {})) {
    if (!g || !Array.isArray(g.message_ids)) continue
    const ids = g.message_ids.filter((mid) => messages[mid])
    if (ids.length) seed('group:' + id, ids)
  }
}
