'use strict';

/**
 * 7FA4 Chat 官方工具商店与审核后台（Tool Store & Admin Review）
 *
 * 数据目录：site/data/tools/（可通过 TOOLS_DATA_DIR 覆盖）
 *   - catalog.json          已上架 / 已下架工具目录
 *   - submissions.json      待审 / 已驳回提交队列
 *   - logs.json             审核与发布审计日志
 *   - packages/<id>/<v>.zip 已上架工具静态包
 *   - submissions/<file>    待审/驳回工具静态包
 *   - .secret               开发者临时令牌 HMAC 密钥
 *
 * 公开接口：
 *   GET  /api/tools/catalog                 目录检索（q, category, sort=downloads|updated|recommended）
 *   GET  /api/tools/:id                     工具详情（含 readme / changelog）
 *   GET  /api/tools/:id/download            流式下载 .zip 并累计下载量
 *   GET  /api/tools/:id/icon                读取工具图标（若包内含图标文件）
 *
 * 开发者接口（OJ 登录态 / X-Dev-Token / Authorization Bearer / X-OJ-Uid）：
 *   POST /api/tools/dev/token               本地/开发模式签发开发者令牌
 *   POST /api/tools/submit                  上传 .zip（raw binary / multipart / base64 JSON）
 *   GET  /api/tools/my                      查询当前作者的提交与已上架工具
 *
 * 管理员接口（7FA4 OJ 登录态 + 管理员名单，dev/admin 均可）：
 *   GET    /api/tools/admin/queue           待审、驳回与线上目录总览
 *   POST   /api/tools/admin/:id/approve     审核通过并上架
 *   POST   /api/tools/admin/:id/reject      驳回（必须提供 reason）
 *   POST   /api/tools/admin/:id/takedown    下架
 *   POST   /api/tools/admin/:id/restore     恢复上架
 *   DELETE /api/tools/admin/:id             永久删除工具及包文件
 *   GET    /api/tools/admin/logs            审计日志
 *
 * 依赖：仅 Node 内置模块（fs, path, crypto, zlib）+ site/admin-auth.js。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const adminAuth = require('./admin-auth');

const DATA_DIR = process.env.TOOLS_DATA_DIR || path.join(__dirname, 'data', 'tools');
const CATALOG_FILE = path.join(DATA_DIR, 'catalog.json');
const SUBMISSIONS_FILE = path.join(DATA_DIR, 'submissions.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const PACKAGES_DIR = path.join(DATA_DIR, 'packages');
const SUBMISSIONS_DIR = path.join(DATA_DIR, 'submissions');
const SECRET_FILE = path.join(DATA_DIR, '.secret');

const OFFICIAL_AUTHOR_ID = 991;
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 120 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_LOGS = 1000;

const TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

const ICON_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

/* ------------------------------------------------------------------ JSON 存储 */

function createJsonStore(filePath, defaultItems = []) {
  let cache = null;
  let cacheMtime = 0;
  let writeChain = Promise.resolve();

  async function readRaw() {
    let mtime = 0;
    try {
      mtime = (await fsp.stat(filePath)).mtimeMs;
    } catch {
      cache = [...defaultItems];
      cacheMtime = 0;
      return cache;
    }
    if (cache && mtime === cacheMtime) return cache;
    try {
      const text = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) cache = parsed;
      else if (parsed && Array.isArray(parsed.items)) cache = parsed.items;
      else cache = [...defaultItems];
    } catch {
      cache = [...defaultItems];
    }
    cacheMtime = mtime;
    return cache;
  }

  async function read() {
    await writeChain;
    return readRaw();
  }

  function update(mutator) {
    const task = writeChain.then(async () => {
      const items = await readRaw();
      const next = await mutator(items);
      if (next === undefined) return { changed: false, items };
      cache = next;
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ items: next }, null, 2));
      await fsp.rename(tmp, filePath);
      try {
        cacheMtime = (await fsp.stat(filePath)).mtimeMs;
      } catch {
        cacheMtime = 0;
      }
      return { changed: true, items: next };
    });
    writeChain = task.catch((e) => console.error('[tools-store] 写入失败:', filePath, e));
    return task;
  }

  return { read, update };
}

const catalogStore = createJsonStore(CATALOG_FILE);
const submissionsStore = createJsonStore(SUBMISSIONS_FILE);
const logsStore = createJsonStore(LOGS_FILE);

async function appendLog(entry) {
  const record = {
    id: 'tl_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
    timestamp: new Date().toISOString(),
    ...entry
  };
  await logsStore.update((items) => [record, ...items].slice(0, MAX_LOGS));
  return record;
}

/* ------------------------------------------------------------------ 密钥与工具函数 */

async function getSecret() {
  try {
    return (await fsp.readFile(SECRET_FILE, 'utf8')).trim();
  } catch {
    const secret = crypto.randomBytes(32).toString('hex');
    await fsp.mkdir(DATA_DIR, { recursive: true });
    await fsp.writeFile(SECRET_FILE, secret, { mode: 0o600 });
    return secret;
  }
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sendJson(res, status, payload, extraHeaders) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...(extraHeaders || {})
  });
  res.end(body);
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Dev-Token, X-OJ-Uid, X-OJ-Username, X-Admin-Password'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

