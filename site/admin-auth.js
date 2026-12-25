'use strict';

/**
 * 后台身份与数据层（管理控制台共用）
 *
 * 身份模型（两级）：
 *   dev   开发者，最高权限：全部后台功能 + 管理员名单管理
 *   admin 管理员：除「管理员管理」外的全部后台功能
 *
 * 数据文件（默认 site/data/admin/，可用 ADMIN_DATA_DIR 覆盖）：
 *   admins.json / audit.jsonl / announcement.json / memo-<uid>.json
 */

const fsp = require('fs').promises;
const path = require('path');
const { sendJson, readJson } = require('./lib/http');
const { atomicWrite } = require('./lib/fs-store');

const DATA_DIR = process.env.ADMIN_DATA_DIR || path.join(__dirname, 'data', 'admin');
const ADMINS_FILE = path.join(DATA_DIR, 'admins.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');
const ANNOUNCEMENT_FILE = path.join(DATA_DIR, 'announcement.json');

const OJ_BASE_URL = String(process.env.OJ_BASE_URL || 'http://127.0.0.1:5283').replace(/\/+$/, '');
const OJ_TIMEOUT_MS = Math.max(300, Number(process.env.OJ_TIMEOUT_MS) || 3000);

const DEV_UID = 991; // 内置开发者，永远不可移除
const INITIAL_ADMIN_UID = 1;
const LEVELS = ['dev', 'admin'];
const MAX_ANNOUNCEMENT = 5000;
const MAX_MEMO = 50000;
const MAX_AUDIT_LINES = 5000;

/* ------------------------------------------------------------------ 基础工具 */

function errorPayload(code, message) {
  return { success: false, error: { code, message } };
}

function sendError(res, status, code, message) {
  sendJson(res, status, errorPayload(code, message));
}

function toIso(value) {
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return new Date().toISOString();
}

function badReqError(code) {
  return Object.assign(new Error(code), { code: 400 });
}

/* ------------------------------------------------------------------ 管理员名单 */

let adminsCache = null;
let adminsCacheMtime = 0;
let adminsWriteChain = Promise.resolve();

function defaultAdmins() {
  const now = new Date().toISOString();
  return {
    dev: [{ uid: DEV_UID, name: '7FA4 官方', addedAt: now }],
    admin: [{ uid: INITIAL_ADMIN_UID, name: 'UID 1', addedAt: now }],
    updatedAt: now
  };
}

function normalizeEntry(entry) {
  const raw = entry && typeof entry === 'object' ? entry : { uid: entry };
  const uid = Number(raw.uid);
  if (!Number.isInteger(uid) || uid <= 0) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : `UID ${uid}`;
  return { uid, name, addedAt: raw.addedAt ? toIso(raw.addedAt) : null };
}

/** 把任意（可能损坏的）输入归一成 {dev,admin,updatedAt}，并保证 991 一定在 dev。 */
function normalizeAdmins(raw) {
  const now = new Date().toISOString();
  const out = { dev: [], admin: [], updatedAt: raw && typeof raw.updatedAt === 'string' ? toIso(raw.updatedAt) : now };
  const seen = new Set();
  const addTo = (list, entry) => {
    const item = normalizeEntry(entry);
    if (!item || seen.has(item.uid)) return;
    if (!item.addedAt) item.addedAt = now;
    seen.add(item.uid);
    list.push(item);
  };
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.dev)) for (const e of raw.dev) addTo(out.dev, e);
    if (Array.isArray(raw.admin)) for (const e of raw.admin) addTo(out.admin, e);
  }
  let devEntry = out.dev.find((e) => e.uid === DEV_UID);
  if (!devEntry) {
    const idx = out.admin.findIndex((e) => e.uid === DEV_UID);
    devEntry = idx >= 0 ? out.admin.splice(idx, 1)[0] : { uid: DEV_UID, name: '7FA4 官方', addedAt: now };
    if (!devEntry.name || devEntry.name === `UID ${DEV_UID}`) devEntry.name = '7FA4 官方';
    out.dev.unshift(devEntry);
  }
  if (out.dev[0].uid !== DEV_UID) {
    out.dev = [devEntry, ...out.dev.filter((e) => e.uid !== DEV_UID)];
  }
  return out;
}

