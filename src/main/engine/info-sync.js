'use strict';

// 周期同步与增量拉取子模块：token、/chat/info、/notices、target-times、单会话增量拉取与追平。

const C = require('./constants');
const { isSessionError } = require('./errors');

function createInfoSync({
  state,
  client,
  status,
  hub,
  sync,
  now,
  emitChats,
  handleSessionInvalid,
}) {
  // ===== token =====

  function applyTokenFrom(data, shouldEmit) {
    const token = client.tokenFromResponse(data);
    if (!token) return null;
    const timeLimit = Number(token.timeLimit) > 0 ? Number(token.timeLimit) : (state.timeLimit || C.DEFAULT_TIME_LIMIT);
    state.token = { remain: Number(token.remain) || 0, total: Number(token.total) || 0, timeLimit };
    state.timeLimit = timeLimit;
    state.lastTokenAt = now();
    if (shouldEmit) {
      hub.emit('oj-token', { remain: state.token.remain, total: state.token.total, timeLimit });
    }
    return state.token;
  }

  async function refreshTokenQuiet() {
    const result = await client.refreshToken();
    if (!result.ok) {
      if (isSessionError(result)) {
        await handleSessionInvalid('token', result);
        return result;
      }
      status.recordError(result.message);
      return result;
    }
    const token = result.token;
    applyTokenFrom(
      {
        remain_token_count: token.remain,
        used_token_count: Math.max(0, token.total - token.remain),
        time_limit: token.timeLimit,
      },
      true,
    );
    status.onSuccess(0);
    return result;
  }

  // ===== /chat/info =====

  function infoFingerprint() {
    try {
      const d = state.infoRaw || {};
      return JSON.stringify({
        selfUid: state.selfUid,
        friends: (Array.isArray(d.friends) ? d.friends : []).map((f) => Number(f && (f.id != null ? f.id : f.uid)) || 0),
        groups: (Array.isArray(d.groups) ? d.groups : []).map((g) => Number(g && (g.id != null ? g.id : g.gid)) || 0),
      });
    } catch {
      return '';
    }
  }

  function emitInfoIfChanged(force = false) {
    const fp = infoFingerprint();
    if (!force && fp === state.infoFingerprint) return;
    state.infoFingerprint = fp;
    hub.emit('oj-info', state.infoRaw || {});
  }

  function applyInfo(data) {
    if (!data || typeof data !== 'object') return;
    state.infoRaw = data;
    const self = data.user || data.self || null;
    if (self) {
      state.self = self;
      const uid = Number(self.id != null ? self.id : self.uid);
      if (uid > 0) state.selfUid = uid;
    }
    const targets = sync.extractTargetIds(data);
    state.targetUserIds = targets.userIds;
    state.targetGroupIds = targets.groupIds;
    const limit = data.limit && typeof data.limit === 'object' ? data.limit : {};
    const timeLimit = Number(limit.time_limit || limit.timeLimit || data.time_limit || 0);
    if (timeLimit > 0) state.timeLimit = timeLimit;
    const lengthLimit = Number(limit.length_limit || limit.lengthLimit || data.length_limit || 0);
    if (lengthLimit > 0) state.lengthLimit = lengthLimit;
    if (data.remain_token_count != null) applyTokenFrom(data, false);
  }

  async function refreshInfoQuiet({ countFailure = true } = {}) {
    const startedAt = now();
    const result = await client.fetchInfo();
    if (!result.ok) {
      if (isSessionError(result)) {
        await handleSessionInvalid('info', result);
        return result;
      }
      if (countFailure) status.onNetworkError(result.message);
      else status.recordError(result.message);
      return result;
    }
    applyInfo(result.data);
    status.onSuccess(now() - startedAt);
    state.lastInfoAt = now();
    // 每次 info 周期都推给渲染层：渲染层随 oj-info 拉一次 /chat/users（每 5 轮），
    // 与网页引擎“oj-info 后 update() → fetchServerUserList()”保持同一节拍。
    emitInfoIfChanged(true);
    return result;
  }

  // ===== /notices =====

  function noticesFingerprint(list) {
    try {
      return JSON.stringify((Array.isArray(list) ? list : []).map((notice) => {
        if (!notice || typeof notice !== 'object') return String(notice);
        const id = notice.id != null ? notice.id : notice.notice_id;
        const read = notice.read != null ? notice.read : notice.is_read;
        const readAt = notice.read_at != null ? notice.read_at : notice.readAt;
        const checked = notice.checked != null ? notice.checked : '';
        const noticed = notice.noticed != null ? notice.noticed : '';
        const text = notice.notice_text != null ? notice.notice_text : (notice.noticeText != null ? notice.noticeText : '');
        const date = notice.date != null ? notice.date : '';
        return `${id}:${read == null ? '' : read}:${readAt == null ? '' : readAt}:${checked}:${noticed}:${date}:${text}`;
      }));
    } catch {
      return '';
    }
  }

  function applyNotices(list, { forceEmit = false } = {}) {
    const normalized = Array.isArray(list) ? list : [];
    const fingerprint = noticesFingerprint(normalized);
    const changed = fingerprint !== state.noticesFingerprint;
    state.notices = normalized;
    state.noticesFingerprint = fingerprint;
    if (changed) state.noticesUpdatedAt = now();
    if (changed || forceEmit) {
      hub.emit('oj-notices', { notices: normalized, updatedAt: state.noticesUpdatedAt });
    }
    return changed;
  }

  async function refreshNoticesQuiet({ silent = true, forceEmit = false } = {}) {
    const result = await client.fetchNotices();
    if (!result.ok) {
      if (isSessionError(result)) {
        await handleSessionInvalid('notices', result);
        return result;
      }
      if (!silent) status.recordError(result.message);
      return result;
    }
    applyNotices(result.notices, { forceEmit });
    state.lastNoticesAt = now();
    status.onSuccess(0);
    return result;
  }

  // ===== target-times / 增量拉取 =====

  /** 当前所有 target（好友 + 群） */
  function targetIds() {
    return { userIds: state.targetUserIds, groupIds: state.targetGroupIds };
  }

  /**
   * 单会话拉取：
   * - 没有基线（since 为空）→ 拉一页 fresh 数据（FRESH_TAKE 条，不翻页）；
   * - 有基线 → 从当前时间往前增量翻页（起始 5 条，最多 4 页，单页上限 16 条）。
   * user 类型同时合并 user + send_user 两路（自己发出的消息）。
   */
  async function pullConversation(kind, cid, since) {
    const fetchKinds = kind === 'group' ? ['group'] : ['user', 'send_user'];
    const endMs = now();
    const collected = [];
    let done = true;
    for (const fetchKind of fetchKinds) {
      let result;
      if (!(Number(since) > 0)) {
        result = await client.collectMessages({
          kind: fetchKind,
          cid,
          endMs,
          take: C.FRESH_TAKE,
          allowPage: false,
        });
      } else {
        result = await client.collectMessages({
          kind: fetchKind,
          cid,
          endMs,
          take: C.INCR_TAKE_START,
          allowPage: true,
          maxPages: C.INCR_MAX_PAGES,
          nextTake: C.INCR_TAKE_MAX,
        });
      }
      if (!result.ok) return { error: result };
      collected.push(result.chats);
      if (result.hasMore) done = false;
    }
    const chats = sync.mergeChats(collected);
    return { chats, done, maxSeen: sync.maxSendTime(chats) };
  }

  /** 应用单个变更；返回 'ok' | 'session' | 'network' */
  async function applyChange(change) {
    const since = Number(state.lastSendTimes.get(change.key)) || 0;
    const pulled = await pullConversation(change.kind, change.id, since);
    if (pulled.error) {
      if (isSessionError(pulled.error)) {
        await handleSessionInvalid('chats', pulled.error);
        return 'session';
      }
      status.recordError(pulled.error.message);
      return 'network';
    }
    // 过滤：只保留基线之后的消息；同秒变更则保留 >= 基线秒的全部消息
    const chats = sync.mergeChats([pulled.chats]).filter((chat) => {
      const t = C.chatSendTime(chat);
      return t > since || (change.sec === since && t >= since);
    });
    if (chats.length) {
      emitChats({
        kind: C.eventKindOf(change.kind),
        id: change.id,
        chats,
        page: 'new',
        initial: false,
      });
    }
    const caughtUp = pulled.done || (pulled.maxSeen > 0 && pulled.maxSeen >= change.sec);
    if (pulled.done || caughtUp) {
      state.lastSendTimes.set(change.key, change.sec);
      state.backfill.delete(change.key);
    } else {
      state.backfill.add(change.key);
    }
    return 'ok';
  }

  /** 依次应用变更列表；单轮真正拉取的会话数受 MAX_PULLS_PER_TICK 限制 */
  async function applyChanges(changes) {
    let pulled = 0;
    for (const change of changes) {
      if (!state.running || state.disposed) return 'aborted';
      if (change.fresh) {
        // 没有基线的新会话：只登记基线，不主动拉历史（避免 tick 被拖慢）
        state.lastSendTimes.set(change.key, change.sec);
        continue;
      }
      if (pulled >= C.MAX_PULLS_PER_TICK) {
        state.forceTick = true;
        break;
      }
      pulled += 1;
      const result = await applyChange(change);
      if (result === 'session') return 'session';
    }
    return 'ok';
  }

  /** 追平上一轮没拉完的会话（每轮最多 BACKFILL_BUDGET 个） */
  async function backfillStep() {
    if (!state.backfill.size) return;
    let budget = C.BACKFILL_BUDGET;
    for (const key of [...state.backfill]) {
      if (budget <= 0) break;
      if (!state.running || state.disposed) return;
      const parsed = C.parseBaselineKey(key);
      if (!parsed) {
        state.backfill.delete(key);
        continue;
      }
      budget -= 1;
      const since = Number(state.lastSendTimes.get(key)) || 0;
      const pulled = await pullConversation(parsed.kind, parsed.id, since);
      if (pulled.error) {
        if (isSessionError(pulled.error)) {
          await handleSessionInvalid('chats', pulled.error);
          return;
        }
        status.recordError(pulled.error.message);
        continue;
      }
      const chats = sync.mergeChats([pulled.chats]).filter((chat) => C.chatSendTime(chat) > since);
      if (chats.length) {
        emitChats({ kind: C.eventKindOf(parsed.kind), id: parsed.id, chats, page: 'new', initial: false });
      }
      if (pulled.done) {
        state.backfill.delete(key);
        const maxSeen = sync.maxSendTime(pulled.chats);
        if (maxSeen > since) state.lastSendTimes.set(key, maxSeen);
      } else {
        const maxSeen = sync.maxSendTime(pulled.chats);
        if (maxSeen > since) state.lastSendTimes.set(key, maxSeen);
      }
    }
  }

  return {
    applyTokenFrom,
    refreshTokenQuiet,
    infoFingerprint,
    emitInfoIfChanged,
    applyInfo,
    refreshInfoQuiet,
    noticesFingerprint,
    applyNotices,
    refreshNoticesQuiet,
    targetIds,
    pullConversation,
    applyChange,
    applyChanges,
    backfillStep,
  };
}

module.exports = { createInfoSync };