function parseSemver(v) {
  const m = SEMVER_RE.exec(String(v || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] || ''
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

function safeJoin(baseDir, relPath) {
  const normalized = path.normalize(String(relPath || '')).replace(/^([/\\])+/, '');
  const abs = path.resolve(baseDir, normalized);
  const baseResolved = path.resolve(baseDir);
  if (!abs.startsWith(baseResolved + path.sep) && abs !== baseResolved) return null;
  return abs;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
      }
    }
  }
  return out;
}

function readBodyBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.resume();
        reject(Object.assign(new Error('body_too_large'), { code: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
  });
}

async function readJsonBody(req, limit = MAX_JSON_BYTES) {
  const buf = await readBodyBuffer(req, limit);
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('bad_json'), { code: 400 });
  }
}

/* ------------------------------------------------------------------ 纯 JS ZIP 读写 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sanitizeZipEntryPath(rawName) {
  const name = String(rawName || '');
  if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/')) {
    return null;
  }
  const parts = name.split('/');
  if (parts.some((p) => p === '..' || p === '.')) return null;
  return parts.filter(Boolean).join('/');
}

function parseZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw Object.assign(new Error('无效的 ZIP 文件'), { code: 400 });
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw Object.assign(new Error('ZIP 文件缺少中央目录结束标记'), { code: 400 });
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw Object.assign(new Error(`ZIP 文件条目过多（上限 ${MAX_ZIP_ENTRIES}）`), { code: 400 });
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw Object.assign(new Error('ZIP 中央目录损坏'), { code: 400 });
  }

  const entries = new Map();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw Object.assign(new Error('ZIP 中央目录头损坏'), { code: 400 });
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const lfhOffset = buf.readUInt32LE(pos + 42);

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) continue;

    const cleanName = sanitizeZipEntryPath(rawName);
    if (!cleanName) {
      throw Object.assign(new Error(`ZIP 包含非法路径: ${rawName}`), { code: 400 });
    }

    if (lfhOffset + 30 > buf.length || buf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      throw Object.assign(new Error('ZIP 本地文件头损坏'), { code: 400 });
    }
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compressedSize > buf.length) {
      throw Object.assign(new Error('ZIP 数据区越界'), { code: 400 });
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw Object.assign(new Error('ZIP 解压后体积超出上限'), { code: 413 });
    }

    const compressed = buf.subarray(dataStart, dataStart + compressedSize);
    let content;
    if (method === 0) {
      content = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        content = zlib.inflateRawSync(compressed);
      } catch {
        throw Object.assign(new Error(`ZIP 条目解压失败: ${cleanName}`), { code: 400 });
      }
    } else {
      throw Object.assign(new Error(`不支持的 ZIP 压缩方式 (${method}): ${cleanName}`), { code: 400 });
    }
    entries.set(cleanName, content);
  }

  return entries;
}

function buildZip(entriesMap) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [relPath, rawBuf] of entriesMap.entries()) {
    const content = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
    const nameBuf = Buffer.from(relPath, 'utf8');
    const crc = crc32(content);
    const deflated = zlib.deflateRawSync(content);
    const useDeflate = deflated.length < content.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : content;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(content.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(content.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entriesMap.size, 8);
  eocd.writeUInt16LE(entriesMap.size, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/* ------------------------------------------------------------------ 鉴权 */

async function signDevPayload(payloadObj) {
  const secret = await getSecret();
  const b64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
  return `${b64}.${mac}`;
}

async function verifyDevToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot > 0) {
    const b64 = token.slice(0, dot);
    const mac = token.slice(dot + 1);
    const secret = await getSecret();
    const expected = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      try {
        const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
        const uid = Number(parsed.uid);
        if (Number.isInteger(uid) && uid > 0 && (!parsed.exp || parsed.exp > Date.now())) {
          return { uid, name: String(parsed.name || `UID ${uid}`) };
        }
      } catch {
        return null;
      }
    }
  }
  if (process.env.TOOLS_ALLOW_DEV_TOKEN !== '0') {
    const m = /^(?:uid:)?(\d+)(?::(.+))?$/i.exec(token.trim());
    if (m) {
      const uid = Number(m[1]);
      if (Number.isInteger(uid) && uid > 0) {
        return { uid, name: m[2] ? m[2].trim() : uid === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${uid}` };
      }
    }
  }
  return null;
}

async function resolveDeveloper(req) {
  const devTokenHeader = req.headers['x-dev-token'];
  if (devTokenHeader) {
    const dev = await verifyDevToken(String(devTokenHeader));
    if (dev) return dev;
  }

  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const dev = await verifyDevToken(auth.slice(7).trim());
    if (dev) return dev;
  }

  const cookies = parseCookies(req);
  const cookieToken = cookies['7fa4_dev_token'] || cookies['oj_session'];
  if (cookieToken) {
    const dev = await verifyDevToken(cookieToken);
    if (dev) return dev;
  }

  if (process.env.TOOLS_ALLOW_DEV_TOKEN !== '0' || process.env.TOOLS_TRUST_OJ_HEADERS === '1') {
    const rawUid = req.headers['x-oj-uid'];
    if (rawUid !== undefined) {
      const uid = Number(rawUid);
      if (Number.isInteger(uid) && uid > 0) {
        let name = String(req.headers['x-oj-username'] || '').trim();
        try {
          if (name) name = decodeURIComponent(name);
        } catch {
          /* keep raw */
        }
        return { uid, name: name || (uid === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${uid}`) };
      }
    }
  }

  return null;
}

