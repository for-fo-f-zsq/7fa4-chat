/**
 * 工具宿主桥接（宿主侧）
 *
 * 负责 7FA4 Chat 宿主与 iframe 内工具之间的 RPC / 事件通道（Protocol v2，兼容 v1）：
 *   - v2 RPC：{ v: 2, t:'req', id, method, params } → { v: 2, t:'res', id, ok, result?, error?: { code, message, details? } }
 *   - v2 取消：{ v: 2, t:'cancel', id } → 触发 AbortController 并回包 { v: 2, t:'res', id, ok: false, error: { code: 'aborted', message } }
 *   - v1 RPC：{ t:'req', id, method, params } → { t:'res', id, ok, result?, error?: string }
 *   - 宿主 → 工具事件：{ v: 2, t:'evt', name, data }
 *   - 工具 → 宿主事件：{ v?: 2, t:'evt', name, data }（ready / close / 其它）
 *
 * 本模块作为传输层 + 门面，统一 re-export 各职责子模块：
 *   - bridge-protocol.js：协议常量、错误归一化、参数断言、init 消息构造
 *   - bridge-permissions.js：权限规范化与 RPC 方法权限映射
 *   - bridge-theme.js：主题快照、变化监听与平台探测
 *   - bridge-handlers.js：createAppHostHandlers 默认 RPC 方法表
 *
 * DOM / iframe / MessagePort 生命周期由 ToolHost.vue / tool-window-main.js 负责。
 */
import {
  extractTransferables,
  formatError,
  normalizeError,
  normalizeLogLevel,
  paramAt,
  TOOL_ERROR_CODES,
  ToolBridgeError,
} from './bridge-protocol.js'
import { hasToolPermission, RPC_METHOD_PERMISSIONS } from './bridge-permissions.js'
import { normalizeTheme } from './bridge-theme.js'

export {
  assertNonEmptyString,
  assertOptionalString,
  assertString,
  buildInitMessage,
  clonePlain,
  formatError,
  HOST_BRIDGE_VERSION,
  HOST_PROTOCOL_VERSION,
  isToolProtocolCompatible,
  normalizeError,
  normalizeSendImagePayload,
  objectParam,
  paramAt,
  TOOL_BRIDGE_MAX_FILE_BYTES,
  TOOL_ERROR_CODES,
  TOOL_INIT_TYPE,
  ToolBridgeError,
} from './bridge-protocol.js'
export {
  canonicalPermission,
  hasToolPermission,
  permissionSatisfied,
  RPC_METHOD_PERMISSIONS,
} from './bridge-permissions.js'
export {
  collectThemeState,
  collectThemeTokens,
  detectPlatform,
  isDarkColor,
  TOOL_THEME_TOKENS,
  watchAppTheme,
} from './bridge-theme.js'
export { createAppHostHandlers } from './bridge-handlers.js'

function normalizeEnv(raw) {
  const env = raw && typeof raw === 'object' ? raw : {}
  const platform =
    env.platform === 'android'
      ? 'android'
      : env.platform === 'web'
        ? 'web'
        : 'desktop'
  const out = {
    appVersion: typeof env.appVersion === 'string' ? env.appVersion : '',
    platform,
    theme: normalizeTheme(env.theme),
  }
  if (Array.isArray(env.grantedPermissions)) {
    out.grantedPermissions = env.grantedPermissions.filter((item) => typeof item === 'string' && item)
  }
  return out
}

/**
 * 创建宿主侧桥接实例。
 *
 * @param {{
 *   port?: MessagePort,                     // 与 iframe 通信的 port1（推荐）
 *   post?: (message: any) => void,          // 自定义发送函数（不传则用 port.postMessage）
 *   handlers?: Record<string, Function>,    // 业务 RPC 方法表，见 createAppHostHandlers
 *   env?: object | (() => object),          // getEnv 返回值，支持函数形式以读取最新值
 *   onLog?: (level: string, message: string) => void,
 *   onReady?: (data: any) => void,          // 工具发来 {t:'evt',name:'ready'}
 *   onClose?: (data: any) => void,          // 工具发来 {t:'evt',name:'close'}
 *   onEvent?: (name: string, data: any) => void,
 *   onError?: (err: any) => void,
 * }} options
 */
