// IndexedDB 本地聊天库适配器（供 Android / 未来启用本地缓存的宿主复用）。
//
// 从 web-api.js 抽离，保持与既有 Android 4.x/5.x 相同的 DB_NAME / 表结构，
// 升级零数据丢失。每个方法都先检查 isEnabled()，未启用时直接返回空实现，
// 避免在轻客户端网页版里意外创建 IndexedDB。

const DB_NAME = '7fa4chat'
const DB_VERSION = 1
const LOCAL_KEY_VER = 2

let dbPromise = null

function defaultIsEnabled() {
  return typeof window !== 'undefined' && window.__7FA4_NATIVE__ === true
}

function hasIndexedDb() {
  return typeof indexedDB !== 'undefined'
}

export function isQuotaExceededError(err) {
  if (!err) return false
  const name = String(err.name || '')
  const code = Number(err.code || 0)
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22 || code === 1014
}

function formatWriteError(err, fallback = '写入本地库失败') {
  if (isQuotaExceededError(err)) {
    return { success: false, quotaExceeded: true, error: '本地存储空间已满，请清理缓存后重试' }
  }
  return { success: false, error: String((err && err.message) || err || fallback) }
}

function normalizeMsgFree(m) {
  const v = m && (m.token_free ?? m.free)
  return v === true || v === 1 || v === '1'
}

function baselineKey(uid) {
  return `baselines:${Number(uid)}`
}

/** 本地缓存版本校验（幂等）：kv 中无版本标记即为旧版数据 → 清空 convos/messages/prefs */
function resetIfStale(db) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (!done) {
        done = true
        resolve()
      }
    }
    try {
      const t = db.transaction(['kv', 'convos', 'messages', 'prefs'], 'readwrite')
      const kv = t.objectStore('kv')
      const r = kv.get('key-ver')
      r.onsuccess = () => {
        if (String((r.result && r.result.value) || '') === String(LOCAL_KEY_VER)) return
        for (const name of ['convos', 'messages', 'prefs']) t.objectStore(name).clear()
        kv.put({ key: 'key-ver', value: String(LOCAL_KEY_VER) })
      }
      t.oncomplete = finish
      t.onerror = finish
      t.onabort = finish
    } catch {
      finish()
    }
  })
}

/** 打开（必要时创建）本地聊天库。 */
export function openChatDb() {
  if (!hasIndexedDb()) return Promise.reject(new Error('IndexedDB unavailable'))
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('convos')) {
        const s = db.createObjectStore('convos', { keyPath: ['uid', 'kind', 'cid'] })
        s.createIndex('byUid', 'uid')
      }
      if (!db.objectStoreNames.contains('messages')) {
        const s = db.createObjectStore('messages', { keyPath: ['uid', 'kind', 'cid', 'mid'] })
        s.createIndex('byUid', 'uid')
        s.createIndex('byConvo', ['uid', 'kind', 'cid'])
      }
      if (!db.objectStoreNames.contains('prefs')) {
        db.createObjectStore('prefs', { keyPath: ['uid', 'key'] })
      }
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv', { keyPath: 'key' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => {
      dbPromise = null
      reject(req.error)
    }
    req.onblocked = () => {
      dbPromise = null
      reject(new Error('IndexedDB blocked'))
    }
  }).then(async (db) => {
    await resetIfStale(db)
    return db
  }).catch((err) => {
    dbPromise = null
    throw err
  })
  return dbPromise
}

function tx(stores, mode, fn) {
  return openChatDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode)
    const result = { value: undefined }
    t.oncomplete = () => resolve(result.value)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'))
    fn(t, result)
  }))
}

