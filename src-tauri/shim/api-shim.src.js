// Tauri 1.8 渲染层 window.api shim 源码（正式链路）
//
// 形态契约：
//   - 由 Rust 侧 WindowBuilder::initialization_script 注入；打包产物
//     src-tauri/shim/api-shim.js 必须是 classic script（IIFE，无 import/export、无顶层 await）。
//   - 本文件是 ESM 源码，供 esbuild 打包（scripts/tauri-shim/build-shim.mjs）与 node 自测
//     （scripts/tauri-shim/test-shim.mjs）使用；方法名/通道/参数键全部来自
//     ../../src/platform/tauri-api-methods.js（由 preload 机械提取生成，禁止手抄）。
//   - 只定义 window.api（76 个方法与 preload 同名同签名），**不修改** window.__7FA4_WEB__ /
//     window.__7FA4_PLATFORM__ 等业务标志，已有 window.api 时不覆盖（幂等）。
//
// 运行时协议（Tauri 1.8 IPC + Events）：
//   - Promise 方法：window.__TAURI__.tauri.invoke('rpc', { method, args })；
//     失败时 reject ShimRpcError。
//   - 订阅方法：window.__TAURI__.event.listen(channel, e => cb(e.payload))；
//     返回退订函数。
//   - 8 个同步方法必须同步返回：窗口状态缓存初始化时主动订阅 window-state 并拉取 get-window-state，
//     其余 send 类同步 fire-and-forget（微任务合并）。
import {
  API_METHODS,
  METHOD_TABLE,
  SUBSCRIPTION_METHODS,
  SYNC_METHODS,
  SPECIAL_METHODS,
} from '../../src/platform/tauri-api-methods.js'
import { renderMarkdownPng } from './export-png.js'

export const DEFAULT_TIMEOUT_MS = 30000
/** 客户端超时表（键 = preload channel / RPC method 名，ARCH-CONTRACT §1） */
export const TIMEOUT_MS = Object.freeze({
  'window-close': 5000,
  'launch-camera': 240000,
  'tools-install': 600000,
  'download-url': 600000,
  'download-update': 600000,
  'tool-users-req': 6000,
})

/** 事件通道名（= preload 通道名，15 个；去重后按需 listen） */
export const EVENT_CHANNELS = Object.freeze(
  [...new Set(SUBSCRIPTION_METHODS.map((name) => METHOD_TABLE[name] && METHOD_TABLE[name].channel).filter(Boolean))]
)

/** RPC 失败（服务端错误或传输层失败），保留 code/method 便于定位 */
export class ShimRpcError extends Error {
  constructor(code, message, method, extra) {
    super(message)
    this.name = 'ShimRpcError'
    this.code = code
    this.method = method || null
    this.transport = !!(extra && extra.transport)
  }
}

/**
 * 读取运行环境（每次调用重新读，避免脚本执行顺序问题）。
 *
 * 传输有两种：
 *   1. 桌面 Tauri：`window.__TAURI__.tauri.invoke` / `event.listen`（IPC）；
 *   2. 安卓壳：WEBVIEW 加载本地 HTTP origin，没有 Tauri IPC，改用
 *      `POST <base>/__rpc`（`X-7FA4-Token` 鉴权）+ `GET <base>/__events`（SSE）。
 *      token/base 由 Rust 的 `inject_boot` 写进 `window.__7FA4_RPC__`。
 * @param {object} win
 * @returns {{ready:boolean, invoke:Function|null, listen:Function|null, platform:string, version:string, reason:string}}
 */