export function createToolBridgeHost(options = {}) {
  const {
    port = null,
    post = null,
    handlers = {},
    env = {},
    grantedPermissions = null,
    permissionMap = RPC_METHOD_PERMISSIONS,
    onLog = null,
    onReady = null,
    onClose = null,
    onEvent = null,
    onError = null,
  } = options

  let boundPort = null
  let disposed = false
  /** 进行中的 RPC 请求：id → { controller, isV2, finish } */
  const inflight = new Map()

  function resolveGrantedPermissions() {
    if (typeof grantedPermissions === 'function') {
      const list = grantedPermissions()
      return Array.isArray(list) ? list : []
    }
    if (Array.isArray(grantedPermissions)) return grantedPermissions
    try {
      const currentEnv = typeof env === 'function' ? env() : env
      if (currentEnv && Array.isArray(currentEnv.grantedPermissions)) {
        return currentEnv.grantedPermissions
      }
    } catch {
      /* ignore */
    }
    return null
  }

  function reportError(err) {
    if (typeof onError === 'function') {
      try {
        onError(err)
      } catch {
        /* ignore */
      }
    }
  }

  function send(message, transfer = null) {
    if (disposed) return false
    const list = Array.isArray(transfer) && transfer.length > 0 ? transfer : null
    try {
      if (typeof post === 'function') {
        if (list) post(message, list)
        else post(message)
      } else if (boundPort) {
        if (list) boundPort.postMessage(message, list)
        else boundPort.postMessage(message)
      } else {
        return false
      }
      return true
    } catch (err) {
      reportError(err)
      return false
    }
  }

  /** 向工具推送事件 { v: 2, t:'evt', name, data }（v1 客户端会忽略 v 字段） */
  function emit(name, data, transfer = null) {
    if (typeof name !== 'string' || !name) return false
    const xfer = Array.isArray(transfer) ? transfer : extractTransferables(data)
    return send({ v: 2, t: 'evt', name, data }, xfer)
  }

  function reply(id, ok, payload = {}, isV2 = false) {
    if (isV2) {
      const message = { v: 2, t: 'res', id, ok }
      if (ok) {
        if (Object.prototype.hasOwnProperty.call(payload, 'result')) message.result = payload.result
        const xfer = extractTransferables(payload.result)
        return send(message, xfer)
      }
      message.error = normalizeError(payload.error)
      return send(message)
    }
    // v1 响应信封保持完全兼容：{ t:'res', id, ok, result?, error?: string }
    const message = { t: 'res', id, ok }
    if (ok) {
      if (Object.prototype.hasOwnProperty.call(payload, 'result')) message.result = payload.result
      const xfer = extractTransferables(payload.result)
      return send(message, xfer)
    }
    message.error = formatError(payload.error)
    return send(message)
  }

  const builtinHandlers = {
    getEnv: () => normalizeEnv(typeof env === 'function' ? env() : env),
    log: (params) => {
      const level = normalizeLogLevel(paramAt(params, 0, 'level'))
      const rawMessage = paramAt(params, 1, 'msg')
      const message = typeof rawMessage === 'string' ? rawMessage : rawMessage == null ? '' : String(rawMessage)
      if (typeof onLog === 'function') {
        try {
          onLog(level, message)
        } catch {
          /* ignore */
        }
      } else {
        const logger = console[level] || console.log
        try {
          logger(`[tool${toolLabel()}] ${message}`)
        } catch {
          /* ignore */
        }
      }
      return true
    },
  }

  function toolLabel() {
    try {
      const currentEnv = typeof env === 'function' ? env() : env
      return currentEnv && currentEnv.toolId ? `:${currentEnv.toolId}` : ''
    } catch {
      return ''
    }
  }

  function handleRequest(message) {
    const id = message.id
    const method = message.method
    const isV2 = message.v === 2
    if (typeof method !== 'string' || !method) {
      reply(id, false, { error: new ToolBridgeError('无效的 RPC 方法名', TOOL_ERROR_CODES.invalid_params) }, isV2)
      return
    }
    const handler = Object.prototype.hasOwnProperty.call(handlers, method) ? handlers[method] : builtinHandlers[method]
    if (typeof handler !== 'function') {
      reply(
        id,
        false,
        { error: new ToolBridgeError(`未实现的宿主方法: ${method}`, TOOL_ERROR_CODES.not_supported, { method }) },
        isV2,
      )
      return
    }

    // 严格校验 grantedPermissions（仅当宿主注入授权集时启用；不回退到工具声明的 permissions）
    const requiredPerm =
      permissionMap && Object.prototype.hasOwnProperty.call(permissionMap, method)
        ? permissionMap[method]
        : null
    if (requiredPerm) {
      const granted = resolveGrantedPermissions()
      if (Array.isArray(granted) && !hasToolPermission(granted, requiredPerm)) {
        reply(
          id,
          false,
          {
            error: new ToolBridgeError(
              `缺少权限: ${requiredPerm}`,
              TOOL_ERROR_CODES.permission_denied,
              { permission: requiredPerm, method },
            ),
          },
          isV2,
        )
        return
      }
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let settled = false
    const finish = (ok, payload) => {
      if (settled) return
      settled = true
      if (id !== undefined) inflight.delete(id)
      reply(id, ok, payload, isV2)
    }

    if (id !== undefined) {
      inflight.set(id, { controller, isV2, finish })
    }

    let result
    try {
      result = handler(message.params, {
        method,
        id,
        signal: controller ? controller.signal : undefined,
        protocolVersion: isV2 ? 2 : 1,
      })
    } catch (err) {
      finish(false, { error: err })
      return
    }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(
        (value) => finish(true, { result: value }),
        (err) => finish(false, { error: err }),
      )
    } else {
      finish(true, { result })
    }
  }

  function handleCancel(message) {
    const id = message && message.id
    if (id === undefined || !inflight.has(id)) return
    const entry = inflight.get(id)
    inflight.delete(id)
    try {
      if (entry.controller) entry.controller.abort()
    } catch {
      /* ignore */
    }
    entry.finish(false, {
      error: new ToolBridgeError('请求已取消', TOOL_ERROR_CODES.aborted, { id }),
    })
  }

  function handleToolEvent(message) {
    const name = message.name
    if (typeof name !== 'string' || !name) return
    const data = message.data
    try {
      if (name === 'ready') {
        if (typeof onReady === 'function') onReady(data)
      } else if (name === 'close') {
        if (typeof onClose === 'function') onClose(data)
      } else if (typeof onEvent === 'function') {
        onEvent(name, data)
      }
    } catch (err) {
      reportError(err)
    }
  }

  /** 处理工具发来的消息；参数可以是 MessageEvent 或原始消息对象（便于单测） */
  function handleMessage(eventOrMessage) {
    if (disposed) return
    let data = null
    if (eventOrMessage && typeof eventOrMessage === 'object') {
      if ('t' in eventOrMessage) data = eventOrMessage
      else if ('data' in eventOrMessage) data = eventOrMessage.data
    }
    if (!data || typeof data !== 'object') return
    if (data.t === 'req') handleRequest(data)
    else if (data.t === 'cancel') handleCancel(data)
    else if (data.t === 'evt') handleToolEvent(data)
  }

  function unbindPort() {
    if (!boundPort) return
    try {
      boundPort.removeEventListener('message', handleMessage)
    } catch {
      /* ignore */
    }
    try {
      if (typeof boundPort.close === 'function') boundPort.close()
    } catch {
      /* ignore */
    }
    boundPort = null
  }

  /** 绑定（或换绑）MessagePort；会在构造时自动绑定传入的 port */
  function bindPort(nextPort) {
    if (!nextPort || typeof nextPort.addEventListener !== 'function') {
      throw new ToolBridgeError('无效的 MessagePort')
    }
    unbindPort()
    boundPort = nextPort
    boundPort.addEventListener('message', handleMessage)
    try {
      if (typeof boundPort.start === 'function') boundPort.start()
    } catch {
      /* ignore */
    }
    return api
  }

  /** 断开端口并停止响应，工具关闭 / 宿主卸载时调用 */
  function dispose() {
    disposed = true
    for (const entry of inflight.values()) {
      try {
        if (entry.controller) entry.controller.abort()
      } catch {
        /* ignore */
      }
    }
    inflight.clear()
    unbindPort()
  }

  const api = {
    bindPort,
    dispose,
    emit,
    handleMessage,
    get disposed() {
      return disposed
    },
  }

  if (port) bindPort(port)

  return api
}
