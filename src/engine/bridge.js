// 引擎桥：桌面端走 Tauri IPC，网页版走浏览器内注入的 web-engine 后端。
//
// 原生判定：Tauri 1.8 `withGlobalTauri: true` 注入 `window.__TAURI__`。
// 网页版没有这个对象，而是由 src/platform/web-bootstrap.js 调用 setEngineBackend() 注入
// src/engine/web-engine.js（浏览器里按同样的 RPC / 事件契约发同源 HTTP 请求）。
// 注入发生在 Vue 挂载之前，所以本模块仍然不读 window.__TAURI__ 以外的全局状态。
//
// 协议约定（Tauri 1.8）：
// - RPC：`window.__TAURI__.tauri.invoke('rpc', { method, args })`，
//   成功直接返回 `data`，失败 reject `{ code, message }`。
// - Events：`window.__TAURI__.event.listen(channel, e => cb(e.payload))`。
//
// 本模块不做顶层副作用（不建连接、不读 storage），只在被显式调用时读取 window，
// 方便 web 构建与单测环境安全 import。
import { recordRpc } from './diagnostics.js'

/** 引擎推送的全部事件通道（src-tauri/src/engine/events.rs 的 EventChannel）。 */
export const ENGINE_EVENT_NAMES = [
  'oj-status',
  'oj-info',
  'oj-chats',
  'oj-initial-done',
  'oj-token',
  'oj-notices',
  'oj-notice-updated',
  'oj-relogin',
  'oj-error',
]

const DEFAULT_TIMEOUT_MS = 30000
const LONG_TIMEOUT_MS = 60000

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

/**
 * 安卓/无 Tauri IPC 环境下的引擎传输：走 core 的本地 HTTP 同源接口。
 *
 * Rust core 在 127.0.0.1:<port> 上同时托管前端与引擎接口：
 * - RPC：`POST /__rpc {method,args}`，头 `X-7FA4-Token`；
 * - 事件：`GET /__events?token=…`（SSE，event 名 = 事件通道，data = payload JSON）。
 * 只在 `window.__7FA4_RPC__.token` 存在时启用；不伪造 `window.__TAURI__`
 * （否则 isDesktopShell() 会把安卓误判成桌面）。
 */
let httpEventBus = null

function httpEngineEventBus(meta) {
  if (httpEventBus) return httpEventBus
  const base = String(meta.base || '')
  const source = new EventSource(`${base}/__events?token=${encodeURIComponent(String(meta.token || ''))}`)
  const handlers = new Map()
  const ensureChannel = (name) => {
    if (handlers.has(name)) return handlers.get(name)
    const set = new Set()
    handlers.set(name, set)
    source.addEventListener(name, (ev) => {
      let payload = null
      try {
        payload = ev && ev.data ? JSON.parse(ev.data) : null
      } catch {
        payload = ev && ev.data
      }
      for (const cb of set) {
        try {
          cb(payload)
        } catch (e) {
          console.error(`[engine] HTTP 事件处理失败 ${name}：`, e)
        }
      }
    })
    return set
  }
  httpEventBus = {
    source,
    listen(name, cb) {
      const set = ensureChannel(name)
      set.add(cb)
      return () => set.delete(cb)
    },
    close() {
      try {
        source.close()
      } catch {
        /* ignore */
      }
      handlers.clear()
    },
  }
  return httpEventBus
}

async function invokeRpcOverHttp(meta, method, args) {
  const base = String((meta && meta.base) || '')
  const token = String((meta && meta.token) || '')
  const res = await fetch(`${base}/__rpc`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-7FA4-Token': token } : {}) },
    body: JSON.stringify({ method, args: args || {} }),
  })
  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (!res.ok || !body || body.ok !== true) {
    const err = new Error((body && body.error && body.error.message) || `引擎 HTTP 请求失败（${res.status}）`)
    err.code = (body && body.error && body.error.code) || 'rpc_failed'
    throw err
  }
  return body.data
}

