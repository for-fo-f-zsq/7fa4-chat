/**
 * 工具宿主桥接 — 协议常量、错误归一化、参数断言与载荷工具。
 *
 * 本模块无 DOM / Vue / store 依赖，可直接在 Node 环境下单测。
 */

/** iframe load 后宿主发给工具的初始化消息类型 */
export const TOOL_INIT_TYPE = 'tool:init'

/** 宿主当前实现的桥接协议版本 */
export const HOST_BRIDGE_VERSION = 2
export const HOST_PROTOCOL_VERSION = '2.0'

/** 工具桥单文件上限 32MiB：与主进程 save-file-to 限额一致，超限在宿主侧直接拒绝，
 *  避免把几百 MB 的 base64 通过 MessagePort → IPC 搬运两次（P1-1）。 */
export const TOOL_BRIDGE_MAX_FILE_BYTES = 32 * 1024 * 1024

/** Tool Protocol v2 结构化错误码 */
export const TOOL_ERROR_CODES = Object.freeze({
  permission_denied: 'permission_denied',
  not_supported: 'not_supported',
  invalid_params: 'invalid_params',
  quota_exceeded: 'quota_exceeded',
  rate_limited: 'rate_limited',
  aborted: 'aborted',
  no_host: 'no_host',
  internal: 'internal',
})

/** 桥接协议参数 / 状态错误（带 code 与可选 details，保留结构化错误信息） */
export class ToolBridgeError extends Error {
  constructor(message, code = TOOL_ERROR_CODES.internal, details = undefined) {
    super(message)
    this.name = 'ToolBridgeError'
    this.code = typeof code === 'string' && code ? code : TOOL_ERROR_CODES.internal
    if (details !== undefined) this.details = details
  }
}

/** 统一的错误转字符串（v1 RPC 响应 error 字段使用） */
export function formatError(err) {
  if (!err) return '未知错误'
  if (typeof err === 'string') return err
  if (typeof err.message === 'string' && err.message) return err.message
  if (typeof err.error === 'string' && err.error) return err.error
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

/** 规范化错误为 v2 结构化对象 { code, message, details? } */
export function normalizeError(err) {
  if (!err) return { code: TOOL_ERROR_CODES.internal, message: '未知错误' }
  if (typeof err === 'string') return { code: TOOL_ERROR_CODES.internal, message: err }
  let code = TOOL_ERROR_CODES.internal
  if (typeof err.code === 'string' && err.code) {
    code = err.code === 'api_unavailable' ? TOOL_ERROR_CODES.not_supported : err.code
  } else if (err.name === 'AbortError') {
    code = TOOL_ERROR_CODES.aborted
  }
  const message =
    typeof err.message === 'string' && err.message
      ? err.message
      : typeof err.error === 'string' && err.error
        ? err.error
        : formatError(err)
  const out = { code, message }
  if (err.details !== undefined) out.details = err.details
  return out
}

/** 从值中收集可零拷贝 Transfer 的 ArrayBuffer（去重） */
export function extractTransferables(value) {
  if (!value) return []
  const out = new Set()
  const visit = (item, depth) => {
    if (!item || depth > 2) return
    if (typeof ArrayBuffer !== 'undefined' && item instanceof ArrayBuffer) {
      out.add(item)
      return
    }
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(item)) {
      if (item.buffer instanceof ArrayBuffer && item.byteOffset === 0 && item.byteLength === item.buffer.byteLength) {
        out.add(item.buffer)
      }
      return
    }
    if (Array.isArray(item)) {
      for (const el of item) visit(el, depth + 1)
    } else if (typeof item === 'object') {
      for (const key of Object.keys(item)) visit(item[key], depth + 1)
    }
  }
  visit(value, 0)
  return Array.from(out)
}

/** 深拷贝成可结构化克隆的普通对象（Vue reactive Proxy 不能直接 postMessage） */
export function clonePlain(value) {
  if (value == null) return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return value
  }
}

/**
 * 从 RPC 的 params 里取第 index 个参数。兼容三种来自不同 bridge-client 实现的写法：
 *   params = [a, b, c]      → JSON-RPC 风格，按位置取（推荐）
 *   params = { url, ... }   → 单参数对象，按 key 取；没有 key 时 index=0 视为整个对象
 *   params = 'value'        → 单个标量，index=0 视为该值
 */
export function paramAt(params, index, key) {
  if (params == null) return undefined
  if (Array.isArray(params)) return params[index]
  if (typeof params === 'object') {
    if (key && Object.prototype.hasOwnProperty.call(params, key)) return params[key]
    return index === 0 ? params : undefined
  }
  return index === 0 ? params : undefined
}

/** 把 params 规整成单个对象参数 */
export function objectParam(params, label = '参数') {
  if (params == null) return {}
  if (Array.isArray(params)) {
    const first = params[0]
    if (first == null) return {}
    if (typeof first !== 'object' || Array.isArray(first)) {
      throw new ToolBridgeError(`${label}必须是对象`, TOOL_ERROR_CODES.invalid_params)
    }
    return first
  }
  if (typeof params !== 'object') {
    throw new ToolBridgeError(`${label}必须是对象`, TOOL_ERROR_CODES.invalid_params)
  }
  return params
}

export function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new ToolBridgeError(`参数 ${label} 必须是字符串`, TOOL_ERROR_CODES.invalid_params)
  }
  return value
}

