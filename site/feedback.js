'use strict';

/**
 * 反馈系统（用户端提交 + 后台查看）
 *
 * 路由（Caddy 已剥掉 /7fa4-chat 前缀）：
 *   POST   /api/feedback                            提交反馈（JSON，截图 base64 内嵌，可选）
 *   GET    /api/feedback/admin/list                 查看全部反馈（需 OJ 后台身份）
 *   POST   /api/feedback/admin/status               标记已处理 / 恢复待处理
 *   POST   /api/feedback/admin/delete               删除指定反馈及附件
 *   DELETE /api/feedback/admin/item/:id             删除指定反馈及附件（REST 风格）
 *   GET    /api/feedback/admin/memo                 读取当前管理员个人备忘录（按 uid 隔离）
 *   POST   /api/feedback/admin/memo                 保存当前管理员个人备忘录（按 uid 隔离）
 *   GET    /api/feedback/admin/attachment/:id/:file 查看截图
 *   GET    /feedback                                提交页
 *   GET    /admin                                   管理控制台（/feedback/admin 同）
 *
 * 存储：data/feedback/items.json + data/feedback/attachments/<id>/*
 */

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const adminAuth = require('./admin-auth');
const { sendJson, sendText, readJson, rewriteAssetPrefix } = require('./lib/http');
const { createJsonStore } = require('./lib/fs-store');
const { safeJoin } = require('./lib/path-guard');

const DATA_DIR = process.env.FEEDBACK_DIR || path.join(__dirname, 'data', 'feedback');
const ITEMS_FILE = path.join(DATA_DIR, 'items.json');
const ATTACH_DIR = path.join(DATA_DIR, 'attachments');
const PUBLIC_DIR = path.join(__dirname, 'public', 'feedback');

const MAX_BODY = 12 * 1024 * 1024;
const MAX_CONTENT = 4000;
const MAX_CONTACT = 120;
const MAX_MEMO = adminAuth.MAX_MEMO;
const MAX_SHOTS = 3;
const MAX_SHOT_BYTES = 3 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]+$/;

const PLATFORMS = new Set(['windows', 'linux', 'web', 'macos', 'android', 'unknown']);
const IMAGE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };

/* ------------------------------------------------------------------ 存储 */

const itemsStore = createJsonStore(ITEMS_FILE, {
  defaultItems: [],
  parse: (parsed) => (Array.isArray(parsed) ? parsed : []),
  serialize: (next) => JSON.stringify(next, null, 2),
  onError: (e) => console.error('[feedback] 写入失败', e)
});

const readItems = () => itemsStore.read();

/* ------------------------------------------------------------------ 限流与 IP */

function clientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (isLoopback) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) {
      const parts = String(fwd).split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return remote || 'unknown';
}

const rate = new Map();
function allowSubmit(ip) {
  const now = Date.now();
  const hit = rate.get(ip);
  if (!hit || now > hit.resetAt) {
    rate.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return true;
  }
  if (hit.count >= 5) return false;
  hit.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, v] of rate) if (now > v.resetAt) rate.delete(ip);
}, 5 * 60 * 1000).unref?.();

async function requireAdmin(req, res, level) {
  const auth = await adminAuth.requireAdmin(req, level ? { level } : {});
  if (!auth.ok) {
    adminAuth.sendError(res, auth.status, auth.code, auth.message);
    return null;
  }
  return auth.user;
}

/* -------------------------------------------------------------- 提交与删除 */

async function readJsonOrError(req, res, limit, tooLargeMsg) {
  try {
    return await readJson(req, limit);
  } catch (e) {
    const is413 = e && e.code === 413;
    sendJson(res, is413 ? 413 : 400, { ok: false, error: is413 ? tooLargeMsg : '请求格式错误' });
    return null;
  }
}