/** 工具审核写操作的统一审计（由 handle() 注入 req.adminUser，best-effort 不阻塞响应）。 */
function auditAdmin(req, action, target, detail) {
  const actor = req && req.adminUser;
  if (!actor) return Promise.resolve();
  return adminAuth.appendAudit({
    uid: actor.uid,
    level: actor.level,
    action,
    target,
    detail: detail || {}
  });
}

/* ------------------------------------------------------------------ 表单与包解析 */

function parseMultipartZip(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = m[1] || m[2];
  const sep = Buffer.from(`--${boundary}`);
  let pos = buf.indexOf(sep);
  while (pos >= 0) {
    const headerStart = pos + sep.length + 2; // skip \r\n
    if (headerStart >= buf.length) break;
    const headerEnd = buf.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd < 0) break;
    const headerStr = buf.subarray(headerStart, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const nextSep = buf.indexOf(sep, bodyStart);
    if (nextSep < 0) break;
    const bodyEnd = nextSep - 2; // strip trailing \r\n
    if (/filename=/i.test(headerStr) || /name="(?:file|package|zip)"/i.test(headerStr)) {
      return buf.subarray(bodyStart, Math.max(bodyStart, bodyEnd));
    }
    pos = nextSep;
  }
  return null;
}

async function extractZipFromRequest(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const raw = await readBodyBuffer(req, MAX_ZIP_BYTES);
  if (!raw || raw.length === 0) {
    throw Object.assign(new Error('上传内容为空'), { code: 400 });
  }
  if (ct.includes('multipart/form-data')) {
    const part = parseMultipartZip(raw, req.headers['content-type']);
    if (!part) throw Object.assign(new Error('未在表单中找到工具包文件'), { code: 400 });
    return part;
  }
  if (ct.includes('application/json')) {
    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw Object.assign(new Error('JSON 格式错误'), { code: 400 });
    }
    const b64 = parsed.data || parsed.packageBase64 || parsed.zipBase64;
    if (typeof b64 !== 'string' || !b64.trim()) {
      throw Object.assign(new Error('缺少 Base64 工具包数据'), { code: 400 });
    }
    const clean = b64.replace(/^data:[^;]+;base64,/, '');
    return Buffer.from(clean, 'base64');
  }
  return raw;
}

function pickLocalizedText(val, fallback = '') {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object') {
    return String(val.zh || val['zh-CN'] || val.en || Object.values(val)[0] || fallback).trim();
  }
  return fallback;
}

function normalizeFilesList(manifestFiles, entries) {
  if (Array.isArray(manifestFiles) && manifestFiles.length > 0) {
    const valid = manifestFiles.every(
      (f) => f && typeof f.path === 'string' && typeof f.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(f.sha256)
    );
    if (valid) {
      return {
        files: manifestFiles.map((f) => ({
          path: f.path,
          size: Number(f.size ?? (entries.get(f.path)?.length || 0)),
          sha256: f.sha256.toLowerCase()
        })),
        wasComputed: false
      };
    }
  } else if (manifestFiles && typeof manifestFiles === 'object' && !Array.isArray(manifestFiles)) {
    const keys = Object.keys(manifestFiles);
    if (keys.length > 0 && keys.every((k) => /^[a-f0-9]{64}$/i.test(String(manifestFiles[k])))) {
      return {
        files: keys.sort().map((k) => ({
          path: k,
          size: entries.get(k)?.length || 0,
          sha256: String(manifestFiles[k]).toLowerCase()
        })),
        wasComputed: false
      };
    }
  }

  const computed = [];
  for (const [relPath, content] of entries.entries()) {
    if (relPath === 'manifest.json') continue;
    computed.push({
      path: relPath,
      size: content.length,
      sha256: sha256Hex(content)
    });
  }
  computed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: computed, wasComputed: true };
}

