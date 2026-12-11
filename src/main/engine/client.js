'use strict';

// OJ HTTP 客户端：全部请求走主进程 session（Electron 41 `session.defaultSession.fetch`），
// 自动携带 7fa4 OJ 登录 cookie，因此主进程不需要自己管 cookie jar。
//
// 失败一律「返回结果对象」而不是抛异常：{ ok:false, code, message }，
// code ∈ network | session_invalid | bad_response（与 web-engine.js 的 requestJson 一致），
// 由引擎上层决定是走状态机、退避还是重登。RPC 边界再由 errors.js 转成带 code 的 Error。
//
// 端点与参数形状对照 5.0.0 引擎 web-engine.js：
//   GET  /chat/info                      → { success, user, friends[], groups[], limit{time_limit} }
//   GET  /chat/chat?type=&end_time=&take=&target_id=  → { success, chats[] }
//   POST /chat/chat {type,target_id,content}          → { success, chats[], remain_token_count, ... }
//   POST /chat/chat {type:'none'}                     → { remain_token_count, used_token_count, time_limit }（续期）
//   GET  /chat/target-times?group_ids=&user_ids=      → { success, users{}, groups{} }
//   POST /api/login (form username/password=md5)      → { error_code, message? }
//   POST /logout
//   GET  /notices                                     → notices[] 或 { notices:[] }
//   GET  /notice/:id/:field/:flag                     → flag 为 '1' 或空
//   POST /chat/group  {…}                             → { success, err? }
//   POST /user/:uid/friend/json {q}
//   GET  /ranklist?page=N                              → HTML

const {
  BASE_URL,
  REQUEST_TIMEOUT_MS,
  SEND_TIMEOUT_MS,
  RANKLIST_TIMEOUT_MS,
  IMAGE_TIMEOUT_MS,
  IMAGE_MAX_BYTES,
  MAX_PAGES,
  DEFAULT_TAKE,
  PAGE_TAKE,
  chatSendTime,
  endTimeSeconds,
} = require('./constants');

// OJ 的 XHR 接口依赖这两个头（4.0.3 代理不改头直接透传浏览器请求，这里补齐等价语义）
const JSON_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'X-Requested-With': 'XMLHttpRequest',
};

const IMAGE_EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

/** 内网/回环地址判定：image-proxy 不允许成为 SSRF 探针 */
const PRIVATE_HOST_RE = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|::1|\[::1\])/i;

function isPrivateHost(hostname) {
  if (!hostname) return true;
  const h = String(hostname).toLowerCase();
  if (PRIVATE_HOST_RE.test(h)) return true;
  // 172.16.0.0/12
  const m = h.match(/^172\.(\d{1,3})\./);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

/** 兜底 fetch：优先 session.defaultSession.fetch，其次全局 fetch（纯 Node 单测） */
function makeDefaultFetch(session) {
  return (url, init) => {
    const ses = session && (session.defaultSession || session);
    if (ses && typeof ses.fetch === 'function') return ses.fetch(url, init);
    if (typeof globalThis.fetch === 'function') return globalThis.fetch(url, init);
    throw new Error('当前环境没有可用的 fetch');
  };
}

function tokenFromResponse(data) {
  if (!data || data.remain_token_count == null) return null;
  const remain = Number(data.remain_token_count) || 0;
  const used = Number(data.used_token_count) || 0;
  return {
    remain,
    total: remain + used,
    timeLimit: Number(data.time_limit) || null,
  };
}

function normalizeNotices(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.notices)) return data.notices;
  return [];
}

/**
 * @param {object} opts
 * @param {((url:string, init:object) => Promise<any>)|null} [opts.fetchImpl]
 * @param {any} [opts.session] Electron session 模块或 Session 实例（默认取 defaultSession）
 * @param {string} [opts.baseUrl] 站点根，默认 https://jx.7fa4.cn:8888
 * @param {string} [opts.scope] /chat/target-times 的 scope 参数（可空）
 * @param {object} [opts.logger]
 */