function reqAsPromise(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

/** 本地库里的消息总数（Android 判断是否需要全量首爬）。 */
export async function chatDbMessageCount({ isEnabled = defaultIsEnabled } = {}) {
  if (!isEnabled() || !hasIndexedDb()) return 0
  try {
    const db = await openChatDb()
    return await new Promise((resolve, reject) => {
      const r = db.transaction(['messages'], 'readonly').objectStore('messages').count()
      r.onsuccess = () => resolve(Number(r.result) || 0)
      r.onerror = () => reject(r.error)
    })
  } catch {
    return 0
  }
}

/** 读取引擎同步基线（android-full 增量拉取用）。 */
export async function loadBaselines(uid, { isEnabled = defaultIsEnabled } = {}) {
  if (!isEnabled() || !hasIndexedDb()) return null
  try {
    const row = await tx(['kv'], 'readonly', (t, out) => {
      out.value = reqAsPromise(t.objectStore('kv').get(baselineKey(uid)))
    })
    return row && row.value && typeof row.value === 'object' ? row.value : null
  } catch {
    return null
  }
}

/** 写入引擎同步基线（android-full 增量拉取用）。 */
export async function saveBaselines(uid, baselines, { isEnabled = defaultIsEnabled } = {}) {
  if (!isEnabled() || !hasIndexedDb()) return { success: true }
  try {
    await tx(['kv'], 'readwrite', (t) => {
      t.objectStore('kv').put({
        key: baselineKey(uid),
        value: baselines && typeof baselines === 'object' ? baselines : {},
        updated: Date.now(),
      })
    })
    return { success: true }
  } catch (err) {
    return formatWriteError(err, '保存同步基线失败')
  }
}

/** 清理引擎同步基线（登出/清缓存/强制重爬用）。 */
export async function clearBaselines(uid, { isEnabled = defaultIsEnabled } = {}) {
  if (!isEnabled() || !hasIndexedDb()) return { success: true }
  try {
    await tx(['kv'], 'readwrite', (t) => {
      if (uid == null) {
        const kv = t.objectStore('kv')
        const req = kv.openCursor()
        req.onsuccess = () => {
          const cur = req.result
          if (!cur) return
          if (String(cur.key || '').startsWith('baselines:')) cur.delete()
          cur.continue()
        }
      } else {
        t.objectStore('kv').delete(baselineKey(uid))
      }
    })
    return { success: true }
  } catch (err) {
    return formatWriteError(err, '清理同步基线失败')
  }
}

/**
 * 创建带启用守卫的 IndexedDB chatStore 实例。
 * @param {object} [opts]
 * @param {() => boolean} [opts.isEnabled]
 */
export function createIdbChatStore({ isEnabled = defaultIsEnabled } = {}) {
  const active = () => {
    try {
      return !!isEnabled() && hasIndexedDb()
    } catch {
      return false
    }
  }

  return {
    async init() {
      if (!active()) return { success: true }
      try {
        await openChatDb()
        return { success: true }
      } catch (err) {
        return formatWriteError(err, '初始化本地库失败')
      }
    },

    async loadConvos(uid) {
      if (!active()) return { success: true, users: {}, groups: {} }
      const rows = await tx(['convos'], 'readonly', (t, out) => {
        out.value = reqAsPromise(t.objectStore('convos').index('byUid').getAll(IDBKeyRange.only(Number(uid))))
      })
      const users = {}
      const groups = {}
      for (const r of rows || []) {
        if (r.kind === 'group') groups[r.cid] = r.meta
        else users[r.cid] = r.meta
      }
      return { success: true, users, groups }
    },

    async saveConvos(uid, convos) {
      if (!active()) return { success: true }
      try {
        const u = Number(uid)
        await tx(['convos'], 'readwrite', (t) => {
          const s = t.objectStore('convos')
          for (const c of convos || []) {
            if (!c || c.cid == null || !c.kind) continue
            s.put({ uid: u, kind: c.kind, cid: Number(c.cid), meta: c.meta, updated: Date.now() })
          }
        })
        return { success: true }
      } catch (err) {
        return formatWriteError(err, '保存会话失败')
      }
    },

    async saveMessages(uid, kind, cid, msgs) {
      if (!active()) return { success: true, count: 0 }
      try {
        const u = Number(uid)
        const c = Number(cid)
        let saved = 0
        await tx(['messages'], 'readwrite', (t) => {
          const s = t.objectStore('messages')
          for (const m of msgs || []) {
            if (m == null) continue
            const mid = m.mid ?? m.id
            if (mid == null) continue
            s.put({
              uid: u,
              kind,
              cid: c,
              mid: Number(mid),
              send_time: Number(m.send_time || 0),
              content: { ...m, id: Number(mid), mid: Number(mid), free: normalizeMsgFree(m) },
            })
            saved++
          }
        })
        return { success: true, count: saved }
      } catch (err) {
        return formatWriteError(err, '保存消息失败')
      }
    },

    /** 全量快照：与桌面 saveAll 相同语义（INSERT OR REPLACE 增量合并，不做会话级 DELETE） */
    async saveAll(uid, { convos, prefs, messages } = {}) {
      if (!active()) return { success: true }
      try {
        const u = Number(uid)
        await tx(['convos', 'messages', 'prefs'], 'readwrite', (t) => {
          if (Array.isArray(convos)) {
            const cs = t.objectStore('convos')
            for (const c of convos) {
              if (!c || c.cid == null || !c.kind) continue
              cs.put({ uid: u, kind: c.kind, cid: Number(c.cid), meta: c.meta, updated: Date.now() })
            }
          }
          if (messages && typeof messages === 'object') {
            const ms = t.objectStore('messages')
            for (const [key, msgs] of Object.entries(messages)) {
              const [kind, cid] = key.split(':')
              if (!kind || cid == null || !Array.isArray(msgs)) continue
              for (const m of msgs) {
                if (m == null) continue
                const mid = m.mid ?? m.id
                if (mid == null) continue
                ms.put({
                  uid: u,
                  kind,
                  cid: Number(cid),
                  mid: Number(mid),
                  send_time: Number(m.send_time || 0),
                  content: { ...m, id: Number(mid), mid: Number(mid), free: normalizeMsgFree(m) },
                })
              }
            }
          }
          if (prefs && typeof prefs === 'object') {
            const ps = t.objectStore('prefs')
            for (const [k, v] of Object.entries(prefs)) ps.put({ uid: u, key: k, value: v })
          }
        })
        return { success: true }
      } catch (err) {
        return formatWriteError(err, '保存本地快照失败')
      }
    },

    async loadMessages(uid, kind, cid, limit = 500, before = null) {
      if (!active()) return { success: true, data: [] }
      const rows = await tx(['messages'], 'readonly', (t, out) => {
        out.value = reqAsPromise(
          t.objectStore('messages').index('byConvo').getAll(IDBKeyRange.only([Number(uid), kind, Number(cid)]))
        )
      })
      const list = (rows || [])
        .filter((r) => before == null || r.send_time < Number(before))
        .sort((a, b) => b.send_time - a.send_time || b.mid - a.mid)
        .slice(0, Number(limit))
        .map((r) => ({ ...r.content, free: normalizeMsgFree(r.content) }))
      return { success: true, data: list }
    },

    async loadLastMessages(uid) {
      if (!active()) return { success: true, data: [] }
      const rows = await tx(['messages'], 'readonly', (t, out) => {
        out.value = reqAsPromise(t.objectStore('messages').index('byUid').getAll(IDBKeyRange.only(Number(uid))))
      })
      const latest = new Map()
      for (const r of rows || []) {
        const k = r.kind + ':' + r.cid
        const prev = latest.get(k)
        if (!prev || r.mid > prev.mid) latest.set(k, r)
      }
      const data = []
      for (const r of latest.values()) {
        data.push({ kind: r.kind, cid: r.cid, msg: { ...r.content, free: normalizeMsgFree(r.content) } })
      }
      return { success: true, data }
    },

    async cleanMessages(uid, keepPerConvo = 2000) {
      if (!active()) return { success: true, removed: 0 }
      try {
        const rows = await tx(['messages'], 'readonly', (t, out) => {
          out.value = reqAsPromise(t.objectStore('messages').index('byUid').getAll(IDBKeyRange.only(Number(uid))))
        })
        const byConvo = new Map()
        for (const r of rows || []) {
          const k = r.kind + ':' + r.cid
          if (!byConvo.has(k)) byConvo.set(k, [])
          byConvo.get(k).push(r)
        }
        let removed = 0
        await tx(['messages'], 'readwrite', (t) => {
          const s = t.objectStore('messages')
          for (const list of byConvo.values()) {
            if (list.length <= keepPerConvo) continue
            list.sort((a, b) => a.mid - b.mid)
            const excess = list.slice(0, list.length - keepPerConvo)
            for (const r of excess) {
              s.delete([r.uid, r.kind, r.cid, r.mid])
              removed++
            }
          }
        })
        return { success: true, removed }
      } catch (err) {
        return formatWriteError(err, '清理旧消息失败')
      }
    },

    async loadPrefs(uid) {
      if (!active()) return { success: true, data: {} }
      const rows = await tx(['prefs'], 'readonly', (t, out) => {
        out.value = reqAsPromise(t.objectStore('prefs').getAll())
      })
      const out = {}
      for (const r of rows || []) if (r.uid === Number(uid)) out[r.key] = r.value
      return { success: true, data: out }
    },

    async savePrefs(uid, entries) {
      if (!active()) return { success: true }
      try {
        const u = Number(uid)
        await tx(['prefs'], 'readwrite', (t) => {
          const s = t.objectStore('prefs')
          for (const [k, v] of Object.entries(entries || {})) s.put({ uid: u, key: k, value: v })
        })
        return { success: true }
      } catch (err) {
        return formatWriteError(err, '保存偏好失败')
      }
    },

    async exportAll(uid) {
      if (!active()) return { success: true, users: {}, groups: {}, messages: {}, prefs: {} }
      const u = Number(uid)
      const [convos, msgs, prefs] = await Promise.all([
        tx(['convos'], 'readonly', (t, out) => { out.value = reqAsPromise(t.objectStore('convos').getAll()) }),
        tx(['messages'], 'readonly', (t, out) => { out.value = reqAsPromise(t.objectStore('messages').getAll()) }),
        tx(['prefs'], 'readonly', (t, out) => { out.value = reqAsPromise(t.objectStore('prefs').getAll()) }),
      ])
      const users = {}
      const groups = {}
      for (const r of convos || []) {
        if (r.uid !== u) continue
        if (r.kind === 'group') groups[r.cid] = r.meta
        else users[r.cid] = r.meta
      }
      const messages = {}
      for (const r of msgs || []) {
        if (r.uid === u && r.content && r.content.id != null) {
          messages[r.content.id] = { ...r.content, free: normalizeMsgFree(r.content) }
        }
      }
      const prefData = {}
      for (const r of prefs || []) if (r.uid === u) prefData[r.key] = r.value
      return { success: true, users, groups, messages, prefs: prefData }
    },

    /** 恢复备份（importLegacyData 语义：按 message_ids 归属会话） */
    async importAll(uid, data) {
      if (!active()) return { success: true, messages: 0 }
      if (!data || typeof data !== 'object') return { success: false, error: '数据格式异常' }
      const u = Number(uid)
      const convoMap = new Map()
      const convos = []
      for (const g of Object.values(data.users || {})) {
        const cid = Number(g.uid ?? g.id)
        convos.push({ kind: 'user', cid, meta: g })
        for (const mid of g.message_ids || []) convoMap.set(Number(mid), ['user', cid])
      }
      for (const g of Object.values(data.groups || {})) {
        const cid = Number(g.gid ?? g.id)
        convos.push({ kind: 'group', cid, meta: g })
        for (const mid of g.message_ids || []) convoMap.set(Number(mid), ['group', cid])
      }
      const byConvo = new Map()
      let total = 0
      for (const m of Object.values(data.messages || {})) {
        if (!m || m.id == null) continue
        const loc = convoMap.get(Number(m.id))
        if (!loc) continue
        const k = loc.join(':')
        if (!byConvo.has(k)) byConvo.set(k, [])
        byConvo.get(k).push({ ...m, mid: Number(m.id), send_time: m.send_time || 0, free: normalizeMsgFree(m) })
        total++
      }
      const saveRes = await this.saveAll(u, {
        convos,
        prefs: {
          drafts: data.drafts || {},
          mutedConvos: data.mutedConvos || {},
          hiddenConvos: data.hiddenConvos || {},
          pinnedConvos: data.pinnedConvos || {},
          stickers: data.stickers || [],
          ownVotes: Array.isArray(data.ownVotes) ? data.ownVotes : [],
        },
        messages: Object.fromEntries(byConvo),
      })
      if (!saveRes.success) return saveRes
      return { success: true, messages: total }
    },

    async clearAll() {
      if (!active()) return { success: true }
      try {
        await tx(['convos', 'messages', 'prefs', 'kv'], 'readwrite', (t) => {
          for (const name of ['convos', 'messages', 'prefs', 'kv']) {
            t.objectStore(name).clear()
          }
          t.objectStore('kv').put({ key: 'key-ver', value: String(LOCAL_KEY_VER) })
        })
        return { success: true }
      } catch (err) {
        return formatWriteError(err, '清空本地库失败')
      }
    },

    loadBaselines: (uid) => loadBaselines(uid, { isEnabled: active }),
    saveBaselines: (uid, baselines) => saveBaselines(uid, baselines, { isEnabled: active }),
    clearBaselines: (uid) => clearBaselines(uid, { isEnabled: active }),
  }
}

export const chatStore = createIdbChatStore({ isEnabled: defaultIsEnabled })