function parseToolPackage(zipBuf, dev) {
  const entries = parseZip(zipBuf);
  const manifestBuf = entries.get('manifest.json') || entries.get('tool.json');
  if (!manifestBuf) {
    throw Object.assign(new Error('工具包缺少 manifest.json'), { code: 400 });
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('manifest.json 不是有效的 JSON'), { code: 400 });
  }

  const id = String(manifest.id || '').trim();
  if (!TOOL_ID_RE.test(id)) {
    throw Object.assign(
      new Error('工具 id 不合法（需 2-49 位小写字母、数字、下划线或连字符，且以字母或数字开头）'),
      { code: 400 }
    );
  }

  const name = pickLocalizedText(manifest.name);
  if (!name) {
    throw Object.assign(new Error('manifest.json 缺少有效的 name'), { code: 400 });
  }

  const version = String(manifest.version || '').trim();
  if (!parseSemver(version)) {
    throw Object.assign(new Error('manifest.json 的 version 必须是合法语义化版本（如 1.0.0）'), { code: 400 });
  }

  const entry = String(manifest.entry || 'index.html').trim().replace(/^\.\//, '');
  if (!entries.has(entry)) {
    throw Object.assign(new Error(`工具包中找不到入口文件: ${entry}`), { code: 400 });
  }

  const declaredAuthor = manifest.author !== undefined && manifest.author !== null ? Number(manifest.author) : dev.uid;
  if (!Number.isInteger(declaredAuthor) || declaredAuthor <= 0) {
    throw Object.assign(new Error('manifest.json 中的 author 必须是正整数 OJ UID'), { code: 400 });
  }
  if (declaredAuthor !== dev.uid) {
    throw Object.assign(
      new Error(`manifest.json 中的 author (${declaredAuthor}) 与当前登录账号 (${dev.uid}) 不一致`),
      { code: 403, errorCode: 'author_mismatch' }
    );
  }

  const { files, wasComputed } = normalizeFilesList(manifest.files, entries);

  const readmeBuf = entries.get('README.md') || entries.get('readme.md');
  const changelogBuf = entries.get('CHANGELOG.md') || entries.get('changelog.md');

  const summary = pickLocalizedText(manifest.summary, pickLocalizedText(manifest.desc, ''));
  const description = pickLocalizedText(manifest.description, summary || pickLocalizedText(manifest.desc, ''));
  const readme = typeof manifest.readme === 'string' ? manifest.readme : readmeBuf ? readmeBuf.toString('utf8') : '';
  const changelog =
    typeof manifest.changelog === 'string' ? manifest.changelog : changelogBuf ? changelogBuf.toString('utf8') : '';

  const iconCandidate = typeof manifest.icon === 'string' ? manifest.icon.replace(/^\.\//, '') : '';
  const iconEntryPath =
    (iconCandidate && entries.has(iconCandidate) ? iconCandidate : null) ||
    ['icon.png', 'icon.svg', 'icon.webp', 'icon.jpg'].find((p) => entries.has(p)) ||
    null;

  let finalZipBuf = zipBuf;
  if (wasComputed || !entries.has('manifest.json')) {
    const enrichedManifest = {
      ...manifest,
      id,
      name: manifest.name || name,
      version,
      author: declaredAuthor,
      entry,
      files
    };
    entries.set('manifest.json', Buffer.from(JSON.stringify(enrichedManifest, null, 2) + '\n', 'utf8'));
    finalZipBuf = buildZip(entries);
  }

  const authorName =
    declaredAuthor === OFFICIAL_AUTHOR_ID
      ? '7FA4 官方'
      : String(manifest.authorName || dev.name || `UID ${declaredAuthor}`).trim();

  const meta = {
    id,
    name,
    summary,
    description,
    version,
    author: declaredAuthor,
    authorName,
    isOfficial: declaredAuthor === OFFICIAL_AUTHOR_ID,
    category: String(manifest.category || 'utility').trim() || 'utility',
    icon: typeof manifest.icon === 'string' ? manifest.icon : null,
    iconEntryPath,
    iconUrl: iconEntryPath ? `api/tools/${encodeURIComponent(id)}/icon` : manifest.iconUrl || null,
    permissions: Array.isArray(manifest.permissions) ? manifest.permissions.map(String) : [],
    network: manifest.network ?? { allowed: false, domains: [] },
    csp: manifest.csp ?? null,
    window: manifest.window ?? null,
    actions: Array.isArray(manifest.actions) ? manifest.actions : [],
    changelog,
    readme,
    files,
    size: finalZipBuf.length,
    sha256: sha256Hex(finalZipBuf)
  };

  return { meta, zipBuf: finalZipBuf, iconBuf: iconEntryPath ? entries.get(iconEntryPath) : null };
}

function toPublicSummary(t) {
  return {
    id: t.id,
    name: t.name,
    summary: t.summary || '',
    description: t.description || '',
    version: t.version,
    author: t.author,
    authorName: t.authorName || (Number(t.author) === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${t.author}`),
    isOfficial: Number(t.author) === OFFICIAL_AUTHOR_ID,
    category: t.category || 'utility',
    icon: t.icon || null,
    iconUrl: t.iconUrl || null,
    downloads: Number(t.downloads || 0),
    size: Number(t.size || 0),
    sha256: t.sha256 || null,
    updatedAt: t.updatedAt,
    createdAt: t.createdAt || t.updatedAt,
    permissions: Array.isArray(t.permissions) ? t.permissions : [],
    network: t.network ?? { allowed: false, domains: [] },
    csp: t.csp ?? null,
    changelog: t.changelog || '',
    files: Array.isArray(t.files) ? t.files : []
  };
}

/* ------------------------------------------------------------------ 接口处理 */

async function handleCatalog(req, res, url) {
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const category = (url.searchParams.get('category') || '').trim().toLowerCase();
  const sort = (url.searchParams.get('sort') || 'recommended').trim().toLowerCase();

  const all = await catalogStore.read();
  let list = all.filter((t) => (t.status || 'published') === 'published').map(toPublicSummary);

  if (category && category !== 'all') {
    list = list.filter((t) => String(t.category || '').toLowerCase() === category);
  }
  if (q) {
    list = list.filter((t) => {
      const hay = [t.id, t.name, t.summary, t.description, t.authorName, t.category].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  list.sort((a, b) => {
    if (sort === 'downloads') {
      return b.downloads - a.downloads || String(b.updatedAt).localeCompare(String(a.updatedAt));
    }
    if (sort === 'updated') {
      return String(b.updatedAt).localeCompare(String(a.updatedAt)) || b.downloads - a.downloads;
    }
    // recommended: 官方与下载量综合排序
    const scoreA = (a.isOfficial ? 1000 : 0) + a.downloads;
    const scoreB = (b.isOfficial ? 1000 : 0) + b.downloads;
    return scoreB - scoreA || String(b.updatedAt).localeCompare(String(a.updatedAt));
  });

  sendJson(res, 200, { ok: true, total: list.length, items: list });
}

async function handleDetail(req, res, id) {
  const all = await catalogStore.read();
  const found = all.find((t) => t.id === id && (t.status || 'published') === 'published');
  if (!found) {
    sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到该工具' });
    return;
  }
  const detail = {
    ...toPublicSummary(found),
    readme: found.readme || '',
    window: found.window || null,
    actions: Array.isArray(found.actions) ? found.actions : []
  };
  sendJson(res, 200, { ok: true, tool: detail });
}

async function handleDownload(req, res, id) {
  const all = await catalogStore.read();
  const found = all.find((t) => t.id === id && (t.status || 'published') === 'published');
  if (!found || !found.packageFile) {
    sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到可下载的工具包' });
    return;
  }
  const pkgPath = safeJoin(DATA_DIR, found.packageFile);
  if (!pkgPath) {
    sendJson(res, 400, { ok: false, error: 'invalid_path' });
    return;
  }
  let st;
  try {
    st = await fsp.stat(pkgPath);
    if (!st.isFile()) throw new Error('not_file');
  } catch {
    sendJson(res, 404, { ok: false, error: 'package_missing', message: '工具包文件不存在' });
    return;
  }

  if (req.method === 'GET') {
    await catalogStore.update((items) =>
      items.map((item) => (item.id === id ? { ...item, downloads: Number(item.downloads || 0) + 1 } : item))
    );
  }

  const headers = {
    'Content-Type': 'application/zip',
    'Content-Length': st.size,
    'Content-Disposition': `attachment; filename="${found.id}-${found.version}.zip"`,
    'Cache-Control': 'no-cache'
  };
  if (found.sha256) headers['X-Tool-Sha256'] = found.sha256;

  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  const stream = fs.createReadStream(pkgPath);
  stream.on('open', () => {
    if (!res.headersSent) res.writeHead(200, headers);
    stream.pipe(res);
  });
  stream.on('error', () => {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'read_failed' });
    else if (!res.destroyed) res.destroy();
  });
}

async function handleIcon(req, res, id) {
  const all = await catalogStore.read();
  const found = all.find((t) => t.id === id && (t.status || 'published') === 'published');
  if (!found || !found.packageFile || !found.iconEntryPath) {
    sendJson(res, 404, { ok: false, error: 'not_found' });
    return;
  }
  const pkgPath = safeJoin(DATA_DIR, found.packageFile);
  if (!pkgPath) {
    sendJson(res, 404, { ok: false, error: 'not_found' });
    return;
  }
  try {
    const zipBuf = await fsp.readFile(pkgPath);
    const entries = parseZip(zipBuf);
    const iconBuf = entries.get(found.iconEntryPath);
    if (!iconBuf) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    const ext = path.extname(found.iconEntryPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': ICON_MIME[ext] || 'application/octet-stream',
      'Content-Length': iconBuf.length,
      'Cache-Control': 'public, max-age=3600'
    });
    res.end(iconBuf);
  } catch {
    sendJson(res, 404, { ok: false, error: 'not_found' });
  }
}

async function handleDevToken(req, res) {
  if (process.env.TOOLS_ALLOW_DEV_TOKEN === '0') {
    sendJson(res, 403, { ok: false, error: 'disabled' });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, e.code || 400, { ok: false, error: 'bad_json' });
    return;
  }
  const uid = Number(body.uid);
  if (!Number.isInteger(uid) || uid <= 0) {
    sendJson(res, 400, { ok: false, error: 'invalid_uid', message: '请提供合法的数字 OJ UID' });
    return;
  }
  const name = String(body.username || body.name || '').trim() || (uid === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${uid}`);
  const token = await signDevPayload({ uid, name, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 });
  sendJson(res, 200, { ok: true, uid, name, token });
}

async function handleSubmit(req, res) {
  const dev = await resolveDeveloper(req);
  if (!dev) {
    sendJson(res, 401, { ok: false, error: 'unauthorized', message: '请先登录 OJ 账号或提供开发者凭证' });
    return;
  }

  let zipBuf;
  let parsed;
  try {
    zipBuf = await extractZipFromRequest(req);
    parsed = parseToolPackage(zipBuf, dev);
  } catch (e) {
    sendJson(res, e.code || 400, {
      ok: false,
      error: e.errorCode || 'invalid_package',
      message: e.message || '工具包解析失败'
    });
    return;
  }

  const { meta, zipBuf: finalZipBuf } = parsed;
  const now = new Date().toISOString();
  const catalog = await catalogStore.read();
  const existing = catalog.find((t) => t.id === meta.id);

  if (existing) {
    if (Number(existing.author) !== dev.uid) {
      sendJson(res, 409, {
        ok: false,
        error: 'id_conflict',
        message: `工具 ID "${meta.id}" 已被其他作者 (UID ${existing.author}) 占用，请更换 ID 后重新提交`
      });
      return;
    }

    if (compareSemver(meta.version, existing.version) <= 0) {
      sendJson(res, 400, {
        ok: false,
        error: 'version_not_increased',
        message: `新版本号 (${meta.version}) 必须高于当前线上版本 (${existing.version})，不允许降级或重复发版`
      });
      return;
    }

    // 同作者更新：直接发布新版本
    const relPkg = path.posix.join('packages', meta.id, `${meta.version}.zip`);
    const absPkg = safeJoin(DATA_DIR, relPkg);
    await fsp.mkdir(path.dirname(absPkg), { recursive: true });
    await fsp.writeFile(absPkg, finalZipBuf);

    const updatedRecord = {
      ...existing,
      ...meta,
      downloads: Number(existing.downloads || 0),
      createdAt: existing.createdAt || existing.updatedAt || now,
      updatedAt: now,
      status: existing.status === 'taken_down' ? 'taken_down' : 'published',
      packageFile: relPkg
    };

    await catalogStore.update((items) => items.map((it) => (it.id === meta.id ? updatedRecord : it)));
    // 清理同作者残留待审
    await submissionsStore.update((items) =>
      items.filter((s) => !(s.id === meta.id && Number(s.author) === dev.uid && s.status === 'pending'))
    );
    await appendLog({
      action: 'auto_update',
      toolId: meta.id,
      version: meta.version,
      author: dev.uid,
      actor: `uid:${dev.uid}`,
      details: `作者直接发布更新 ${existing.version} -> ${meta.version}`
    });

    sendJson(res, 200, {
      ok: true,
      status: updatedRecord.status,
      directUpdate: true,
      tool: toPublicSummary(updatedRecord)
    });
    return;
  }

  // 新 ID：进入待审队列（同一作者重复提交会顶掉旧待审）
  const relSub = path.posix.join('submissions', `${meta.id}-u${dev.uid}-${meta.version}.zip`);
  const absSub = safeJoin(DATA_DIR, relSub);
  await fsp.mkdir(path.dirname(absSub), { recursive: true });
  await fsp.writeFile(absSub, finalZipBuf);

  const subRecord = {
    ...meta,
    status: 'pending',
    rejectReason: null,
    submittedAt: now,
    updatedAt: now,
    reviewedAt: null,
    packageFile: relSub
  };

  let replacedOld = false;
  await submissionsStore.update((items) => {
    const next = [];
    for (const s of items) {
      if (s.id === meta.id && Number(s.author) === dev.uid && s.status === 'pending') {
        replacedOld = true;
        if (s.packageFile && s.packageFile !== relSub) {
          const oldAbs = safeJoin(DATA_DIR, s.packageFile);
          if (oldAbs) fsp.unlink(oldAbs).catch(() => {});
        }
        continue;
      }
      next.push(s);
    }
    next.unshift(subRecord);
    return next;
  });

  await appendLog({
    action: replacedOld ? 'resubmit_pending' : 'submit_pending',
    toolId: meta.id,
    version: meta.version,
    author: dev.uid,
    actor: `uid:${dev.uid}`,
    details: replacedOld ? '替换原待审提交' : '首次提交进入审核队列'
  });

  sendJson(res, 201, {
    ok: true,
    status: 'pending',
    replaced: replacedOld,
    submission: subRecord
  });
}

async function handleMySubmissions(req, res) {
  const dev = await resolveDeveloper(req);
  if (!dev) {
    sendJson(res, 401, { ok: false, error: 'unauthorized', message: '请先登录 OJ 账号或提供开发者凭证' });
    return;
  }
  const subs = (await submissionsStore.read()).filter((s) => Number(s.author) === dev.uid);
  const catalog = (await catalogStore.read()).filter((t) => Number(t.author) === dev.uid);

  const pending = subs.filter((s) => s.status === 'pending');
  const rejected = subs.filter((s) => s.status === 'rejected');
  const published = catalog.filter((t) => (t.status || 'published') === 'published').map(toPublicSummary);
  const takenDown = catalog.filter((t) => t.status === 'taken_down').map(toPublicSummary);

  sendJson(res, 200, {
    ok: true,
    author: dev.uid,
    authorName: dev.name,
    pending,
    published,
    rejected,
    takenDown,
    items: [
      ...pending,
      ...published.map((t) => ({ ...t, status: 'published' })),
      ...takenDown.map((t) => ({ ...t, status: 'taken_down' })),
      ...rejected
    ]
  });
}

/* ------------------------------------------------------------------ 管理端接口 */

async function handleAdminQueue(req, res) {
  const subs = await submissionsStore.read();
  const catalog = await catalogStore.read();
  sendJson(res, 200, {
    ok: true,
    pending: subs.filter((s) => s.status === 'pending'),
    rejected: subs.filter((s) => s.status === 'rejected'),
    published: catalog.filter((t) => (t.status || 'published') === 'published'),
    takenDown: catalog.filter((t) => t.status === 'taken_down')
  });
}

async function handleAdminApprove(req, res, id) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, e.code || 400, { ok: false, error: 'bad_json' });
    return;
  }

  const subs = await submissionsStore.read();
  const targetAuthor = body.author !== undefined ? Number(body.author) : null;
  const sub = subs.find(
    (s) => s.id === id && s.status === 'pending' && (targetAuthor === null || Number(s.author) === targetAuthor)
  );
  if (!sub) {
    sendJson(res, 404, { ok: false, error: 'submission_not_found', message: '未找到对应的待审提交' });
    return;
  }

  const catalog = await catalogStore.read();
  const existing = catalog.find((t) => t.id === id);
  if (existing && Number(existing.author) !== Number(sub.author)) {
    sendJson(res, 409, {
      ok: false,
      error: 'id_conflict',
      message: `该 ID 已由其他作者 (UID ${existing.author}) 上架`
    });
    return;
  }

  const srcZip = safeJoin(DATA_DIR, sub.packageFile);
  const relPkg = path.posix.join('packages', sub.id, `${sub.version}.zip`);
  const destZip = safeJoin(DATA_DIR, relPkg);
  if (!srcZip || !destZip || !fs.existsSync(srcZip)) {
    sendJson(res, 404, { ok: false, error: 'package_missing', message: '待审工具包文件缺失' });
    return;
  }
  await fsp.mkdir(path.dirname(destZip), { recursive: true });
  await fsp.copyFile(srcZip, destZip);
  await fsp.unlink(srcZip).catch(() => {});

  const now = new Date().toISOString();
  const publishedRecord = {
    ...sub,
    downloads: existing ? Number(existing.downloads || 0) : 0,
    createdAt: existing?.createdAt || sub.submittedAt || now,
    updatedAt: now,
    approvedAt: now,
    status: 'published',
    packageFile: relPkg
  };
  delete publishedRecord.rejectReason;
  delete publishedRecord.reviewedAt;

  await catalogStore.update((items) => {
    const filtered = items.filter((it) => it.id !== id);
    return [publishedRecord, ...filtered];
  });
  await submissionsStore.update((items) =>
    items.filter((s) => !(s.id === id && Number(s.author) === Number(sub.author) && s.status === 'pending'))
  );

  await appendLog({
    action: 'approve',
    toolId: id,
    version: sub.version,
    author: sub.author,
    actor: 'admin',
    details: '审核通过并上架'
  });
  await auditAdmin(req, 'tools.approve', id, { version: sub.version, author: sub.author });

  sendJson(res, 200, { ok: true, tool: toPublicSummary(publishedRecord) });
}