export function readShimEnv(win) {
  const tauri = win && win.__TAURI__
  let invoke =
    tauri && tauri.tauri && typeof tauri.tauri.invoke === 'function' ? tauri.tauri.invoke.bind(tauri.tauri) : null
  let listen =
    tauri && tauri.event && typeof tauri.event.listen === 'function' ? tauri.event.listen.bind(tauri.event) : null
  const rpcMeta = win && win.__7FA4_RPC__
  if (!invoke && rpcMeta && rpcMeta.token) {
    const http = createHttpTransport(win, rpcMeta)
    if (http) {
      invoke = http.invoke
      listen = http.listen
    }
  }
  let platform = 'linux'
  if (rpcMeta && typeof rpcMeta.platform === 'string' && rpcMeta.platform) {
    platform = rpcMeta.platform
  } else if (win && win.navigator && typeof win.navigator.platform === 'string') {
    const p = win.navigator.platform.toLowerCase()
    if (p.includes('win')) platform = 'win32'
    else if (p.includes('mac')) platform = 'darwin'
  }
  const version = rpcMeta && typeof rpcMeta.version === 'string' ? rpcMeta.version : ''
  const ready = !!invoke
  const reason = !tauri && !rpcMeta
    ? 'window.__TAURI__ 未注入且没有 __7FA4_RPC__'
    : !invoke
      ? 'window.__TAURI__.tauri.invoke 与 HTTP 传输均不可用'
      : ''
  return { ready, invoke, listen, platform, version, reason }
}

/** 安卓壳的 SSE 事件总线（每个 window 一条 EventSource，按 channel 分发）。 */
const httpEventBuses = new WeakMap()

/**
 * 创建 HTTP 传输：invoke 语义对齐 Tauri `invoke('rpc', { method, args })`。
 * @returns {{invoke:Function, listen:Function}|null}
 */
function createHttpTransport(win, rpcMeta) {
  const base = String((rpcMeta && rpcMeta.base) || '')
  const token = String((rpcMeta && rpcMeta.token) || '')
  const fetchImpl = (win && win.fetch) || (typeof fetch === 'function' ? fetch : null)
  const EventSourceImpl = (win && win.EventSource) || (typeof EventSource === 'function' ? EventSource : null)
  if (typeof fetchImpl !== 'function') return null
  const invoke = (channel, payload) => {
    const isRpc = channel === 'rpc'
    const method = String((isRpc ? payload && payload.method : channel) || '')
    const args = (isRpc ? payload && payload.args : payload) || {}
    return fetchImpl(base + '/__rpc', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-7FA4-Token': token },
      body: JSON.stringify({ method, args }),
    }).then((res) =>
      res.json().then((body) => {
        if (!body || body.ok !== true) {
          const err = new Error((body && body.error && body.error.message) || 'RPC 调用失败：' + method)
          err.code = (body && body.error && body.error.code) || 'internal'
          throw err
        }
        return body.data
      }),
    )
  }
  const listen = (channel, cb) => {
    if (typeof EventSourceImpl !== 'function') return () => {}
    let bus = httpEventBuses.get(win)
    if (!bus) {
      const source = new EventSourceImpl(base + '/__events?token=' + encodeURIComponent(token))
      bus = { source, handlers: new Map() }
      httpEventBuses.set(win, bus)
    }
    let set = bus.handlers.get(channel)
    if (!set) {
      set = new Set()
      bus.handlers.set(channel, set)
      bus.source.addEventListener(channel, (event) => {
        let data
        try {
          data = JSON.parse(event.data)
        } catch (err) {
          data = event.data
        }
        const current = bus.handlers.get(channel)
        if (current) {
          current.forEach((fn) => {
            try {
              fn({ payload: data })
            } catch (err) {
              // 单个订阅者异常不影响其它订阅者
            }
          })
        }
      })
    }
    set.add(cb)
    return () => {
      const current = bus.handlers.get(channel)
      if (current) current.delete(cb)
    }
  }
  return { invoke, listen }
}


/** 通知 payload 归一化（与 src/preload/index.js:13-27 完全一致） */
export function normalizeNotifyArgs(payload, body, chatType, targetId) {
  const isPlainObject = !!payload && typeof payload === 'object' && !Array.isArray(payload)
  if (isPlainObject) return { ...payload }
  return {
    title: String(payload ?? ''),
    body: String(body ?? ''),
    chatType,
    targetId,
    count: 1,
    timestamp: Date.now(),
    id: chatType + '_' + targetId,
  }
}

/** 按 METHOD_TABLE 的 args 键名把位置参数转成 Rust 侧期望的对象（缺省键名 = preload 形参名） */
export function buildArgs(meta, args) {
  const keys = (meta && (meta.args || meta.params)) || []
  const out = {}
  for (let i = 0; i < keys.length; i += 1) {
    if (args[i] !== undefined) out[keys[i]] = args[i]
  }
  return out
}

