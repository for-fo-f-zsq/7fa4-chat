/* ==========================================================================
 * sponsors-store.js — 赞助名单 + 赞赏码的站点侧存储
 *
 * 数据落在 site/data/（可用 SITE_DATA_DIR 覆盖）：
 *   sponsors.json      {"list":[{"name","amount","date"?}],"updatedAt":"ISO"}
 *   donate-qr.png     管理端上传的 PNG 赞赏码（或 donate-qr.jpg）
 *   donate-qr.deleted 删除标记：存在时不再回退到仓库内置副本
 *
 * 读取优先级：数据文件 → 仓库 resources/brand 内置副本（只读兜底）→ 空。
 * 写入均为「同目录临时文件 + rename」原子替换，进程崩溃不会留下半截 JSON。
 * 无第三方依赖，只用 Node 内置模块。
 * ========================================================================== */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.SITE_DATA_DIR ? path.resolve(process.env.SITE_DATA_DIR) : path.join(__dirname, 'data');
const SPONSORS_FILE = path.join(DATA_DIR, 'sponsors.json');
const QR_MARKER = path.join(DATA_DIR, 'donate-qr.deleted');
const REPO_BRAND_DIR = path.join(__dirname, '..', 'resources', 'brand');

const MAX_SPONSORS = 200;
const MAX_NAME = 60;
const MAX_AMOUNT = 32;
const MAX_QR_BYTES = 2 * 1024 * 1024; // 2MB
const QR_EXTS = [
  { ext: '.png', mime: 'image/png' },
  { ext: '.jpg', mime: 'image/jpeg' }
];

/* ------------------------------------------------------------ 通用小工具 */

function badRequest(message) {
  const err = new Error(message);
  err.code = 'bad_request';
  return err;
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

/** 同目录临时文件 + rename，避免读到半截内容。 */
function atomicWrite(filePath, buf) {
  ensureDataDir();
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (ignore) {
      /* ignore */
    }
    throw e;
  }
}

function readJsonFile(filePath) {
  try {
    return { ok: true, text: fs.readFileSync(filePath, 'utf8') };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: false, missing: true };
    return { ok: false, error: e };
  }
}

/** 金额归一化：纯数字补 ￥，其余按展示文本保留；拒绝负数/空值。 */
function normalizeAmount(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw badRequest('赞助金额必须是非负数字');
    return `￥${Number(value.toFixed(2))}`;
  }
  if (typeof value !== 'string') throw badRequest('赞助金额必须是数字或文本');
  const text = value.trim();
  if (!text) throw badRequest('赞助金额不能为空');
  if (/^-\d+(\.\d+)?$/.test(text)) throw badRequest('赞助金额不能为负数');
  if (text.length > MAX_AMOUNT) throw badRequest(`赞助金额最多 ${MAX_AMOUNT} 个字符`);
  if (/^\d+(\.\d+)?$/.test(text)) return `￥${text}`;
  return text;
}

function normalizeEntry(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest(`第 ${index + 1} 条赞助记录格式不正确`);
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) throw badRequest(`第 ${index + 1} 条赞助记录缺少名字`);
  if (name.length > MAX_NAME) throw badRequest(`赞助者名字最多 ${MAX_NAME} 个字符`);
  const entry = { name, amount: normalizeAmount(raw.amount) };
  if (raw.date !== undefined && raw.date !== null && raw.date !== '') {
    const date = String(raw.date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badRequest(`第 ${index + 1} 条赞助日期格式应为 YYYY-MM-DD`);
    entry.date = date;
  }
  return entry;
}

/** 宽松清洗（读取旧数据/仓库副本时用，坏条目跳过而不是整体失败）。 */
function sanitizeEntries(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (let i = 0; i < rawList.length && out.length < MAX_SPONSORS; i++) {
    try {
      out.push(normalizeEntry(rawList[i], i));
    } catch (e) {
      /* 跳过坏条目 */
    }
  }
  return out;
}

/* -------------------------------------------------------------- 赞助名单 */

/**
 * 读取赞助名单。
 * @returns {{list:Array,updatedAt:string|null,exists:boolean,source:'data'|'repo'|'none',corrupt?:boolean}}
 */
function readSponsors() {
  const raw = readJsonFile(SPONSORS_FILE);
  if (raw.ok) {
    try {
      const parsed = JSON.parse(raw.text);
      return {
        list: sanitizeEntries(parsed && parsed.list),
        updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
        exists: true,
        source: 'data'
      };
    } catch (e) {
      // 数据文件损坏：不阻断公开接口，回退到仓库副本；后台保存会覆盖修复
      console.error('[sponsors] sponsors.json 解析失败，回退内置副本:', e.message);
    }
  } else if (raw.error) {
    console.error('[sponsors] 读取 sponsors.json 失败:', raw.error.message);
  }

  const repo = readJsonFile(path.join(REPO_BRAND_DIR, 'sponsors.json'));
  if (repo.ok) {
    try {
      const parsed = JSON.parse(repo.text);
      return { list: sanitizeEntries(parsed && parsed.list), updatedAt: null, exists: false, source: 'repo' };
    } catch (e) {
      /* ignore */
    }
  }
  return { list: [], updatedAt: null, exists: false, source: 'none' };
}