async function handleAdminReject(req, res, id) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, e.code || 400, { ok: false, error: 'bad_json' });
    return;
  }
  const reason = String(body.reason || '').trim();
  if (!reason) {
    sendJson(res, 400, { ok: false, error: 'reason_required', message: '驳回必须填写原因' });
    return;
  }
  const targetAuthor = body.author !== undefined ? Number(body.author) : null;
  let updated = null;
  await submissionsStore.update((items) =>
    items.map((s) => {
      if (!updated && s.id === id && s.status === 'pending' && (targetAuthor === null || Number(s.author) === targetAuthor)) {
        updated = { ...s, status: 'rejected', rejectReason: reason, reviewedAt: new Date().toISOString() };
        return updated;
      }
      return s;
    })
  );
  if (!updated) {
    sendJson(res, 404, { ok: false, error: 'submission_not_found', message: '未找到对应的待审提交' });
    return;
  }
  await appendLog({
    action: 'reject',
    toolId: id,
    version: updated.version,
    author: updated.author,
    actor: 'admin',
    reason
  });
  await auditAdmin(req, 'tools.reject', id, { version: updated.version, author: updated.author, reason });
  sendJson(res, 200, { ok: true, submission: updated });
}

async function handleAdminTakedown(req, res, id) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch {
    /* optional */
  }
  const reason = String(body.reason || '').trim();
  let updated = null;
  await catalogStore.update((items) =>
    items.map((t) => {
      if (t.id === id) {
        updated = { ...t, status: 'taken_down', takedownReason: reason || null, updatedAt: new Date().toISOString() };
        return updated;
      }
      return t;
    })
  );
  if (!updated) {
    sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到该工具' });
    return;
  }
  await appendLog({
    action: 'takedown',
    toolId: id,
    version: updated.version,
    author: updated.author,
    actor: 'admin',
    reason: reason || undefined
  });
  await auditAdmin(req, 'tools.takedown', id, { version: updated.version, reason: reason || null });
  sendJson(res, 200, { ok: true, tool: updated });
}

