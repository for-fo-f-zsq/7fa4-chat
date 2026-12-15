'use strict';

// 主进程聊天引擎（CommonJS）。
//
// 职责：承载 7fa4 OJ 的 HTTP 会话（Chromium session cookie）、1s 轮询 /chat/target-times 做增量同步、
// 首次全量爬取、按需 RPC（发送/翻页/通知/排行榜/图片代理），并把状态与数据变化以 9 个事件推给渲染进程。
//
// 数据持久化边界（重要）：
//   - 引擎只持久化 baseline / seq（storage.js 的 kv 表）；
//   - 消息永远由渲染端经既有的 store 保存通道写入 storage.js，引擎不写消息（单一写者，避免双写竞态）。
//
// 入参：
//   createEngine({ app, session, userDataDir, logger, store, getSettings, fetchImpl, timers, now })
//   - session：Electron session 实例或 session 模块（用 session.defaultSession.fetch 自动携带 OJ 登录 cookie）
//   - store：src/main/storage.js 的 UserStore 实例（可为 null，退化为纯内存，便于纯 Node 单测）
//   - getSettings：() => ({ apiUrl?, pollInterval?, username?, md5pwd?, password?, loginUsername?, loginPassword? })
//   - fetchImpl / timers / now：测试注入点
//
// 对外对象：start / stop / rpc / on / dispose / flush / snapshot / getStatus / _internals

const C = require('./constants');
const { createClient } = require('./client');
const { createStatus } = require('./status');
const { createEventHub } = require('./events');
const { createStorageAdapter } = require('./storage-adapter');
const { resolveProxyTargetBase } = require('../server-profile');
const { createRpc } = require('./rpc');
const sync = require('./sync');
const { parseRanklist } = require('./ranklist');
const { normalizeLoginArgs } = require('./auth');
const {
  EngineError,
  CODES,
  isSessionError,
  errorCodeAndMessage,
  requireArgs,
  requireKind,
  optInt,
} = require('./errors');

const MAX_RANKLIST_PAGE = 200;