function createClient(options = {}) {
  const fetch = options.fetchImpl || makeDefaultFetch(options.session);
  const fixedBaseUrl = String(options.baseUrl || BASE_URL).replace(/\/+$/, '');
  const resolveBaseUrl = typeof options.getBaseUrl === 'function' ? options.getBaseUrl : null;
  const scope = options.scope || '';
  const logger = options.logger || console;

  /** 每次请求解析后端根地址：设置里切换 apiUrl 后无需重建 client */
  function apiUrl(p) {
    const base = resolveBaseUrl ? resolveBaseUrl() : fixedBaseUrl;
    return String(base || BASE_URL).replace(/\/+$/, '') + p;
  }

  async function rawFetch(path, init = {}, timeout = REQUEST_TIMEOUT_MS) {
    const opts = { ...init, headers: { ...JSON_HEADERS, ...(init.headers || {}) } };
    if (!opts.signal) {
      try {
        opts.signal = AbortSignal.timeout(timeout);
      } catch {
        /* 老环境没有 AbortSignal.timeout：退化为无超时（Electron 41 一定有） */
      }
    }
    try {
      return await fetch(apiUrl(path), opts);
    } catch (e) {
      return { __error: e };
    }
  }

  /** 统一 JSON 请求；返回 { ok:true, data } 或 { ok:false, code, message } */
  async function requestJson(path, init = {}, timeout = REQUEST_TIMEOUT_MS) {
    const res = await rawFetch(path, init, timeout);
    if (res && res.__error) {
      const message = res.__error.name === 'TimeoutError' || res.__error.name === 'AbortError'
        ? '请求超时'
        : (res.__error.message || '网络请求失败');
      return { ok: false, code: 'network', message };
    }
    if (!res || !res.ok) {
      const status = res && res.status;
      if (status === 401 || status === 403) {
        return { ok: false, code: 'session_invalid', message: `HTTP ${status}` };
      }
      return { ok: false, code: 'network', message: `HTTP ${status || '请求失败'}` };
    }
    let data;
    try {
      data = await res.json();
    } catch {
      // OJ 未登录时会把 /chat/info 重定向到登录页（HTML），JSON 解析失败即视为会话失效
      return { ok: false, code: 'bad_response', message: '服务端响应不是 JSON' };
    }
    return { ok: true, data, res };
  }

  /** 统一文本请求（排行榜 HTML） */
  async function requestText(path, init = {}, timeout = REQUEST_TIMEOUT_MS) {
    const res = await rawFetch(path, init, timeout);
    if (res && res.__error) {
      return { ok: false, code: 'network', message: res.__error.message || '网络请求失败' };
    }
    if (!res || !res.ok) {
      const status = res && res.status;
      if (status === 401 || status === 403) {
        return { ok: false, code: 'session_invalid', message: `HTTP ${status}` };
      }
      return { ok: false, code: 'network', message: `HTTP ${status || '请求失败'}` };
    }
    try {
      const text = await res.text();
      return { ok: true, text, status: res.status };
    } catch {
      return { ok: false, code: 'bad_response', message: '响应读取失败' };
    }
  }

  // ===== OJ 接口 =====

  /** GET /chat/info：返回 { ok:true, data }；非 JSON / success:false 都按会话失效处理 */
  async function fetchInfo() {
    const r = await requestJson('/chat/info');
    if (!r.ok) {
      if (r.code === 'bad_response') {
        return { ok: false, code: 'session_invalid', message: '未登录或登录已失效' };
      }
      return r;
    }
    const data = r.data;
    if (!data || data.success === false) {
      return {
        ok: false,
        code: 'session_invalid',
        message: (data && (data.message || data.error)) || '未登录或登录已失效',
      };
    }
    return { ok: true, data };
  }

  /** GET /chat/chat：单页消息 */
  async function fetchChatPage({ kind, cid = null, endSec, take }) {
    const qs = new URLSearchParams();
    qs.set('type', kind);
    qs.set('end_time', String(endSec));
    qs.set('take', String(take));
    if (cid != null) qs.set('target_id', String(cid));
    const r = await requestJson(`/chat/chat?${qs.toString()}`);
    if (!r.ok) return r;
    const data = r.data;
    if (!data || data.success === false) {
      return { ok: false, code: 'bad_response', message: (data && data.message) || '拉取聊天记录失败' };
    }
    return { ok: true, chats: Array.isArray(data.chats) ? data.chats : [] };
  }

  /**
   * 翻页拉取（与 5.0.0 引擎 collectMessages 同规则）：
   * 后续页 take 默认 PAGE_TAKE，最多 maxPages；同秒溢出（nextEnd >= curEnd）停止并置 hasMore。
   */
  async function collectMessages({ kind, cid = null, endMs = null, take = DEFAULT_TAKE, allowPage = true, maxPages = MAX_PAGES, nextTake = PAGE_TAKE, onPage } = {}) {
    const chats = [];
    let oldest = null;
    let pageTake = Math.min(Math.max(1, Number(take) || DEFAULT_TAKE), PAGE_TAKE);
    let endSec = endTimeSeconds(endMs == null ? Date.now() : endMs);
    let pages = 0;
    let hasMore = false;
    while (pages < maxPages) {
      const page = await fetchChatPage({ kind, cid, endSec, take: pageTake });
      if (!page.ok) return { ok: false, code: page.code, message: page.message, chats, oldestSendTime: oldest, hasMore, pages };
      pages += 1;
      const list = page.chats;
      if (typeof onPage === 'function') onPage(list);
      for (const chat of list) {
        chats.push(chat);
        const t = chatSendTime(chat);
        if (t && (oldest == null || t < oldest)) oldest = t;
      }
      hasMore = list.length >= pageTake;
      if (!allowPage || list.length < pageTake) break;
      let pageMin = null;
      for (const chat of list) {
        const t = chatSendTime(chat);
        if (t && (pageMin == null || t < pageMin)) pageMin = t;
      }
      if (pageMin == null) {
        hasMore = true;
        break;
      }
      const nextEndSec = pageMin + 1;
      if (nextEndSec >= endSec) {
        hasMore = true;
        break;
      }
      endSec = nextEndSec;
      pageTake = Math.min(Math.max(1, Number(nextTake) || PAGE_TAKE), PAGE_TAKE);
    }
    return { ok: true, chats, oldestSendTime: oldest, hasMore, pages };
  }

  /** 续期 token：POST /chat/chat {type:'none'} */
  async function refreshToken() {
    const r = await requestJson('/chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'none' }),
    }, REQUEST_TIMEOUT_MS);
    if (!r.ok) return r;
    const token = tokenFromResponse(r.data);
    if (!token) return { ok: false, code: 'bad_response', message: '续期响应缺少 remain_token_count' };
    return { ok: true, token };
  }

  /** GET /chat/target-times */
  async function fetchTargetTimes(userIds = [], groupIds = [], scopeOverride = scope) {
    const qs = new URLSearchParams();
    if (groupIds.length) qs.set('group_ids', groupIds.join(','));
    if (userIds.length) qs.set('user_ids', userIds.join(','));
    if (scopeOverride) qs.set('scope', scopeOverride);
    const r = await requestJson(`/chat/target-times?${qs.toString()}`);
    if (!r.ok) return r;
    const data = r.data || {};
    if (data.success === false) {
      return { ok: false, code: 'bad_response', message: data.message || '拉取会话时间失败' };
    }
    return {
      ok: true,
      users: data.users && typeof data.users === 'object' ? data.users : {},
      groups: data.groups && typeof data.groups === 'object' ? data.groups : {},
    };
  }

  /** POST /api/login（表单 username + md5 后的 password） */
  async function login({ username, md5pwd }) {
    const body = new URLSearchParams();
    body.set('username', String(username || ''));
    body.set('password', String(md5pwd || ''));
    const res = await rawFetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (res && res.__error) {
      return { error_code: -2, message: res.__error.message || '网络异常' };
    }
    if (!res || !res.ok) {
      const status = res && res.status;
      if (status === 401 || status === 403) return { error_code: -3, message: `HTTP ${status}` };
      return { error_code: -2, message: `HTTP ${status || '登录请求失败'}` };
    }
    try {
      return await res.json();
    } catch {
      return { error_code: -2, message: '登录响应异常' };
    }
  }

  /** POST /logout（失败不影响本地状态重置） */
  async function logout() {
    const res = await rawFetch('/logout', { method: 'POST' });
    return !(res && (res.__error || !res.ok));
  }

  /** POST /chat/chat 发送消息 */
  async function sendChat({ kind, targetId, content }) {
    return requestJson('/chat/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: kind, target_id: targetId, content }),
    }, SEND_TIMEOUT_MS);
  }

  /** GET /notices */
  async function fetchNotices() {
    const r = await requestJson('/notices');
    if (!r.ok) return r;
    return { ok: true, notices: normalizeNotices(r.data) };
  }

  /** GET /notice/:id/:field/:flag */
  async function setNotice({ id, field, value }) {
    const flag = value ? '1' : '';
    return requestText(`/notice/${Number(id)}/${field}/${flag}`);
  }

  /** POST /chat/group 群管理操作透传 */
  async function groupAction(body) {
    return requestJson('/chat/group', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body && typeof body === 'object' ? body : {}),
    });
  }

  /** POST /user/:uid/friend/json */
  async function addFriend({ uid, q }) {
    return requestJson(`/user/${Number(uid)}/friend/json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: String(q || '') }),
    });
  }

  /** GET /ranklist?page=N → HTML 文本 */
  async function fetchRanklistPage(page) {
    return requestText(`/ranklist?page=${Math.max(1, Number(page) || 1)}`, {}, RANKLIST_TIMEOUT_MS);
  }

  /**
   * image-proxy：主进程拉远程图片并转 data URL（同源 cookie、16MB 上限、拒绝内网）。
   * 渲染端在 <img> 直接加载跨域图片失败时走这里。
   */
  async function fetchImageAsDataUrl(url) {
    let parsed;
    try {
      parsed = new URL(String(url || ''));
    } catch {
      return { ok: false, error: 'url 无效' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '仅支持 http/https 图片' };
    }
    if (isPrivateHost(parsed.hostname)) {
      return { ok: false, error: '拒绝内网地址' };
    }
    // 图片地址可能是任何来源的绝对 URL，不能拼后端前缀，这里直接走 fetch
    let direct;
    try {
      const opts = { headers: { Accept: 'image/*,*/*' } };
      try {
        opts.signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
      } catch {}
      direct = await fetch(String(url), opts);
    } catch (e) {
      return { ok: false, error: (e && e.message) || '图片拉取失败' };
    }
    if (!direct || !direct.ok) {
      return { ok: false, error: `HTTP ${(direct && direct.status) || '请求失败'}` };
    }
    const contentType = String((direct.headers && typeof direct.headers.get === 'function' && direct.headers.get('content-type')) || '');
    let mime = contentType.split(';')[0].trim();
    if (!mime || !mime.startsWith('image/')) {
      const ext = String(parsed.pathname).split('.').pop().toLowerCase();
      mime = IMAGE_EXT_MIME[ext] || '';
      if (!mime) return { ok: false, error: '响应不是图片' };
    }
    let buffer;
    try {
      buffer = Buffer.from(await direct.arrayBuffer());
    } catch (e) {
      return { ok: false, error: (e && e.message) || '图片读取失败' };
    }
    if (buffer.length > IMAGE_MAX_BYTES) {
      return { ok: false, error: '图片超过 16MB 上限' };
    }
    return { ok: true, dataUrl: `data:${mime};base64,${buffer.toString('base64')}` };
  }

  return {
    apiUrl,
    requestJson,
    requestText,
    fetchInfo,
    fetchChatPage,
    collectMessages,
    refreshToken,
    fetchTargetTimes,
    login,
    logout,
    sendChat,
    fetchNotices,
    setNotice,
    groupAction,
    addFriend,
    fetchRanklistPage,
    fetchImageAsDataUrl,
    tokenFromResponse,
  };
}

module.exports = { createClient, tokenFromResponse, normalizeNotices, isPrivateHost };