async function submitFeedback(req, res) {
  const ip = clientIp(req);
  if (!allowSubmit(ip)) {
    sendJson(res, 429, { ok: false, error: '提交太频繁了，请过一会儿再试' });
    return;
  }

  const body = await readJsonOrError(req, res, MAX_BODY, '内容太大');
  if (!body) return;

  const content = String(body.content || '').trim();
  if (!content) {
    sendJson(res, 400, { ok: false, error: '反馈内容不能为空' });
    return;
  }
  if (content.length > MAX_CONTENT) {
    sendJson(res, 400, { ok: false, error: `反馈内容最多 ${MAX_CONTENT} 字` });
    return;
  }

  const platformRaw = String(body.platform || '').toLowerCase();
  const platform = PLATFORMS.has(platformRaw) ? platformRaw : 'unknown';
  const id = 'f' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

  const attachments = [];
  const shots = Array.isArray(body.screenshots) ? body.screenshots.slice(0, MAX_SHOTS) : [];
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i] || {};
    const type = String(shot.type || '').toLowerCase();
    if (!IMAGE_TYPES[type]) continue;
    let buf;
    try {
      buf = Buffer.from(String(shot.data || '').replace(/^data:[^,]*,/, ''), 'base64');
    } catch {
      continue;
    }
    if (!buf.length || buf.length > MAX_SHOT_BYTES) continue;
    const dir = path.join(ATTACH_DIR, id);
    await fsp.mkdir(dir, { recursive: true });
    const file = `shot-${i + 1}${IMAGE_TYPES[type]}`;
    await fsp.writeFile(path.join(dir, file), buf);
    attachments.push({ file, type, size: buf.length, name: String(shot.name || file).slice(0, 120) });
  }

  const item = {
    id,
    createdAt: new Date().toISOString(),
    platform,
    version: String(body.version || '').slice(0, 40),
    contact: String(body.contact || '').slice(0, MAX_CONTACT),
    page: String(body.page || '').slice(0, 200),
    ua: String(req.headers['user-agent'] || '').slice(0, 300),
    ip,
    content,
    status: 'new',
    attachments
  };

  await itemsStore.update((items) => [item, ...items]);
  console.log(`[feedback] 新反馈 ${id} platform=${platform} shots=${attachments.length}`);
  sendJson(res, 200, { ok: true, id });
}

async function deleteFeedbackItem(res, rawId, actor) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!ID_RE.test(id)) {
    sendJson(res, 400, { ok: false, error: 'invalid_id' });
    return;
  }
  let remaining = null;
  const { changed } = await itemsStore.update((items) => {
    const next = items.filter((it) => it.id !== id);
    if (next.length === items.length) return undefined;
    remaining = next;
    return next;
  });
  if (!changed) {
    sendJson(res, 404, { ok: false, error: 'not_found' });
    return;
  }
  const targetDir = safeJoin(ATTACH_DIR, id);
  if (targetDir && targetDir !== path.resolve(ATTACH_DIR)) {
    await fsp.rm(targetDir, { recursive: true, force: true });
  }
  if (actor) {
    adminAuth.appendAudit({
      uid: actor.uid,
      level: actor.level,
      action: 'feedback.delete',
      target: id,
      detail: { total: remaining.length }
    });
  }
  console.log(`[feedback] 删除反馈 ${id} by uid=${actor ? actor.uid : '?'}`);
  sendJson(res, 200, {
    ok: true,
    id,
    total: remaining.length,
    newCount: remaining.filter((it) => it.status !== 'handled').length
  });
}

/* ---------------------------------------------------------- 管理端接口 */