function publicAdmins(admins) {
  const map = (list) => list.map((e) => ({ uid: e.uid, name: e.name, addedAt: e.addedAt }));
  return { dev: map(admins.dev), admin: map(admins.admin) };
}

async function readAdminsRaw() {
  let mtime = 0;
  try {
    mtime = (await fsp.stat(ADMINS_FILE)).mtimeMs;
  } catch {
    const healed = defaultAdmins();
    await writeAdmins(healed).catch(() => {});
    adminsCache = healed;
    adminsCacheMtime = 0;
    return healed;
  }
  if (adminsCache && mtime === adminsCacheMtime) return adminsCache;

  let parsed = null;
  try {
    parsed = JSON.parse(await fsp.readFile(ADMINS_FILE, 'utf8'));
  } catch (e) {
    console.warn('[admin] admins.json 读取失败，已按默认名单自愈：', e.message);
  }
  const normalized = normalizeAdmins(parsed);
  const needsHeal =
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.dev) ||
    !Array.isArray(parsed.admin) ||
    !parsed.dev.some((e) => Number(e && typeof e === 'object' ? e.uid : e) === DEV_UID);
  if (needsHeal) await writeAdmins(normalized).catch(() => {});
  adminsCache = normalized;
  try {
    adminsCacheMtime = (await fsp.stat(ADMINS_FILE)).mtimeMs;
  } catch {
    adminsCacheMtime = 0;
  }
  return normalized;
}

function writeAdmins(admins) {
  const task = adminsWriteChain.then(async () => {
    const payload = { dev: admins.dev, admin: admins.admin, updatedAt: new Date().toISOString() };
    await atomicWrite(ADMINS_FILE, JSON.stringify(payload, null, 2) + '\n');
    adminsCache = payload;
    try {
      adminsCacheMtime = (await fsp.stat(ADMINS_FILE)).mtimeMs;
    } catch {
      adminsCacheMtime = 0;
    }
    return payload;
  });
  adminsWriteChain = task.catch((e) => console.error('[admin] 管理员名单写入失败', e));
  return task;
}

async function readAdmins() {
  await adminsWriteChain;
  return readAdminsRaw();
}

async function getAdminIdentity(uid) {
  const id = Number(uid);
  if (!Number.isInteger(id) || id <= 0) return { level: null, entry: null };
  const admins = await readAdmins();
  const dev = admins.dev.find((e) => e.uid === id);
  if (dev) return { level: 'dev', entry: dev };
  const admin = admins.admin.find((e) => e.uid === id);
  if (admin) return { level: 'admin', entry: admin };
  return { level: null, entry: null };
}

async function upsertAdmin(uid, level, name) {
  const id = Number(uid);
  if (!Number.isInteger(id) || id <= 0) throw badReqError('invalid_uid');
  if (!LEVELS.includes(level)) throw badReqError('invalid_level');
  if (id === DEV_UID && level !== 'dev') throw badReqError('immutable_dev');
  const admins = await readAdmins();
  const previous = admins.dev.find((e) => e.uid === id) || admins.admin.find((e) => e.uid === id) || null;
  const previousLevel = admins.dev.some((e) => e.uid === id) ? 'dev' : admins.admin.some((e) => e.uid === id) ? 'admin' : null;
  const entry = {
    uid: id,
    name: name && String(name).trim() ? String(name).trim().slice(0, 80) : previous?.name || `UID ${id}`,
    addedAt: previous?.addedAt || new Date().toISOString()
  };
  admins.dev = admins.dev.filter((e) => e.uid !== id);
  admins.admin = admins.admin.filter((e) => e.uid !== id);
  (level === 'dev' ? admins.dev : admins.admin).push(entry);
  admins.dev.sort((a, b) => (a.uid === DEV_UID ? -1 : b.uid === DEV_UID ? 1 : 0));
  await writeAdmins(admins);
  return { admins, action: previous ? 'admin.update' : 'admin.add', previousLevel };
}

