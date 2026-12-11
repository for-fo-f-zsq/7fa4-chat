/* ==========================================================================
 * admin-api.js — 管理控制台聚合接口（/api/admin/*）
 *
 * 身份：直接复用 7FA4 OJ 登录态（见 admin-auth.js），不再有口令登录。
 * 统一响应：
 *   成功         { success: true, ... }
 *   未登录 401   { success:false, error:{ code:"UNAUTHORIZED", message:"请先登录 OJ" } }
 *   权限不足 403 { success:false, error:{ code:"FORBIDDEN", message:"..." } }
 *   OJ 不可达 503{ success:false, error:{ code:"OJ_UNAVAILABLE", message:"无法连接 OJ 验证身份" } }
 *
 * 路由一览：
 *   GET    /api/admin/me                       任意管理员
 *   GET    /api/admin/summary                  任意管理员（概览统计 + recentAudit）
 *   GET    /api/admin/admins                   仅 dev
 *   POST   /api/admin/admins                   仅 dev（body {uid, level}）
 *   DELETE /api/admin/admins/:uid              仅 dev（991 拒绝 400）
 *   GET    /api/admin/audit?limit&offset&action&uid  任意管理员
 *   GET    /api/admin/announcement             任意管理员
 *   POST   /api/admin/announcement             仅 dev
 *   GET    /api/admin/memo                     任意管理员（按 uid 隔离）
 *   POST   /api/admin/memo                     任意管理员
 *   GET    /api/admin/sponsors                 任意管理员（赞助名单，含 date）
 *   PUT    /api/admin/sponsors                 任意管理员（body {list:[{name,amount,date?}]}）
 *   GET    /api/admin/donate-qr                任意管理员（赞赏码元信息）
 *   POST   /api/admin/donate-qr                任意管理员（JSON data URL 或 image/* 二进制）
 *   DELETE /api/admin/donate-qr                任意管理员
 *
 * 依赖：Node 内置模块 + admin-auth / feedback / tools-store（只读）。
 * ========================================================================== */

'use strict';

const adminAuth = require('./admin-auth');
const feedback = require('./feedback');
const toolsStore = require('./tools-store');
const sponsorsStore = require('./sponsors-store');

const { sendJson, sendError, readJson } = adminAuth;
const MAX_BODY = 256 * 1024;
const MAX_QR_BYTES = sponsorsStore.MAX_QR_BYTES;
const MAX_QR_JSON_BODY = 4 * 1024 * 1024; // base64 编码后约为原图 4/3，留足余量

/** 读取原始请求体（赞赏码二进制上传用），超限抛 413。 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        return; // 继续把剩余数据读完，保证还能正常回写 400 响应
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (tooLarge) reject(Object.assign(new Error('请求体过大'), { code: 413 }));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

/** 解析 data:image/png;base64,... 形式的图片。 */
function parseImageDataUrl(value) {
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(value || '').trim());
  if (!m) return null;
  try {
    return Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  } catch (e) {
    return null;
  }
}