function isPromiseLike(value) {
  return !!value && typeof value.then === 'function'
}

function noop() {}

/**
 * 创建 shim 运行时。
 * @param {object} win  目标 window（node 测试传 mock）
 * @param {object} [options]
 *   - invoke / listen / setTimeout / clearTimeout / exportPng / console 可注入（单测用）
 * @returns {{ api: Record<string, Function>, env: Function, invoke: Function, destroy: Function }}
 */
export function createShimRuntime(win, options = {}) {
  const target = win
  if (!target) throw new Error('[tauri-shim] createShimRuntime 需要一个 window 对象')
  const logger = options.console || (typeof console !== 'undefined' ? console : null)
  const setTimeoutFn = options.setTimeout || ((fn, ms) => setTimeout(fn, ms))
  const clearTimeoutFn = options.clearTimeout || ((id) => clearTimeout(id))
  const warn = (message) => {
    if (logger && typeof logger.warn === 'function') logger.warn('[tauri-shim] ' + message)
  }
  const info = (message) => {
    if (logger && typeof logger.info === 'function') logger.info('[tauri-shim] ' + message)
  }
  const warned = new Set()
  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    warn(message)
  }

  /**
   * 工具窗口：把调用方 toolId 注入 RPC 参数，供宿主在 rpc.rs 里做运行时权限校验。
   * 只信任 Rust 注入的 window.__7FA4_TOOL_META__.id（工具 iframe 拿不到该页面对象），
   * 因此工具侧无法伪造/越权；非工具窗口原样返回，不改变行为。
   */
  const withToolCaller = (args) => {
    const meta = target && target.__7FA4_TOOL_META__
    const id = meta && typeof meta.id === 'string' ? meta.id : ''
    if (!id) return args || {}
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      if (args._toolId === id) return args
      return Object.assign({}, args, { _toolId: id })
    }
    if (Array.isArray(args)) return { args, _toolId: id }
    return { data: args, _toolId: id }
  }

  const listeners = new Map()
  const channelUnlistens = new Map()
  let cachedWindowState = null
  let destroyed = false
  const pendingSends = new Map()
  let flushScheduled = false

  const getEnv = () => {
    const base = readShimEnv(target)
    const invoke = options.invoke || base.invoke
    const listen = options.listen || base.listen
    const ready = typeof invoke === 'function'
    const reason = ready ? '' : base.reason || 'window.__TAURI__.tauri.invoke 不可用'
    return { ...base, invoke, listen, ready, reason }
  }

  const requireEnv = (method) => {
    const env = getEnv()
    if (!env.ready) {
      const error = new ShimRpcError(
        'E_NOT_READY',
        '[tauri-shim] ' + method + ' 无法调用：' + env.reason,
        method,
        { transport: true }
      )
      warnOnce('env:' + method, error.message)
      throw error
    }
    return env
  }

  function normalizeInvokeError(method, error) {
    if (error instanceof ShimRpcError) return error
    if (!(error instanceof Error) && error && typeof error === 'object' && (error.code || error.message)) {
      return new ShimRpcError(
        error.code || 'E_INTERNAL',
        error.message || '[tauri-shim] ' + method + ' 调用失败',
        method
      )
    }
    return new ShimRpcError(
      'E_NETWORK',
      '[tauri-shim] ' + method + ' 请求失败：' + String((error && error.message) || error),
      method,
      { transport: true }
    )
  }

  /** 统一 RPC：Tauri 1.8 invoke('rpc', { method, args })；保留超时包装；失败 reject ShimRpcError */
  function invokeRpc(method, argsObject) {
    let env
    try {
      env = requireEnv(method)
    } catch (error) {
      return Promise.reject(error)
    }
    const timeoutMs = TIMEOUT_MS[method] || DEFAULT_TIMEOUT_MS
    let timer = null
    let settled = false
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeoutFn(() => {
        if (settled) return
        settled = true
        const timeoutError = new ShimRpcError(
          'E_TIMEOUT',
          '[tauri-shim] ' + method + ' 请求超时（' + timeoutMs + 'ms）',
          method,
          { transport: true }
        )
        warnOnce('timeout:' + method, timeoutError.message)
        reject(timeoutError)
      }, timeoutMs)
    })
    const invokePromise = Promise.resolve()
      .then(() => env.invoke('rpc', { method, args: withToolCaller(argsObject) }))
      .then(
        (data) => {
          if (!settled) {
            settled = true
            clearTimeoutFn(timer)
          }
          return data
        },
        (error) => {
          if (!settled) {
            settled = true
            clearTimeoutFn(timer)
          }
          const rpcError = normalizeInvokeError(method, error)
          warnOnce((rpcError.transport ? 'transport:' : 'rpc:') + method, rpcError.message + '（' + rpcError.code + '）')
          throw rpcError
        }
      )
    return Promise.race([invokePromise, timeoutPromise])
  }

  /** 同步 fire-and-forget 的 send 类：不 await，失败只 warn */
  function fireRpc(method, argsObject) {
    let env
    try {
      env = requireEnv(method)
    } catch (error) {
      return
    }
    try {
      const result = env.invoke('rpc', { method, args: withToolCaller(argsObject) })
      if (isPromiseLike(result)) {
        result.then(noop, (error) =>
          warnOnce('send:' + method, method + ' 发送失败：' + String((error && error.message) || error))
        )
      }
    } catch (error) {
      warnOnce('send:' + method, method + ' 发送失败：' + String((error && error.message) || error))
    }
  }

  /** 订阅通道握手（静默、fire-and-forget）。 */
  function sendSubscribeHandshake(channel) {
    if (!channel) return
    let env
    try {
      env = requireEnv(channel)
    } catch (error) {
      return
    }
    try {
      const result = env.invoke('rpc', { method: channel, args: withToolCaller({ subscribe: true }) })
      if (isPromiseLike(result)) result.then(noop, noop)
    } catch (error) {
      /* 握手失败无所谓 */
    }
  }

  /** 同一微任务批次内对同一 RPC 只发最后一次 */
  function scheduleSend(method, argsObject) {
    pendingSends.set(method, argsObject)
    if (flushScheduled) return
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      const entries = [...pendingSends.entries()]
      pendingSends.clear()
      for (const [pendingMethod, pendingArgs] of entries) fireRpc(pendingMethod, pendingArgs)
    })
  }

  // ---------- Tauri Events ----------
  function dispatchEvent(channel, payload) {
    if (channel === 'window-state' && payload && typeof payload === 'object') {
      cachedWindowState = { ...payload }
    }
    const set = listeners.get(channel)
    if (!set || !set.size) return
    for (const callback of [...set]) {
      try {
        callback(payload)
      } catch (error) {
        warn('事件回调异常（' + channel + '）：' + String((error && error.message) || error))
      }
    }
  }

  function ensureChannelListener(channel) {
    if (destroyed || channelUnlistens.has(channel)) return
    const env = getEnv()
    if (typeof env.listen !== 'function') return
    const entry = { cancelled: false, unlisten: null }
    channelUnlistens.set(channel, entry)
    try {
      const p = env.listen(channel, (event) => {
        if (destroyed || entry.cancelled) return
        dispatchEvent(channel, event && typeof event === 'object' && 'payload' in event ? event.payload : event)
      })
      if (isPromiseLike(p)) {
        p.then(
          (unlisten) => {
            if (destroyed || entry.cancelled) {
              if (typeof unlisten === 'function') {
                try { unlisten() } catch (e) { /* ignore */ }
              }
              return
            }
            entry.unlisten = typeof unlisten === 'function' ? unlisten : null
          },
          (error) => {
            if (channelUnlistens.get(channel) === entry) channelUnlistens.delete(channel)
            warnOnce('listen:' + channel, '事件监听失败（' + channel + '）：' + String((error && error.message) || error))
          }
        )
      } else if (typeof p === 'function') {
        entry.unlisten = p
      }
    } catch (error) {
      channelUnlistens.delete(channel)
      warnOnce('listen:' + channel, '事件监听失败（' + channel + '）：' + String((error && error.message) || error))
    }
  }

  function releaseChannelListener(channel) {
    if (channel === 'window-state') return // window-state 保持常驻以维护 cachedWindowState
    const entry = channelUnlistens.get(channel)
    if (!entry) return
    channelUnlistens.delete(channel)
    entry.cancelled = true
    if (typeof entry.unlisten === 'function') {
      try { entry.unlisten() } catch (e) { /* ignore */ }
    }
  }

  function removeChannelCallback(channel, callback) {
    const current = listeners.get(channel)
    if (!current) return
    current.delete(callback)
    if (!current.size) {
      listeners.delete(channel)
      releaseChannelListener(channel)
    }
  }

  function subscribe(channel, callback) {
    sendSubscribeHandshake(channel)
    if (typeof callback !== 'function') return () => {}
    const env = getEnv()
    if (!env.ready && typeof env.listen !== 'function') {
      warnOnce('subscribe:env', '事件订阅不可用：' + env.reason)
      return () => {}
    }
    let set = listeners.get(channel)
    if (!set) {
      set = new Set()
      listeners.set(channel, set)
    }
    set.add(callback)
    ensureChannelListener(channel)
    return () => removeChannelCallback(channel, callback)
  }

  // ---------- 窗口状态缓存初始化（对齐 preload/index.js:40-48） ----------
  let windowStateInitialized = false
  function initWindowStateSync() {
    if (windowStateInitialized || destroyed) return
    const env = getEnv()
    if (!env.ready && typeof env.listen !== 'function') return
    windowStateInitialized = true
    ensureChannelListener('window-state')
    if (env.ready) {
      try {
        invokeRpc('get-window-state', {}).then(
          (state) => {
            if (!cachedWindowState && state && typeof state === 'object') {
              cachedWindowState = { ...state }
            }
          },
          noop
        )
      } catch (e) { /* ignore */ }
    }
  }
  initWindowStateSync()
  if (!windowStateInitialized && target.document && typeof target.document.addEventListener === 'function') {
    target.document.addEventListener('DOMContentLoaded', initWindowStateSync, { once: true })
  }

  // ---------- 同步方法 ----------
  function readCachedWindowState() {
    if (!windowStateInitialized) initWindowStateSync()
    if (cachedWindowState) return { ...cachedWindowState }
    const initial = target.__7FA4_WIN_STATE__
    if (initial && typeof initial === 'object') {
      cachedWindowState = { ...initial }
      return { ...cachedWindowState }
    }
    return null
  }

  // ---------- 特殊方法 ----------
  function renderPngFromHtml(html) {
    if (typeof options.exportPng === 'function') return Promise.resolve(options.exportPng(html))
    return Promise.resolve().then(() => renderMarkdownPng(html))
  }

  function toPngBase64(rendered) {
    if (!rendered) return ''
    if (typeof rendered === 'string') {
      const comma = rendered.indexOf(',')
      return rendered.startsWith('data:') && comma >= 0 ? rendered.slice(comma + 1) : rendered
    }
    if (typeof rendered.dataB64 === 'string') return rendered.dataB64
    if (rendered.canvas && typeof rendered.canvas.toDataURL === 'function') {
      const dataUrl = rendered.canvas.toDataURL('image/png')
      return dataUrl.slice(dataUrl.indexOf(',') + 1)
    }
    return ''
  }

  /**
   * 导出 PNG：两段式但仍用冻结通道名。
   *   ① `export-markdown-png` 只负责选路径（Rust 侧返回 {success,path} 或 {success:false,canceled:true}）；
   *   ② 渲染（/__shim/export-png.js 或测试注入）后走 `save-file-to` {path,dataB64} 落盘。
   * method 名一律取 METHOD_TABLE，不手抄通道名。
   */
  async function exportMarkdownPng(suggestedName, html) {
    const pickRpc = (METHOD_TABLE.exportMarkdownPng && METHOD_TABLE.exportMarkdownPng.rpc) || 'export-markdown-png'
    const writeRpc = (METHOD_TABLE.saveFileTo && METHOD_TABLE.saveFileTo.rpc) || 'save-file-to'
    const picked = await invokeRpc(pickRpc, { suggestedName })
    if (!picked || picked.success === false) {
      if (picked && picked.canceled) return { success: false, canceled: true }
      return picked || { success: false, error: '未选择保存路径' }
    }
    let rendered
    try {
      rendered = await renderPngFromHtml(html)
    } catch (error) {
      return { success: false, error: String((error && error.message) || error) }
    }
    const dataB64 = toPngBase64(rendered)
    if (!dataB64) return { success: false, error: 'PNG 渲染失败' }
    return invokeRpc(writeRpc, { path: picked.path, dataB64 })
  }

  function openTool(payload) {
    const tool = payload && typeof payload === 'object' ? payload : {}
    const meta = METHOD_TABLE.openToolWindow || {}
    const keys = meta.args || ['id', 'name', 'url', 'version', 'event', 'action']
    const args = {}
    for (const key of keys) if (tool[key] !== undefined) args[key] = tool[key]
    return invokeRpc(meta.rpc || 'open-tool-window', args)
  }

  /** get-platform 由 Rust 提供；RPC 不可用时回退到注入环境里的 platform（ARCH-CONTRACT §1 允许两边都答）。 */
  function getPlatform() {
    const env = getEnv()
    const method = (METHOD_TABLE.getPlatform && METHOD_TABLE.getPlatform.rpc) || 'get-platform'
    if (!env.ready) return Promise.resolve(env.platform)
    return invokeRpc(method, {}).then(
      (value) => (typeof value === 'string' && value ? value : env.platform),
      () => env.platform
    )
  }

  // ---------- 组装 ----------
  const api = {}
  for (const name of API_METHODS) {
    const meta = METHOD_TABLE[name] || { kind: 'unknown' }
    const special = meta.special || null

    if (special === 'notify') {
      api[name] = (...args) => invokeRpc(meta.rpc, normalizeNotifyArgs(...args))
      continue
    }
    if (special === 'exportPng') {
      api[name] = (suggestedName, html) => exportMarkdownPng(suggestedName, html)
      continue
    }
    if (special === 'dragNoop') {
      let informed = false
      api[name] = (...args) => {
        // 通道仍保留（ARCH-CONTRACT 冻结清单里有 start-file-drag），Linux 上 Rust 侧按 no-op 处理；
        // 本地立刻返回，不阻塞拖拽交互。
        fireRpc(meta.rpc || 'start-file-drag', buildArgs(meta, args))
        if (!informed) {
          informed = true
          info('startFileDrag 在 Linux 上降级为 no-op（用下载代替拖出）')
        }
        return undefined
      }
      continue
    }
    if (special === 'platform') {
      api[name] = () => getPlatform()
      continue
    }
    if (special === 'openTool') {
      api[name] = (tool) => openTool(tool)
      continue
    }

    if (name === 'getCachedWindowState') {
      api[name] = () => readCachedWindowState()
      continue
    }
    if (name === 'offToolProgress') {
      api[name] = (callback) => {
        if (typeof callback === 'function') {
          removeChannelCallback('tools-progress', callback)
        }
        return undefined
      }
      continue
    }
    if (name === 'appFlushDone') {
      api[name] = () => {
        fireRpc(meta.rpc, {}, { keepalive: true })
        return undefined
      }
      continue
    }
    if (name === 'replyToolUsers') {
      api[name] = (reqId, snapshot) => {
        fireRpc(meta.rpc, { reqId, snapshot })
        return undefined
      }
      continue
    }
    if (name === 'syncSiteNotice') {
      api[name] = (payload) => {
        scheduleSend(meta.rpc, { payload })
        return undefined
      }
      continue
    }

    if (meta.kind === 'subscribe') {
      api[name] = (callback) => subscribe(meta.channel, callback)
      continue
    }
    if (meta.kind === 'cache') {
      api[name] = () => readCachedWindowState()
      continue
    }
    if (meta.kind === 'listener') {
      api[name] = (callback) => {
        if (typeof callback === 'function') {
          removeChannelCallback(meta.channel || 'tools-progress', callback)
        }
        return undefined
      }
      continue
    }
    if (meta.rpc) {
      api[name] = (...args) => invokeRpc(meta.rpc, buildArgs(meta, args))
      continue
    }
    api[name] = () =>
      Promise.reject(new ShimRpcError('E_UNSUPPORTED', '[tauri-shim] 未实现：' + name, name, { transport: false }))
  }

  const destroy = () => {
    destroyed = true
    for (const entry of channelUnlistens.values()) {
      entry.cancelled = true
      if (typeof entry.unlisten === 'function') {
        try { entry.unlisten() } catch (e) { /* ignore */ }
      }
    }
    channelUnlistens.clear()
    listeners.clear()
    pendingSends.clear()
  }

  // 启动自检：只做无副作用的 typeof 检查。不要真的调用同步方法——appFlushDone / syncSiteNotice
  // 等一旦被调用就会发出 RPC，启动期自检会误触发 flush 或站内通知同步。
  const missingSync = SYNC_METHODS.filter((name) => typeof api[name] !== 'function')
  const missingMethods = API_METHODS.filter((name) => typeof api[name] !== 'function')
  info(
    '已创建 window.api：' +
      API_METHODS.length +
      ' 个方法（subscribe=' +
      SUBSCRIPTION_METHODS.length +
      ' sync=' +
      SYNC_METHODS.length +
      ' special=' +
      SPECIAL_METHODS.length +
      '）' +
      (missingMethods.length ? '，缺失=' + missingMethods.join(',') : '') +
      (missingSync.length ? '，同步缺失=' + missingSync.join(',') : '')
  )

  return { api, env: getEnv, invoke: invokeRpc, destroy, isDestroyed: () => destroyed }
}

