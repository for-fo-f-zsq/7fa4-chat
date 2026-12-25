// Connection status, failure handling, and info/token state updates for web-engine.

import { LIMITS } from '../core/protocol.js'
import { infoFingerprint } from '../core/sync-state.js'

export function failResult(message, code) {
  const r = { success: false, message: message || '请求失败' }
  if (code) r.code = code
  return r
}

export function extractOrigin(rawUrl) {
  const s = String(rawUrl || '').trim().replace(/\/+$/, '')
  if (!s) return ''
  try {
    return new URL(s).origin
  } catch {
    return s
  }
}

export function createStatusTracker({ state, now, emit, emitError }) {
  function connStatusJson() {
    return {
      online: state.online,
      state: state.connState,
      apiReachable: state.apiReachable,
      sessionValid: state.sessionValid,
      failCount: state.failCount,
      latencyMs: state.latencyMs,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
    }
  }

  function emitStatus() {
    emit('oj-status', connStatusJson())
  }

  function noteSuccess(latency) {
    state.failCount = 0
    state.online = true
    state.apiReachable = true
    state.sessionValid = true
    state.latencyMs = Math.max(0, Math.round(latency || 0))
    state.lastSyncAt = now()
    state.lastError = ''
    state.connState = 'ok'
    emitStatus()
  }

  function noteNetworkError(message) {
    state.failCount += 1
    state.online = state.failCount < LIMITS.FAIL_COUNT_THRESHOLD
    state.apiReachable = false
    state.sessionValid = false
    state.latencyMs = 0
    state.lastError = message || '网络错误'
    state.connState = state.online ? 'reconnecting' : 'offline'
    emitStatus()
  }

  function noteSessionInvalid(message, errorScope = null) {
    const wasValid = state.sessionValid
    state.apiReachable = true
    state.sessionValid = false
    state.latencyMs = 0
    state.lastError = message || '登录已失效'
    if (state.connState !== 'rejected') state.connState = 'reconnecting'
    emitStatus()
    if (wasValid) {
      if (errorScope) emitError(errorScope, 'session_invalid', state.lastError)
      emit('oj-relogin', { state: 'rejected', lastError: state.lastError })
    }
  }

  function handleFailure(result, errorScope = null) {
    if (!result) return failResult('请求失败')
    if (result.code === 'session_invalid') {
      noteSessionInvalid(result.message, errorScope)
      return failResult(result.message, 'session_invalid')
    }
    if (result.code === 'invalid_args') {
      return failResult(result.message, 'invalid_args')
    }
    noteNetworkError(result.message)
    if (errorScope) emitError(errorScope, result.code === 'network' ? 'network' : 'bad_response', result.message)
    return failResult(result.message, result.code === 'network' ? 'network' : 'bad_response')
  }

  function applyInfo(raw) {
    state.infoRaw = raw
    const self = raw && (raw.user || raw.self)
    if (self && typeof self === 'object') {
      state.self = self
      const uid = Number(self.id != null ? self.id : self.uid)
      if (uid > 0) state.selfUid = uid
    }
    const limit = raw && raw.limit && typeof raw.limit === 'object' ? raw.limit : {}
    const timeLimit = Number(limit.time_limit || limit.timeLimit || (raw && raw.time_limit) || 0)
    if (timeLimit > 0) state.timeLimit = timeLimit
    const lengthLimit = Number(limit.length_limit || limit.lengthLimit || (raw && raw.length_limit) || 0)
    if (lengthLimit > 0) state.lengthLimit = lengthLimit
    state.infoFp = infoFingerprint(raw, state.selfUid)
    state.sessionValid = true
    state.apiReachable = true
    state.online = true
    state.lastInfoAt = now()
    emit('oj-info', raw)
  }

  function applyToken(token) {
    const timeLimit = Number(token.timeLimit) > 0 ? Number(token.timeLimit) : (state.timeLimit || LIMITS.DEFAULT_TIME_LIMIT)
    state.token = { remain: Number(token.remain) || 0, total: Number(token.total) || 0, timeLimit }
    state.timeLimit = timeLimit
    state.lastTokenAt = now()
    emit('oj-token', state.token)
  }

  return {
    connStatusJson,
    emitStatus,
    noteSuccess,
    noteNetworkError,
    noteSessionInvalid,
    handleFailure,
    applyInfo,
    applyToken,
  }
}
