'use strict';

// 引擎事件出口：唯一的对外广播点。
// 契约（.tmp/electron-p1-contract.md §3）：engine.on('event', ({ name, data }) => …)
// 事件名白名单固定为 9 个，payload 形状必须与 5.0.0 引擎一致（渲染端 apply.js 直接消费）。

const { EVENT_NAMES } = require('./constants');

function createEventHub({ logger } = {}) {
  const subscribers = new Set();
  const log = logger || console;
  let seq = 0;

  function emit(name, data) {
    if (!EVENT_NAMES.includes(name)) {
      // 不允许发未登记事件：避免渲染端收到它不认识的通道
      if (log && log.warn) log.warn(`[engine] 忽略未登记事件：${name}`);
      return;
    }
    const payload = { name, data };
    for (const handler of subscribers) {
      try {
        handler(payload);
      } catch (e) {
        if (log && log.error) log.error(`[engine] 事件处理失败 ${name}：`, e);
      }
    }
  }

  function on(type, cb) {
    if (type !== 'event' || typeof cb !== 'function') return () => {};
    subscribers.add(cb);
    return () => subscribers.delete(cb);
  }

  return {
    /** 全局单调递增的 oj-chats seq（渲染端 createSeqGuard 用它丢弃乱序/重复事件） */
    nextSeq() {
      seq += 1;
      return seq;
    },
    /** 重启后从持久化的 seq 续增，避免渲染端按 seq 去重时误丢事件 */
    seed(value) {
      const n = Number(value);
      if (Number.isFinite(n) && n > seq) seq = Math.floor(n);
      return seq;
    },
    get seq() {
      return seq;
    },
    emit,
    on,
    clear() {
      subscribers.clear();
    },
    get size() {
      return subscribers.size;
    },
  };
}

module.exports = { createEventHub };