/**
 * frameless 窗口的标题栏拖拽 / 双击最大化。
 *
 * 旧桌面壳（Chromium）靠 CSS `-webkit-app-region: drag` 实现窗口拖动，WebKitGTK 不支持该属性，
 * 因此改为：监听拖拽区 mousedown → RPC `window-start-dragging`（Rust 侧调 `Window::start_dragging()`），
 * 双击 → RPC `window-maximize`（渲染层原有的最大化/还原逻辑）。
 *
 * 拖拽区选择器：渲染层的 `.u-drag-region` / `.title-bar-drag`、Tauri 约定的 `data-tauri-drag-region`，
 * 以及站内通知悬浮窗的 `#bar`。按钮/输入框等交互元素（`.u-no-drag`、`.bar-btn` 等）不触发拖动。
 */
const DRAG_REGION_SELECTOR = '[data-tauri-drag-region], .u-drag-region, .title-bar-drag, #bar'
const NON_DRAG_SELECTOR =
  'button, a, input, textarea, select, [contenteditable="true"], .u-no-drag, [data-no-drag], .bar-btn, .pp'

function findDragRegion(node) {
  let element = node
  for (let depth = 0; element && depth < 8; depth += 1) {
    if (element.nodeType === 1) {
      if (typeof element.closest === 'function' && element.closest(NON_DRAG_SELECTOR)) return null
      if (typeof element.matches === 'function' && element.matches(DRAG_REGION_SELECTOR)) return element
    }
    element = element.parentNode
  }
  return null
}