function httpEngineEnv() {
  if (typeof window === 'undefined') return null
  const meta = window.__7FA4_RPC__
  if (!meta || !meta.token) return null
  return {
    tauri: null,
    invoke: (channel, payload) => {
      if (channel !== 'rpc') {
        const err = new Error(`当前传输不支持命令 ${channel}`)
        err.code = 'unsupported'
        return Promise.reject(err)
      }
      const data = (payload && payload.args) || {}
      return invokeRpcOverHttp(meta, (payload && payload.method) || '', data)
    },
    listen: (name, cb) => httpEngineEventBus(meta).listen(name, cb),
  }
}

// 网页版后端：由 web-bootstrap 在 mount 前注入。为 null 时行为与改动前完全一致（Tauri IPC）。
let injectedBackend = null

/** 注入网页版引擎后端（只应由 src/platform/web-bootstrap.js 调用）。 */
export function setEngineBackend(backend) {
  injectedBackend = backend || null
}

export function clearEngineBackend() {
  injectedBackend = null
}

export function getEngineBackend() {
  return injectedBackend
}

/**
 * 当前引擎传输：Tauri 桌面端走 IPC；安卓（core 注入 __7FA4_RPC__）走本地 HTTP。
 */
export function engineEnv() {
  if (typeof window === 'undefined') return null
  const tauri = window.__TAURI__
  if (!tauri || !tauri.tauri || typeof tauri.tauri.invoke !== 'function') return httpEngineEnv()
  return {
    tauri,
    invoke: tauri.tauri.invoke.bind(tauri.tauri),
    listen: tauri.event && typeof tauri.event.listen === 'function' ? tauri.event.listen.bind(tauri.event) : null,
  }
}

export function isEngineMode() {
  // 网页版注入后端后同样进入“引擎模式”，前端同步逻辑无需感知差异。
  return !!injectedBackend || !!engineEnv()
}

export class EngineRpcError extends Error {
  constructor(code, message, method) {
    super(message || `RPC ${method} 失败`)
    this.name = 'EngineRpcError'
    this.code = code
    this.method = method
  }
}

/**
 * 调用引擎 RPC。失败统一抛 EngineRpcError（code: no-engine / timeout / network / 服务端 code）。
 * 需要“失败不炸”的调用方用 rpcMaybe。
 */