async function removeAdmin(uid) {
  const id = Number(uid);
  if (!Number.isInteger(id) || id <= 0) throw badReqError('invalid_uid');
  if (id === DEV_UID) throw badReqError('immutable_dev');
  const admins = await readAdmins();
  const before = admins.dev.length + admins.admin.length;
  admins.dev = admins.dev.filter((e) => e.uid !== id);
  admins.admin = admins.admin.filter((e) => e.uid !== id);
  const removed = before !== admins.dev.length + admins.admin.length;
  if (removed) await writeAdmins(admins);
  return { admins, removed };
}

/* ------------------------------------------------------------------ 审计日志 */

let auditWriteChain = Promise.resolve();

function appendAudit(entry) {
  const record = {
    ts: new Date().toISOString(),
    uid: Number(entry && entry.uid) || 0,
    level: entry && entry.level ? String(entry.level) : 'admin',
    action: String((entry && entry.action) || 'unknown'),
    target: entry && entry.target !== undefined && entry.target !== null ? String(entry.target) : null,
    detail: entry && entry.detail && typeof entry.detail === 'object' ? entry.detail : {}
  };
  const line = JSON.stringify(record) + '\n';
  const task = auditWriteChain.then(async () => {
    await fsp.mkdir(DATA_DIR, { recursive: true });
    await fsp.appendFile(AUDIT_FILE, line, 'utf8');
  });
  auditWriteChain = task.catch((e) => console.error('[admin] 审计日志写入失败', e.message));
  return task;
}

async function readAudit(options = {}) {
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 50));
  const offset = Math.max(0, Number(options.offset) || 0);
  const action = options.action ? String(options.action) : '';
  const uid = options.uid !== undefined && options.uid !== null && options.uid !== '' ? Number(options.uid) : null;

  let raw = '';
  try {
    raw = await fsp.readFile(AUDIT_FILE, 'utf8');
  } catch {
    return { items: [], total: 0 };
  }
  const lines = raw.split('\n').filter((l) => l.trim());
  const records = [];
  for (let i = lines.length - 1; i >= 0 && records.length <= MAX_AUDIT_LINES; i--) {
    try {
      const rec = JSON.parse(lines[i]);
      if (!rec || typeof rec !== 'object') continue;
      if (action && rec.action !== action) continue;
      if (uid !== null && Number(rec.uid) !== uid) continue;
      records.push(rec);
    } catch {
      /* 跳过损坏行 */
    }
  }
  return { items: records.slice(offset, offset + limit), total: records.length };
}

/* -------------------------------------------------------------- 公告与备忘录 */

async function readJsonOrNull(filePath) {
  try { return JSON.parse(await fsp.readFile(filePath, 'utf8')); } catch { return null; }
}

async function readAnnouncement() {
  const parsed = await readJsonOrNull(ANNOUNCEMENT_FILE);
  const by = Number(parsed?.updatedBy);
  return {
    text: typeof parsed?.text === 'string' ? parsed.text : '',
    updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
    updatedBy: Number.isInteger(by) && by > 0 ? by : null,
    updatedByName: typeof parsed?.updatedByName === 'string' ? parsed.updatedByName : ''
  };
}

async function writeAnnouncement(text, actor) {
  if (typeof text !== 'string') throw badReqError('invalid_text');
  if (text.length > MAX_ANNOUNCEMENT) throw badReqError('too_long');
  const next = {
    text,
    updatedAt: new Date().toISOString(),
    updatedBy: actor ? Number(actor.uid) || null : null,
    updatedByName: actor && actor.name ? String(actor.name) : ''
  };
  await atomicWrite(ANNOUNCEMENT_FILE, JSON.stringify(next, null, 2) + '\n');
  return next;
}

