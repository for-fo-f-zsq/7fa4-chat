/**
 * tools/shared/bridge/rpc.js
 *
 * 工具侧 MessagePort RPC 传输层（v2 协议，兼容 v1 宿主）、
 * 事件总线、环境/主题状态同步、取消信号与 Transferable 支持。
 */

import { ToolError, toError } from './errors.js'

/** 工具侧桥接协议版本 */
const BRIDGE_VERSION = 2
const PROTOCOL_VERSION = '2.0'

/** init 等待上限：超时后以 ToolError('no_host') 拒绝排队中的调用 */
const INIT_WAIT_MS = 20000

/** 排队上限，防止宿主一直不初始化时无限增长 */
const QUEUE_LIMIT = 2000

/** 与 ipcRenderer.send 语义一致、不需要回包的方法 */
const FIRE_AND_FORGET = new Set()

let port = null
let ready = false
let hostIsV2 = true
let seq = 0
let initTimer = 0
let windowListenerInstalled = false
let actionDispatchedFromInit = false

/** id -> { resolve, reject, method, signal, onAbort } */
const pending = new Map()
/** 尚未 flush 的 { frame, id, method, transfer }（宿主未初始化时发起） */
const queue = []
/** 事件名 -> Set<callback> */
const listeners = new Map()
/** 订阅前到达的事件按事件名保留最新一条，避免组件挂载前触发丢失 */
const bufferedEvents = new Map()

/** 工具运行环境缓存（init / getEnv 时更新） */
const env = {
  appVersion: '',
  platform: 'desktop',
  toolId: '',
  version: '',
  permissions: [],
  grantedPermissions: [],
  action: null,
  hostSettings: { zoom: 1, reduceMotion: false, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } },
  theme: { tokens: {}, name: '', dark: false },
  protocolVersion: PROTOCOL_VERSION,
  minProtocolVersion: '1.0',
  previousVersion: '',
  singleInstance: true,
  capabilities: [],
  bridgeVersion: BRIDGE_VERSION
}

function isReady() {
  return ready
}

function cleanupSlotAbort(slot) {
  if (slot && slot.signal && slot.onAbort) {
    try {
      slot.signal.removeEventListener('abort', slot.onAbort)
    } catch {
      /* ignore */
    }
    slot.signal = null
    slot.onAbort = null
  }
}

function rejectSlot(id, err) {
  const slot = pending.get(id)
  if (!slot) return
  pending.delete(id)
  cleanupSlotAbort(slot)
  slot.reject(err instanceof Error ? err : toError(err, slot.method))
}

function resolveSlot(id, value) {
  const slot = pending.get(id)
  if (!slot) return
  pending.delete(id)
  cleanupSlotAbort(slot)
  slot.resolve(value)
}

function normalizePlatform(value) {
  if (value === 'android' || value === 'desktop' || value === 'web') return value
  return ''
}

function normalizeTransferList(transfer) {
  if (!Array.isArray(transfer) || transfer.length === 0) return []
  return transfer.filter((item) => item != null && typeof item === 'object')
}

function makeEnvelope(frame) {
  return hostIsV2 ? { v: 2, ...frame } : { ...frame }
}

/** 当前主题快照（深拷贝 tokens，避免调用方改到内部状态） */
function themeSnapshot() {
  return {
    tokens: { ...env.theme.tokens },
    name: env.theme.name,
    dark: env.theme.dark
  }
}

function envSnapshot() {
  return {
    appVersion: env.appVersion,
    platform: env.platform,
    toolId: env.toolId,
    version: env.version,
    permissions: [...env.permissions],
    grantedPermissions: [...env.grantedPermissions],
    previousVersion: env.previousVersion,
    singleInstance: env.singleInstance,
    capabilities: [...env.capabilities],
    protocolVersion: env.protocolVersion,
    minProtocolVersion: env.minProtocolVersion,
    bridgeVersion: env.bridgeVersion,
    hostSettings: {
      zoom: env.hostSettings.zoom,
      reduceMotion: env.hostSettings.reduceMotion,
      safeArea: { ...env.hostSettings.safeArea }
    },
    theme: themeSnapshot(),
    action: env.action,
    ready
  }
}

