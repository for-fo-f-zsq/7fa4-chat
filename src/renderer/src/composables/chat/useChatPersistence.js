import { ref } from 'vue'
import { store } from '../../store.js'
import {
  clearAllDirtyMsgKeys,
  clearDirtyMsgSnapshot,
  markMsgDirty,
  normalizeFree,
  peekDirtyMsgSnapshot,
} from '../../utils/chatSync.js'
import {
  convoSigOf,
  digestString,
  ensureSaveCache,
  getSavedConvoSig,
  getSavedPrefsSig,
  markIdsSaved,
  markMsgSigSaved,
  msgSigMap,
  msgSigOf,
  plainCopy,
  resetSaveCache,
  sameVoteList,
  seedLoadedMessagesSigs,
  seedSavedIdsFromStore,
  setSavedConvoSigs,
  setSavedPrefsSig,
} from './persistenceSig.js'

const OWN_VOTE_TTL_SEC = 24 * 60 * 60
const LAST_UID_KEY = '7fa4_last_uid'
// 落盘防抖：新消息到达后延迟这么久再写盘，把连续几条合并成一次事务
const SAVE_DEBOUNCE_MS = 1500
// 首次打开会话时从本地库预取的条数（更早的历史按页补拉：loadOlderFromStore）
const ENSURE_LIMIT = 50
const OLDER_PAGE_SIZE = 50
const MAX_SAVE_RETRIES = 3

let activePersistFns = null

export function pruneOwnVotes(list, nowSec = Math.floor(Date.now() / 1000)) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const v of list) {
    if (!v || v.id == null) continue
    const t = Number(v.send_time) || 0
    if (t <= 0 || nowSec - t > OWN_VOTE_TTL_SEC) continue
    const key = String(v.id)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id: v.id, send_time: t, free: normalizeFree(v.free) })
  }
  return out
}

export function recordOwnVote(entry) {
  if (!entry || entry.id == null) return
  const nowSec = Math.floor(Date.now() / 1000)
  const next = pruneOwnVotes(
    [
      ...(Array.isArray(store.ownVotes) ? store.ownVotes : []),
      {
        id: entry.id,
        send_time: Number(entry.send_time) || nowSec,
        free: normalizeFree(entry.free),
      },
    ],
    nowSec,
  )
  store.ownVotes = next
  activePersistFns?.scheduleSave?.()
}

export function persistNow() {
  return activePersistFns?.saveAll?.()
}

export function schedulePersistSave(delayMs = 1500) {
  return activePersistFns?.scheduleSave?.(delayMs)
}

function readFallbackUid() {
  try {
    const cachedSelf = JSON.parse(localStorage.getItem('7fa4_self') || 'null')
    if (cachedSelf && cachedSelf.uid) return cachedSelf
  } catch {}
  try {
    const raw = localStorage.getItem(LAST_UID_KEY)
    if (raw) {
      const n = Number(raw)
      return { uid: Number.isFinite(n) && n > 0 ? n : raw }
    }
  } catch {}
  return null
}

function syncPinnedConvosFromStore() {
  const pinned = { ...(store.pinnedConvos || {}) }
  for (const [id, u] of Object.entries(store.users || {})) {
    if (!u) continue
    const key = `user_${id}`
    if (u.pinned) pinned[key] = true
    else delete pinned[key]
  }
  for (const [id, g] of Object.entries(store.groups || {})) {
    if (!g) continue
    const key = `group_${id}`
    if (g.pinned) pinned[key] = true
    else delete pinned[key]
  }
  store.pinnedConvos = pinned
  return pinned
}

function applyPinnedConvosToStore() {
  const pinned = store.pinnedConvos || {}
  for (const [id, u] of Object.entries(store.users || {})) {
    if (!u) continue
    const key = `user_${id}`
    if (pinned[key]) u.pinned = true
    else if (u.pinned) pinned[key] = true
  }
  for (const [id, g] of Object.entries(store.groups || {})) {
    if (!g) continue
    const key = `group_${id}`
    if (pinned[key]) g.pinned = true
    else if (g.pinned) pinned[key] = true
  }
}