function memoFileFor(uid) {
  const id = Number(uid);
  return path.join(DATA_DIR, `memo-${Number.isInteger(id) && id > 0 ? id : 0}.json`);
}

async function readMemo(uid) {
  const parsed = await readJsonOrNull(memoFileFor(uid));
  return {
    content: typeof parsed?.content === 'string' ? parsed.content : '',
    updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null
  };
}

async function writeMemo(uid, content) {
  if (typeof content !== 'string') throw badReqError('invalid_content');
  if (content.length > MAX_MEMO) throw badReqError('too_long');
  const next = { content, updatedAt: new Date().toISOString() };
  await atomicWrite(memoFileFor(uid), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/* ------------------------------------------------------------------ OJ 身份验证 */

async function verifyOjLogin(req) {
  const cookie = req && req.headers ? String(req.headers.cookie || '').trim() : '';
  if (!cookie) return { ok: false, status: 401, code: 'UNAUTHORIZED', message: '请先登录 7FA4 OJ' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OJ_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${OJ_BASE_URL}/chat/info`, {
      method: 'GET',
      headers: { Cookie: cookie, Accept: 'application/json' },
      signal: controller.signal
    });
  } catch {
    return { ok: false, status: 503, code: 'OJ_UNAVAILABLE', message: '无法连接 OJ 验证身份' };
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'OJ 登录态已失效，请重新登录' };
  }
  if (!response.ok) return { ok: false, status: 503, code: 'OJ_UNAVAILABLE', message: '无法连接 OJ 验证身份' };

  let data;
  try {
    data = await response.json();
  } catch {
    return { ok: false, status: 503, code: 'OJ_UNAVAILABLE', message: 'OJ 返回了无法解析的响应' };
  }
  const ojUser = data && data.success !== false ? data.user : null;
  const uid = Number(ojUser && ojUser.id);
  if (!Number.isInteger(uid) || uid <= 0) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'OJ 登录态无效，请重新登录' };
  }
  const name =
    String(ojUser.nickname || ojUser.real_name || ojUser.uid || uid).trim().slice(0, 80) || `UID ${uid}`;
  return { ok: true, uid, name, user: ojUser };
}

async function requireAdmin(req, options = {}) {
  const oj = await verifyOjLogin(req);
  if (!oj.ok) return oj;
  const { level, entry } = await getAdminIdentity(oj.uid);
  if (!level) return { ok: false, status: 403, code: 'FORBIDDEN', message: '当前 OJ 账号没有后台权限' };
  if (options.level === 'dev' && level !== 'dev') {
    return { ok: false, status: 403, code: 'FORBIDDEN', message: '该操作仅限开发者（dev）' };
  }
  return { ok: true, user: { uid: oj.uid, name: oj.name || entry?.name || `UID ${oj.uid}`, level } };
}

/* ------------------------------------------------------------------ 启动自愈 */

fsp.mkdir(DATA_DIR, { recursive: true })
  .then(() => readAdmins())
  .then(() => {
    const a = adminsCache;
    const count = a ? a.dev.length + a.admin.length : 0;
    console.log(`[admin] 管理员名单就绪：dev=${a ? a.dev.length : 0} admin=${a ? a.admin.length : 0}（共 ${count} 人）`);
  })
  .catch((e) => console.warn('[admin] 初始化管理员数据失败（将继续以兜底逻辑运行）：', e.message));

module.exports = {
  DATA_DIR, ADMINS_FILE, AUDIT_FILE, ANNOUNCEMENT_FILE, DEV_UID, MAX_ANNOUNCEMENT, MAX_MEMO,
  sendJson, errorPayload, sendError, readJson, readAdmins, publicAdmins, getAdminIdentity,
  upsertAdmin, removeAdmin, appendAudit, readAudit, readAnnouncement, writeAnnouncement,
  readMemo, writeMemo, verifyOjLogin, requireAdmin
};
