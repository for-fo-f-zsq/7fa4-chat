'use strict';

// ============================================================================
// 隔离 KV 存储 (tools-data/<id>.json, 5MB 配额, LRU 缓存 + 防抖原子落盘)
// ============================================================================

const fsp = require('fs/promises');
const { writeFileAtomicSync } = require('../lib/fs-atomic');

const TOOL_STORAGE_QUOTA_BYTES = 5 * 1024 * 1024;
const STORAGE_FLUSH_DEBOUNCE_MS = 250;
const KV_CACHE_MAX_ENTRIES = 8;
const KV_CACHE_MAX_BYTES = 8 * 1024 * 1024;

function createKvStore(ctx) {
  const {
    app,
    toolDataFile,
    withToolLock,
    writeFileAtomic,
    rmWithRetry,
    toolLog,
    TOOL_ID_RE,
    ERROR_CODES,
    makeToolError
  } = ctx;

  const kvCache = new Map(); // toolId -> { data: object, dirty: boolean, timer: Timeout|null, bytes: number, flushing: boolean }

  function touchKvCache(toolId, entry) {
    kvCache.delete(toolId);
    kvCache.set(toolId, entry);
  }

  function totalKvCacheBytes() {
    let total = 0;
    for (const entry of kvCache.values()) total += entry.bytes || 0;
    return total;
  }

  function flushOneToolStorageSync(toolId, entry) {
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!entry.dirty) return;
    const json = JSON.stringify(entry.data);
    writeFileAtomicSync(toolDataFile(toolId), json);
    entry.bytes = Buffer.byteLength(json, 'utf8');
    entry.dirty = false;
  }

  function evictKvCacheIfNeeded(keepId) {
    while (kvCache.size > KV_CACHE_MAX_ENTRIES || totalKvCacheBytes() > KV_CACHE_MAX_BYTES) {
      let victimId = null;
      let victimEntry = null;
      for (const [id, entry] of kvCache) {
        if (id === keepId || entry.flushing) continue;
        victimId = id;
        victimEntry = entry;
        break;
      }
      if (!victimId) break;
      if (victimEntry.dirty) {
        try {
          flushOneToolStorageSync(victimId, victimEntry);
        } catch (e) {
          toolLog(victimId, 'warn', `KV 缓存驱逐落盘失败: ${e && e.message}`);
          break;
        }
      } else if (victimEntry.timer) {
        clearTimeout(victimEntry.timer);
        victimEntry.timer = null;
      }
      kvCache.delete(victimId);
    }
  }

  function clearToolKvCache(toolId) {
    const entry = kvCache.get(toolId);
    if (entry && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    kvCache.delete(toolId);
  }

  async function readToolKv(id) {
    const cached = kvCache.get(id);
    if (cached && cached.data) {
      touchKvCache(id, cached);
      return cached.data;
    }
    let data = {};
    let bytes = 2;
    try {
      const raw = await fsp.readFile(toolDataFile(id), 'utf8');
      bytes = Buffer.byteLength(raw, 'utf8');
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) data = obj;
    } catch {
      data = {};
      bytes = 2;
    }
    kvCache.set(id, { data, dirty: false, timer: null, bytes, flushing: false });
    evictKvCacheIfNeeded(id);
    return data;
  }

  async function flushOneToolStorage(toolId) {
    const entry = kvCache.get(toolId);
    if (!entry) return { success: true, flushed: false };
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!entry.dirty) return { success: true, flushed: false };
    const json = JSON.stringify(entry.data);
    entry.bytes = Buffer.byteLength(json, 'utf8');
    entry.dirty = false;
    entry.flushing = true;
    try {
      await writeFileAtomic(toolDataFile(toolId), json);
    } catch (err) {
      entry.dirty = true;
      throw err;
    } finally {
      entry.flushing = false;
    }
    return { success: true, flushed: true };
  }

  function scheduleToolKvFlush(toolId) {
    const entry = kvCache.get(toolId);
    if (!entry || entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      withToolLock(`kv:${toolId}`, () => flushOneToolStorage(toolId)).catch(() => {});
    }, STORAGE_FLUSH_DEBOUNCE_MS);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  async function flushToolStorage(toolId) {
    if (toolId) {
      const id = String(toolId);
      if (!TOOL_ID_RE.test(id)) return makeToolError(ERROR_CODES.invalid_params, '工具 ID 无效');
      return withToolLock(`kv:${id}`, () => flushOneToolStorage(id));
    }
    const ids = [...kvCache.keys()];
    for (const id of ids) {
      await withToolLock(`kv:${id}`, () => flushOneToolStorage(id)).catch(() => {});
    }
    return { success: true, flushedCount: ids.length };
  }

  async function storageGet(id, key) {
    const toolId = String(id || '');
    const k = String(key || '');
    if (!TOOL_ID_RE.test(toolId) || !k) return makeToolError(ERROR_CODES.invalid_params, '参数无效');
    return withToolLock(`kv:${toolId}`, async () => {
      const map = await readToolKv(toolId);
      return { success: true, value: Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null };
    });
  }

  async function storageSet(id, key, value) {
    const toolId = String(id || '');
    const k = String(key || '');
    if (!TOOL_ID_RE.test(toolId) || !k) return makeToolError(ERROR_CODES.invalid_params, '参数无效');
    return withToolLock(`kv:${toolId}`, async () => {
      const map = await readToolKv(toolId);
      const hadPrev = Object.prototype.hasOwnProperty.call(map, k);
      const prevVal = map[k];
      map[k] = value === undefined ? null : value;
      const json = JSON.stringify(map);
      const bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > TOOL_STORAGE_QUOTA_BYTES) {
        if (hadPrev) map[k] = prevVal;
        else delete map[k];
        return makeToolError(ERROR_CODES.quota_exceeded, '超出单工具 5MB 存储配额');
      }
      const entry = kvCache.get(toolId);
      if (entry) {
        entry.dirty = true;
        entry.bytes = bytes;
        touchKvCache(toolId, entry);
        evictKvCacheIfNeeded(toolId);
      }
      scheduleToolKvFlush(toolId);
      return { success: true };
    });
  }

  async function storageRemove(id, key) {
    const toolId = String(id || '');
    const k = String(key || '');
    if (!TOOL_ID_RE.test(toolId) || !k) return makeToolError(ERROR_CODES.invalid_params, '参数无效');
    return withToolLock(`kv:${toolId}`, async () => {
      const map = await readToolKv(toolId);
      const deleted = Object.prototype.hasOwnProperty.call(map, k);
      if (deleted) {
        delete map[k];
        const entry = kvCache.get(toolId);
        if (entry) {
          entry.dirty = true;
          entry.bytes = Buffer.byteLength(JSON.stringify(map), 'utf8');
          touchKvCache(toolId, entry);
          evictKvCacheIfNeeded(toolId);
        }
        scheduleToolKvFlush(toolId);
      }
      return { success: true, deleted };
    });
  }

  async function storageClear(id) {
    const toolId = String(id || '');
    if (!TOOL_ID_RE.test(toolId)) return makeToolError(ERROR_CODES.invalid_params, '工具 ID 无效');
    return withToolLock(`kv:${toolId}`, async () => {
      clearToolKvCache(toolId);
      await rmWithRetry(toolDataFile(toolId), { force: true }).catch(() => {});
      return { success: true };
    });
  }

  if (app && typeof app.on === 'function') {
    app.on('before-quit', () => {
      flushToolStorage().catch(() => {});
    });
  }

  return {
    clearToolKvCache,
    flushOneToolStorageSync,
    flushToolStorage,
    storageGet,
    storageSet,
    storageRemove,
    storageClear
  };
}

module.exports = {
  TOOL_STORAGE_QUOTA_BYTES,
  STORAGE_FLUSH_DEBOUNCE_MS,
  KV_CACHE_MAX_ENTRIES,
  KV_CACHE_MAX_BYTES,
  createKvStore
};
