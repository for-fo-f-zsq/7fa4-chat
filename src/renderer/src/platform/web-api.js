// 浏览器版 window.api（网页版方案 A：轻客户端）。
//
// 移植自 Electron 旧网页版 src/renderer/src/platform/web-api.js，并删掉了 Capacitor / Android /
// 工具安装 / 桌面自动更新 / 本地 IndexedDB 聊天库：网页版没有原生壳，这些能力要么不可实现、
// 要么由方案 A 明确不做。保留的方法都按浏览器行为实现，工具相关方法给空实现让 UI 不炸。
//
// 与桌面的关键差异（都写进 docs/web-design.md 的「web 降级清单」）：
// - 设置存 localStorage（桌面是主进程 setting.7c），网页版不保存密码。
// - 没有本地消息库：store* 全部是内存空实现，刷新后由引擎重新全量拉取。
// - 通知用 Web Notification；文件保存用 a[download]；剪贴板用 navigator.clipboard。
// - 更新检查/安装、工具商店、独立工具窗口在 web 上明确 unsupported。

import { assetUrl } from './asset-base.js'
import { gitlabWebBase, officialSiteUrl } from '../utils/env.js'

// GitLab 项目 886：更新 release、CHANGELOG 都从这里读（与桌面/安卓同一数据源）。
// 注意基址是 `<主机名>:9080`（不含站点端口），公开站点在 :8888，两者不能混淆。
function gitlabApiBase() {
  return `${gitlabWebBase()}/api/v4/projects/886`
}
function gitlabLatestPackage() {
  return `${gitlabApiBase()}/packages/generic/7FA4-Chat/latest`
}
function fetchWithTimeout(url, options = {}, ms = 15000) {
  const opts = { ...options }
  try {
    opts.signal = AbortSignal.timeout(ms)
  } catch {
    // 旧浏览器没有 AbortSignal.timeout 时退化为无超时
  }
  return fetch(url, opts)
}

const SETTING_KEY = '7fa4_setting'
const USERS_DB_PASSPHRASE = '7fa4-chat::users-db::v1'

// 事件订阅表：旧实现用一对 on/emit，这里保留同样语义，web-engine 之外的事件也走这里。
const listeners = Object.create(null)

function on(name) {
  return (cb) => {
    if (typeof cb !== 'function') return () => {}
    if (!listeners[name]) listeners[name] = new Set()
    listeners[name].add(cb)
    return () => {
      listeners[name]?.delete(cb)
    }
  }
}

function emit(name, arg) {
  const set = listeners[name]
  if (!set) return
  for (const cb of set) {
    try {
      cb(arg)
    } catch (e) {
      console.error(`[web-api] 事件 ${name} 处理失败：`, e)
    }
  }
}

// ---------- 设置 ----------
function readSetting() {
  try {
    const obj = JSON.parse(localStorage.getItem(SETTING_KEY) || '{}')
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
    // 网页版不使用（也不应该保存）口令：清掉桌面端残留的密文字段。
    if ('loginPassword' in obj) {
      delete obj.loginPassword
      try {
        localStorage.setItem(SETTING_KEY, JSON.stringify(obj))
      } catch {}
    }
    if (obj.credentialsByServer && typeof obj.credentialsByServer === 'object') {
      for (const rec of Object.values(obj.credentialsByServer)) {
        if (rec && typeof rec === 'object' && 'password' in rec) rec.password = ''
      }
    }
    return obj
  } catch {
    return {}
  }
}

// ---------- WebCrypto AES-256-GCM 解密（与主进程 crypto 模块同格式：{v:1,iv,tag,data} base64） ----------
async function deriveKey(passphrase) {
  const raw = new TextEncoder().encode(passphrase)
  const digest = await crypto.subtle.digest('SHA-256', raw)
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['decrypt'])
}

function unb64(str) {
  const s = atob(str)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i)
  return out
}