function applyTheme(theme) {
  if (!theme || typeof theme !== 'object') return
  const root = typeof document !== 'undefined' ? document.documentElement : null
  const rawTokens = theme.tokens && typeof theme.tokens === 'object' ? theme.tokens : theme
  const next = themeSnapshot()

  for (const key of Object.keys(rawTokens)) {
    if (typeof key !== 'string' || !key.startsWith('--')) continue
    const value = rawTokens[key]
    if (value == null || value === '') continue
    const str = String(value)
    next.tokens[key] = str
    if (root) root.style.setProperty(key, str)
  }

  if (typeof theme.name === 'string' && theme.name) {
    next.name = theme.name
    if (root) root.dataset.theme = theme.name
  }
  if (typeof theme.dark === 'boolean') {
    next.dark = theme.dark
    if (root) root.classList.toggle('dark', theme.dark)
  }

  env.theme = next
}

function applyHostSettings(settings) {
  if (!settings || typeof settings !== 'object') return
  const root = typeof document !== 'undefined' ? document.documentElement : null
  if (typeof settings.reduceMotion === 'boolean') {
    env.hostSettings.reduceMotion = settings.reduceMotion
    if (root) root.classList.toggle('reduce-motion', settings.reduceMotion)
  }
  if (typeof settings.zoom === 'number' && Number.isFinite(settings.zoom) && settings.zoom > 0) {
    env.hostSettings.zoom = settings.zoom
    if (root) root.style.setProperty('--host-zoom', String(settings.zoom))
  }
  if (settings.safeArea && typeof settings.safeArea === 'object') {
    env.hostSettings.safeArea = { ...env.hostSettings.safeArea, ...settings.safeArea }
    if (root) {
      for (const side of ['top', 'right', 'bottom', 'left']) {
        if (settings.safeArea[side] != null) {
          root.style.setProperty(`--safe-area-inset-${side}`, `${Number(settings.safeArea[side]) || 0}px`)
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * 事件订阅（宿主 → 工具）
 * ------------------------------------------------------------------ */

function subscribe(name, cb) {
  if (typeof cb !== 'function') return () => {}
  let set = listeners.get(name)
  if (!set) {
    set = new Set()
    listeners.set(name, set)
  }
  set.add(cb)
  if (bufferedEvents.has(name)) {
    const queued = bufferedEvents.get(name)
    bufferedEvents.delete(name)
    Promise.resolve().then(() => {
      if (!set.has(cb)) return
      try {
        cb(queued)
      } catch (e) {
        console.error(`[tool-bridge] 事件回调异常：${name}`, e)
      }
    })
  }
  return () => {
    set.delete(cb)
  }
}

function dispatch(name, data) {
  const set = listeners.get(name)
  if (!set || set.size === 0) {
    if (name !== 'bridge-ready' && name !== 'theme') {
      bufferedEvents.set(name, data)
    }
    return
  }
  for (const cb of [...set]) {
    try {
      cb(data)
    } catch (e) {
      console.error(`[tool-bridge] 事件回调异常：${name}`, e)
    }
  }
}

/* ------------------------------------------------------------------ *
 * RPC v2 (含 AbortSignal 取消与 Transferable 快速路径)
 * ------------------------------------------------------------------ */

function armInitTimeout() {
  if (initTimer || ready) return
  if (pending.size === 0 && queue.length === 0) return
  initTimer = setTimeout(() => {
    initTimer = 0
    if (ready) return
    const err = new ToolError(
      'no_host',
      '[tool-bridge] 未收到宿主 tool:init（工具可能被直接打开而非嵌入宿主）。已取消排队中的 RPC 调用。'
    )
    for (const id of [...pending.keys()]) rejectSlot(id, err)
    queue.length = 0
  }, INIT_WAIT_MS)
  if (initTimer && typeof initTimer.unref === 'function') initTimer.unref()
}

function postToPort(frame, transfer) {
  if (transfer && transfer.length > 0) port.postMessage(frame, transfer)
  else port.postMessage(frame)
}

function sendFrame(frame, transfer = []) {
  const wireFrame = makeEnvelope(frame)
  if (ready && port) {
    try {
      postToPort(wireFrame, transfer)
      return
    } catch (e) {
      if (!FIRE_AND_FORGET.has(frame.method)) rejectSlot(frame.id, toError(e, frame.method))
      return
    }
  }
  if (queue.length >= QUEUE_LIMIT) {
    rejectSlot(frame.id, new ToolError('rate_limited', '[tool-bridge] RPC 队列溢出（宿主未初始化？）', { method: frame.method }))
    return
  }
  queue.push({ frame: wireFrame, id: frame.id, method: frame.method, transfer })
  armInitTimeout()
}

function cancelRequest(id) {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].id === id) queue.splice(i, 1)
  }
  if (ready && port && hostIsV2) {
    try {
      port.postMessage({ v: 2, t: 'cancel', id })
    } catch {
      /* ignore cancel send failure */
    }
  }
}

/**
 * 发起一次 RPC，返回 Promise。
 * @param {string} method 宿主侧方法名
 * @param {any[]} [params] 位置参数数组
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] 取消信号
 * @param {Transferable[]} [options.transfer] 零拷贝 Transferable 列表
 */
function request(method, params, options = {}) {
  method = String(method)
  const opts = options && typeof options === 'object' ? options : {}
  const signal = opts.signal
  if (signal && signal.aborted) {
    return Promise.reject(
      new ToolError('aborted', `[tool-bridge] RPC aborted before send: ${method}`, { method })
    )
  }

  const args = params === undefined ? [] : Array.isArray(params) ? params : [params]
  const transfer = normalizeTransferList(opts.transfer)
  const id = ++seq
  const frame = { t: 'req', id, method, params: args }

  if (FIRE_AND_FORGET.has(method)) {
    sendFrame(frame, transfer)
    return Promise.resolve(undefined)
  }

  return new Promise((resolve, reject) => {
    const slot = { resolve, reject, method, signal: null, onAbort: null }
    if (signal && typeof signal.addEventListener === 'function') {
      const onAbort = () => {
        if (!pending.has(id)) return
        cancelRequest(id)
        rejectSlot(id, new ToolError('aborted', `[tool-bridge] RPC aborted: ${method}`, { method }))
      }
      slot.signal = signal
      slot.onAbort = onAbort
      signal.addEventListener('abort', onAbort, { once: true })
    }
    pending.set(id, slot)
    sendFrame(frame, transfer)
  })
}

function emitEvent(name, data, transfer = []) {
  const evtName = String(name || '')
  if (!evtName) return false
  if (ready && port) {
    try {
      postToPort(makeEnvelope({ t: 'evt', name: evtName, data }), normalizeTransferList(transfer))
      return true
    } catch (e) {
      console.warn(`[tool-bridge] emitEvent(${evtName}) 失败:`, e)
      return false
    }
  }
  return false
}

function handlePortMessage(event) {
  const msg = event && event.data
  if (!msg || typeof msg !== 'object') return

  if (msg.t === 'res') {
    const slot = pending.get(msg.id)
    if (!slot) return
    if (msg.ok) resolveSlot(msg.id, msg.result)
    else rejectSlot(msg.id, toError(msg.error, slot.method))
    return
  }

  if (msg.t === 'evt') {
    if (typeof msg.name !== 'string' || !msg.name) return
    if (msg.name === 'theme') {
      applyTheme(msg.data)
      dispatch('theme', themeSnapshot())
      return
    }
    if (msg.name === 'host-settings') {
      applyHostSettings(msg.data)
      dispatch('host-settings', { ...env.hostSettings })
      return
    }
    if (msg.name === 'permission-changed' && Array.isArray(msg.data?.grantedPermissions)) {
      env.grantedPermissions = [...msg.data.grantedPermissions]
    }
    dispatch(msg.name, msg.data)
  }
}

/* ------------------------------------------------------------------ *
 * 初始化
 * ------------------------------------------------------------------ */

function applyInitPayload(data) {
  if (!data || typeof data !== 'object') return
  if (data.appVersion) env.appVersion = String(data.appVersion)
  const plat = normalizePlatform(data.platform)
  if (plat) env.platform = plat
  if (data.toolId) env.toolId = String(data.toolId)
  if (data.version) env.version = String(data.version)
  if (Array.isArray(data.permissions)) env.permissions = [...data.permissions]
  if (Array.isArray(data.grantedPermissions)) {
    env.grantedPermissions = [...data.grantedPermissions]
  } else if (Array.isArray(data.permissions)) {
    env.grantedPermissions = [...data.permissions]
  }
  if (data.action !== undefined) env.action = data.action
  if (data.previousVersion) env.previousVersion = String(data.previousVersion)
  if (data.singleInstance === false) env.singleInstance = false
  if (Array.isArray(data.capabilities)) {
    env.capabilities = data.capabilities.filter((item) => typeof item === 'string' && item)
  }
  if (typeof data.protocolVersion === 'string' && data.protocolVersion) {
    env.protocolVersion = data.protocolVersion
  }
  if (typeof data.minProtocolVersion === 'string' && data.minProtocolVersion) {
    env.minProtocolVersion = data.minProtocolVersion
  }
  if (data.bridgeVersion !== undefined) {
    const bv = Number(data.bridgeVersion)
    if (Number.isFinite(bv) && bv > 0) env.bridgeVersion = bv
  }

  // 协议协商：宿主显式为 v1（protocolVersion '1.x' 或 bridgeVersion === 1）时优雅降级
  const protoMajor = Number(String(env.protocolVersion || '1').split('.')[0])
  if (data.bridgeVersion !== undefined) hostIsV2 = Number(data.bridgeVersion) >= 2
  else if (data.protocolVersion !== undefined) hostIsV2 = protoMajor >= 2
  else hostIsV2 = false

  if (data.hostSettings) applyHostSettings(data.hostSettings)
  if (data.theme) applyTheme(data.theme)
}

function initBridge(data, messagePort) {
  if (!messagePort || typeof messagePort.postMessage !== 'function') return

  if (port && port !== messagePort) {
    try {
      port.close()
    } catch {
      /* 忽略 */
    }
  }

  port = messagePort
  port.onmessage = handlePortMessage
  if (typeof port.start === 'function') port.start()

  if (initTimer) {
    clearTimeout(initTimer)
    initTimer = 0
  }

  applyInitPayload(data)
  ready = true

  while (queue.length > 0) {
    const entry = queue.shift()
    const wireFrame = hostIsV2
      ? { v: 2, ...entry.frame }
      : (() => {
          const { v: _drop, ...rest } = entry.frame
          return rest
        })()
    try {
      postToPort(wireFrame, entry.transfer)
    } catch (e) {
      if (!FIRE_AND_FORGET.has(entry.method)) rejectSlot(entry.id, toError(e, entry.method))
    }
  }

  dispatch('bridge-ready', envSnapshot())
  dispatch('theme', themeSnapshot())
  if (env.action != null && !actionDispatchedFromInit) {
    actionDispatchedFromInit = true
    dispatch('action', env.action)
  }

  try {
    postToPort(
      makeEnvelope({
        t: 'evt',
        name: 'ready',
        data: {
          appVersion: env.appVersion,
          platform: env.platform,
          bridgeVersion: BRIDGE_VERSION,
          protocolVersion: PROTOCOL_VERSION
        }
      })
    )
  } catch (e) {
    console.warn('[tool-bridge] 发送 ready 事件失败（忽略）：', e)
  }

  if (!data || !data.theme) {
    request('getEnv', [])
      .then((r) => {
        if (!r || typeof r !== 'object') return
        if (!env.appVersion && r.appVersion) env.appVersion = String(r.appVersion)
        const plat = normalizePlatform(r.platform)
        if (plat) env.platform = plat
        if (r.theme) {
          applyTheme(r.theme)
          dispatch('theme', themeSnapshot())
        }
      })
      .catch(() => {
        /* 宿主未实现 getEnv 不致命 */
      })
  }
}

function handleWindowMessage(event) {
  if (typeof window === 'undefined' || event.source !== window.parent) return
  const data = event.data
  if (!data || typeof data !== 'object' || data.type !== 'tool:init') return
  const messagePort = event.ports && event.ports[0]
  if (!messagePort) {
    console.warn('[tool-bridge] tool:init 未携带 MessagePort，已忽略')
    return
  }
  initBridge(data, messagePort)
}

function installWindowMessageListener() {
  if (windowListenerInstalled || typeof window === 'undefined') return
  windowListenerInstalled = true
  window.addEventListener('message', handleWindowMessage)
  if (window.parent === window) {
    console.info(
      '[tool-bridge] 当前页面不在宿主 iframe 内（独立调试模式）；RPC 会等待宿主初始化。'
    )
  }
}

export {
  BRIDGE_VERSION,
  PROTOCOL_VERSION,
  env,
  isReady,
  normalizePlatform,
  themeSnapshot,
  envSnapshot,
  applyTheme,
  subscribe,
  request,
  emitEvent,
  initBridge,
  installWindowMessageListener
}