/**
 * frameless 窗口的边缘缩放。
 *
 * WebKitGTK / WebView2 都不会把「客户端区边缘」算成缩放命中，系统原生缩放带只有 3~4px
 * （Windows 实测 top 1-3px、left 1-4px），用户基本瞄不中；而顶部边缘一旦落进拖拽区，
 * 就会被当成拖动窗口。这里在四边留 8px、四角留 14px 的命中带，mousedown 时调
 * `window-start-resize`，由 Rust 侧进入系统缩放循环。
 *
 * 必须比拖拽监听先装、并用捕获阶段 + stopImmediatePropagation：顶部边缘的 mousedown
 * 不能继续落到拖拽区（否则又变成拖动）。
 */
const RESIZE_EDGE = 4
const RESIZE_CORNER = 10

function resizeDirAt(win, event) {
  const doc = win && win.document
  const root = doc && doc.documentElement
  if (!root) return null
  const width = win.innerWidth || root.clientWidth || 0
  const height = win.innerHeight || root.clientHeight || 0
  if (!width || !height) return null
  const x = event.clientX
  const y = event.clientY
  if (x < 0 || y < 0 || x > width || y > height) return null
  if (x <= RESIZE_CORNER && y <= RESIZE_CORNER) return 'nw'
  if (x >= width - RESIZE_CORNER && y <= RESIZE_CORNER) return 'ne'
  if (x <= RESIZE_CORNER && y >= height - RESIZE_CORNER) return 'sw'
  if (x >= width - RESIZE_CORNER && y >= height - RESIZE_CORNER) return 'se'
  if (y <= RESIZE_EDGE) return 'n'
  if (y >= height - RESIZE_EDGE) return 's'
  if (x <= RESIZE_EDGE) return 'w'
  if (x >= width - RESIZE_EDGE) return 'e'
  return null
}