function normalizeConvoEntries(map, isGroup) {
  Object.values(map).forEach((item) => {
    if (Array.isArray(item.messages) && !item.message_ids) {
      item.message_ids = item.messages.map((m) => m.id)
      delete item.messages
    }
    if (!Array.isArray(item.message_ids)) item.message_ids = []
    if (item.unread === undefined || item.unread === false) item.unread = 0
    if (item.unread === true) item.unread = 1
    if (item.pinned === undefined) item.pinned = false
    if (isGroup) {
      if (item.mentioned === undefined) item.mentioned = false
      if (item.exited === undefined) item.exited = false
      if (item.blocked === undefined) item.blocked = false
    }
  })
}

/**
 * 会话与消息的本地 SQLite / 网页端偏好持久化：
 * 统一快照保存 saveAll、短防抖落盘 scheduleSave、按需补拉历史 ensureConvoMessages/loadOlderFromStore、
 * 冷启动恢复 loadData、退登/切后台兜底 flushData。
 */
export function useChatPersistence() {
  const idsHydrated = new Set()
  const loadedDataUid = ref(null)
  let activeSavePromise = null
  let rerunRequested = false
  let debounceTimer = null
  let retryTimer = null
  let retryCount = 0

  function clearTimers() {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  function resetLoadedUid() {
    loadedDataUid.value = null
    idsHydrated.clear()
    resetSaveCache()
    clearTimers()
    retryCount = 0
  }

  function clearDirtyState() {
    clearAllDirtyMsgKeys()
    idsHydrated.clear()
    resetSaveCache()
  }

  function collectDirtyMessages(dirtySnap) {
    const messages = {}
    const pendingMsgIds = []
    const pendingMsgSig = []
    if (!dirtySnap) return { messages, pendingMsgIds, pendingMsgSig }
    for (const key of dirtySnap.keys()) {
      const [kind, cid] = key.split(':')
      const target = kind === 'group' ? store.groups[cid] : store.users[cid]
      if (!target || !Array.isArray(target.message_ids)) continue
      const sigMap = msgSigMap(key)
      const batch = []
      const mids = []
      const sigs = []
      for (const mid of target.message_ids) {
        const m = store.messages[mid]
        if (!m) continue
        const sig = msgSigOf(m)
        if (sig != null && sigMap.get(mid) === sig) continue
        const copy = plainCopy(m)
        batch.push(copy)
        mids.push(mid)
        sigs.push([mid, sig != null ? sig : (msgSigOf(copy) || '')])
      }
      if (batch.length) {
        messages[key] = batch
        pendingMsgIds.push([key, mids])
        pendingMsgSig.push([key, sigs])
      }
    }
    return { messages, pendingMsgIds, pendingMsgSig }
  }

  async function saveAllOnce() {
    const uid = store.self.uid
    if (!uid) return
    ensureSaveCache(uid)
    try { localStorage.setItem(LAST_UID_KEY, String(uid)) } catch {}
    const pinnedConvos = syncPinnedConvosFromStore()
    const ownVotes = pruneOwnVotes(store.ownVotes)
    // 每次落盘都赋新数组会让所有依赖 ownVotes 的视图白重算，只有内容真变了才写回
    if (!sameVoteList(store.ownVotes, ownVotes)) store.ownVotes = ownVotes
    const prefs = plainCopy({
      drafts: store.drafts || {},
      mutedConvos: store.mutedConvos || {},
      hiddenConvos: store.hiddenConvos || {},
      pinnedConvos,
      stickers: store.stickers || [],
      ownVotes,
    })
    const prefsSig = digestString(JSON.stringify(prefs))
    const prefsChanged = prefsSig !== getSavedPrefsSig()

    // 1) 会话元数据：指纹没变的不发、也不做 plainCopy（ranklist 数千条平铺条目走零分配哈希）
    const convos = []
    const pendingConvoSig = new Map()
    const collectConvo = (kind, id, obj) => {
      if (!obj) return
      const ckey = kind + ':' + id
      const sig = convoSigOf(obj)
      if (getSavedConvoSig(ckey) === sig) return
      pendingConvoSig.set(ckey, sig)
      convos.push({ kind, cid: Number(id), meta: plainCopy(obj) })
    }
    for (const [id, u] of Object.entries(store.users || {})) {
      if (u && u.uid != null) collectConvo('user', id, u)
    }
    for (const [id, g] of Object.entries(store.groups || {})) {
      if (g && g.gid != null) collectConvo('group', id, g)
    }

    // 2) 消息：脏会话里「新增或内容变化」的消息才发（按内容指纹避免原地改写被跳过）。
    const dirtySnap = peekDirtyMsgSnapshot()
    const { messages, pendingMsgIds, pendingMsgSig } = collectDirtyMessages(dirtySnap)

    const hasMessages = Object.keys(messages).length > 0
    if (!convos.length && !hasMessages && !prefsChanged) {
      if (dirtySnap) clearDirtyMsgSnapshot(dirtySnap)
      return
    }

    const r = await window.api.storeSaveAll(uid, {
      convos,
      messages,
      prefs: prefsChanged ? prefs : undefined,
    })
    if (r && r.success === false) throw new Error(r.error || 'storeSaveAll failed')
    // 成功之后才更新指纹/已落盘 id，避免失败时把未写盘的数据当成已保存
    setSavedPrefsSig(prefsSig)
    setSavedConvoSigs(pendingConvoSig)
    for (const [key, mids] of pendingMsgIds) markIdsSaved(key, mids)
    for (const [key, sigs] of pendingMsgSig) markMsgSigSaved(key, sigs)
    // 按版本号安全清理本次快照脏标；若存盘期间同会话又来了新消息，保留脏标并触发补存
    if (clearDirtyMsgSnapshot(dirtySnap)) rerunRequested = true
  }

  async function saveAll() {
    clearTimers()
    const uid = store.self.uid
    if (!uid) return
    if (activeSavePromise) {
      rerunRequested = true
      await activeSavePromise
      return
    }
    activeSavePromise = (async () => {
      do {
        rerunRequested = false
        try {
          await saveAllOnce()
          retryCount = 0
        } catch (e) {
          console.error('[Persistence] saveAll 失败:', e)
          if (!rerunRequested && store.self.uid && retryCount < MAX_SAVE_RETRIES) {
            const delay = 1000 * Math.pow(2, retryCount++)
            retryTimer = setTimeout(() => {
              retryTimer = null
              saveAll()
            }, delay)
          }
        }
      } while (rerunRequested && store.self.uid)
    })().finally(() => {
      activeSavePromise = null
    })
    await activeSavePromise
  }

  function scheduleSave(delayMs = SAVE_DEBOUNCE_MS) {
    if (!store.self.uid) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      saveAll()
    }, Math.max(50, Number(delayMs) || SAVE_DEBOUNCE_MS))
  }

  async function ensureConvoMessages(kind, cid) {
    const uid = store.self.uid
    if (!uid || cid == null) return
    const target = kind === 'group' ? store.groups[cid] : store.users[cid]
    if (!target || !Array.isArray(target.message_ids)) return
    const key = kind + ':' + cid
    const firstTime = !idsHydrated.has(key)
    if (!firstTime && !target.message_ids.some((mid) => !store.messages[mid])) return
    store.loadingConvoKey = key
    try {
      const r = await window.api.storeLoadMessages(uid, kind, Number(cid), ENSURE_LIMIT)
      if (!r.success || !Array.isArray(r.data)) return
      const batch = {}
      for (const m of r.data) {
        if (!m || m.id == null || store.messages[m.id]) continue
        batch[m.id] = { ...m, free: normalizeFree(m.token_free ?? m.free) }
      }
      if (Object.keys(batch).length) Object.assign(store.messages, batch)
      seedLoadedMessagesSigs(key, r.data, batch)
      if (firstTime) {
        let added = 0
        for (const m of r.data) {
          const mid = m && m.id
          if (mid == null) continue
          if (target.message_ids.indexOf(mid) === -1) {
            target.message_ids.push(mid)
            added++
          }
        }
        idsHydrated.add(key)
        if (added) markMsgDirty(kind === 'group' ? 'group' : 'user', Number(cid))
      }
    } catch {} finally {
      if (store.loadingConvoKey === key) store.loadingConvoKey = ''
    }
  }

  /**
   * 上滑翻页：从本地库再取一页更早的消息（比当前已加载的最早 send_time 更早）。
   * 桌面端 onMessageAreaScrollToTop 在「可见条数已用完但 message_ids 里还有未加载的 id」时调用。
   * @returns {{ loaded: number, exhausted: boolean }}
   */
  async function loadOlderFromStore(kind, cid, pageSize = OLDER_PAGE_SIZE) {
    const uid = store.self.uid
    if (!uid || cid == null) return { loaded: 0, exhausted: true }
    const target = kind === 'group' ? store.groups[cid] : store.users[cid]
    if (!target || !Array.isArray(target.message_ids)) return { loaded: 0, exhausted: true }
    const key = kind + ':' + cid
    let before = null
    for (const mid of target.message_ids) {
      const m = store.messages[mid]
      if (!m) continue
      const t = Number(m.send_time) || 0
      if (t > 0 && (before == null || t < before)) before = t
    }
    if (before == null) return { loaded: 0, exhausted: true }
    try {
      const limit = Number(pageSize) || OLDER_PAGE_SIZE
      const r = await window.api.storeLoadMessages(uid, kind, Number(cid), limit, before)
      if (!r.success || !Array.isArray(r.data) || !r.data.length) return { loaded: 0, exhausted: true }
      const batch = {}
      const fresh = []
      for (const m of r.data) {
        if (!m || m.id == null) continue
        if (!store.messages[m.id]) {
          batch[m.id] = { ...m, free: normalizeFree(m.token_free ?? m.free) }
        }
        if (target.message_ids.indexOf(m.id) === -1) fresh.push(m.id)
      }
      if (Object.keys(batch).length) Object.assign(store.messages, batch)
      seedLoadedMessagesSigs(key, r.data, batch)
      if (fresh.length) {
        // 更早的消息排在 message_ids 前面（保持升序，useCurrentMessages 的零拷贝路径依赖这一点）
        fresh.sort((a, b) => a - b)
        target.message_ids.unshift(...fresh)
      }
      return { loaded: Object.keys(batch).length, exhausted: r.data.length < limit }
    } catch {
      return { loaded: 0, exhausted: false }
    }
  }

  async function flushData() {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    await saveAll()
  }

  async function loadData() {
    if (!store.self.uid) {
      const fallback = readFallbackUid()
      if (fallback && fallback.uid) Object.assign(store.self, fallback)
    }
    const uid = store.self.uid
    if (!uid || loadedDataUid.value === uid) return
    loadedDataUid.value = uid
    try { localStorage.setItem(LAST_UID_KEY, String(uid)) } catch {}
    try { await window.api.storeInit(uid) } catch {}
    try {
      const [cr, pr, lr] = await Promise.all([
        window.api.storeLoadConvos(uid),
        window.api.storeLoadPrefs(uid),
        window.api.storeLoadLastMessages(uid),
      ])
      if (lr && lr.success && Array.isArray(lr.data)) {
        for (const { msg } of lr.data) {
          if (!msg || msg.id == null || store.messages[msg.id]) continue
          store.messages[msg.id] = { ...msg, free: normalizeFree(msg.token_free ?? msg.free) }
        }
      }
      if (cr && cr.success) {
        if (cr.users) store.users = { ...store.users, ...cr.users }
        if (cr.groups) store.groups = { ...store.groups, ...cr.groups }
      }
      if (pr && pr.success && pr.data) {
        const d = pr.data
        if (d.drafts) store.drafts = d.drafts
        if (d.mutedConvos) store.mutedConvos = d.mutedConvos
        if (d.hiddenConvos) store.hiddenConvos = d.hiddenConvos
        if (d.pinnedConvos) store.pinnedConvos = d.pinnedConvos
        if (d.stickers) store.stickers = d.stickers
        if (Array.isArray(d.ownVotes)) store.ownVotes = pruneOwnVotes(d.ownVotes)
      }
    } catch {}
    if (Array.isArray(store.users)) store.users = Object.fromEntries(store.users.map((u) => [u.uid, u]))
    if (Array.isArray(store.groups)) store.groups = Object.fromEntries(store.groups.map((g) => [g.gid, g]))
    if (!store.messages || typeof store.messages !== 'object') store.messages = {}
    normalizeConvoEntries(store.users, false)
    normalizeConvoEntries(store.groups, true)
    applyPinnedConvosToStore()
    seedSavedIdsFromStore(store.users, store.groups, store.messages)
  }

  activePersistFns = { saveAll, scheduleSave }

  return {
    loadedDataUid,
    saveAll,
    scheduleSave,
    ensureConvoMessages,
    loadOlderFromStore,
    flushData,
    loadData,
    resetLoadedUid,
    clearDirtyState,
  }
}