/** 解析 query 中的非负整数，非法时用默认值。 */
function intParam(value, def, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** 读取请求身份；失败时已写出标准错误响应并返回 null。 */
async function authenticate(req, res, level) {
  const auth = await adminAuth.requireAdmin(req, level ? { level } : {});
  if (!auth.ok) {
    sendError(res, auth.status, auth.code, auth.message);
    return null;
  }
  return auth.user;
}

/** 解析 body 中的 uid（支持数字或纯数字字符串）。 */
function parseUid(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const LEVELS = new Set(['admin', 'dev']);

/* -------------------------------------------------------------- 概览统计 */

async function buildSummary() {
  const [items, toolStats, admins] = await Promise.all([
    feedback.readItems().catch(() => []),
    toolsStore.getAdminStats().catch(() => ({
      pendingReview: 0,
      published: 0,
      takenDown: 0,
      rejected: 0,
      totalTools: 0,
      totalSubmissions: 0,
      totalDownloads: 0
    })),
    adminAuth.readAdmins().catch(() => ({ dev: [], admin: [], updatedAt: null }))
  ]);

  const list = Array.isArray(items) ? items : [];
  const feedbackStats = {
    total: list.length,
    pending: list.filter((it) => it.status !== 'handled').length,
    handled: list.filter((it) => it.status === 'handled').length
  };
  const recentAudit = await adminAuth
    .readAudit({ limit: 10 })
    .then((r) => r.items)
    .catch(() => []);

  return {
    feedback: feedbackStats,
    tools: toolStats,
    admins: {
      dev: Array.isArray(admins.dev) ? admins.dev.length : 0,
      admin: Array.isArray(admins.admin) ? admins.admin.length : 0
    },
    recentAudit
  };
}

/* -------------------------------------------------------------- 路由实现 */

async function handle(req, res, pathname, url) {
  // 只接管 /api/admin/* 前缀，其余请求继续交给 server.js 的静态/下载逻辑
  if (pathname !== '/api/admin' && !pathname.startsWith('/api/admin/')) return false;
  const sub = pathname.slice('/api/admin'.length) || '/';

  if (sub === '/me' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res);
    if (!user) return true;
    sendJson(res, 200, { success: true, user });
    return true;
  }

  if (sub === '/summary' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res);
    if (!user) return true;
    const summary = await buildSummary();
    sendJson(res, 200, { success: true, user, ...summary });
    return true;
  }

  /* ---------------- 管理员名单（仅 dev） ---------------- */

  if (sub === '/admins' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res, 'dev');
    if (!user) return true;
    const admins = await adminAuth.readAdmins();
    sendJson(res, 200, {
      success: true,
      dev: admins.dev,
      admin: admins.admin,
      updatedAt: admins.updatedAt
    });
    return true;
  }

  if (sub === '/admins' && req.method === 'POST') {
    const user = await authenticate(req, res, 'dev');
    if (!user) return true;
    let body;
    try {
      body = await readJson(req, MAX_BODY);
    } catch (e) {
      sendError(res, e.code === 413 ? 413 : 400, 'BAD_REQUEST', '请求格式错误');
      return true;
    }
    const uid = parseUid(body.uid);
    const level = String(body.level || '').trim();
    if (!uid) {
      sendError(res, 400, 'BAD_REQUEST', '请输入合法的 OJ 数字 UID');
      return true;
    }
    if (!LEVELS.has(level)) {
      sendError(res, 400, 'BAD_REQUEST', '身份级别只能是 admin 或 dev');
      return true;
    }
    let result;
    try {
      result = await adminAuth.upsertAdmin(uid, level, body.name);
    } catch (e) {
      sendError(res, e.code === 400 ? 400 : 500, e.code === 400 ? 'BAD_REQUEST' : 'INTERNAL', e.message || '添加失败');
      return true;
    }
    await adminAuth.appendAudit({
      uid: user.uid,
      level: user.level,
      action: result.action,
      target: String(uid),
      detail: { level, previousLevel: result.previousLevel || null }
    });
    sendJson(res, 200, {
      success: true,
      action: result.action,
      dev: result.admins.dev,
      admin: result.admins.admin
    });
    return true;
  }

  const adminsDelete = /^\/admins\/(\d+)$/.exec(sub);
  if (adminsDelete && req.method === 'DELETE') {
    const user = await authenticate(req, res, 'dev');
    if (!user) return true;
    const uid = Number(adminsDelete[1]);
    let result;
    try {
      result = await adminAuth.removeAdmin(uid);
    } catch (e) {
      if (e && e.message === 'immutable_dev') {
        sendError(res, 400, 'BAD_REQUEST', '开发者 991 为内置账号，不可移除');
        return true;
      }
      throw e;
    }
    if (!result.removed) {
      sendError(res, 404, 'NOT_FOUND', '该 UID 不在管理员名单中');
      return true;
    }
    await adminAuth.appendAudit({
      uid: user.uid,
      level: user.level,
      action: 'admin.remove',
      target: String(uid),
      detail: { level: result.removed.level, name: result.removed.name }
    });
    sendJson(res, 200, { success: true, dev: result.admins.dev, admin: result.admins.admin });
    return true;
  }

  /* ---------------- 审计日志（任意管理员） ---------------- */

  if (sub === '/audit' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res);
    if (!user) return true;
    const limit = intParam(url.searchParams.get('limit'), 50, 1, 200);
    const offset = intParam(url.searchParams.get('offset'), 0, 0, 100000);
    const action = String(url.searchParams.get('action') || '').trim();
    const uidRaw = url.searchParams.get('uid');
    const uid = uidRaw === null || uidRaw === '' ? null : parseUid(uidRaw);
    if (uidRaw !== null && uidRaw !== '' && !uid) {
      sendJson(res, 200, { success: true, items: [], total: 0, limit, offset });
      return true;
    }
    const result = await adminAuth.readAudit({ limit, offset, action: action || undefined, uid });
    sendJson(res, 200, { success: true, items: result.items, total: result.total, limit, offset });
    return true;
  }

  /* ---------------- 站点公告 ---------------- */

  if (sub === '/announcement' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res);
    if (!user) return true;
    const announcement = await adminAuth.readAnnouncement();
    sendJson(res, 200, { success: true, announcement });
    return true;
  }

  if (sub === '/announcement' && req.method === 'POST') {
    const user = await authenticate(req, res, 'dev');
    if (!user) return true;
    let body;
    try {
      body = await readJson(req, MAX_BODY);
    } catch (e) {
      sendError(res, e.code === 413 ? 413 : 400, 'BAD_REQUEST', '请求格式错误');
      return true;
    }
    if (typeof body.text !== 'string') {
      sendError(res, 400, 'BAD_REQUEST', '公告内容必须是文本');
      return true;
    }
    if (body.text.length > adminAuth.MAX_ANNOUNCEMENT) {
      sendError(res, 400, 'BAD_REQUEST', `公告最多 ${adminAuth.MAX_ANNOUNCEMENT} 字`);
      return true;
    }
    const announcement = await adminAuth.writeAnnouncement(body.text, user);
    await adminAuth.appendAudit({
      uid: user.uid,
      level: user.level,
      action: 'announcement.update',
      target: 'announcement',
      detail: { length: announcement.text.length }
    });
    sendJson(res, 200, { success: true, announcement });
    return true;
  }

  /* ---------------- 个人备忘录（按 uid 隔离） ---------------- */

  if (sub === '/memo' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res);
    if (!user) return true;
    const memo = await adminAuth.readMemo(user.uid);
    sendJson(res, 200, { success: true, ...memo });
    return true;
  }

  if (sub === '/memo' && req.method === 'POST') {
    const user = await authenticate(req, res);
    if (!user) return true;
    let body;
    try {
      body = await readJson(req, MAX_BODY);
    } catch (e) {
      sendError(res, e.code === 413 ? 413 : 400, 'BAD_REQUEST', '请求格式错误');
      return true;
    }
    if (body.content !== undefined && typeof body.content !== 'string') {
      sendError(res, 400, 'BAD_REQUEST', '备忘录内容格式错误');
      return true;
    }
    const content = typeof body.content === 'string' ? body.content : '';
    if (content.length > adminAuth.MAX_MEMO) {
      sendError(res, 400, 'BAD_REQUEST', `备忘录最多 ${adminAuth.MAX_MEMO} 字`);
      return true;
    }
    const memo = await adminAuth.writeMemo(user.uid, content);
    sendJson(res, 200, { success: true, ...memo });
    return true;
  }

  /* ---------------- 赞助名单（任意管理员可维护） ---------------- */

  if (sub === '/sponsors' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res);
    if (!user) return true;
    const data = sponsorsStore.readSponsors();
    sendJson(res, 200, {
      success: true,
      list: data.list,
      updatedAt: data.updatedAt,
      exists: data.exists,
      source: data.source
    });
    return true;
  }

  if (sub === '/sponsors' && req.method === 'PUT') {
    const user = await authenticate(req, res);
    if (!user) return true;
    let body;
    try {
      body = await readJson(req, MAX_BODY);
    } catch (e) {
      sendError(res, e.code === 413 ? 413 : 400, 'BAD_REQUEST', '请求格式错误');
      return true;
    }
    let result;
    try {
      result = sponsorsStore.writeSponsors(body && body.list);
    } catch (e) {
      if (e && e.code === 'bad_request') {
        sendError(res, 400, 'BAD_REQUEST', e.message);
        return true;
      }
      throw e;
    }
    await adminAuth.appendAudit({
      uid: user.uid,
      level: user.level,
      action: 'sponsors.update',
      target: 'sponsors',
      detail: { count: result.list.length }
    });
    sendJson(res, 200, { success: true, list: result.list, updatedAt: result.updatedAt });
    return true;
  }

  /* ---------------- 赞赏码（任意管理员可维护） ---------------- */

  if (sub === '/donate-qr' && (req.method === 'GET' || req.method === 'HEAD')) {
    const user = await authenticate(req, res);
    if (!user) return true;
    sendJson(res, 200, { success: true, ...sponsorsStore.getDonateQrMeta() });
    return true;
  }

  if (sub === '/donate-qr' && req.method === 'POST') {
    const user = await authenticate(req, res);
    if (!user) return true;
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    let buf = null;
    try {
      if (contentType.includes('application/json')) {
        const body = await readJson(req, MAX_QR_JSON_BODY);
        buf = parseImageDataUrl(body && body.data);
        if (!buf) {
          sendError(res, 400, 'BAD_REQUEST', '请上传 PNG 或 JPEG 图片');
          return true;
        }
      } else if (contentType.startsWith('image/')) {
        buf = await readRawBody(req, MAX_QR_BYTES + 1);
        if (buf.length > MAX_QR_BYTES) {
          sendError(res, 400, 'BAD_REQUEST', '赞赏码图片不能超过 2MB');
          return true;
        }
      } else {
        sendError(res, 400, 'BAD_REQUEST', '请用 image/png、image/jpeg 或 JSON data URL 上传图片');
        return true;
      }
    } catch (e) {
      const tooLarge = e && (e.code === 413 || e.code === 'entity.too.large');
      sendError(res, 400, 'BAD_REQUEST', tooLarge ? '赞赏码图片不能超过 2MB' : '图片上传失败，请重试');
      return true;
    }
    let meta;
    try {
      meta = sponsorsStore.saveDonateQr(buf);
    } catch (e) {
      if (e && e.code === 'bad_request') {
        sendError(res, 400, 'BAD_REQUEST', e.message);
        return true;
      }
      throw e;
    }
    await adminAuth.appendAudit({
      uid: user.uid,
      level: user.level,
      action: 'donate-qr.update',
      target: 'donate-qr',
      detail: { mime: meta.mime, size: meta.size }
    });
    sendJson(res, 200, { success: true, ...meta });
    return true;
  }

  if (sub === '/donate-qr' && req.method === 'DELETE') {
    const user = await authenticate(req, res);
    if (!user) return true;
    const result = sponsorsStore.deleteDonateQr();
    await adminAuth.appendAudit({
      uid: user.uid,
      level: user.level,
      action: 'donate-qr.delete',
      target: 'donate-qr',
      detail: { removed: result.removed }
    });
    sendJson(res, 200, { success: true, removed: result.removed });
    return true;
  }

  sendError(res, 404, 'NOT_FOUND', '接口不存在');
  return true;
}

module.exports = { handle, buildSummary };