function getWindowLabel(win) {
  const tw = win && win.__TAURI__ && win.__TAURI__.window
  return (
    (tw && tw.appWindow && tw.appWindow.label) ||
    (tw && typeof tw.getCurrent === 'function' && tw.getCurrent() && tw.getCurrent().label) ||
    (win && win.__7FA4_WIN__) ||
    'main'
  )
}

const DIR_CURSOR = {
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
}

function installResizeRegions(win, invoke) {
  const doc = win && win.document
  if (!doc || doc.__7fa4ResizeRegionsInstalled) return
  doc.__7fa4ResizeRegionsInstalled = true
  let appliedCursor = ''
  doc.addEventListener(
    'mousemove',
    (event) => {
      const root = doc.documentElement
      if (!root || !root.style) return
      const target = event.target
      const blocked =
        target && typeof target.closest === 'function' && target.closest('button, a, input, textarea, select, [data-no-resize]')
      const dir = blocked ? null : resizeDirAt(win, event)
      const next = dir ? DIR_CURSOR[dir] || '' : ''
      if (next !== appliedCursor) {
        appliedCursor = next
        root.style.cursor = next
      }
    },
    true
  )
  doc.addEventListener(
    'mousedown',
    (event) => {
      if (event.button !== 0) return
      // 标题栏按钮/链接哪怕贴边也不该触发缩放（否则点最小化会变成拉伸窗口）。
      const target = event.target
      if (target && typeof target.closest === 'function') {
        if (target.closest('button, a, input, textarea, select, [data-no-resize]')) return
      }
      const dir = resizeDirAt(win, event)
      if (!dir) return
      event.preventDefault()
      event.stopImmediatePropagation()
      invoke('window-start-resize', { dir, win: getWindowLabel(win) })
    },
    true
  )
}