export function assertNonEmptyString(value, label) {
  const str = assertString(value, label)
  if (!str.trim()) {
    throw new ToolBridgeError(`参数 ${label} 不能为空`, TOOL_ERROR_CODES.invalid_params)
  }
  return str
}

export function assertOptionalString(value, label, fallback = '') {
  if (value == null) return fallback
  return assertString(value, label)
}

export function normalizeLogLevel(level) {
  const value = typeof level === 'string' ? level.toLowerCase() : 'info'
  return ['debug', 'info', 'warn', 'error', 'log'].includes(value) ? value : 'info'
}

function guessImageMime(name) {
  const ext = String(name || '').toLowerCase().split('.').pop()
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'svg') return 'image/svg+xml'
  return 'image/png'
}

/** 规整「发送图片」载荷：支持 data URL 剥离、base64/data 双字段、按文件名推断 MIME；空载荷返回 null */
export function normalizeSendImagePayload(payload) {
  if (!payload || typeof payload !== 'object') return null
  const rawData = typeof payload.data === 'string' ? payload.data.trim() : ''
  const rawUrl = typeof payload.dataUrl === 'string' ? payload.dataUrl.trim() : ''
  const raw = rawData || rawUrl
  if (!raw) return null
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(raw)
  const base64 = (match ? match[2] : raw).trim()
  if (!base64) return null
  const name = typeof payload.name === 'string' ? payload.name.trim() : ''
  const mime = match
    ? match[1]
    : typeof payload.mime === 'string' && payload.mime
      ? payload.mime
      : guessImageMime(name)
  return { data: base64, base64, mime, name }
}

/** 解析 `major.minor` 版本号；容忍脏数据（非数字段按 0 处理） */
function parseProtocolVersion(raw) {
  const parts = String(raw == null ? '' : raw)
    .trim()
    .split('.')
    .map((part) => parseInt(part, 10))
    .map((num) => (Number.isFinite(num) && num >= 0 ? num : 0))
  return [parts[0] || 0, parts[1] || 0]
}

/**
 * 工具要求的最低协议版本是否被当前宿主满足。
 * `minProtocolVersion` 为空时按宿主版本处理（等价于兼容）。
 */
export function isToolProtocolCompatible(minProtocolVersion, hostVersion = HOST_PROTOCOL_VERSION) {
  const min = String(minProtocolVersion == null ? '' : minProtocolVersion).trim()
  if (!min) return true
  const [minMajor, minMinor] = parseProtocolVersion(min)
  const [hostMajor, hostMinor] = parseProtocolVersion(hostVersion)
  if (minMajor !== hostMajor) return minMajor < hostMajor
  return minMinor <= hostMinor
}

/**
 * 构造 iframe load 后通过 window.postMessage 发送的初始化消息。
 * ToolHost 用 iframe.contentWindow.postMessage(buildInitMessage(env), '*', [port2]) 发送。
 * theme 为可选项（工具侧据此避免首屏闪白），无则不带该字段。
 *
 * 协议协商字段（docs/tools/工具开发协议.md §5.1）：
 *   - bridgeVersion / protocolVersion：宿主当前实现的桥接协议版本；
 *   - toolId / version / permissions / previousVersion / singleInstance：本次会话的工具上下文；
 *   - capabilities：宿主本会话实际注册的 RPC 方法名（工具据此判断可选能力）；
 *   - minProtocolVersion：工具声明的最低协议版本（宿主已在校验不过时拒绝打开）。
 */
export function buildInitMessage(env = {}) {
  const {
    appVersion = '',
    platform = 'desktop',
    theme = null,
    hostSettings = null,
    pendingAction = null,
    toolId = '',
    version = '',
    permissions = null,
    grantedPermissions = null,
    previousVersion = null,
    singleInstance = true,
    capabilities = null,
    bridgeVersion = HOST_BRIDGE_VERSION,
    protocolVersion = HOST_PROTOCOL_VERSION,
    minProtocolVersion = HOST_PROTOCOL_VERSION,
  } = env || {}
  const message = {
    type: TOOL_INIT_TYPE,
    appVersion: typeof appVersion === 'string' ? appVersion : '',
    platform: typeof platform === 'string' && platform ? platform : 'desktop',
    bridgeVersion: Number.isFinite(Number(bridgeVersion)) ? Number(bridgeVersion) : HOST_BRIDGE_VERSION,
    protocolVersion: String(protocolVersion || HOST_PROTOCOL_VERSION),
    minProtocolVersion: String(minProtocolVersion || HOST_PROTOCOL_VERSION),
    singleInstance: singleInstance !== false,
  }
  if (theme && typeof theme === 'object') message.theme = theme
  if (hostSettings && typeof hostSettings === 'object') message.hostSettings = hostSettings
  if (pendingAction && typeof pendingAction === 'object') message.action = pendingAction
  if (typeof toolId === 'string' && toolId) message.toolId = toolId
  if (typeof version === 'string' && version) message.version = version
  if (typeof previousVersion === 'string' && previousVersion) message.previousVersion = previousVersion
  if (Array.isArray(grantedPermissions)) {
    const clean = grantedPermissions.filter((item) => typeof item === 'string' && item)
    message.grantedPermissions = clean
    message.permissions = Array.isArray(permissions)
      ? permissions.filter((item) => typeof item === 'string' && item)
      : clean
  } else if (Array.isArray(permissions)) {
    message.permissions = permissions.filter((item) => typeof item === 'string' && item)
  }
  if (Array.isArray(capabilities)) {
    message.capabilities = capabilities.filter((item) => typeof item === 'string' && item)
  }
  return message
}