export async function rpc(method, args = {}, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
  const backend = injectedBackend
  const env = backend ? null : engineEnv()
  if (!backend && !env) throw new EngineRpcError('no-engine', '当前不是 Tauri 桌面端，无法调用 Rust 引擎', method)
  let timer = null
  let timedOut = false
  const startedAt = nowMs()
  const timeoutPromise =
    timeout > 0
      ? new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            reject(new EngineRpcError('timeout', '引擎请求超时', method))
          }, timeout)
        })
      : null
  try {
    // 网页版后端自己处理网络错误并返回结果对象（不抛），桌面端 invoke 的 reject 走下面的映射。
    const invokePromise = backend
      ? Promise.resolve().then(() => backend.rpc(method, args || {}))
      : Promise.resolve().then(() => env.invoke('rpc', { method, args: args || {} }))
    const value = await (timeoutPromise ? Promise.race([invokePromise, timeoutPromise]) : invokePromise)
    recordRpc({ method, ms: nowMs() - startedAt, ok: true })
    return value
  } catch (e) {
    if (timedOut || (e instanceof EngineRpcError && e.code === 'timeout')) {
      const err = new EngineRpcError('timeout', '引擎请求超时', method)
      recordRpc({ method, ms: nowMs() - startedAt, ok: false, error: err.code })
      throw err
    }
    if (e instanceof EngineRpcError) {
      recordRpc({ method, ms: nowMs() - startedAt, ok: false, error: e.code })
      throw e
    }
    if (e && typeof e === 'object' && (e.code || e.message)) {
      const err = new EngineRpcError(e.code || 'rpc_failed', e.message || '引擎请求失败', method)
      recordRpc({ method, ms: nowMs() - startedAt, ok: false, error: err.code })
      throw err
    }
    const err = new EngineRpcError('network', (e && e.message) || '无法连接 Rust 引擎', method)
    recordRpc({ method, ms: nowMs() - startedAt, ok: false, error: err.code })
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 失败返回 null（不抛），用于事件驱动路径里“尽力而为”的调用。 */
export async function rpcMaybe(method, args = {}, opts) {
  try {
    return await rpc(method, args, opts)
  } catch (e) {
    if (!e || e.code !== 'no-engine') console.warn(`[engine] RPC ${method} 失败：`, e)
    return null
  }
}

// ===== 引擎生命周期（登录成功后只 start 一次；退出/切账号时 reset） =====

let started = false

/** 幂等启动：已启动过就不重复 oj-start（引擎每轮 start 会重置初始同步基线）。 */
export async function ensureEngineStarted({ pollInterval } = {}) {
  if (!isEngineMode()) return false
  if (started) return true
  const args = pollInterval ? { pollInterval: Number(pollInterval) || 1000 } : {}
  const r = await rpc('oj-start', args)
  if (r && r.success === false) {
    throw new EngineRpcError('start_failed', r.message || '引擎启动失败', 'oj-start')
  }
  started = true
  return true
}

/** 显式重启引擎（清缓存重载用；正常登录流程不要调用，避免重复初始同步）。 */
export async function restartEngine({ pollInterval } = {}) {
  if (!isEngineMode()) return false
  const args = pollInterval ? { pollInterval: Number(pollInterval) || 1000 } : {}
  const r = await rpc('oj-start', args)
  if (r && r.success === false) {
    throw new EngineRpcError('start_failed', r.message || '引擎启动失败', 'oj-start')
  }
  started = true
  return true
}

/** 退出登录 / 引擎停止后同步本地标记，下次登录会重新 oj-start。 */
export function markEngineStopped() {
  started = false
}

export function isEngineStarted() {
  return started
}

// ===== 常用 RPC 语义封装（参数形状与 rpc.rs oj_dispatch 对应） =====

export function engineLogin(username, md5pwd) {
  return rpc('oj-login', { username, md5pwd })
}

export function engineLogout() {
  if (!isEngineMode()) return Promise.resolve(null)
  return rpcMaybe('oj-logout').finally(() => {
    started = false
  })
}

export function engineStop() {
  if (!isEngineMode()) return Promise.resolve(null)
  return rpcMaybe('oj-stop').finally(() => {
    started = false
  })
}

export function engineSnapshot() {
  return rpcMaybe('oj-snapshot')
}

export function engineReconnect() {
  return rpcMaybe('oj-reconnect')
}

/** 拉聊天记录：kind=user|group|send_user，cid 为目标会话 id（全局拉取传 null）。 */
export function engineFetchChats({ kind, cid = null, endMs = null, take = 10, allowPage = true } = {}) {
  return rpcMaybe(
    'oj-fetch-chats',
    {
      kind,
      cid: cid == null ? null : Number(cid),
      endMs: endMs == null ? null : Number(endMs),
      take: Number(take) || 10,
      allowPage: !!allowPage,
    },
    { timeout: LONG_TIMEOUT_MS },
  )
}

/** 发消息：type=user|group|send_user，msgObj 为内容对象（字符串化由 chatSync 负责）。 */
export function engineSend({ type, targetId, msgObj } = {}) {
  return rpcMaybe(
    'oj-send',
    { type, targetId: Number(targetId), msgObj: typeof msgObj === 'string' ? msgObj : JSON.stringify(msgObj) },
    { timeout: LONG_TIMEOUT_MS },
  )
}

export function engineRefreshToken() {
  return rpcMaybe('oj-send-token-refresh')
}

export function engineFetchNotices({ silent = true } = {}) {
  return rpcMaybe('oj-notices-fetch', { silent: !!silent })
}

export function engineSetNotice({ id, field, value } = {}) {
  return rpcMaybe('oj-notice-set', { id: Number(id), field, value: !!value })
}

export function engineSetVisibility(hidden) {
  return rpcMaybe('oj-set-visibility', { hidden: !!hidden })
}

export function engineSetPollInterval(ms) {
  return rpcMaybe('oj-set-poll-interval', { ms: Number(ms) || 1000 })
}

/** 排行榜一页：`{success, users:[{uid,username,realname,nickname,grade,score}], page, hasNext}`。 */
export function engineRanklist(page = 1) {
  return rpcMaybe('oj-ranklist', { page: Number(page) || 1 }, { timeout: LONG_TIMEOUT_MS })
}

/** 群管理操作：body 透传 `POST /chat/group`，返回 `{success, err?}`。 */
export function engineGroupAction(body) {
  return rpcMaybe('oj-group-action', { body }, { timeout: LONG_TIMEOUT_MS })
}

/** 主动拉一次 `/chat/info`（首屏 / 重连），形状与旧 `GET /chat/info` 一致。 */
export function engineInfo() {
  return rpcMaybe('oj-info', {}, { timeout: LONG_TIMEOUT_MS })
}

/** 收集当前 localStorage 中的字符串键值，供 webstore-export 持久化。 */
export function collectLocalStorageData() {
  if (typeof window === 'undefined' || !window.localStorage) return {}
  const data = {}
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i)
      if (!key) continue
      const val = window.localStorage.getItem(key)
      if (typeof val === 'string') data[key] = val
    }
  } catch {
    /* ignore */
  }
  return data
}