function createEngine(options = {}) {
  const logger = options.logger || console;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timers = options.timers && typeof options.timers.setTimeout === 'function'
    ? options.timers
    : { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) };

  const store = options.store || null;
  const getSettings = typeof options.getSettings === 'function' ? options.getSettings : () => ({});
  const sessionModule = options.session || null;
  const ses = sessionModule && (sessionModule.defaultSession || sessionModule) || null;

  function logWarn(...args) {
    if (logger && typeof logger.warn === 'function') logger.warn('[engine]', ...args);
  }
  function logError(...args) {
    if (logger && typeof logger.error === 'function') logger.error('[engine]', ...args);
  }

  // ===== 事件总线 / 状态机 / 存储 =====

  const hub = createEventHub({ logger });
  const status = createStatus({
    now,
    emit: (payload) => hub.emit('oj-status', payload),
    log: (message) => logWarn(message),
  });
  const storage = createStorageAdapter({ store, logger });

  let lastSavedSeq = 0;
  hub.seed(storage.loadSeq());
  lastSavedSeq = hub.seq;

  // ===== 运行时状态（与 5.0.0 引擎的 EngineState 字段一一对应） =====

  const state = {
    running: false,
    disposed: false,
    pollInterval: C.DEFAULT_POLL_MS,
    hidden: false,
    pendingInitial: false,
    forceTick: false,
    round: 0,
    tickRunning: false,
    timer: null,

    lastSendTimes: new Map(), // 'u:<id>' / 'g:<id>' → 秒
    sameSecond: new Map(), // 同秒补拉标记
    backfill: new Set(), // 未追平的会话 key

    targetUserIds: [],
    targetGroupIds: [],
    infoRaw: null,
    infoFingerprint: '',
    lastInfoAt: 0,
    infoNeedsRetry: false,
    lastTokenAt: 0,
    lastNoticesAt: 0,
    lastTimesAt: 0,

    notices: [],
    noticesFingerprint: '',
    noticesUpdatedAt: 0,

    ranklistLoaded: false,
    ranklistSeen: new Set(),

    initialDone: false,
    initialFetchCount: 0,
    delivered: new Set(), // 首爬流式去重（消息 id）

    self: null,
    selfUid: 0,
    token: null,
    timeLimit: C.DEFAULT_TIME_LIMIT,

    creds: null,
    reloginAt: 0,
    reloginRejectedAt: 0,
    reloginNotified: false,

    infoRefreshTimer: null,
    lastError: '',
  };

  // ===== 基础工具 =====

  function safeSettings() {
    try {
      const s = getSettings();
      return s && typeof s === 'object' ? s : {};
    } catch {
      return {};
    }
  }

  /** 后端根地址：官方 OJ 自动补 :8888；自定义后端直接使用完整 origin */
  function resolveBaseUrl() {
    const settings = safeSettings();
    const api = settings.apiUrl || settings.apiBaseUrl || '';
    if (!api) return C.BASE_URL;
    return resolveProxyTargetBase(api);
  }

  const client = options.client || createClient({
    fetchImpl: options.fetchImpl,
    session: sessionModule,
    logger,
    getBaseUrl: resolveBaseUrl,
  });

  function nextDelay() {
    if (state.hidden) return C.HIDDEN_POLL_MS;
    if (status.failCount >= C.FAIL_COUNT_THRESHOLD) return C.FAILED_POLL_MS;
    return C.normalizePoll(state.pollInterval);
  }

  function maybeSaveSeq(force = false) {
    if (!force && hub.seq - lastSavedSeq < C.SEQ_SAVE_EVERY) return;
    if (hub.seq === lastSavedSeq) return;
    storage.saveSeq(hub.seq);
    lastSavedSeq = hub.seq;
  }

  function persistBaselines() {
    if (!state.selfUid) return;
    storage.saveBaselines(state.selfUid, {
      lastSendTimes: [...state.lastSendTimes.entries()],
      sameSecond: [...state.sameSecond.entries()],
    });
  }

  function emitChats(data) {
    hub.emit('oj-chats', { seq: hub.nextSeq(), ...data });
    maybeSaveSeq();
  }

  function failure(result, fallbackReason = 'request_failed') {
    const code = (result && (result.code || (result.error && result.error.code))) || '';
    const reason = code === 'session_invalid'
      ? 'session_invalid'
      : code === 'network'
        ? 'network'
        : code === 'not_logged_in'
          ? 'not_logged_in'
          : fallbackReason;
    const message = (result && (result.message || result.error)) || '请求失败';
    return { success: false, reason, message };
  }

  function loginErrorCode(res) {
    if (!res || typeof res !== 'object') return C.LOGIN_ERR_UNKNOWN;
    const raw = res.error_code != null ? res.error_code : res.errorCode;
    if (raw == null) return C.LOGIN_ERR_UNKNOWN;
    const n = Number(raw);
    return Number.isFinite(n) ? n : C.LOGIN_ERR_UNKNOWN;
  }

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
    let done = true;    for (const fetchKind of fetchKinds) {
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

  // ===== 会话失效 / 自动重登 =====

  function resolveCredentials() {
    if (state.creds && state.creds.username && state.creds.md5pwd) return state.creds;
    const settings = safeSettings();
    const normalized = normalizeLoginArgs({
      username: settings.username || settings.loginUsername,
      md5pwd: settings.md5pwd,
      password: settings.password || settings.loginPassword,
    });
    if (normalized.username && normalized.md5pwd) return normalized;
    return null;
  }

  function emitRelogin(payload) {
    state.reloginNotified = true;
    hub.emit('oj-relogin', payload);
  }

  /** 自动重登：10 分钟冷却，被拒后 30 分钟冷却（避免反复打 /api/login） */
  async function tryRelogin(reasonScope) {
    const at = now();
    if (state.reloginRejectedAt && at - state.reloginRejectedAt < C.RELOGIN_REJECT_COOLDOWN_MS) {
      if (!state.reloginNotified) {
        emitRelogin({
          state: 'rejected',
          retryAt: state.reloginRejectedAt + C.RELOGIN_REJECT_COOLDOWN_MS,
          lastError: state.lastError || '登录被拒绝',
        });
      }
      return false;
    }
    if (state.reloginAt && at - state.reloginAt < C.RELOGIN_COOLDOWN_MS) {
      if (!state.reloginNotified) {
        emitRelogin({
          state: 'cooldown',
          retryAt: state.reloginAt + C.RELOGIN_COOLDOWN_MS,
          lastError: state.lastError || '等待自动重登冷却',
        });
      }
      return false;
    }
    const creds = resolveCredentials();
    if (!creds) {
      status.onRejected('缺少登录凭据，请重新登录');
      emitRelogin({ state: 'rejected', lastError: '缺少登录凭据' });
      return false;
    }
    state.reloginAt = at;
    state.reloginNotified = false;
    const response = await client.login(creds);
    const code = loginErrorCode(response);
    if (code === 1) {
      state.reloginRejectedAt = 0;
      state.reloginAt = 0;
      status.onReloginOk();
      emitRelogin({ state: 'ok' });
      void refreshInfoQuiet().catch(() => {});
      return true;
    }
    const message = (response && (response.message || response.error)) || `登录失败（${code}）`;
    if (code === C.LOGIN_ERR_MESSAGE) {
      state.reloginRejectedAt = now();
      state.reloginNotified = false;
      status.onRejected(message);
      emitRelogin({
        state: 'rejected',
        retryAt: state.reloginRejectedAt + C.RELOGIN_REJECT_COOLDOWN_MS,
        lastError: message,
      });
      return false;
    }
    status.onNetworkError(message);
    emitRelogin({
      state: 'cooldown',
      retryAt: state.reloginAt + C.RELOGIN_COOLDOWN_MS,
      lastError: message,
    });
    state.reloginNotified = true;
    return false;
  }

  async function handleSessionInvalid(scope, result) {
    const [code, message] = errorCodeAndMessage(result);
    const firstTime = status.sessionValid !== false || status.state !== 'reconnecting';
    if (firstTime) {
      status.onSessionInvalid(message);
      hub.emit('oj-error', { scope, code, message });
    }
    const ok = await tryRelogin(scope);
    if (ok) {
      state.pendingInitial = state.pendingInitial || !state.initialDone;
      state.forceTick = true;
      scheduleTick(0);
    }
    return ok;
  }

  // ===== 周期刷新 =====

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

  // ===== 首次同步（首爬） =====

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
    status.onSuccess(now() - startedAt);
    hub.emit('oj-initial-done', { ok, totalFetched: state.initialFetchCount });
  }

  // ===== 单轮 tick =====

  function isDue(last, intervalMs) {
    return C.isDue(last, intervalMs, now());
  }

  async function runTick() {
    if (!state.running || state.disposed) return;
    if (state.pendingInitial) {
      await runInitialSync();
      return;
    }
    state.round += 1;
    state.forceTick = false;

    let timesFailed = null;
    const { userIds, groupIds } = targetIds();
    if (userIds.length || groupIds.length) {
      const startedAt = now();
      const times = await client.fetchTargetTimes(userIds, groupIds);
      if (times.ok) {
        status.onSuccess(now() - startedAt);
        state.lastTimesAt = now();
        const changes = sync.collectChanges({
          lastSendTimes: state.lastSendTimes,
          sameSecond: state.sameSecond,
          users: times.users,
          groups: times.groups,
          seed: false,
        });
        if (changes.length) {
          const result = await applyChanges(changes);
          if (result === 'session') return;
        }
      } else if (isSessionError(times)) {
        await handleSessionInvalid('chats', times);
        return;
      } else {
        timesFailed = times;
        status.onNetworkError(times.message);
      }
    }

    await backfillStep();
    if (state.forceTick) return; // 拉取预算用尽：立刻进入下一轮

    if (
      status.failed
      || !state.infoRaw
      || state.infoNeedsRetry
      || state.round % C.INFO_EVERY_ROUNDS === 0
      || timesFailed
    ) {
      const infoResult = await refreshInfoQuiet({ countFailure: !timesFailed });
      state.infoNeedsRetry = !(infoResult && infoResult.ok);
    }
    if (!status.failed) {
      if (isDue(state.lastTokenAt, C.TOKEN_INTERVAL_MS)) await refreshTokenQuiet();
      if (state.round % C.NOTICES_EVERY_ROUNDS === 0) await refreshNoticesQuiet({ silent: true });
    }
    if (state.round % C.BASELINES_SAVE_EVERY_ROUNDS === 0) persistBaselines();
  }

  function clearTick() {
    if (state.timer != null) {
      timers.clearTimeout(state.timer);
      state.timer = null;
    }
  }

  function scheduleTick(delay) {
    if (!state.running || state.disposed) return;
    clearTick();
    const wait = delay == null ? nextDelay() : Math.max(0, Number(delay) || 0);
    state.timer = timers.setTimeout(() => {
      state.timer = null;
      void runTickLoop();
    }, wait);
  }

  async function runTickLoop() {
    if (!state.running || state.disposed) return;
    if (state.tickRunning) {
      scheduleTick();
      return;
    }
    state.tickRunning = true;
    let force = false;
    try {
      await runTick();
    } catch (e) {
      state.lastError = (e && e.message) || '同步异常';
      logError('tick 异常：', e);
      try {
        status.recordError(state.lastError);
      } catch {
        /* 状态广播失败不影响下一轮 */
      }
    } finally {
      state.tickRunning = false;
      force = state.forceTick;
      state.forceTick = false;
      if (state.running && !state.disposed) scheduleTick(force ? 0 : nextDelay());
    }
  }

  // ===== 生命周期 =====

  function resetRuntimeState() {
    state.lastSendTimes.clear();
    state.sameSecond.clear();
    state.backfill.clear();
    state.targetUserIds = [];
    state.targetGroupIds = [];
    state.infoRaw = null;
    state.infoFingerprint = '';
    state.lastInfoAt = 0;
    state.infoNeedsRetry = false;
    state.lastTokenAt = 0;
    state.lastNoticesAt = 0;
    state.lastTimesAt = 0;
    state.notices = [];
    state.noticesFingerprint = '';
    state.noticesUpdatedAt = 0;
    state.ranklistLoaded = false;
    state.ranklistSeen.clear();
    state.initialDone = false;
    state.initialFetchCount = 0;
    state.delivered.clear();
    state.self = null;
    state.selfUid = 0;
    state.token = null;
    state.timeLimit = C.DEFAULT_TIME_LIMIT;
    state.pendingInitial = false;
    state.forceTick = false;
    state.round = 0;
  }

  async function hasSessionCookie() {
    if (!ses || !ses.cookies || typeof ses.cookies.get !== 'function') return null;
    try {
      const cookies = await ses.cookies.get({ url: resolveBaseUrl() });
      if (!Array.isArray(cookies) || cookies.length === 0) return false;
      const at = now() / 1000;
      return cookies.some((cookie) => !cookie.expires || cookie.expires <= 0 || cookie.expires > at);
    } catch {
      return null;
    }
  }

  async function start(args = {}) {
    const rawPoll = args && typeof args === 'object'
      ? (args.pollInterval != null ? args.pollInterval : args.pollIntervalMs)
      : args;
    const forceFull = !!(args && typeof args === 'object' && args.forceFull);
    const poll = C.normalizePoll(rawPoll != null ? rawPoll : safeSettings().pollInterval);
    if (state.disposed) throw new EngineError('引擎已释放', CODES.INTERNAL);
    if (state.running && !forceFull) {
      state.pollInterval = poll;
      status.onStart();
      if (state.infoRaw) {
        hub.emit('oj-info', state.infoRaw);
      }
      if (state.initialDone) {
        hub.emit('oj-initial-done', { ok: true, totalFetched: state.initialFetchCount });
      }
      return { success: true, snapshot: snapshot() };
    }
    if (forceFull) {
      clearTick();
      if (state.selfUid) storage.clearBaselines(state.selfUid);
      state.lastSendTimes.clear();
      state.sameSecond.clear();
      state.backfill.clear();
      state.forceFull = true;
      state.initialDone = false;
      state.initialFetchCount = 0;
      state.pendingInitial = true;
      state.pollInterval = poll;
      state.running = true;
      status.onStart();
      scheduleTick(0);
      return { success: true, snapshot: snapshot() };
    }
    resetRuntimeState();
    state.pollInterval = poll;
    state.running = true;
    status.onStart();

    const cookieState = await hasSessionCookie();
    if (cookieState === false) {
      const ok = await tryRelogin('start');
      if (!ok) {
        state.running = false;
        return { success: true, reason: 'not_logged_in', snapshot: snapshot() };
      }
    }
    state.pendingInitial = true;
    scheduleTick(0);
    return { success: true, snapshot: snapshot() };
  }

  async function stop() {
    state.running = false;
    clearTick();
    if (state.lastSendTimes.size > 0) persistBaselines();
    maybeSaveSeq(true);
    return { success: true };
  }

  function flush() {
    persistBaselines();
    maybeSaveSeq(true);
    return { success: true };
  }

  function dispose() {
    try {
      void stop();
    } catch {
      /* 忽略 */
    }
    state.disposed = true;
    state.running = false;
    clearTick();
    if (state.infoRefreshTimer != null) {
      try {
        timers.clearTimeout(state.infoRefreshTimer);
      } catch {
        /* 忽略 */
      }
      state.infoRefreshTimer = null;
    }
    hub.clear();
    return { success: true };
  }

  async function clearEngineCookies() {
    if (!ses || !ses.cookies || typeof ses.cookies.get !== 'function') return;
    const url = resolveBaseUrl();
    try {
      const cookies = await ses.cookies.get({ url });
      for (const cookie of Array.isArray(cookies) ? cookies : []) {
        if (!cookie || !cookie.name) continue;
        try {
          await ses.cookies.remove(url, cookie.name);
        } catch {
          /* 单个 cookie 删除失败不影响整体登出 */
        }
      }
    } catch {
      /* 清 cookie 是尽力而为 */
    }
  }

  function snapshot() {
    const baselines = sync.splitBaselines(state.lastSendTimes);
    return {
      self: state.self,
      status: status.toJSON(),
      token: state.token,
      lastSendTimes: baselines,
      ranklistLoaded: state.ranklistLoaded,
      initialDone: state.initialDone,
      initialFetchCount: state.initialFetchCount,
      seq: hub.seq,
    };
  }

  function scheduleInfoRefresh(delay = 600) {
    if (state.infoRefreshTimer != null) {
      try {
        timers.clearTimeout(state.infoRefreshTimer);
      } catch {
        /* 忽略 */
      }
    }
    state.infoRefreshTimer = timers.setTimeout(() => {
      state.infoRefreshTimer = null;
      if (state.running && !state.disposed) void refreshInfoQuiet().catch(() => {});
    }, Math.max(0, Number(delay) || 0));
  }

  // ===== RPC 处理 =====

  async function rpcStart(args) {
    if (args == null) return start({});
    if (typeof args === 'number') return start({ pollInterval: args });
    return start(requireArgs(args, 'oj-start'));
  }

  function rpcSetVisibility(args) {
    const a = requireArgs(args, 'oj-set-visibility');
    const hidden = a.hidden != null ? !!a.hidden : (a.visible != null ? !a.visible : false);
    state.hidden = hidden;
    if (!hidden) {
      state.forceTick = true;
      scheduleTick(0);
    }
    return { success: true, hidden };
  }

  function rpcSetPollInterval(args) {
    const a = requireArgs(args, 'oj-set-poll-interval');
    const poll = C.normalizePoll(a.ms != null ? a.ms : (a.pollInterval != null ? a.pollInterval : a.pollIntervalMs));
    state.pollInterval = poll;
    if (state.running) scheduleTick(nextDelay());
    return { success: true, pollInterval: poll };
  }

  async function rpcLogin(args) {
    const a = requireArgs(args, 'oj-login');
    const creds = normalizeLoginArgs(a);
    if (!creds.username || !creds.md5pwd) {
      throw new EngineError('oj-login 缺少 username/md5pwd', CODES.INVALID_ARGS);
    }
    const response = await client.login(creds);
    const code = loginErrorCode(response);
    if (code === 1) {
      state.creds = creds;
      state.reloginAt = 0;
      state.reloginRejectedAt = 0;
      state.reloginNotified = false;
      status.onReloginOk();
      const infoResult = await client.fetchInfo();
      if (infoResult.ok) {
        applyInfo(infoResult.data);
        state.lastInfoAt = now();
        emitInfoIfChanged(true);
      }
      if (state.running) {
        state.pendingInitial = true;
        state.forceTick = true;
        scheduleTick(0);
      } else {
        await start({ pollInterval: state.pollInterval });
      }
      return { ...(response && typeof response === 'object' ? response : {}), error_code: 1, success: true };
    }
    const message = (response && (response.message || response.error)) || `登录失败（${code}）`;
    if (code === C.LOGIN_ERR_MESSAGE) {
      state.reloginRejectedAt = now();
      state.reloginNotified = false;
      status.onRejected(message);
      emitRelogin({
        state: 'rejected',
        retryAt: state.reloginRejectedAt + C.RELOGIN_REJECT_COOLDOWN_MS,
        lastError: message,
      });
    } else if (code === C.LOGIN_ERR_NETWORK) {
      status.onNetworkError(message);
    } else {
      status.recordError(message);
    }
    return { error_code: code, message, success: false };
  }

  async function rpcLogout() {
    try {
      await client.logout();
    } catch {
      /* 服务端登出失败也继续清本地状态 */
    }
    await stop();
    await clearEngineCookies();
    const uid = state.selfUid;
    if (uid) storage.clearBaselines(uid);
    resetRuntimeState();
    state.creds = null;
    state.reloginAt = 0;
    state.reloginRejectedAt = 0;
    state.reloginNotified = false;
    status.reset();
    return { success: true };
  }

  async function rpcInfo() {
    const result = await refreshInfoQuiet({ countFailure: false });
    if (!result.ok) {
      if (isSessionError(result)) return { ...failure(result), info: null };
      return failure(result);
    }
    return state.infoRaw || {};
  }

  async function rpcFetchChats(args) {
    const a = requireArgs(args, 'oj-fetch-chats');
    const kind = requireKind(a, 'oj-fetch-chats');
    const cidRaw = a.cid != null ? a.cid : (a.targetId != null ? a.targetId : a.target_id);
    const cid = cidRaw == null || cidRaw === '' ? null : optInt(cidRaw, null);
    const endMsRaw = a.endMs != null ? a.endMs : a.endTime;
    const endMs = endMsRaw == null || endMsRaw === '' ? null : optInt(endMsRaw, null);
    const take = Math.min(C.PAGE_TAKE, Math.max(1, optInt(a.take, C.DEFAULT_TAKE) || C.DEFAULT_TAKE));
    const allowPage = a.allowPage !== false;

    const fetchKinds = kind === 'group' ? ['group'] : (kind === 'user' ? ['user', 'send_user'] : ['send_user']);
    const collected = [];
    let oldest = null;
    let hasMore = false;
    let error = null;
    for (const fetchKind of fetchKinds) {
      const result = await client.collectMessages({
        kind: fetchKind,
        cid,
        endMs: endMs == null ? now() : endMs,
        take,
        allowPage,
        nextTake: C.PAGE_TAKE,
      });
      if (!result.ok) {
        error = result;
        break;
      }
      collected.push(result.chats);
      if (result.oldestSendTime != null && (oldest == null || result.oldestSendTime < oldest)) {
        oldest = result.oldestSendTime;
      }
      hasMore = hasMore || result.hasMore;
    }
    if (error) {
      if (isSessionError(error)) await handleSessionInvalid('chats', error);
      return failure(error);
    }
    const chats = sync.mergeChats(collected);
    status.onSuccess(0);
    if (chats.length) {
      emitChats({ kind: C.eventKindOf(kind), id: cid || 0, chats, page: 'older', initial: false });
    }
    return { success: true, chats, oldestSendTime: oldest, hasMore };
  }

  function advanceSendBaseline(kind, targetId, chats) {
    const baselineKind = kind === 'group' ? 'group' : 'user';
    for (const chat of Array.isArray(chats) ? chats : []) {
      const peer = sync.peerIdOf(chat, kind, targetId, state.selfUid);
      const sec = C.chatSendTime(chat);
      if (!(peer > 0) || !(sec > 0)) continue;
      const key = C.baselineKey(baselineKind, peer);
      if (sec > (Number(state.lastSendTimes.get(key)) || 0)) state.lastSendTimes.set(key, sec);
    }
  }

  async function rpcSend(args) {
    const a = requireArgs(args, 'oj-send');
    const kind = requireKind(a, 'oj-send');
    const cidRaw = a.cid != null ? a.cid : (a.targetId != null ? a.targetId : a.target_id);
    const cid = optInt(cidRaw, null);
    let content = a.content != null ? a.content : a.msgObj;
    if (content != null && typeof content === 'object') content = JSON.stringify(content);
    if (typeof content !== 'string') {
      throw new EngineError('oj-send 缺少 content/msgObj 字符串', CODES.INVALID_ARGS);
    }
    const maxMsgLen = state.lengthLimit > 0 ? state.lengthLimit : C.MAX_MSG_LENGTH;
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > maxMsgLen) {
      return {
        success: false,
        reason: 'invalid_args',
        message: `消息内容超过 ${maxMsgLen} 字节上限`,
      };
    }
    const result = await client.sendChat({ kind, targetId: cid, content });
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('send', result);
      return failure(result);
    }
    const data = result.data || {};
    if (data.success === false) {
      const serverMsg = data.message
        || (data.err && typeof data.err === 'object' ? data.err.message : (typeof data.err === 'string' ? data.err : ''))
        || (data.error && typeof data.error === 'object' ? data.error.message : (typeof data.error === 'string' ? data.error : ''))
        || data.error_message
        || data.msg;
      return {
        success: false,
        reason: 'request_failed',
        message: serverMsg || '发送失败',
      };
    }
    const chats = Array.isArray(data.chats) ? data.chats : (data.chat ? [data.chat] : []);
    const token = applyTokenFrom(data, true) || state.token;
    if (chats.length) {
      emitChats({ kind: C.eventKindOf(kind), id: cid || 0, chats, page: 'new', initial: false });
    }
    advanceSendBaseline(kind, cid, chats);
    status.onSuccess(0);
    return { success: true, chats, token };
  }

  async function rpcSendTokenRefresh() {
    const result = await refreshTokenQuiet();
    if (!result.ok) {
      if (isSessionError(result)) return { ...failure(result), remain: 0, total: 0 };
      return failure(result);
    }
    return {
      success: true,
      remain: state.token ? state.token.remain : 0,
      total: state.token ? state.token.total : 0,
      timeLimit: state.timeLimit,
    };
  }

  async function rpcNoticesFetch(args) {
    const a = requireArgs(args, 'oj-notices-fetch');
    const silent = a.silent !== false;
    const result = await refreshNoticesQuiet({ silent, forceEmit: !silent });
    if (!result.ok) {
      if (isSessionError(result)) return { ...failure(result), notices: [] };
      return failure(result);
    }
    return {
      success: true,
      notices: state.notices,
      updatedAt: state.noticesUpdatedAt,
      timeLimit: state.timeLimit,
    };
  }

  async function rpcNoticeSet(args) {
    const a = requireArgs(args, 'oj-notice-set');
    const id = optInt(a.id, 0);
    const field = typeof a.field === 'string' ? a.field : '';
    if (!(id > 0) || !field) {
      throw new EngineError('oj-notice-set 需要 id 与 field', CODES.INVALID_ARGS);
    }
    const value = a.value !== undefined ? a.value : true;
    const result = await client.setNotice({ id, field, value });
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('notices', result);
      return failure(result);
    }
    const notice = state.notices.find((item) => Number(item && (item.id != null ? item.id : item.notice_id)) === id);
    if (notice) {
      notice[field] = value;
      state.noticesFingerprint = noticesFingerprint(state.notices);
      state.noticesUpdatedAt = now();
    }
    hub.emit('oj-notice-updated', { id, field, value });
    status.onSuccess(0);
    return { success: true, id, field, value, timeLimit: state.timeLimit };
  }

  async function rpcReconnect() {
    status.onReconnect();
    if (!state.running) await start({ pollInterval: state.pollInterval });
    else {
      state.pendingInitial = state.pendingInitial || !state.initialDone;
      state.forceTick = true;
      scheduleTick(0);
    }
    return { success: true, snapshot: snapshot() };
  }

  async function rpcUploadFile(args) {
    const a = requireArgs(args, 'oj-upload-file');
    const kind = requireKind(a, 'oj-upload-file');
    const cid = optInt(a.targetId != null ? a.targetId : a.cid, null);
    if (!(cid > 0)) return { success: false, reason: 'invalid_args', message: '缺少目标会话' };
    const result = await client.uploadFile({
      kind,
      targetId: cid,
      name: a.name || 'file',
      mime: a.mime || 'application/octet-stream',
      base64Data: a.data || '',
    });
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('upload', result);
      return failure(result);
    }
    return { success: true, id: result.id, url: result.url, name: result.name, mime: result.mime, size: result.size };
  }

  async function rpcUsers() {
    const result = await client.fetchUsers();
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('users', result);
      return failure(result);
    }
    return { success: true, users: result.users };
  }

  async function rpcRanklist(args) {
    const a = requireArgs(args, 'oj-ranklist');
    const page = Math.min(MAX_RANKLIST_PAGE, Math.max(1, optInt(a.page, 1) || 1));
    const result = await client.fetchRanklistPage(page);
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('ranklist', result);
      return { ...failure(result), users: [], page, hasNext: false };
    }
    const parsed = parseRanklist(result.text, page);
    if (parsed.error) {
      if (parsed.error.code === 'session_invalid') {
        await handleSessionInvalid('ranklist', { code: 'session_invalid', message: parsed.error.message });
      }
      return { success: false, reason: parsed.error.code, message: parsed.error.message, users: [], page, hasNext: false };
    }
    // 同一榜单页重复 uid 视为分页到头的兜底判定
    if (page === 1) state.ranklistSeen.clear();
    const users = [];
    for (const user of parsed.users) {
      if (page > 1 && state.ranklistSeen.has(user.uid)) continue;
      users.push(user);
      state.ranklistSeen.add(user.uid);
    }
    state.ranklistLoaded = true;
    status.onSuccess(0);
    return { success: true, users, page, hasNext: parsed.hasNext && users.length > 0 };
  }

  async function rpcGroupAction(args) {
    const a = requireArgs(args, 'oj-group-action');
    const body = a.body != null ? a.body : a;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new EngineError('oj-group-action 需要 body 对象', CODES.INVALID_ARGS);
    }
    const result = await client.groupAction(body);
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('group', result);
      return { success: false, reason: failure(result).reason, message: result.message, err: { message: result.message } };
    }
    scheduleInfoRefresh();
    return result.data && typeof result.data === 'object' ? result.data : { success: true };
  }

  async function rpcFriends(args) {
    const a = requireArgs(args, 'oj-friends');
    const uid = optInt(a.uid, state.selfUid || 0);
    if (!(uid > 0)) throw new EngineError('oj-friends 缺少 uid', CODES.INVALID_ARGS);
    const result = await client.addFriend({ uid, q: a.q });
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('friends', result);
      return { success: false, reason: failure(result).reason, message: result.message, err: { message: result.message } };
    }
    scheduleInfoRefresh();
    return result.data && typeof result.data === 'object' ? result.data : { success: true };
  }

  async function rpcEditProfile(args) {
    const a = requireArgs(args, 'oj-edit-profile');
    const uid = optInt(a.uid, state.selfUid || 0);
    if (!(uid > 0)) throw new EngineError('oj-edit-profile 缺少 uid', CODES.INVALID_ARGS);
    const result = await client.editProfile({
      uid,
      nickname: a.nickname,
      information: a.information,
      email: a.email,
      oldPasswordHash: a.oldPasswordHash,
      newPasswordHash: a.newPasswordHash,
    });
    if (!result.ok) {
      if (isSessionError(result)) await handleSessionInvalid('edit-profile', result);
      return { success: false, message: result.message, error: result.message };
    }
    scheduleInfoRefresh();
    return { success: true, user: result.user || null, passwordChanged: !!result.passwordChanged };
  }

  async function rpcImageProxy(args) {
    const a = requireArgs(args, 'image-proxy');
    const url = a.url;
    if (typeof url !== 'string' || !url) {
      throw new EngineError('image-proxy 缺少 url', CODES.INVALID_ARGS);
    }
    return client.fetchImageAsDataUrl(url);
  }

  const handlers = {
    'oj-start': rpcStart,
    'oj-stop': async () => stop(),
    'oj-snapshot': () => snapshot(),
    'oj-set-visibility': rpcSetVisibility,
    'oj-set-poll-interval': rpcSetPollInterval,
    'oj-login': rpcLogin,
    'oj-logout': rpcLogout,
    'oj-info': rpcInfo,
    'oj-fetch-chats': rpcFetchChats,
    'oj-send': rpcSend,
    'oj-send-token-refresh': rpcSendTokenRefresh,
    'oj-notices-fetch': rpcNoticesFetch,
    'oj-notice-set': rpcNoticeSet,
    'oj-reconnect': rpcReconnect,
    'oj-ranklist': rpcRanklist,
    'oj-users': rpcUsers,
    'oj-upload-file': rpcUploadFile,
    'oj-group-action': rpcGroupAction,
    'oj-friends': rpcFriends,
    'oj-edit-profile': rpcEditProfile,
    // 浏览器版引擎有、桌面端不需要「当前活跃会话」：保持 no-op 以兼容调用方
    'oj-set-active': () => ({ success: true }),
    'image-proxy': rpcImageProxy,
  };

  const rpc = createRpc(handlers, { logger });

  function on(type, callback) {
    if (type !== 'event' || typeof callback !== 'function') {
      throw new EngineError('on() 只支持 { on("event", cb) }', CODES.INVALID_ARGS);
    }
    return hub.on(type, callback);
  }

  return {
    start,
    stop,
    rpc,
    on,
    dispose,
    flush,
    snapshot,
    getStatus: () => status.toJSON(),
    _internals: {
      state,
      status,
      hub,
      storage,
      client,
      runTick,
      runInitialSync,
      resolveBaseUrl,
    },
  };
}

module.exports = { createEngine };
