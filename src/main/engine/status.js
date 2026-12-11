'use strict';

// 连接状态机：状态取值与 5.0.0 引擎一致（ok/connecting/reconnecting/offline/rejected）。
//
// 状态取值与渲染层一致：ok / connecting / reconnecting / offline / rejected。
// 桌面端没有 navigator.onLine：网络失败用 reconnecting/offline 表达（failCount>=3 → offline）。
// 每次迁移后广播一次 oj-status，payload 字段名固定（渲染端直接消费）。

const { FAIL_COUNT_THRESHOLD } = require('./constants');

/**
 * @param {object} opts
 * @param {() => number} opts.now 毫秒时钟（注入便于测试）
 * @param {(payload: object) => void} opts.emit 状态变化时回调（输出 oj-status payload）
 * @param {(message: string) => void} [opts.log]
 */
function createStatus({ now, emit, log }) {
  const state = {
    state: 'connecting', // ok | connecting | reconnecting | offline | rejected
    online: false,
    apiReachable: false,
    sessionValid: false,
    latencyMs: 0,
    failCount: 0,
    lastError: '',
    lastSyncAt: 0,
  };

  function toJSON() {
    return {
      state: state.state,
      online: state.online,
      apiReachable: state.apiReachable,
      sessionValid: state.sessionValid,
      latencyMs: state.latencyMs,
      failCount: state.failCount,
      lastError: state.lastError,
      lastSyncAt: state.lastSyncAt,
    };
  }

  function publish() {
    if (typeof emit !== 'function') return toJSON();
    try {
      emit(toJSON());
    } catch (e) {
      if (log) log('状态事件发送失败：' + (e && e.message));
    }
    return toJSON();
  }

  return {
    toJSON,
    get state() {
      return state.state;
    },
    get failCount() {
      return state.failCount;
    },
    get online() {
      return state.online;
    },
    get sessionValid() {
      return state.sessionValid;
    },
    get lastSyncAt() {
      return state.lastSyncAt;
    },
    get failed() {
      return state.failCount >= FAIL_COUNT_THRESHOLD;
    },

    /** 单次请求成功：清空失败计数并回到 ok */
    onSuccess(latencyMs) {
      state.state = 'ok';
      state.online = true;
      state.apiReachable = true;
      state.sessionValid = true;
      state.latencyMs = Math.max(0, Math.round(Number(latencyMs) || 0));
      state.failCount = 0;
      state.lastError = '';
      state.lastSyncAt = now();
      return publish();
    },

    /** 网络层失败：失败计数 +1，3 次后判离线 */
    onNetworkError(message) {
      state.failCount += 1;
      state.online = state.failCount < FAIL_COUNT_THRESHOLD;
      state.apiReachable = false;
      state.sessionValid = false;
      state.latencyMs = 0;
      state.lastError = message || '网络错误';
      state.state = state.online ? 'reconnecting' : 'offline';
      return publish();
    },

    /** 会话失效：API 可达但会话无效；已被拒绝时保持 rejected */
    onSessionInvalid(message) {
      state.apiReachable = true;
      state.sessionValid = false;
      state.latencyMs = 0;
      state.lastError = message || '会话已失效';
      if (state.state !== 'rejected') state.state = 'reconnecting';
      return publish();
    },

    /** 自动重登被拒绝（口令错误）：30 分钟内不再尝试，等待人工登录 */
    onRejected(message) {
      state.apiReachable = true;
      state.sessionValid = false;
      state.lastError = message || '登录被拒绝';
      state.state = 'rejected';
      state.online = false;
      return publish();
    },

    /** 自动重登成功：会话恢复，等待下一轮 probe 回到 ok */
    onReloginOk() {
      state.state = 'connecting';
      state.sessionValid = true;
      state.apiReachable = true;
      state.failCount = 0;
      state.lastError = '';
      state.online = true;
      return publish();
    },

    /** 引擎启动：进入 connecting，保留 lastSyncAt 便于前端显示上次同步时间 */
    onStart() {
      state.state = 'connecting';
      state.failCount = 0;
      state.lastError = '';
      return publish();
    },

    /** 手动重连：重置失败计数并回到 connecting */
    onReconnect() {
      state.state = 'connecting';
      state.failCount = 0;
      state.online = false;
      state.lastError = '';
      return publish();
    },

    /** 只记录业务错误文案（不计入网络失败），仍广播状态（渲染端显示 lastError） */
    recordError(message) {
      state.lastError = message || '请求失败';
      return publish();
    },

    /** 登出：回到初始值 */
    reset() {
      state.state = 'connecting';
      state.online = false;
      state.apiReachable = false;
      state.sessionValid = false;
      state.latencyMs = 0;
      state.failCount = 0;
      state.lastError = '';
      state.lastSyncAt = 0;
      return publish();
    },
  };
}

module.exports = { createStatus };