/** 持久化键导出：收集 localStorage 并通过 `{ data }` 写入 `<data_dir>/webstore.json`。 */
export function engineWebstoreExport() {
  if (!isEngineMode()) return Promise.resolve(null)
  const data = collectLocalStorageData()
  if (Object.keys(data).length === 0) return Promise.resolve(null)
  return rpcMaybe('webstore-export', { data }, { timeout: DEFAULT_TIMEOUT_MS })
}

/** 添加好友：`POST /user/:uid/friend/json`。 */
export function engineAddFriend(uid, q) {
  return rpcMaybe('oj-friends', { uid: Number(uid), q }, { timeout: LONG_TIMEOUT_MS })
}

/** 图片代理：由 Rust `reqwest` 拉取远程图片并返回 `{ ok, dataUrl, error }`。 */
export function engineImageProxy(url) {
  return rpcMaybe('image-proxy', { url }, { timeout: LONG_TIMEOUT_MS })
}

// ===== Tauri 事件订阅 =====

/**
 * 订阅引擎事件。handler(name, payload) 由调用方做 store 应用。
 * 返回 close()。
 */
export function subscribeEngine(handler, { onOpen, onError } = {}) {
  // 网页版：后端内部持有订阅者集合，事件名与 payload 与桌面端完全一致。
  if (injectedBackend && typeof injectedBackend.subscribe === 'function') {
    return injectedBackend.subscribe(handler, { onOpen, onError })
  }
  const env = engineEnv()
  if (!env || typeof env.listen !== 'function') {
    const close = () => {}
    close.ready = Promise.resolve()
    return close
  }
  let closed = false
  const unlistens = []
  let settledCount = 0

  const listenPromises = ENGINE_EVENT_NAMES.map((name) =>
    Promise.resolve(
      env.listen(name, (ev) => {
        if (closed) return
        const payload = ev && typeof ev === 'object' && 'payload' in ev ? ev.payload : ev
        try {
          handler(name, payload)
        } catch (e) {
          console.error(`[engine] 事件处理失败 ${name}：`, e)
        }
      })
    ).then(
      (unlisten) => {
        if (closed) {
          if (typeof unlisten === 'function') {
            try { unlisten() } catch {}
          }
          return
        }
        if (typeof unlisten === 'function') unlistens.push(unlisten)
        settledCount += 1
        if (settledCount === ENGINE_EVENT_NAMES.length) onOpen?.()
      },
      (err) => {
        if (!closed) onError?.(err)
      }
    )
  )

  function close() {
    if (closed) return
    closed = true
    for (const unlisten of unlistens) {
      try {
        unlisten()
      } catch {}
    }
    unlistens.length = 0
  }
  close.ready = Promise.all(listenPromises).then(() => {})
  return close
}
