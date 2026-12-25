'use strict';

// 首次同步（首爬）子模块：state.delivered 去重/清空、按 kind 全量分页爬取、基线恢复与增量首同步。

const C = require('./constants');
const { isSessionError } = require('./errors');

function createInitialCrawl({
  state,
  client,
  status,
  hub,
  storage,
  sync,
  now,
  emitChats,
  handleSessionInvalid,
  persistBaselines,
  applyInfo,
  emitInfoIfChanged,
  targetIds,
  applyChanges,
}) {
  function resetDelivered() {
    state.delivered.clear();
    state.initialFetchCount = 0;
  }

  /** 首爬一个 kind 的所有页；每页去重后流式发 oj-chats{id:0,page:'new',initial:true} */
  async function crawlInitialKind(fetchKind, eventKind) {
    let endSec = C.endTimeSeconds(now());
    let pages = 0;
    let count = 0;
    while (pages < C.MAX_PAGES) {
      const page = await client.fetchChatPage({ kind: fetchKind, cid: null, endSec, take: C.PAGE_TAKE });
      if (!page.ok) return { ok: false, error: page };
      pages += 1;
      const fresh = sync.takeNewChats(state.delivered, page.chats);
      if (fresh.length) {
        count += fresh.length;
        state.initialFetchCount += fresh.length;
        emitChats({
          kind: eventKind,
          id: 0,
          chats: fresh,
          page: 'new',
          initial: true,
          totalFetched: state.initialFetchCount,
        });
      }
      if (page.chats.length < C.PAGE_TAKE) return { ok: true, count };
      let pageMin = null;
      for (const chat of page.chats) {
        const t = C.chatSendTime(chat);
        if (t && (pageMin == null || t < pageMin)) pageMin = t;
      }
      if (pageMin == null) return { ok: true, count };
      const nextEndSec = pageMin + 1;
      if (nextEndSec >= endSec) return { ok: true, count };
      endSec = nextEndSec;
    }
    return { ok: true, count };
  }

  async function runInitialSync() {
    state.pendingInitial = false;
    state.initialDone = false;
    resetDelivered();
    const startedAt = now();

    const infoResult = await client.fetchInfo();
    if (!infoResult.ok) {
      if (isSessionError(infoResult)) {
        await handleSessionInvalid('init', infoResult);
      } else {
        status.onNetworkError(infoResult.message);
        hub.emit('oj-error', { scope: 'init', code: 'network', message: infoResult.message });
      }
      state.pendingInitial = true;
      hub.emit('oj-initial-done', { ok: false, totalFetched: 0 });
      return;
    }
    applyInfo(infoResult.data);
    status.onSuccess(now() - startedAt);
    state.lastInfoAt = now();
    emitInfoIfChanged(true);

    const uid = state.selfUid || 0;
    const saved = uid ? storage.loadBaselines(uid) : { lastSendTimes: [], sameSecond: [] };
    let hadBaselines = Array.isArray(saved.lastSendTimes) && saved.lastSendTimes.length > 0;
    if (state.forceFull) {
      state.forceFull = false;
      hadBaselines = false;
      if (uid) storage.clearBaselines(uid);
    } else if (hadBaselines && uid && !storage.hasMessagesForUid(uid)) {
      // 本地消息缓存被清空：丢弃基线强制全量重爬（否则新设备只补增量，首屏为空）
      hadBaselines = false;
      storage.clearBaselines(uid);
    }
    state.lastSendTimes.clear();
    state.sameSecond.clear();
    state.backfill.clear();
    if (hadBaselines) {
      // kv 里存的是 [[key,sec]] 键值对（key 形如 'u:12' / 'g:3'），直接回填 Map
      for (const [key, sec] of saved.lastSendTimes) state.lastSendTimes.set(String(key), Number(sec) || 0);
      for (const [key, sec] of saved.sameSecond || []) state.sameSecond.set(String(key), Number(sec) || 0);
    }

    const { userIds, groupIds } = targetIds();
    const times = await client.fetchTargetTimes(userIds, groupIds);
    if (!times.ok) {
      if (isSessionError(times)) {
        await handleSessionInvalid('init', times);
      } else {
        status.onNetworkError(times.message);
        hub.emit('oj-error', { scope: 'init', code: 'network', message: times.message });
      }
      state.pendingInitial = true;
      hub.emit('oj-initial-done', { ok: false, totalFetched: 0 });
      return;
    }
    status.onSuccess(now() - startedAt);
    state.lastTimesAt = now();

    const changes = sync.collectChanges({
      lastSendTimes: state.lastSendTimes,
      sameSecond: state.sameSecond,
      users: times.users,
      groups: times.groups,
      seed: !hadBaselines,
    });

    if (hadBaselines) {
      // 已有基线：只补离线期间的增量（fresh 只登记基线）
      await applyChanges(changes);
      persistBaselines();
      state.pendingInitial = false;
      state.initialDone = true;
      state.delivered.clear();
      hub.emit('oj-initial-done', { ok: true, totalFetched: state.initialFetchCount });
      return;
    }

    // 全新设备：按 user → send_user → group 顺序流式全量首爬
    let ok = true;
    const sequence = [
      ['user', 'user'],
      ['send_user', 'user'],
      ['group', 'group'],
    ];
    for (const [fetchKind, eventKind] of sequence) {
      const result = await crawlInitialKind(fetchKind, eventKind);
      if (!result.ok) {
        ok = false;
        if (isSessionError(result.error)) await handleSessionInvalid('init', result.error);
        else {
          status.onNetworkError(result.error.message);
          hub.emit('oj-error', { scope: 'init', code: 'network', message: result.error.message });
        }
        break;
      }
    }

    if (ok) {
      persistBaselines();
    } else {
      // 首爬失败：清空内存基线（下次启动仍走全量，避免误判「已有缓存」）
      state.lastSendTimes.clear();
      state.sameSecond.clear();
      if (uid) storage.clearBaselines(uid);
    }
    state.pendingInitial = false;
    state.initialDone = true;
    state.delivered.clear();
    status.onSuccess(now() - startedAt);
    hub.emit('oj-initial-done', { ok, totalFetched: state.initialFetchCount });
  }

  return {
    resetDelivered,
    crawlInitialKind,
    runInitialSync,
  };
}

module.exports = { createInitialCrawl };