/**
 * 校验并原子写入赞助名单。
 * @param {unknown} rawList 管理端提交的数组
 * @returns {{list:Array,updatedAt:string}}
 */
function writeSponsors(rawList) {
  if (!Array.isArray(rawList)) throw badRequest('赞助名单必须是数组');
  if (rawList.length > MAX_SPONSORS) throw badRequest(`赞助名单最多 ${MAX_SPONSORS} 条`);
  const list = rawList.map((it, i) => normalizeEntry(it, i));
  const updatedAt = new Date().toISOString();
  atomicWrite(SPONSORS_FILE, Buffer.from(JSON.stringify({ list, updatedAt }, null, 2) + '\n', 'utf8'));
  return { list, updatedAt };
}

/** 公开接口用的精简结构（只暴露名字与金额）。 */
function publicSponsors() {
  const data = readSponsors();
  return {
    list: data.list.map((it) => ({ name: it.name, amount: it.amount })),
    updatedAt: data.updatedAt
  };
}

/* ---------------------------------------------------------------- 赞赏码 */

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

/**
 * 读取当前赞赏码（数据文件优先，仓库内置 donate-qr.jpg 兜底）。
 * @returns {{buf:Buffer,mime:string,ext:string,size:number,updatedAt:string|null,source:'data'|'repo'}|null}
 */
function readDonateQr() {
  if (fs.existsSync(QR_MARKER)) return null; // 管理端已删除，不再回退
  for (const item of QR_EXTS) {
    const file = path.join(DATA_DIR, `donate-qr${item.ext}`);
    try {
      const stat = fs.statSync(file);
      const buf = fs.readFileSync(file);
      return {
        buf,
        mime: item.mime,
        ext: item.ext,
        size: buf.length,
        updatedAt: stat.mtime.toISOString(),
        source: 'data'
      };
    } catch (e) {
      if (e && e.code !== 'ENOENT') console.error('[sponsors] 读取赞赏码失败:', e.message);
    }
  }
  const repoFile = path.join(REPO_BRAND_DIR, 'donate-qr.jpg');
  try {
    const buf = fs.readFileSync(repoFile);
    return {
      buf,
      mime: 'image/jpeg',
      ext: '.jpg',
      size: buf.length,
      updatedAt: null,
      source: 'repo'
    };
  } catch (e) {
    return null;
  }
}

/** 赞赏码元信息（给后台预览用）。 */
function getDonateQrMeta() {
  const qr = readDonateQr();
  if (!qr) return { exists: false };
  return {
    exists: true,
    mime: qr.mime,
    type: qr.mime === 'image/png' ? 'png' : 'jpg',
    size: qr.size,
    updatedAt: qr.updatedAt,
    source: qr.source,
    fileName: `donate-qr${qr.ext}`,
    path: qr.source === 'data' ? path.join(DATA_DIR, `donate-qr${qr.ext}`) : repoFileDisplay(),
    relativePath: qr.source === 'data' ? path.join('site', 'data', `donate-qr${qr.ext}`) : 'resources/brand/donate-qr.jpg'
  };
}

function repoFileDisplay() {
  return path.join(REPO_BRAND_DIR, 'donate-qr.jpg');
}

/**
 * 校验并原子保存赞赏码。
 * @param {Buffer} buf 图片二进制
 * @returns {object} 元信息
 */
function saveDonateQr(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw badRequest('请上传赞赏码图片');
  if (buf.length > MAX_QR_BYTES) throw badRequest('赞赏码图片不能超过 2MB');
  const mime = detectImageMime(buf);
  if (!mime) throw badRequest('赞赏码只支持 PNG 或 JPEG 图片');
  const ext = mime === 'image/png' ? '.png' : '.jpg';
  // 先删除另一种扩展名，保证只保留一份
  for (const item of QR_EXTS) {
    if (item.ext !== ext) fs.rmSync(path.join(DATA_DIR, `donate-qr${item.ext}`), { force: true });
  }
  atomicWrite(path.join(DATA_DIR, `donate-qr${ext}`), buf);
  fs.rmSync(QR_MARKER, { force: true });
  return getDonateQrMeta();
}

/**
 * 删除赞赏码（写删除标记，避免回退到仓库内置旧图）。
 * @returns {{removed:boolean}}
 */
function deleteDonateQr() {
  const existed = !!(readDonateQr() || fs.existsSync(path.join(DATA_DIR, 'donate-qr.png')) || fs.existsSync(path.join(DATA_DIR, 'donate-qr.jpg')));
  for (const item of QR_EXTS) {
    fs.rmSync(path.join(DATA_DIR, `donate-qr${item.ext}`), { force: true });
  }
  ensureDataDir();
  atomicWrite(QR_MARKER, Buffer.from(JSON.stringify({ deletedAt: new Date().toISOString() }) + '\n', 'utf8'));
  return { removed: existed };
}

/** 图片输入校验（供 admin-api 复用）。 */
function validateQrBuffer(buf) {
  return detectImageMime(buf);
}

module.exports = {
  DATA_DIR,
  SPONSORS_FILE,
  MAX_SPONSORS,
  MAX_NAME,
  MAX_AMOUNT,
  MAX_QR_BYTES,
  readSponsors,
  writeSponsors,
  publicSponsors,
  readDonateQr,
  getDonateQrMeta,
  saveDonateQr,
  deleteDonateQr,
  validateQrBuffer
};