async function aesDecrypt(passphrase, payload) {
  const key = await deriveKey(passphrase)
  const iv = unb64(payload.iv)
  const data = unb64(payload.data)
  const tag = unb64(payload.tag)
  const merged = new Uint8Array(data.length + tag.length)
  merged.set(data)
  merged.set(tag, data.length)
  const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, merged)
  return new TextDecoder().decode(buf)
}

// ---------- 同源网络请求 ----------
// 网页版所有接口都在同一 origin 下（/7fa4-chat/web/ 旁边就是 /chat、/api），
// 直接 fetch 就会带上登录 Cookie；不要加 API 前缀判断，也不要走代理。
function apiFetch(path, init = {}) {
  return fetch(path, { credentials: 'include', ...init })
}

// 官方 7FA4 OJ 判定：users.7c 是官方后端的 UID→姓名映射表，
// 只在官方后端可用；自建/第三方后端 UID 会撞号，必须返回空表（与主进程 load-users-db 一致）。
function isOfficialBackend() {
  try {
    let raw = ''
    if (typeof window !== 'undefined' && window.__7FA4_PLATFORM__ === 'android') {
      const obj = JSON.parse(localStorage.getItem('7fa4_setting') || '{}')
      raw = String(obj.apiUrl || 'https://jx.7fa4.cn')
    } else if (typeof location !== 'undefined') {
      raw = location.origin
    }
    raw = raw.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`
    const host = new URL(raw).hostname.toLowerCase()
    return host === 'jx.7fa4.cn' || host === 'in.7fa4.cn' || host.endsWith('.7fa4.cn')
  } catch {
    return false
  }
}

async function readJson(res) {
  try {
    return await res.json()
  } catch {
    return null
  }
}

// ---------- 文件选择 / 保存 ----------
function pickFile(accept, capture) {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    if (accept) input.accept = accept
    // 移动浏览器据此直接唤起后置相机；桌面浏览器会忽略该属性、退化为选图。
    if (capture) input.capture = 'environment'
    input.style.display = 'none'
    document.body.appendChild(input)
    let settled = false
    const cleanup = () => input.remove()
    input.addEventListener('change', () => {
      settled = true
      const file = input.files && input.files[0]
      cleanup()
      if (!file) return resolve({ success: false, canceled: true })
      const reader = new FileReader()
      reader.onload = () => {
        const b64 = String(reader.result || '').split(',')[1] || ''
        resolve({ success: true, name: file.name, size: file.size, data: b64, mime: file.type || 'application/octet-stream' })
      }
      reader.onerror = () => resolve({ success: false, error: '读取文件失败' })
      reader.readAsDataURL(file)
    })
    // 取消选择不一定触发 change：window 重新获得焦点且没拿到文件就按取消处理。
    window.addEventListener('focus', () => {
      setTimeout(() => {
        if (!settled && !(input.files && input.files.length)) {
          settled = true
          cleanup()
          resolve({ success: false, canceled: true })
        }
      }, 500)
    }, { once: true })
    input.click()
  })
}

function saveAndShare(base64Data, suggestedName, mime) {
  try {
    const a = document.createElement('a')
    a.href = `data:${mime || 'application/octet-stream'};base64,${base64Data}`
    a.download = suggestedName || 'download'
    document.body.appendChild(a)
    a.click()
    a.remove()
    return { success: true, path: suggestedName }
  } catch (e) {
    return { success: false, error: (e && e.message) || '保存失败' }
  }
}

// ---------- 通知（Web Notification） ----------
function normalizeNotifPayload(payloadOrTitle, bodyArg, chatTypeArg, targetIdArg) {
  if (payloadOrTitle && typeof payloadOrTitle === 'object') {
    const p = payloadOrTitle
    return {
      id: String(p.id || `${p.chatType === 'group' ? 'group' : 'user'}_${p.targetId ?? 'unknown'}`),
      title: String(p.title || '7FA4 Chat'),
      body: String(p.body || ''),
      chatType: p.chatType === 'group' ? 'group' : 'user',
      targetId: p.targetId,
      count: Math.max(1, Math.floor(Number(p.count) || 1)),
      test: p.test === true,
    }
  }
  // 兼容旧的位置参数调用 (title, body, chatType, targetId)。
  return {
    id: `${chatTypeArg === 'group' ? 'group' : 'user'}_${targetIdArg ?? 'unknown'}`,
    title: String(payloadOrTitle || '7FA4 Chat'),
    body: String(bodyArg || ''),
    chatType: chatTypeArg === 'group' ? 'group' : 'user',
    targetId: targetIdArg,
    count: 1,
    test: false,
  }
}

function hasWebNotification() {
  return typeof window !== 'undefined' && 'Notification' in window
}

async function requestWebPermission() {
  if (!hasWebNotification()) return 'unsupported'
  const cur = window.Notification.permission
  if (cur === 'granted' || cur === 'denied') return cur
  try {
    // 新浏览器返回 Promise；老实现只认回调、返回 undefined。
    const ret = window.Notification.requestPermission()
    if (ret && typeof ret.then === 'function') {
      const p = await ret
      return p || window.Notification.permission || 'default'
    }
    return window.Notification.permission || 'default'
  } catch {
    return window.Notification.permission || 'default'
  }
}

async function notifyWeb(payload) {
  if (!hasWebNotification()) return false
  let perm = window.Notification.permission
  // 只有「发送测试通知」才主动索权：正常收消息时不能在后台弹权限框。
  if (payload.test) perm = await requestWebPermission()
  if (perm !== 'granted') return false
  try {
    const n = new window.Notification(payload.title, {
      body: payload.body,
      tag: payload.id, // 同一会话替换旧卡片，不堆叠
      renotify: payload.count > 1,
      silent: true, // 提示音由渲染层 Web Audio 统一负责
    })
    n.onclick = () => {
      try { window.focus() } catch {}
      emit('notifClick', { chatType: payload.chatType, targetId: payload.targetId })
      try { n.close() } catch {}
    }
    return true
  } catch {
    return false
  }
}

// ---------- 剪贴板 ----------
async function copyText(text) {
  const value = String(text == null ? '' : text)
  try {
    await navigator.clipboard.writeText(value)
    return { success: true }
  } catch {
    // 非安全上下文（http 的局域网地址）没有 navigator.clipboard，退回 execCommand。
    try {
      const ta = document.createElement('textarea')
      ta.value = value
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok ? { success: true } : { success: false, error: '复制失败' }
    } catch (e) {
      return { success: false, error: (e && e.message) || '复制失败' }
    }
  }
}

function noopAsync(value) {
  return Promise.resolve(value)
}

function unsupported() {
  return Promise.resolve({ success: false, unsupported: true })
}

function unsubNoop() {
  return () => {}
}

/**
 * 创建浏览器版 window.api 对象（纯对象，不依赖 window 之外的宿主能力）。
 */
// ---------- 本地聊天库（IndexedDB，仅 Android 原生壳启用） ----------
// 移植自 4.0.3 的 web-api.js：Android 每次启动先从本地库恢复会话/消息/偏好，
// 只有本地库为空时才做一次全量首爬；网页版仍不做本地库（方案 A），刷新后由引擎重拉。
const DB_NAME = '7fa4chat'
const DB_VERSION = 1
const LOCAL_KEY_VER = 2
let dbPromise = null

function isNativeShell() {
  return typeof window !== 'undefined' && window.__7FA4_NATIVE__ === true
}

function normalizeMsgFree(m) {
  const v = m && (m.token_free ?? m.free)
  return v === true || v === 1 || v === '1'
}

function webPrefsKey(uid) {
  return `7fa4_prefs_${Number(uid)}`
}
function loadWebPrefs(uid) {
  try {
    const raw = localStorage.getItem(webPrefsKey(uid))
    const o = raw ? JSON.parse(raw) : null
    return o && typeof o === 'object' ? o : {}
  } catch { return {} }
}
function saveWebPrefs(uid, prefs) {
  try { if (prefs && typeof prefs === 'object') localStorage.setItem(webPrefsKey(uid), JSON.stringify(prefs)) } catch {}
}

/** 本地缓存版本校验（幂等）：kv 中无版本标记即为旧版数据 → 清空 convos/messages/prefs */
function resetIfStale(db) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => { if (!done) { done = true; resolve() } }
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
    } catch { finish() }
  })
}

/** 打开（必要时创建）本地聊天库；web-bootstrap 也会用它判断本地是否有缓存。 */
export function openChatDb() {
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
    req.onerror = () => reject(req.error)
  }).then(async (db) => {
    await resetIfStale(db)
    return db
  })
  return dbPromise
}

/** 本地库里的消息总数（Android 判断是否需要全量首爬）。 */
export async function chatDbMessageCount() {
  try {
    const db = await openChatDb()
    return await new Promise((resolve, reject) => {
      const r = db.transaction(['messages'], 'readonly').objectStore('messages').count()
      r.onsuccess = () => resolve(Number(r.result) || 0)
      r.onerror = () => reject(r.error)
    })
  } catch { return 0 }
}

function tx(stores, mode, fn) {
  return openChatDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode)
    const result = { value: undefined }
    t.oncomplete = () => resolve(result.value)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error)
    fn(t, result)
  }))
}
function reqAsPromise(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
}
function storeAll(request) {
  return reqAsPromise(request)
}

const chatStore = {
  async init(uid) {
    if (!isNativeShell()) return { success: true }
    await openChatDb()
    return { success: true }
  },
  async loadConvos(uid) {
    if (!isNativeShell()) return { success: true, users: {}, groups: {} }
    const rows = await tx(['convos'], 'readonly', (t, out) => {
      out.value = storeAll(t.objectStore('convos').index('byUid').getAll(IDBKeyRange.only(Number(uid))))
    })
    const users = {}
    const groups = {}
    for (const r of rows || []) {
      if (r.kind === 'group') groups[r.cid] = r.meta
      else users[r.cid] = r.meta
    }
    return { success: true, users, groups }
  },
  saveConvos(uid, convos) {
    return tx(['convos'], 'readwrite', (t) => {
      const s = t.objectStore('convos')
      for (const c of convos || []) s.put({ uid: Number(uid), kind: c.kind, cid: Number(c.cid), meta: c.meta, updated: Date.now() })
    }).then(() => ({ success: true }))
  },
  async saveMessages(uid, kind, cid, msgs) {
    await tx(['messages'], 'readwrite', (t) => {
      const s = t.objectStore('messages')
      for (const m of msgs || []) {
        if (m == null) continue
        const mid = m.mid ?? m.id
        if (mid == null) continue
        s.put({
          uid: Number(uid),
          kind,
          cid: Number(cid),
          mid: Number(mid),
          send_time: Number(m.send_time || 0),
          content: { ...m, id: Number(mid), mid: Number(mid), free: normalizeMsgFree(m) },
        })
      }
    })
    return { success: true, count: (msgs || []).length }
  },
  /** 全量快照：与桌面 saveAll 相同语义（INSERT OR REPLACE 增量合并，不做会话级 DELETE） */
  async saveAll(uid, { convos, prefs, messages } = {}) {
    // 网页版保持 5.1.0 的空实现：不落会话/消息/偏好（刷新后由引擎重拉）。
    if (!isNativeShell()) return { success: true }
    const u = Number(uid)
    await tx(['convos', 'messages', 'prefs'], 'readwrite', (t) => {
      if (Array.isArray(convos)) {
        const cs = t.objectStore('convos')
        for (const c of convos) cs.put({ uid: u, kind: c.kind, cid: Number(c.cid), meta: c.meta, updated: Date.now() })
      }
      if (messages && typeof messages === 'object') {
        const ms = t.objectStore('messages')
        for (const [key, msgs] of Object.entries(messages)) {
          const [kind, cid] = key.split(':')
          if (!kind || cid == null || !Array.isArray(msgs)) continue
          for (const m of msgs) {
            if (m == null || m.id == null) continue
            ms.put({
              uid: u,
              kind,
              cid: Number(cid),
              mid: Number(m.id),
              send_time: Number(m.send_time || 0),
              content: { ...m, id: Number(m.id), mid: Number(m.id), free: normalizeMsgFree(m) },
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
  },
  async loadMessages(uid, kind, cid, limit = 500, before = null) {
    if (!isNativeShell()) return { success: true, data: [] }
    const rows = await tx(['messages'], 'readonly', (t, out) => {
      out.value = storeAll(t.objectStore('messages').index('byConvo').getAll(IDBKeyRange.only([Number(uid), kind, Number(cid)])))
    })
    const list = (rows || [])
      .filter((r) => (before == null || r.send_time < Number(before)))
      .sort((a, b) => b.send_time - a.send_time || b.mid - a.mid)
      .slice(0, Number(limit))
      .map((r) => ({ ...r.content, free: normalizeMsgFree(r.content) }))
    return { success: true, data: list }
  },
  async loadLastMessages(uid) {
    if (!isNativeShell()) return { success: true, data: [] }
    const rows = await tx(['messages'], 'readonly', (t, out) => {
      out.value = storeAll(t.objectStore('messages').index('byUid').getAll(IDBKeyRange.only(Number(uid))))
    })
    const latest = new Map()
    for (const r of rows || []) {
      const k = r.kind + ':' + r.cid
      const prev = latest.get(k)
      if (!prev || r.mid > prev.mid) latest.set(k, r)
    }
    const data = []
    for (const r of latest.values()) data.push({ kind: r.kind, cid: r.cid, msg: { ...r.content, free: normalizeMsgFree(r.content) } })
    return { success: true, data }
  },
  async cleanMessages(uid, keepPerConvo = 2000) {
    const rows = await tx(['messages'], 'readonly', (t, out) => {
      out.value = storeAll(t.objectStore('messages').index('byUid').getAll(IDBKeyRange.only(Number(uid))))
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
        for (const r of excess) { s.delete([r.uid, r.kind, r.cid, r.mid]); removed++ }
      }
    })
    return { success: true, removed }
  },
  async loadPrefs(uid) {
    if (!isNativeShell()) return { success: true, data: {} }
    const rows = await tx(['prefs'], 'readonly', (t, out) => {
      out.value = storeAll(t.objectStore('prefs').getAll())
    })
    const out = {}
    for (const r of rows || []) if (r.uid === Number(uid)) out[r.key] = r.value
    return { success: true, data: out }
  },
  savePrefs(uid, entries) {
    return tx(['prefs'], 'readwrite', (t) => {
      const s = t.objectStore('prefs')
      for (const [k, v] of Object.entries(entries || {})) s.put({ uid: Number(uid), key: k, value: v })
    }).then(() => ({ success: true }))
  },
  async exportAll(uid) {
    if (!isNativeShell()) return { success: true, users: {}, groups: {}, messages: {}, prefs: {} }
    const u = Number(uid)
    const [convos, msgs, prefs] = await Promise.all([
      tx(['convos'], 'readonly', (t, out) => { out.value = storeAll(t.objectStore('convos').getAll()) }),
      tx(['messages'], 'readonly', (t, out) => { out.value = storeAll(t.objectStore('messages').getAll()) }),
      tx(['prefs'], 'readonly', (t, out) => { out.value = storeAll(t.objectStore('prefs').getAll()) }),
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
    if (!isNativeShell()) return { success: true, messages: 0 }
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
    await this.saveAll(u, {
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
    return { success: true, messages: total }
  },
}

export function createWebApi() {
  return {
    getVersion: async () => (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'),
    getPlatform: async () => 'web',
    loadSetting: async () => readSetting(),
    saveSetting: async (data) => {
      // 显式写 undefined 视为「删掉这个键」，否则历史明文/废弃键永远清不掉。
      const merged = { ...readSetting() }
      for (const [k, v] of Object.entries(data || {})) {
        if (v === undefined) delete merged[k]
        else merged[k] = v
      }
      delete merged.loginPassword
      if (merged.credentialsByServer && typeof merged.credentialsByServer === 'object') {
        for (const rec of Object.values(merged.credentialsByServer)) {
          if (rec && typeof rec === 'object' && 'password' in rec) rec.password = ''
        }
      }
      try {
        localStorage.setItem(SETTING_KEY, JSON.stringify(merged))
      } catch (e) {
        // 配额超限 / 隐私模式禁用存储：必须让调用方看见，别假装写成功了。
        return { success: false, error: String((e && e.message) || e) }
      }
      return { success: true }
    },

    notify: async (payloadOrTitle, bodyArg, chatTypeArg, targetIdArg) => {
      const payload = normalizeNotifPayload(payloadOrTitle, bodyArg, chatTypeArg, targetIdArg)
      return notifyWeb(payload)
    },
    requestNotificationPermission: async () => requestWebPermission(),
    onNotifClick: on('notifClick'),

    // ---- 窗口：网页版没有独立窗口，全部降级 ----
    windowMinimize: noopAsync,
    windowMaximize: noopAsync,
    windowClose: noopAsync,
    windowIsMaximized: async () => false,
    onWindowMaximized: unsubNoop,
    getWindowState: async () => ({
      visible: typeof document !== 'undefined' && document.visibilityState === 'visible',
      focused: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true,
      minimized: typeof document !== 'undefined' && document.hidden === true,
    }),
    onWindowState: unsubNoop,
    getCachedWindowState: async () => ({
      visible: typeof document !== 'undefined' && document.visibilityState === 'visible',
      focused: true,
      minimized: false,
    }),

    clipboardWriteText: copyText,
    clipboardWriteImage: async (base64Data) => {
      try {
        const blob = await (await fetch(`data:image/png;base64,${base64Data}`)).blob()
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
        return { success: true }
      } catch (e) {
        return { success: false, error: (e && e.message) || '复制图片失败' }
      }
    },

    selectFile: () => pickFile(null),
    selectImage: () => pickFile('image/*'),
    launchCamera: () => pickFile('image/*', true),
    cancelCamera: async () => ({ success: true }),
    downloadFile: (base64Data, suggestedName, mime) => saveAndShare(base64Data, suggestedName, mime),
    // 网页端按 URL 下载受同源策略约束，返回 unsupported 让调用方回落到「取 base64 → downloadFile」。
    downloadUrl: unsupported,
    saveFileTo: unsupported,
    startFileDrag: unsupported,
    openExternal: async (url) => {
      try {
        window.open(String(url), '_blank')
      } catch {}
    },

    // ---- 本地聊天库：Android 原生壳启用 IndexedDB（4.0.3 语义）；网页版仍为空实现 ----
    storeInit: (uid) => chatStore.init(uid),
    storeLoadConvos: (uid) => chatStore.loadConvos(uid),
    storeLoadLastMessages: (uid) => chatStore.loadLastMessages(uid),
    storeLoadMessages: (uid, kind, cid, limit, before) => chatStore.loadMessages(uid, kind, cid, limit, before),
    storeSaveAll: (uid, data) => chatStore.saveAll(uid, data),
    storeLoadPrefs: (uid) => chatStore.loadPrefs(uid),
    storeExportAll: (uid) => chatStore.exportAll(uid),
    storeImportAll: (uid, data) => chatStore.importAll(uid, data),

    // ---- 生命周期：页面隐藏/离开时让渲染层尽力落盘（web 上没有真正的 close 拦截） ----
    onAppFlushBeforeClose: on('flushBeforeClose'),
    appFlushDone: () => {},

    // ---- 更新：网页版由站点部署更新，不做下载/安装；只读 GitLab 最新 release 用于版本页展示 ----
    checkForUpdate: async () => ({ status: 'not-packaged' }),
    downloadUpdate: async () => ({ status: 'not-packaged' }),
    installUpdate: async () => ({ status: 'not-packaged' }),
    onUpdateStatus: unsubNoop,
    fetchVersionInfo: async () => {
      try {
        const res = await fetchWithTimeout(`${gitlabApiBase()}/releases?per_page=1`, {
          headers: { Accept: 'application/json' },
        })
        const data = await res.json().catch(() => null)
        const rel = Array.isArray(data) ? data[0] : null
        if (!res.ok || !rel) return { success: false, error: (data && data.message) || `HTTP ${res.status}` }
        const links = rel.assets && Array.isArray(rel.assets.links) ? rel.assets.links : []
        const apk = links.find((l) => /\.apk$/i.test(l.name || '') || /\.apk($|\?)/i.test(l.url || ''))
        const latestVersion = String(rel.tag_name || '').replace(/^v/i, '')
        const artifacts = apk ? [{ platform: 'android', url: apk.direct_asset_url || apk.url, size: 0 }] : []
        return { success: true, latestVersion, artifacts, publishDate: rel.released_at || rel.created_at || '' }
      } catch (e) {
        return { success: false, error: (e && e.message) || '网络错误' }
      }
    },
    fetchChangelog: async () => {
      // 更新日志随包上传在 GitLab latest/CHANGELOG（Markdown）；带时间戳绕开包文件 ETag 缓存。
      try {
        const res = await fetchWithTimeout(`${gitlabLatestPackage()}/CHANGELOG?t=${Date.now()}`, {
          headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        })
        if (!res.ok) return { success: false, error: `HTTP ${res.status}` }
        const markdown = await res.text()
        if (!markdown || !markdown.trim()) return { success: false, error: '更新日志为空' }
        return { success: true, markdown }
      } catch (e) {
        return { success: false, error: (e && e.message) || '获取更新日志失败' }
      }
    },
    setBadgeCount: async () => ({ success: true }),
    // 赞助名单：已并入站点后台，走公开站点接口（/7fa4-chat/api/sponsors）。
    fetchSponsors: async () => {
      try {
        const res = await fetchWithTimeout(`${officialSiteUrl()}api/sponsors?t=${Date.now()}`, {
          headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        })
        const data = await res.json().catch(() => null)
        const list = data && Array.isArray(data.list) ? data.list : null
        if (res.ok && list) return { success: true, list }
        return { success: false, list: [], error: (data && data.error) || `HTTP ${res.status}` }
      } catch (e) {
        return { success: false, list: [], error: (e && e.message) || '网络错误' }
      }
    },

    // ---- 数据备份 / 缓存 ----
    exportData: async (data) => saveAndShare(
      btoa(unescape(encodeURIComponent(String(data)))),
      `7fa4-chat-backup-${Date.now()}.json`,
      'application/json',
    ),
    importData: async () => {
      const r = await pickFile('application/json,.json')
      if (!r.success) return { success: false, canceled: true }
      try {
        const text = decodeURIComponent(escape(atob(r.data)))
        return { success: true, data: text }
      } catch (e) {
        return { success: false, error: (e && e.message) || '读取失败' }
      }
    },
    getCacheSize: async () => {
      try {
        const est = await navigator.storage.estimate()
        return { success: true, size: est.usage || 0 }
      } catch (e) {
        return { success: false, error: (e && e.message) || '无法读取缓存大小' }
      }
    },
    clearCache: async () => {
      // 网页版没有本地聊天库；清缓存实际由渲染层触发引擎全量重拉，这里只需成功。
      return { success: true }
    },
    loadUsersDb: async () => {
      // 非官方后端不得使用 users.7c（UID 撞号会把别人真名张冠李戴）
      if (!isOfficialBackend()) return { success: true, data: {} }
      try {
        const payload = await readJson(await apiFetch(assetUrl('users.7c')))
        if (!payload) throw new Error('用户数据库为空')
        const text = await aesDecrypt(USERS_DB_PASSPHRASE, payload)
        return { success: true, data: JSON.parse(text) }
      } catch (e) {
        return { success: false, error: (e && e.message) || '加载用户数据库失败' }
      }
    },
    clearSessionCookies: async () => {
      try {
        document.cookie.split(';').forEach((c) => {
          const name = c.split('=')[0].trim()
          if (name) document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`
        })
        return { success: true }
      } catch (e) {
        return { success: false, error: (e && e.message) || '清理 Cookie 失败' }
      }
    },
    exportMarkdownPng: async (suggestedName, html) => {
      try {
        const { default: html2canvas } = await import('html2canvas')
        const holder = document.createElement('div')
        holder.style.cssText = 'position:fixed;left:-99999px;top:0;width:800px;background:#fff;color:#222;padding:24px;z-index:-1;'
        holder.innerHTML = html
        document.body.appendChild(holder)
        const canvas = await html2canvas(holder, { backgroundColor: '#ffffff', scale: 2 })
        holder.remove()
        const base64 = canvas.toDataURL('image/png').split(',')[1] || ''
        return await saveAndShare(base64, suggestedName || 'markdown.png', 'image/png')
      } catch (e) {
        return { success: false, error: (e && e.message) || '导出图片失败' }
      }
    },

    // ---- 工具中心：方案 A 不做工具，给空实现让 UI 不炸 ----
    fetchToolsManifest: async () => ({ success: true, tools: [] }),
    listInstalledTools: async () => ({ success: true, tools: [] }),
    installTool: unsupported,
    updateTool: unsupported,
    updateAllTools: unsupported,
    importLocalTool: unsupported,
    submitTool: unsupported,
    myToolSubmissions: async () => ({ success: true, list: [] }),
    updateRemoteTool: unsupported,
    stopBackgroundTool: unsupported,
    listBackgroundTools: async () => ({ success: true, tools: [] }),
    removeTool: unsupported,
    getToolEntryUrl: async () => '',
    onToolProgress: unsubNoop,
    offToolProgress: () => {},
    openToolWindow: unsupported,
    setToolWindowTitle: () => {},
    setToolWindowDirty: () => {},
    confirmToolWindowClose: () => {},
    onToolAction: unsubNoop,
    onToolCloseRequested: unsubNoop,
    onToolsBackgroundChanged: unsubNoop,
    toolStorageGet: async () => ({ success: true, value: null }),
    toolStorageSet: async () => ({ success: true }),
    toolStorageRemove: async () => ({ success: true }),
    toolStorageClear: async () => ({ success: true }),
    toolGetUsersSnapshot: async () => ({ success: true, users: {}, usersJson: {}, ranklistOrder: [] }),
    toolGrantPermissions: async () => ({ success: true }),
    toolLog: () => {},
    onToolSendImage: unsubNoop,
    onToolUsersRequest: unsubNoop,
    replyToolUsers: async () => ({ success: true }),
    getToolWindowInit: async () => ({ success: false }),
    onToolWindowInit: unsubNoop,
    onToolWindowEvent: unsubNoop,
    onToolThemeChanged: unsubNoop,
    sendToolImage: unsupported,
    requestToolUsers: async () => ({ success: true }),

    // ---- 站点公告窗口：网页版没有独立公告窗，公告由渲染层内嵌展示 ----
    syncSiteNotice: () => {},
    onSiteNoticeAction: unsubNoop,
  }
}

/**
 * 安装浏览器版 window.api，并打上网页版运行时标记（src/utils/env.js 依赖这些标记）。
 * 必须在 Vue 应用 mount 之前调用。
 */
export function installWebApi({ platform = 'web', isNative = false } = {}) {
  if (typeof window === 'undefined') return null
  window.__7FA4_WEB__ = platform !== 'android'
  window.__7FA4_NATIVE__ = !!isNative
  window.__7FA4_PLATFORM__ = platform
  if (!window.api) window.api = createWebApi()

  // 页面隐藏/离开时通知渲染层落盘（对应桌面端的 close 拦截 flush）；只注册一次。
  if (!window.__7FA4_WEB_FLUSH_BOUND__) {
    window.__7FA4_WEB_FLUSH_BOUND__ = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') emit('flushBeforeClose')
    })
    window.addEventListener('pagehide', () => emit('flushBeforeClose'))
  }
  return window.api
}
