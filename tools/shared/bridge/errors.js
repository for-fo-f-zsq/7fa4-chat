/**
 * tools/shared/bridge/errors.js
 *
 * Tool Protocol v2 规范化错误码、ToolError 与错误归一化工具。
 */

/** 规范化错误码集合 */
const TOOL_ERROR_CODES = Object.freeze([
  'permission_denied',
  'not_supported',
  'invalid_params',
  'quota_exceeded',
  'rate_limited',
  'aborted',
  'no_host',
  'internal'
])

const ERROR_CODE_SET = new Set(TOOL_ERROR_CODES)

/**
 * 规范化错误对象：所有桥接层拒绝均抛出 ToolError 实例。
 */
class ToolError extends Error {
  /**
   * @param {string} code - canonical error code
   * @param {string} message - human-readable message
   * @param {object} [meta]
   * @param {string} [meta.method]
   * @param {any} [meta.details]
   * @param {any} [meta.cause]
   */
  constructor(code, message, meta = {}) {
    const normalizedCode = ERROR_CODE_SET.has(code) ? code : 'internal'
    super(message || `[tool-sdk] RPC error: ${normalizedCode}`)
    this.name = 'ToolError'
    this.code = normalizedCode
    if (meta && meta.method !== undefined) this.method = meta.method
    if (meta && meta.details !== undefined) this.details = meta.details
    if (meta && meta.cause !== undefined) this.cause = meta.cause
  }
}

function normalizeErrorCode(rawCode, message = '') {
  if (typeof rawCode === 'string') {
    const c = rawCode.trim().toLowerCase()
    if (ERROR_CODE_SET.has(c)) return c
    if (c === 'tool_bridge_no_host' || c === 'no-host' || c === 'nohost') return 'no_host'
    if (c === 'eaborted' || c === 'abort' || c === 'cancelled' || c === 'canceled') return 'aborted'
    if (c.includes('permission') || c === 'eacces' || c === 'eperm' || c === 'forbidden') return 'permission_denied'
    if (c.includes('not_supported') || c.includes('unsupported') || c === 'enotsup') return 'not_supported'
    if (c.includes('invalid') || c === 'einval') return 'invalid_params'
    if (c.includes('quota') || c === 'enospc') return 'quota_exceeded'
    if (c.includes('rate') || c === 'too_many_requests') return 'rate_limited'
  }
  const msg = String(message || '').toLowerCase()
  if (msg.includes('未收到宿主') || msg.includes('no host') || msg.includes('no_host')) return 'no_host'
  if (msg.includes('permission') || msg.includes('权限') || msg.includes('未授权')) return 'permission_denied'
  if (msg.includes('quota') || msg.includes('配额') || msg.includes('空间不足')) return 'quota_exceeded'
  if (msg.includes('rate limit') || msg.includes('rate_limited') || msg.includes('过于频繁')) return 'rate_limited'
  if (msg.includes('not supported') || msg.includes('unsupported') || msg.includes('未实现') || msg.includes('不支持') || msg.includes('unknown method')) return 'not_supported'
  if (msg.includes('invalid param') || msg.includes('参数无效') || msg.includes('参数错误')) return 'invalid_params'
  if (msg.includes('aborted') || msg.includes('已取消')) return 'aborted'
  return 'internal'
}

function toError(raw, method) {
  if (raw instanceof ToolError) return raw
  if (raw && typeof raw === 'object') {
    const message =
      typeof raw.message === 'string' && raw.message
        ? raw.message
        : `[tool-bridge] RPC failed: ${method || 'unknown'}`
    const code = normalizeErrorCode(raw.code, message)
    return new ToolError(code, message, { method, details: raw.details })
  }
  const message =
    typeof raw === 'string' && raw
      ? raw
      : `[tool-bridge] RPC failed: ${method || 'unknown'}`
  const code = normalizeErrorCode('', message)
  return new ToolError(code, message, { method })
}

function isNoHostError(err) {
  return Boolean(err && err.code === 'no_host')
}

function isNotSupportedError(err) {
  return Boolean(err && err.code === 'not_supported')
}

/** 仅在独立调试无宿主环境下回退到 localStorage；permission/quota 等错误必须抛出 */
function withNoHostLocalFallback(promise, fallbackFn) {
  return promise.catch((err) => {
    if (isNoHostError(err)) return fallbackFn()
    throw err
  })
}

/** 仅在宿主不支持新方法（not_supported）时回退到旧 RPC 方法名 */
function withLegacyFallback(promise, fallbackFn) {
  return promise.catch((err) => {
    if (isNotSupportedError(err)) return fallbackFn()
    throw err
  })
}

export {
  TOOL_ERROR_CODES,
  ToolError,
  normalizeErrorCode,
  toError,
  isNoHostError,
  isNotSupportedError,
  withNoHostLocalFallback,
  withLegacyFallback
}
