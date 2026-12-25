'use strict';

// 引擎 RPC 处理器表与参数校验辅助函数。

const C = require('./constants');
const { parseRanklist } = require('./ranklist');
const { normalizeLoginArgs } = require('./auth');
const {
  EngineError,
  CODES,
  isSessionError,
  requireArgs,
  requireKind,
  optInt,
} = require('./errors');

const MAX_RANKLIST_PAGE = 200;

function createRpcHandlers({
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
}) {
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

  return {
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
}

module.exports = { createRpcHandlers };