async function handleAdminRestore(req, res, id) {
  let updated = null;
  await catalogStore.update((items) =>
    items.map((t) => {
      if (t.id === id) {
        updated = { ...t, status: 'published', takedownReason: null, updatedAt: new Date().toISOString() };
        return updated;
      }
      return t;
    })
  );
  if (!updated) {
    sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到该工具' });
    return;
  }
  await appendLog({
    action: 'restore',
    toolId: id,
    version: updated.version,
    author: updated.author,
    actor: 'admin'
  });
  await auditAdmin(req, 'tools.restore', id, { version: updated.version });
  sendJson(res, 200, { ok: true, tool: updated });
}

async function handleAdminDelete(req, res, id, url) {
  const scope = url.searchParams.get('scope') || 'all';
  const authorParam = url.searchParams.get('author');
  const targetAuthor = authorParam !== null ? Number(authorParam) : null;

  let removedCatalog = 0;
  let removedSubs = 0;

  if (scope === 'all' || scope === 'catalog') {
    await catalogStore.update((items) => {
      const next = [];
      for (const t of items) {
        if (t.id === id && (targetAuthor === null || Number(t.author) === targetAuthor)) {
          removedCatalog++;
          if (t.packageFile) {
            const p = safeJoin(DATA_DIR, t.packageFile);
            if (p) fsp.unlink(p).catch(() => {});
          }
          continue;
        }
        next.push(t);
      }
      return next;
    });
    if (targetAuthor === null) {
      const pkgDir = safeJoin(PACKAGES_DIR, id);
      if (pkgDir) await fsp.rm(pkgDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (scope === 'all' || scope === 'submission') {
    await submissionsStore.update((items) => {
      const next = [];
      for (const s of items) {
        if (s.id === id && (targetAuthor === null || Number(s.author) === targetAuthor)) {
          removedSubs++;
          if (s.packageFile) {
            const p = safeJoin(DATA_DIR, s.packageFile);
            if (p) fsp.unlink(p).catch(() => {});
          }
          continue;
        }
        next.push(s);
      }
      return next;
    });
  }

  if (removedCatalog === 0 && removedSubs === 0) {
    sendJson(res, 404, { ok: false, error: 'not_found', message: '未找到要删除的工具或提交' });
    return;
  }

  await appendLog({
    action: 'delete',
    toolId: id,
    author: targetAuthor ?? undefined,
    actor: 'admin',
    details: `删除目录 ${removedCatalog} 条、提交 ${removedSubs} 条`
  });
  await auditAdmin(req, 'tools.delete', id, {
    removedCatalog,
    removedSubs,
    author: targetAuthor
  });

  sendJson(res, 200, { ok: true, removedCatalog, removedSubs });
}

async function handleAdminLogs(req, res, url) {
  const limit = Math.min(MAX_LOGS, Math.max(1, Number(url.searchParams.get('limit') || 100)));
  const items = await logsStore.read();
  sendJson(res, 200, { ok: true, items: items.slice(0, limit) });
}

/* ------------------------------------------------------------------ 汇总统计 */

/** 后台概览用的工具商店统计（纯读，不修改数据）。 */
async function getAdminStats() {
  const [catalog, subs] = await Promise.all([catalogStore.read(), submissionsStore.read()]);
  const pending = subs.filter((s) => s.status === 'pending').length;
  const rejected = subs.filter((s) => s.status === 'rejected').length;
  const published = catalog.filter((t) => t.status === 'published').length;
  const takenDown = catalog.filter((t) => t.status === 'taken_down').length;
  const totalDownloads = catalog.reduce((n, t) => n + Number(t.downloads || 0), 0);
  return {
    pendingReview: pending,
    published,
    takenDown,
    rejected,
    totalTools: catalog.length,
    totalSubmissions: subs.length,
    totalDownloads
  };
}

/* ------------------------------------------------------------------ 路由入口 */

async function handle(req, res, pathname) {
  if (!pathname.startsWith('/api/tools')) return false;

  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }

  const url = new URL(req.url, 'http://localhost');

  if (pathname === '/api/tools/catalog' && (req.method === 'GET' || req.method === 'HEAD')) {
    await handleCatalog(req, res, url);
    return true;
  }

  if (pathname === '/api/tools/dev/token' && req.method === 'POST') {
    await handleDevToken(req, res);
    return true;
  }

  if (pathname === '/api/tools/submit' && req.method === 'POST') {
    await handleSubmit(req, res);
    return true;
  }

  if (pathname === '/api/tools/my' && req.method === 'GET') {
    await handleMySubmissions(req, res);
    return true;
  }

  // 管理端路由（必须在 /:id 之前匹配）
  if (pathname.startsWith('/api/tools/admin')) {
    const auth = await adminAuth.requireAdmin(req);
    if (!auth.ok) {
      sendJson(res, auth.status, {
        ok: false,
        success: false,
        error: auth.code === 'FORBIDDEN' ? 'forbidden' : auth.status === 503 ? 'oj_unavailable' : 'unauthorized',
        code: auth.code,
        message: auth.message
      });
      return true;
    }
    req.adminUser = auth.user;

    if (pathname === '/api/tools/admin/queue' && req.method === 'GET') {
      await handleAdminQueue(req, res);
      return true;
    }
    if (pathname === '/api/tools/admin/logs' && req.method === 'GET') {
      await handleAdminLogs(req, res, url);
      return true;
    }

    const adminAction = /^\/api\/tools\/admin\/([a-z0-9][a-z0-9_-]{1,48})\/(approve|reject|takedown|restore)$/.exec(pathname);
    if (adminAction && req.method === 'POST') {
      const [, id, action] = adminAction;
      if (action === 'approve') await handleAdminApprove(req, res, id);
      else if (action === 'reject') await handleAdminReject(req, res, id);
      else if (action === 'takedown') await handleAdminTakedown(req, res, id);
      else if (action === 'restore') await handleAdminRestore(req, res, id);
      return true;
    }

    const adminDel = /^\/api\/tools\/admin\/([a-z0-9][a-z0-9_-]{1,48})$/.exec(pathname);
    if (adminDel && req.method === 'DELETE') {
      await handleAdminDelete(req, res, adminDel[1], url);
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
  }

  // 公开工具详情 / 下载 / 图标
  const dlMatch = /^\/api\/tools\/([a-z0-9][a-z0-9_-]{1,48})\/download$/.exec(pathname);
  if (dlMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    await handleDownload(req, res, dlMatch[1]);
    return true;
  }

  const iconMatch = /^\/api\/tools\/([a-z0-9][a-z0-9_-]{1,48})\/icon$/.exec(pathname);
  if (iconMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    await handleIcon(req, res, iconMatch[1]);
    return true;
  }

  const detailMatch = /^\/api\/tools\/([a-z0-9][a-z0-9_-]{1,48})$/.exec(pathname);
  if (detailMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    await handleDetail(req, res, detailMatch[1]);
    return true;
  }

  sendJson(res, 404, { ok: false, error: 'not_found' });
  return true;
}

module.exports = {
  handle,
  DATA_DIR,
  parseZip,
  buildZip,
  compareSemver,
  getAdminStats
};