async function adminApi(req, res, pathname) {
  const sub = pathname.slice('/api/feedback/admin'.length) || '/';

  if (sub === '/login' || sub === '/logout') {
    adminAuth.sendError(res, 404, 'NOT_FOUND', '口令登录已下线，请使用 7FA4 OJ 登录态访问');
    return;
  }

  const actor = await requireAdmin(req, res);
  if (!actor) return;

  if (sub === '/list' && (req.method === 'GET' || req.method === 'HEAD')) {
    const items = await readItems();
    sendJson(res, 200, {
      ok: true,
      total: items.length,
      newCount: items.filter((it) => it.status !== 'handled').length,
      items: items.map((it) => ({
        ...it,
        attachments: (it.attachments || []).map((a) => ({
          ...a,
          url: `/api/feedback/admin/attachment/${encodeURIComponent(it.id)}/${encodeURIComponent(a.file)}`
        }))
      }))
    });
    return;
  }

  if (sub === '/status' && req.method === 'POST') {
    const body = await readJsonOrError(req, res, 8 * 1024, '内容太大');
    if (!body) return;
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!ID_RE.test(id)) {
      sendJson(res, 400, { ok: false, error: 'invalid_id' });
      return;
    }
    const status = body.status === 'handled' ? 'handled' : 'new';
    const { changed } = await itemsStore.update((items) => {
      if (!items.some((it) => it.id === id)) return undefined;
      return items.map((it) => (it.id === id ? { ...it, status } : it));
    });
    if (!changed) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    adminAuth.appendAudit({
      uid: actor.uid,
      level: actor.level,
      action: 'feedback.status',
      target: id,
      detail: { status }
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (sub === '/delete' && req.method === 'POST') {
    const body = await readJsonOrError(req, res, 8 * 1024, '内容太大');
    if (!body) return;
    await deleteFeedbackItem(res, body.id, actor);
    return;
  }

  const itemMatch = /^\/item\/([^/]+)$/.exec(sub);
  if (itemMatch && req.method === 'DELETE') {
    let decodedId = '';
    try {
      decodedId = decodeURIComponent(itemMatch[1]);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_id' });
      return;
    }
    await deleteFeedbackItem(res, decodedId, actor);
    return;
  }

  if (sub === '/memo' && (req.method === 'GET' || req.method === 'HEAD')) {
    const memo = await adminAuth.readMemo(actor.uid);
    sendJson(res, 200, { ok: true, content: memo.content, updatedAt: memo.updatedAt });
    return;
  }

  if (sub === '/memo' && req.method === 'POST') {
    const body = await readJsonOrError(req, res, 512 * 1024, '备忘录内容太大');
    if (!body) return;
    if (body.content !== undefined && typeof body.content !== 'string') {
      sendJson(res, 400, { ok: false, error: '备忘录内容格式错误' });
      return;
    }
    const content = typeof body.content === 'string' ? body.content : '';
    if (content.length > MAX_MEMO) {
      sendJson(res, 400, { ok: false, error: `备忘录最多 ${MAX_MEMO} 字` });
      return;
    }
    const saved = await adminAuth.writeMemo(actor.uid, content);
    sendJson(res, 200, { ok: true, content: saved.content, updatedAt: saved.updatedAt });
    return;
  }

  const attMatch = /^\/attachment\/([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+)$/.exec(sub);
  if (attMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const items = await readItems();
    const item = items.find((it) => it.id === attMatch[1]);
    const meta = item && (item.attachments || []).find((a) => a.file === attMatch[2]);
    const abs = meta ? safeJoin(ATTACH_DIR, path.join(item.id, meta.file)) : null;
    if (!meta || !abs) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    try {
      const buf = await fsp.readFile(abs);
      res.writeHead(200, {
        'Content-Type': meta.type,
        'Content-Length': buf.length,
        'Cache-Control': 'private, max-age=3600'
      });
      res.end(buf);
    } catch {
      sendJson(res, 404, { ok: false, error: 'not_found' });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not_found' });
}

/* ---------------------------------------------------------------- 页面与入口 */

async function servePage(res, file, pathname) {
  try {
    const raw = await fsp.readFile(path.join(PUBLIC_DIR, file), 'utf8');
    sendText(res, 200, rewriteAssetPrefix(raw, pathname), 'text/html; charset=utf-8', {
      'Cache-Control': 'no-cache'
    });
  } catch {
    sendText(res, 404, 'Not Found', 'text/plain; charset=utf-8', { 'Cache-Control': 'no-cache' });
  }
}

async function handle(req, res, pathname) {
  if (pathname === '/api/feedback' && (req.method === 'POST' || req.method === 'OPTIONS')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return true;
    }
    await submitFeedback(req, res);
    return true;
  }
  if (pathname.startsWith('/api/feedback/admin')) {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST' && req.method !== 'DELETE') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    await adminApi(req, res, pathname);
    return true;
  }
  if (pathname === '/feedback' || pathname === '/feedback/' || pathname === '/feedback/index.html') {
    await servePage(res, 'index.html', pathname);
    return true;
  }
  if (
    pathname === '/admin' ||
    pathname === '/admin/' ||
    pathname === '/feedback/admin' ||
    pathname === '/feedback/admin/' ||
    pathname === '/feedback/admin.html'
  ) {
    await servePage(res, 'admin.html', pathname);
    return true;
  }
  return false;
}

module.exports = { handle, DATA_DIR, readItems };