function installDragRegions(win, invoke) {
  const doc = win && win.document
  if (!doc || doc.__7fa4DragRegionsInstalled) return
  doc.__7fa4DragRegionsInstalled = true
  doc.addEventListener(
    'mousedown',
    (event) => {
      if (event.button !== 0 || event.detail > 2) return
      const region = findDragRegion(event.target)
      if (!region) return
      // 拖拽区里不要选中文字 / 触发默认拖拽
      event.preventDefault()
      const winLabel = getWindowLabel(win)
      if (event.detail === 2) {
        invoke('window-maximize', { win: winLabel })
        return
      }
      invoke('window-start-dragging', { win: winLabel })
    },
    true
  )
}

/**
 * 安装 window.api（幂等：已有 api 时直接返回，不覆盖其它平台适配层）。
 * @param {object} [win]
 * @param {object} [options]
 */
export function installShim(win = typeof window !== 'undefined' ? window : undefined, options = {}) {
  if (!win) throw new Error('[tauri-shim] installShim 需要一个 window 对象')
  if (win.api) return win.api
  const runtime = createShimRuntime(win, options)
  win.api = runtime.api
  installResizeRegions(win, runtime.invoke)
  installDragRegions(win, runtime.invoke)
  const logger = options.console || (typeof console !== 'undefined' ? console : null)
  if (logger && typeof logger.info === 'function') {
    logger.info(
      '[tauri-shim] window.api 已注入（' +
        API_METHODS.length +
        ' 个方法；Tauri 1.8 IPC + Events）'
    )
  }
  return win.api
}

// 打包成 classic IIFE 后，页面加载即自动安装（浏览器环境；node 测试不触发）。
if (typeof window !== 'undefined' && window && !window.api) {
  try {
    installShim(window)
  } catch (error) {
    if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
      console.error('[tauri-shim] 自动安装失败：' + String((error && error.message) || error))
    }
  }
}
