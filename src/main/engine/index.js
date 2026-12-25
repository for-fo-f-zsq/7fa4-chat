'use strict';

// 主进程聊天引擎（CommonJS）编排器。
//
// 职责：承载 7fa4 OJ 的 HTTP 会话（Chromium session cookie）、1s 轮询 /chat/target-times 做增量同步、
// 首次全量爬取、按需 RPC（发送/翻页/通知/排行榜/图片代理），并把状态与数据变化以 9 个事件推给渲染进程。
//
// 子模块：
//   - ./info-sync.js     token、/chat/info、/notices、target-times、单会话增量拉取与追平
//   - ./initial-crawl.js 首爬全量分页爬取与基线恢复
//   - ./rpc-handlers.js  RPC 处理器表与参数校验
//
// 数据持久化边界（重要）：
//   - 引擎只持久化 baseline / seq（storage.js 的 kv 表）；
//   - 消息永远由渲染端经既有的 store 保存通道写入 storage.js，引擎不写消息（单一写者，避免双写竞态）。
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
const { normalizeLoginArgs } = require('./auth');
const { createInfoSync } = require('./info-sync');
const { createInitialCrawl } = require('./initial-crawl');
const { createRpcHandlers } = require('./rpc-handlers');
const {
  EngineError,
  CODES,
  isSessionError,
  errorCodeAndMessage,
} = require('./errors');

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

  // ===== 周期同步 / 首爬子模块 =====

  const {
    applyTokenFrom,
    refreshTokenQuiet,
    emitInfoIfChanged,
    applyInfo,
    refreshInfoQuiet,
    noticesFingerprint,
    refreshNoticesQuiet,
    targetIds,
    applyChanges,
    backfillStep,
  } = createInfoSync({
    state,
    client,
    status,
    hub,
    sync,
    now,
    emitChats,
    handleSessionInvalid,
  });

  const { runInitialSync } = createInitialCrawl({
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
  });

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
      if (state.infoRaw) hub.emit('oj-info', state.infoRaw);
      if (state.initialDone) hub.emit('oj-initial-done', { ok: true, totalFetched: state.initialFetchCount });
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
    try { void stop(); } catch { /* 忽略 */ }
    state.disposed = true;
    state.running = false;
    clearTick();
    if (state.infoRefreshTimer != null) {
      try { timers.clearTimeout(state.infoRefreshTimer); } catch { /* 忽略 */ }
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
        } catch { /* 单个 cookie 删除失败不影响整体登出 */ }
      }
    } catch { /* 清 cookie 是尽力而为 */ }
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
      try { timers.clearTimeout(state.infoRefreshTimer); } catch { /* 忽略 */ }
    }
    state.infoRefreshTimer = timers.setTimeout(() => {
      state.infoRefreshTimer = null;
      if (state.running && !state.disposed) void refreshInfoQuiet().catch(() => {});
    }, Math.max(0, Number(delay) || 0));
  }

  // ===== RPC / 事件绑定 =====

  const handlers = createRpcHandlers({
    state,
    client,
    status,
    hub,
    storage,
    sync,
    now,
    start,
    stop,
    snapshot,
    nextDelay,
    scheduleTick,
    clearEngineCookies,
    resetRuntimeState,
    scheduleInfoRefresh,
    emitChats,
    emitRelogin,
    failure,
    loginErrorCode,
    handleSessionInvalid,
    applyTokenFrom,
    applyInfo,
    emitInfoIfChanged,
    refreshInfoQuiet,
    refreshTokenQuiet,
    refreshNoticesQuiet,
    noticesFingerprint,
  });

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
