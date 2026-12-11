'use strict';

// RPC 方法分派：渲染端 bridge.js 通过 invoke('engine-rpc', {method, args}) 调用，
// 方法名/参数/返回语义按 .tmp/engine-p1-design.md §1.2。
//
// 约定：
// - 成功 → 直接返回业务结果（多为 OJ data 对象，含 {success:true}）；
// - 业务失败 → 返回 {success:false, reason, message}（渲染端按 r.success===false 分支处理）；
// - 结构性错误（未知方法、参数非法、未实现）→ 抛带 code 的 EngineError，
//   由 preload/bridge 转成 reject 的 {code,message}（bridge.js:160-190 已如此消费）。

const { EngineError, CODES } = require('./errors');

/**
 * @param {Record<string, (args:any)=>any>} methods
 * @param {{logger?: object}} [opts]
 */
function createRpc(methods, opts = {}) {
  const logger = opts.logger || console;
  const table = methods && typeof methods === 'object' ? methods : {};

  async function rpc(method, args) {
    if (typeof method !== 'string' || !method) {
      throw new EngineError('缺少 RPC 方法名', CODES.INVALID_ARGS);
    }
    const handler = table[method];
    if (typeof handler !== 'function') {
      throw new EngineError(`不支持的引擎方法：${method}`, CODES.UNSUPPORTED);
    }
    try {
      return await handler(args);
    } catch (e) {
      if (e instanceof EngineError) throw e;
      if (logger && logger.error) logger.error(`[engine] RPC ${method} 失败：`, e);
      throw new EngineError((e && e.message) || '引擎内部错误', CODES.INTERNAL);
    }
  }

  rpc.methods = Object.keys(table);
  rpc.has = (method) => typeof table[method] === 'function';
  return rpc;
}

module.exports = { createRpc };
