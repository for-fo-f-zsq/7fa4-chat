'use strict';

// 存储适配层：引擎只持久化 baseline / seq（design §3.9、§5 R4），
// 消息永远由渲染端经 4.0.3 的 store-save-all 写入 storage.js —— 引擎不直写消息，避免双写竞态。
//
// 复用 src/main/storage.js 的 UserStore：
//   setKV(key,value) / getKV(key)          —— kv 表（AES 不涉及，值为 String）
//   hasMessagesForUid(uid)                 —— 本任务给 storage.js 新增的最小方法（design §1.5、§2.2）
//   loadLastMessages(uid)                  —— 兜底：旧版 storage 没有 hasMessagesForUid 时判断缓存是否存在
//
// kv 键：
//   engine-baselines:<uid> → {version, lastSendTimes:[[key,sec]], sameSecond:[[key,sec]]}
//   engine-seq             → 上次持久化的 oj-chats seq

const { BASELINES_KV_PREFIX, BASELINES_VERSION, ENGINE_SEQ_KV_KEY } = require('./constants');

function emptyBaselines() {
  return {
    lastSendTimes: [],
    sameSecond: [],
  };
}

/** 兼容数组对 [[key,sec]] 与对象 {key:sec} 两种历史格式 */
function pairsOf(raw) {
  const out = [];
  if (raw instanceof Map) {
    for (const [key, value] of raw.entries()) {
      const sec = Number(value) || 0;
      if (sec > 0) out.push([String(key), sec]);
    }
    return out;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (Array.isArray(item) && item.length >= 2) {
        const key = String(item[0]);
        const sec = Number(item[1]) || 0;
        if (sec > 0) out.push([key, sec]);
      } else if (item && typeof item === 'object' && item.key != null) {
        const sec = Number(item.sec) || 0;
        if (sec > 0) out.push([String(item.key), sec]);
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const key of Object.keys(raw)) {
      const sec = Number(raw[key]) || 0;
      if (sec > 0) out.push([key, sec]);
    }
  }
  return out;
}

/**
 * @param {object} opts
 * @param {any} opts.store UserStore 实例（可为 null：纯 Node 冒烟测试用内存假实现）
 * @param {object} [opts.logger]
 */
function createStorageAdapter({ store, logger } = {}) {
  const log = logger || console;

  function warn(action, err) {
    if (log && log.warn) log.warn(`[engine] 存储 ${action} 失败：`, (err && err.message) || err);
  }

  /** 该 uid 是否已有消息缓存；无 store 时返回 true（不做强制全量，避免假实现下死循环） */
  function hasMessagesForUid(uid) {
    if (!store) return true;
    const id = Number(uid);
    if (!(id > 0)) return false;
    try {
      if (typeof store.hasMessagesForUid === 'function') {
        const r = store.hasMessagesForUid(id);
        return !!(r && r.success && r.data);
      }
      if (typeof store.loadLastMessages === 'function') {
        const r = store.loadLastMessages(id);
        return !!(r && r.success && Array.isArray(r.data) && r.data.length > 0);
      }
    } catch (e) {
      warn('hasMessagesForUid', e);
    }
    return true;
  }

  function loadBaselines(uid) {
    const id = Number(uid);
    if (!store || !(id > 0) || typeof store.getKV !== 'function') return emptyBaselines();
    try {
      const r = store.getKV(BASELINES_KV_PREFIX + id);
      if (!r || !r.success || !r.data) return emptyBaselines();
      const parsed = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
      return {
        lastSendTimes: pairsOf(parsed && parsed.lastSendTimes),
        sameSecond: pairsOf(parsed && parsed.sameSecond),
      };
    } catch (e) {
      warn('loadBaselines', e);
      return emptyBaselines();
    }
  }

  function saveBaselines(uid, { lastSendTimes, sameSecond } = {}) {
    const id = Number(uid);
    if (!store || !(id > 0) || typeof store.setKV !== 'function') return false;
    try {
      const payload = JSON.stringify({
        version: BASELINES_VERSION,
        lastSendTimes: pairsOf(lastSendTimes),
        sameSecond: pairsOf(sameSecond),
      });
      const r = store.setKV(BASELINES_KV_PREFIX + id, payload);
      return !!(r && r.success);
    } catch (e) {
      warn('saveBaselines', e);
      return false;
    }
  }

  function clearBaselines(uid) {
    return saveBaselines(uid, emptyBaselines());
  }

  function loadSeq() {
    if (!store || typeof store.getKV !== 'function') return 0;
    try {
      const r = store.getKV(ENGINE_SEQ_KV_KEY);
      const n = Number(r && r.success ? r.data : 0) || 0;
      return n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  function saveSeq(seq) {
    if (!store || typeof store.setKV !== 'function') return false;
    try {
      const r = store.setKV(ENGINE_SEQ_KV_KEY, String(Math.max(0, Number(seq) || 0)));
      return !!(r && r.success);
    } catch (e) {
      warn('saveSeq', e);
      return false;
    }
  }

  return {
    available: !!store,
    hasMessagesForUid,
    loadBaselines,
    saveBaselines,
    clearBaselines,
    loadSeq,
    saveSeq,
  };
}

module.exports = { createStorageAdapter, emptyBaselines, pairsOf };
