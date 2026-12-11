'use strict';

// 引擎错误：统一带 code 的 Error，bridge 侧转成 {code,message} 拒绝。
// RPC 失败时抛出带 code 的 Error（preload 侧再转成 {code,message} 拒绝），
// 业务失败（如发送被服务端拒绝）返回 {success:false,...} 而不是抛错。

const CODES = {
  NETWORK: 'network',
  SESSION_INVALID: 'session_invalid',
  NOT_LOGGED_IN: 'not_logged_in',
  BAD_RESPONSE: 'bad_response',
  INVALID_ARGS: 'invalid_args',
  UNSUPPORTED: 'unsupported',
  INTERNAL: 'internal',
  NOT_FOUND: 'not_found',
};

class EngineError extends Error {
  constructor(message, code = CODES.BAD_RESPONSE, extra) {
    super(message || '引擎请求失败');
    this.name = 'EngineError';
    this.code = code;
    if (extra && typeof extra === 'object') Object.assign(this, extra);
  }

  toJSON() {
    return { code: this.code, message: this.message };
  }
}

/** 统一把 client 的失败结果 {ok:false,code,message} 转成 EngineError */
function toEngineError(result, fallbackCode = CODES.BAD_RESPONSE) {
  if (result instanceof EngineError) return result;
  const message = (result && (result.message || result.error)) || '引擎请求失败';
  const code = (result && result.code) || fallbackCode;
  return new EngineError(message, code);
}

/** 会话失效类错误（需要走重登/停止轮询） */
function isSessionError(result) {
  if (!result) return false;
  const code = result.code || (result.error && result.error.code);
  return code === CODES.SESSION_INVALID || code === CODES.NOT_LOGGED_IN;
}

function isNetworkError(result) {
  return !!result && (result.code || (result.error && result.error.code)) === CODES.NETWORK;
}

/** 会话失效时 oj-error 的 (code, message) */
function errorCodeAndMessage(err) {
  if (!err) return [CODES.BAD_RESPONSE, '未知错误'];
  const code = err.code || CODES.BAD_RESPONSE;
  if (code === CODES.SESSION_INVALID) return [CODES.SESSION_INVALID, err.message || '登录已失效'];
  if (code === CODES.NOT_LOGGED_IN) return [CODES.NOT_LOGGED_IN, err.message || '未登录'];
  if (code === CODES.NETWORK) return [CODES.NETWORK, err.message || '网络错误'];
  if (code === CODES.INVALID_ARGS) return [CODES.INVALID_ARGS, err.message || '参数错误'];
  return [CODES.BAD_RESPONSE, err.message || '请求失败'];
}

/** 校验并取参数对象 */
function requireArgs(args, method) {
  if (args == null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new EngineError(`${method} 需要参数对象`, CODES.INVALID_ARGS);
  }
  return args;
}

/** 取必填枚举 kind */
function requireKind(args, method) {
  const kind = args.kind != null ? args.kind : args.type;
  if (kind !== 'user' && kind !== 'group' && kind !== 'send_user') {
    throw new EngineError(`${method} 缺少 kind（user/group/send_user）`, CODES.INVALID_ARGS);
  }
  return kind;
}

function optInt(value, fallback = null) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

module.exports = {
  CODES,
  EngineError,
  toEngineError,
  isSessionError,
  isNetworkError,
  errorCodeAndMessage,
  requireArgs,
  requireKind,
  optInt,
};
