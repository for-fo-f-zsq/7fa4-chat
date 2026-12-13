'use strict';

// ============================================================================
// 工具平台 v2（Electron 主进程实现）
// - 官方商店 API (/api/tools/catalog, /:id, /:id/download, /submit, /my) + 离线缓存
// - Pure-JS ZIP 解压/打包 + CRC32 + SHA-256 校验
// - 动态 Per-Tool CSP (buildToolCsp)
// - 隔离 KV 存储 (tools-data/<id>.json, 5MB 配额)
// - 权限校验 (canonicalPermission / hasToolPermission)
// - 窗口生命周期 (background, dirty, title, action)
// ============================================================================

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const TOOL_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;
const TOOL_SHA256_RE = /^[0-9a-f]{64}$/;
const TOOL_MANIFEST_TIMEOUT = 20000;
const TOOL_FILE_TIMEOUT = 60000;
const TOOL_STORAGE_QUOTA_BYTES = 5 * 1024 * 1024;
const ZIP_MAX_FILE_BYTES = 50 * 1024 * 1024;
const ZIP_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const LOG_RATE_LIMIT = 100;
const LOG_RING_SIZE = 500;

const TOOL_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

function toolMimeType(file) {
  return TOOL_MIME_TYPES[path.extname(String(file || '')).toLowerCase()] || '';
}

function isSafeToolRelPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  const segs = p.split(/[\\/]+/);
  return segs.every((s) => s && s !== '.' && s !== '..');
}

function parseStringList(val) {
  if (!Array.isArray(val)) return [];
  return val
    .filter((v) => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

function compareToolVersion(a, b) {
  const pa = String(a || '').split('.').map((s) => Number(s.trim()) || 0);
  const pb = String(b || '').split('.').map((s) => Number(s.trim()) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// ---------- Pure-JS CRC32 & ZIP Reader / Writer ----------
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Buf(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function parseZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('无效的 zip 工具包');
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) throw new Error('无效的 zip 工具包：缺少 EOCD');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) throw new Error('无效的 zip 工具包：目录偏移越界');

  const files = [];
  const seen = new Set();
  let totalBytes = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('无效的 zip 工具包：中央目录损坏');
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    pos += 46 + nameLen + extraLen + commentLen;

    if (!rawName || rawName.endsWith('/')) continue;
    const rel = rawName.replace(/^\.\//, '');
    if (!isSafeToolRelPath(rel)) throw new Error(`zip 内包含非法路径：${rawName}`);
    if (seen.has(rel)) throw new Error(`zip 内存在重复文件：${rel}`);
    seen.add(rel);
    if (uncompSize > ZIP_MAX_FILE_BYTES) throw new Error(`文件过大：${rel}`);
    totalBytes += uncompSize;
    if (totalBytes > ZIP_MAX_TOTAL_BYTES) throw new Error('zip 解压总大小超过 100MB 上限');

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`zip 条目头损坏：${rel}`);
    }
    const lfhNameLen = buf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compSize > buf.length) throw new Error(`zip 条目数据越界：${rel}`);
    const compData = buf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) data = Buffer.from(compData);
    else if (method === 8) data = zlib.inflateRawSync(compData, { maxOutputLength: ZIP_MAX_FILE_BYTES + 1 });
    else throw new Error(`不支持的 zip 压缩方式 (${method})：${rel}`);

    if (data.length > ZIP_MAX_FILE_BYTES) throw new Error(`文件实际大小超限：${rel}`);
    if (crc32Buf(data) !== expectedCrc) throw new Error(`zip CRC32 校验失败：${rel}`);
    files.push({
      path: rel,
      data,
      size: data.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex')
    });
  }
  return files;
}

function createZipBuffer(entries) {
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name).replace(/\\/g, '/'), 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32Buf(raw);
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdChunks.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

// ---------- 动态 CSP & 权限归一 ----------
function sanitizeCspToken(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[;'"\r\n\s]/.test(trimmed)) return null;
  return trimmed;
}

function buildToolCsp(manifest) {
  const scriptParts = ["'self'"];
  const imgParts = ["'self'", 'data:', 'blob:'];
  const fontParts = ["'self'"];
  const connectParts = ["'self'", 'data:', 'blob:'];
  const frameParts = ["'self'"];
  if (manifest) {
    if (manifest.csp && manifest.csp.inlineScript) scriptParts.push("'unsafe-inline'");
    if (manifest.csp && manifest.csp.wasm) scriptParts.push("'wasm-unsafe-eval'");
    if (manifest.csp && manifest.csp.dataFont) fontParts.push('data:');
    for (const domain of (manifest.networkDomains || [])) {
      const clean = sanitizeCspToken(domain);
      if (clean) {
        connectParts.push(clean);
        imgParts.push(clean);
      }
    }
    for (const iframeSrc of ((manifest.csp && manifest.csp.iframe) || [])) {
      const clean = sanitizeCspToken(iframeSrc);
      if (clean) frameParts.push(clean);
    }
  }
  return [
    "default-src 'self'",
    `script-src ${scriptParts.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgParts.join(' ')}`,
    `font-src ${fontParts.join(' ')}`,
    `connect-src ${connectParts.join(' ')}`,
    `frame-src ${frameParts.join(' ')}`
  ].join('; ');
}

/**
 * 权限名归一化：**逐权限**保留读写粒度。
 *
 * 历史版本把 `files.read` / `files.write` 合并成 `files`、`clipboard.read` / `.write`
 * 合并成 `clipboard`，导致只申请只读权限的工具也能写文件（最小权限失效，P1-11）。
 * 这里改为逐项 canonical：
 *   - 细粒度别名各自归一（files.read / files.write / clipboard.read / clipboard.write …）；
 *   - 整体声明（`files` / `clipboard`）保留为父级，由 permissionSatisfied 按
 *     「父级覆盖子级」判定，兼容老工具只写 `files` / `clipboard` 的清单；
 *   - `timer.float` 与 `window.overlay` 历史上互为替代，见 permissionSatisfied。
 */
function canonicalPermission(permission) {
  const lowered = String(permission || '').trim().toLowerCase();
  switch (lowered) {
    // 文件：读/写分离；不带后缀的 files 视为父级全量
    case 'files':
      return 'files';
    case 'files.read':
    case 'file.read':
      return 'files.read';
    case 'files.write':
    case 'file.write':
      return 'files.write';
    // 剪贴板：读/写分离；不带后缀的 clipboard 视为父级全量
    case 'clipboard':
      return 'clipboard';
    case 'clipboard.read':
    case 'clipboard-read':
      return 'clipboard.read';
    case 'clipboard.write':
    case 'clipboard-write':
      return 'clipboard.write';
    case 'notifications':
    case 'notify':
      return 'notify';
    case 'links':
    case 'links.open':
    case 'shell.open':
    case 'open-external':
      return 'shell.open';
    case 'timer.float':
    case 'timerfloat':
    case 'timer_float':
      return 'timer.float';
    case 'chat.share':
    case 'chat-share':
      return 'chat.share';
    case 'users.read':
    case 'users':
      return 'users.read';
    case 'tools.call':
    case 'tools.invoke':
    case 'tool.invoke':
      return 'tools.invoke';
    case 'window.overlay':
    case 'overlay':
    case 'window.float':
    case 'alwaysontop':
    case 'always_on_top':
      return 'window.overlay';
    case 'autostart':
    case 'auto.start':
    case 'system.autostart':
      return 'autostart';
    case 'audio':
    case 'sound':
    case 'system.audio':
      return 'audio';
    case 'display':
    case 'system.display':
      return 'display';
    case 'theme':
    case 'storage':
    case 'logs':
    case 'window':
      return lowered;
    default:
      return null;
  }
}

/**
 * 父级权限 → 覆盖的细粒度权限。仅用于「工具整体声明 files/clipboard」的历史兼容；
 * 反向不成立（files.read 不覆盖 files.write）。
 */
const PERMISSION_PARENTS = Object.freeze({
  'files.read': 'files',
  'files.write': 'files',
  'clipboard.read': 'clipboard',
  'clipboard.write': 'clipboard'
});

/**
 * 历史上可互相替代的权限：声明 timer.float 的悬浮计时类工具同时享有 window.overlay。
 * 只做「已授予 → 要求」的单向蕴含，不改变 canonical 值本身。
 */
const PERMISSION_IMPLIED = Object.freeze({
  'window.overlay': Object.freeze(['timer.float'])
});

/** 已授予的 canonical 权限是否满足 required（含父级覆盖 / 历史蕴含） */
function permissionSatisfied(granted, required) {
  if (!granted || !required) return false;
  if (granted === required) return true;
  if (PERMISSION_PARENTS[required] === granted) return true;
  const implied = PERMISSION_IMPLIED[required];
  return Array.isArray(implied) && implied.includes(granted);
}

/** 工具窗口尺寸合法区间：低于 120px 无实际可用性，高于 10000px 视为写错。 */
const TOOL_WINDOW_SIZE_MIN = 120;
const TOOL_WINDOW_SIZE_MAX = 10000;
const TOOL_WINDOW_POS_MAX = 20000;
/** window 中按布尔透传的开关字段（非法类型直接丢弃，由 tool-windows.js 用默认值）。 */
const TOOL_WINDOW_BOOL_FIELDS = [
  'transparent',
  'frame',
  'alwaysOnTop',
  'skipTaskbar',
  'visibleOnAllWorkspaces',
  'resizable',
  'startHidden'
];

function normalizeWindowSize(value) {
  const n = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() ? Number(value.trim()) : NaN);
  if (!Number.isFinite(n)) return null;
  return Math.min(TOOL_WINDOW_SIZE_MAX, Math.max(TOOL_WINDOW_SIZE_MIN, Math.round(n)));
}

function normalizeWindowPosition(value) {
  const n = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() ? Number(value.trim()) : NaN);
  if (!Number.isFinite(n)) return null;
  return Math.min(TOOL_WINDOW_POS_MAX, Math.max(-TOOL_WINDOW_POS_MAX, Math.round(n)));
}

/**
 * 规范化工具 manifest 的 window 字段（P1-10）。
 *
 * 5.1.0 迭代里 getToolManifestSync 把 window 白名单成 width/height/minWidth/minHeight/background，
 * 导致协议 §3.2 声明的 transparent/frame/alwaysOnTop/skipTaskbar/visibleOnAllWorkspaces/
 * resizable/x/y/startHidden 全部丢失（tool-windows.js 仍在消费这些字段，悬浮窗能力实际失效）。
 * 这里恢复透传，但**只放行协议声明的字段**并做类型/范围校验：
 *   - 尺寸类：number（或纯数字字符串）→ 收敛到 [120,10000]；非法丢弃该字段；
 *   - 坐标类：同上，收敛到 [-20000,20000]；非法丢弃；
 *   - 布尔类：仅 typeof boolean 时透传；
 *   - preferredWidth / preferredHeight 作为 5.0.0 别名映射到 width / height。
 * 返回值恒为对象，保持 5.0.0 前端读 manifest.window.xxx 不报错的兼容性。
 */
function normalizeToolWindowConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};

  const width = normalizeWindowSize(src.width ?? src.preferredWidth);
  const height = normalizeWindowSize(src.height ?? src.preferredHeight);
  const minWidth = normalizeWindowSize(src.minWidth ?? src.min_width ?? src.preferredMinWidth);
  const minHeight = normalizeWindowSize(src.minHeight ?? src.min_height ?? src.preferredMinHeight);
  if (width != null) out.width = width;
  if (height != null) out.height = height;
  if (minWidth != null) out.minWidth = minWidth;
  if (minHeight != null) out.minHeight = minHeight;
  // 最小尺寸大于初始尺寸时 Electron 会忽略最小限制，这里取 min(初始, 最小) 保证生效。
  if (out.minWidth != null && out.width != null) out.minWidth = Math.min(out.minWidth, out.width);
  if (out.minHeight != null && out.height != null) out.minHeight = Math.min(out.minHeight, out.height);

  const x = normalizeWindowPosition(src.x);
  const y = normalizeWindowPosition(src.y);
  if (x != null) out.x = x;
  if (y != null) out.y = y;

  // background 历史上恒定透传布尔（5.0.0 前端依赖 !!window.background），保持兼容。
  out.background = !!src.background;
  for (const field of TOOL_WINDOW_BOOL_FIELDS) {
    if (typeof src[field] === 'boolean') out[field] = src[field];
  }
  return out;
}

const {
  OFFICIAL_SERVER_ID,
  resolveToolsSubdir,
  resolveToolsCatalogCacheName,
  resolveToolsStoreBase,
} = require('./server-profile');

function registerToolPlatform(deps) {
  const {
    app,
    ipcMain,
    dialog,
    session,
    net,
    handleAllowedIpc,
    handleMainIpc,
    isAllowedSender,
    getToolWindowManager,
    getMainWindow,
    getSettings,
    getCurrentApiUrl,
    getServerId,
    getOjIdentity,
    writeFileAtomic,
    rmWithRetry,
    renameWithRetry,
    mkdirWithRetry,
    writeFileSynced,
    requestUsersSnapshot
  } = deps;

  const activeServerId = () => (typeof getServerId === 'function' ? (getServerId() || OFFICIAL_SERVER_ID) : OFFICIAL_SERVER_ID);
  const toolsRoot = () => {
    const sub = resolveToolsSubdir(activeServerId());
    return sub
      ? path.join(app.getPath('userData'), 'tools', sub)
      : path.join(app.getPath('userData'), 'tools');
  };
  const toolsDataRoot = () => {
    const sub = resolveToolsSubdir(activeServerId());
    return sub
      ? path.join(app.getPath('userData'), 'tools-data', sub)
      : path.join(app.getPath('userData'), 'tools-data');
  };
  const toolsCatalogCacheFile = () => path.join(app.getPath('userData'), resolveToolsCatalogCacheName(activeServerId()));
  const toolsAutostartFile = () => path.join(app.getPath('userData'), 'tools-autostart.json');
  const toolVersionDir = (id, version) => path.join(toolsRoot(), String(id), String(version));
  const toolInstalledFile = (id) => path.join(toolsRoot(), String(id), 'installed.json');
  const toolDataFile = (id) => path.join(toolsDataRoot(), `${String(id)}.json`);

  const opLocks = new Map();
  async function withToolLock(key, fn) {
    const k = String(key);
    const prev = opLocks.get(k) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    const tail = prev.then(() => next, () => next);
    opLocks.set(k, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (opLocks.get(k) === tail) opLocks.delete(k);
    }
  }

  function toolsStoreBase() {
    const settings = getSettings ? getSettings() : {};
    const sid = activeServerId();
    const override = sid === OFFICIAL_SERVER_ID && settings && typeof settings.siteUrl === 'string'
      ? settings.siteUrl.trim().replace(/\/+$/, '')
      : '';
    const api = (getCurrentApiUrl && getCurrentApiUrl()) || 'https://jx.7fa4.cn';
    return resolveToolsStoreBase(api, sid, override);
  }

  async function readInstalledMeta(id) {
    if (!TOOL_ID_RE.test(String(id))) return null;
    try {
      const meta = JSON.parse((await fsp.readFile(toolInstalledFile(id), 'utf8')).replace(/^\uFEFF/, ''));
      if (!meta || typeof meta !== 'object') return null;
      if (!TOOL_VERSION_RE.test(String(meta.version || ''))) return null;
      return meta;
    } catch {
      return null;
    }
  }

  function readInstalledMetaSync(id) {
    if (!TOOL_ID_RE.test(String(id))) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(toolInstalledFile(id), 'utf8').replace(/^\uFEFF/, ''));
      if (!meta || typeof meta !== 'object') return null;
      if (!TOOL_VERSION_RE.test(String(meta.version || ''))) return null;
      return meta;
    } catch {
      return null;
    }
  }

  function getToolManifestSync(id) {
    const installed = readInstalledMetaSync(id);
    if (!installed) return null;
    let manifestObj = null;
    try {
      const mPath = path.join(toolVersionDir(id, installed.version), 'manifest.json');
      const parsed = JSON.parse(fs.readFileSync(mPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manifestObj = parsed;
    } catch { /* fallback to installed.json */ }
    const src = manifestObj || installed;
    const winObj = (src.window && typeof src.window === 'object')
      ? src.window
      : ((installed.window && typeof installed.window === 'object') ? installed.window : {});
    const netObj = (src.network && typeof src.network === 'object')
      ? src.network
      : ((installed.network && typeof installed.network === 'object') ? installed.network : {});
    const cspObj = (src.csp && typeof src.csp === 'object')
      ? src.csp
      : ((installed.csp && typeof installed.csp === 'object') ? installed.csp : {});
    const iframeRaw = cspObj.iframe;
    const iframe = Array.isArray(iframeRaw)
      ? parseStringList(iframeRaw)
      : (iframeRaw === true ? ['https:'] : []);
    return {
      id: String(id),
      name: String(src.name || installed.name || id),
      version: String(installed.version),
      entry: isSafeToolRelPath(String(src.entry || '')) ? String(src.entry) : (installed.entry || 'index.html'),
      window: normalizeToolWindowConfig(winObj),
      networkDomains: parseStringList(netObj.domains),
      csp: {
        inlineScript: !!(cspObj.inlineScript ?? cspObj.inline_script),
        wasm: !!cspObj.wasm,
        dataFont: !!(cspObj.dataFont ?? cspObj.data_font),
        iframe
      },
      permissions: parseStringList(src.permissions || installed.permissions),
      grantedPermissions: parseStringList(installed.grantedPermissions || src.permissions || installed.permissions),
      previousVersion: typeof installed.previousVersion === 'string' ? installed.previousVersion : null,
      minProtocolVersion: typeof (src.minProtocolVersion || installed.minProtocolVersion) === 'string'
        ? String(src.minProtocolVersion || installed.minProtocolVersion).trim() || null
        : null
    };
  }

  function hasToolPermissionSync(id, permission) {
    const required = canonicalPermission(permission);
    if (!required) return false;
    if (required === 'theme' || required === 'storage' || required === 'logs' || required === 'window') {
      return true;
    }
    const installed = readInstalledMetaSync(id);
    if (!installed) return false;
    const hasExplicit = Array.isArray(installed.grantedPermissions) || Array.isArray(installed.permissions);
    const list = hasExplicit
      ? parseStringList(installed.grantedPermissions || installed.permissions)
      : parseStringList((getToolManifestSync(id) || {}).permissions);
    // 逐权限比对：files.read 不再等于 files.write；仅父级（files/clipboard）向下覆盖。
    return list.some((p) => permissionSatisfied(canonicalPermission(p), required));
  }

  async function hasToolPermission(id, permission) {
    return hasToolPermissionSync(id, permission);
  }

  function pickToolEntry(installed, preferred) {
    const files = Array.isArray(installed && installed.files)
      ? installed.files.map((f) => String(f.path || ''))
      : [];
    if (preferred && isSafeToolRelPath(String(preferred)) && (files.length === 0 || files.includes(String(preferred)))) {
      return String(preferred);
    }
    if (installed && isSafeToolRelPath(String(installed.entry || '')) && (files.length === 0 || files.includes(String(installed.entry)))) {
      return String(installed.entry);
    }
    if (files.includes('index.html')) return 'index.html';
    const html = files.find((p) => /\.html?$/i.test(p));
    return html || null;
  }

  // ---------- OJ Auth Headers for Store Developer Endpoints ----------
  async function getOjAuthHeaders(targetUrl) {
    const headers = {};
    if (session && session.defaultSession) {
      try {
        const cookies = await session.defaultSession.cookies.get({ url: targetUrl });
        if (cookies && cookies.length > 0) {
          headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        }
      } catch { /* ignore */ }
    }
    const identity = getOjIdentity ? await getOjIdentity() : null;
    if (identity && Number(identity.uid) > 0) {
      headers['X-OJ-Uid'] = String(identity.uid);
      if (identity.username) headers['X-OJ-Username'] = encodeURIComponent(String(identity.username));
    }
    return headers;
  }

  async function fetchStoreJson(url, timeoutMs = TOOL_MANIFEST_TIMEOUT, withAuth = false) {
    const headers = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };
    if (withAuth) Object.assign(headers, await getOjAuthHeaders(url));
    const res = await net.fetch(url, {
      cache: 'no-store',
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (!res.ok && data.error === undefined && data.message === undefined) {
        return { success: false, status: res.status, error: `HTTP ${res.status}` };
      }
      if (res.ok && data.success === undefined) {
        data.success = data.ok !== undefined ? !!data.ok : true;
      }
      if (!res.ok && data.success !== false) {
        data.success = false;
        data.error = data.message || data.error || `HTTP ${res.status}`;
        data.status = res.status;
      }
      return data;
    }
    if (!res.ok) return { success: false, status: res.status, error: `HTTP ${res.status}` };
    return { success: false, error: '响应不是有效 JSON' };
  }

  // ---------- Store Catalog / Detail / Install / Update / Local Import ----------
  async function fetchToolsManifest(opts = {}) {
    const q = opts && typeof opts.q === 'string' ? opts.q.trim() : '';
    const category = opts && typeof opts.category === 'string' ? opts.category.trim() : '';
    const sort = opts && typeof opts.sort === 'string' ? opts.sort.trim() : '';
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (category && category !== 'all') params.set('category', category);
    if (sort) params.set('sort', sort);
    params.set('t', String(Date.now()));
    const url = `${toolsStoreBase()}/api/tools/catalog?${params.toString()}`;
    const isUnfiltered = !q && (!category || category === 'all');

    try {
      const res = await net.fetch(url, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        signal: AbortSignal.timeout(TOOL_MANIFEST_TIMEOUT)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== 'object') throw new Error('商店目录格式异常');
      const items = Array.isArray(data.items)
        ? data.items
        : (Array.isArray(data.tools) ? data.tools : []);
      const payload = {
        success: true,
        tools: items,
        items,
        updatedAt: String(data.updatedAt || ''),
        cached: false
      };
      if (isUnfiltered) {
        await writeFileAtomic(toolsCatalogCacheFile(), JSON.stringify(payload)).catch(() => {});
      }
      return payload;
    } catch (e) {
      const errMsg = (e && e.message) || '获取商店目录失败';
      try {
        const cached = JSON.parse(await fsp.readFile(toolsCatalogCacheFile(), 'utf8'));
        if (cached && typeof cached === 'object') {
          cached.cached = true;
          cached.offlineError = errMsg;
          return cached;
        }
      } catch { /* no cache */ }
      return { success: false, tools: [], items: [], error: errMsg };
    }
  }

  async function fetchToolDetail(id) {
    const toolId = String(id || '');
    if (!TOOL_ID_RE.test(toolId)) return { success: false, error: '工具 ID 无效' };
    const url = `${toolsStoreBase()}/api/tools/${encodeURIComponent(toolId)}?t=${Date.now()}`;
    try {
      return await fetchStoreJson(url, TOOL_MANIFEST_TIMEOUT, false);
    } catch (e) {
      return { success: false, error: (e && e.message) || '获取工具详情失败' };
    }
  }

  function verifyAndCollectFiles(manifest, extracted, requireHashes) {
    const byPath = new Map(extracted.map((f) => [f.path, f]));
    const declared = Array.isArray(manifest.files) ? manifest.files : null;
    if (declared && declared.length > 0) {
      const verified = [];
      for (const item of declared) {
        if (!item || typeof item !== 'object') throw new Error('manifest.files 包含非对象条目');
        const rel = String(item.path || '');
        if (!isSafeToolRelPath(rel)) throw new Error(`manifest.files 路径非法：${rel}`);
        const actual = byPath.get(rel);
        if (!actual) throw new Error(`工具包缺少声明的文件：${rel}`);
        if (item.size !== undefined && Number(item.size) !== actual.size) {
          throw new Error(`文件大小校验失败：${rel}`);
        }
        if (item.sha256 !== undefined) {
          const sha = String(item.sha256).toLowerCase();
          if (!TOOL_SHA256_RE.test(sha) || actual.sha256 !== sha) {
            throw new Error(`SHA-256 校验失败：${rel}`);
          }
        } else if (requireHashes) {
          throw new Error(`商店包文件缺少 SHA-256：${rel}`);
        }
        verified.push(actual);
      }
      return verified;
    }
    if (requireHashes) throw new Error('商店工具包缺少完整性校验清单 (files)');
    return extracted;
  }

  async function installFromZipBytes(zipBuf, {
    source = 'store',
    requireHashes = true,
    allowDowngrade = false,
    grantedPermissions = null,
    fallbackMeta = null
  } = {}) {
    const root = toolsRoot();
    await mkdirWithRetry(root);
    const stagingDir = path.join(root, `.staging-zip-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    await mkdirWithRetry(stagingDir);

    try {
      const extracted = parseZipBuffer(zipBuf);
      for (const f of extracted) {
        const dest = path.resolve(stagingDir, ...f.path.split('/'));
        if (!dest.startsWith(stagingDir + path.sep)) throw new Error(`文件路径非法：${f.path}`);
        await mkdirWithRetry(path.dirname(dest));
        await writeFileSynced(dest, f.data);
      }

      const manifestEntry = extracted.find((f) => f.path === 'manifest.json');
      if (!manifestEntry) throw new Error('工具包缺少 manifest.json');
      let manifest;
      try { manifest = JSON.parse(manifestEntry.data.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) {
        throw new Error(`manifest.json 解析失败：${e.message}`);
      }
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('manifest.json 必须是 JSON 对象');
      }

      const id = String(manifest.id || '');
      const version = String(manifest.version || '');
      if (!TOOL_ID_RE.test(id)) throw new Error(`工具 ID 格式非法：${id}`);
      if (!TOOL_VERSION_RE.test(version)) throw new Error(`工具版本号格式非法：${version}`);
      if (manifest.minAppVersion && compareToolVersion(app.getVersion(), manifest.minAppVersion) < 0) {
        throw new Error(`请先更新应用（需要 v${manifest.minAppVersion} 及以上）`);
      }

      const verifiedFiles = verifyAndCollectFiles(manifest, extracted, requireHashes);
      const entry = (typeof manifest.entry === 'string' && isSafeToolRelPath(manifest.entry))
        ? manifest.entry
        : 'index.html';
      if (!verifiedFiles.some((f) => f.path === entry)) {
        throw new Error(`入口文件缺失：${entry}`);
      }

      return await withToolLock(id, async () => {
        const idDir = path.join(root, id);
        await mkdirWithRetry(idDir);
        const prev = await readInstalledMeta(id);
        if (!allowDowngrade && prev && compareToolVersion(version, prev.version) <= 0) {
          throw new Error(`不允许降级或重复安装（已安装 ${prev.version}，目标 ${version}）`);
        }

        const manager = getToolWindowManager();
        if (manager) manager.close(id);

        const targetDir = path.join(idDir, version);
        await rmWithRetry(targetDir, { recursive: true, force: true });
        await renameWithRetry(stagingDir, targetDir);

        const totalSize = verifiedFiles.reduce((n, f) => n + f.size, 0);
        const declaredPerms = parseStringList(manifest.permissions);
        let granted;
        if (Array.isArray(grantedPermissions)) {
          granted = parseStringList(grantedPermissions);
        } else if (prev) {
          const oldPerms = parseStringList(prev.grantedPermissions || prev.permissions);
          const declaredSet = new Set(declaredPerms);
          granted = oldPerms.filter((p) => declaredSet.has(p));
        } else {
          granted = declaredPerms;
        }

        const installed = {
          id,
          name: String(manifest.name || id),
          desc: String(manifest.description || manifest.summary || manifest.desc || ''),
          icon: String(manifest.icon || 'fas fa-puzzle-piece'),
          category: String(manifest.category || 'other'),
          author: manifest.author !== undefined ? manifest.author : (fallbackMeta && fallbackMeta.author !== undefined ? fallbackMeta.author : null),
          authorName: String(manifest.authorName || (fallbackMeta && fallbackMeta.authorName) || ''),
          version,
          entry,
          size: totalSize,
          source,
          installedAt: new Date().toISOString(),
          ...(prev ? { previousVersion: prev.version } : {}),
          permissions: declaredPerms,
          grantedPermissions: granted,
          ...(manifest.window ? { window: manifest.window } : {}),
          ...(manifest.network ? { network: manifest.network } : {}),
          ...(manifest.csp ? { csp: manifest.csp } : {}),
          ...(manifest.actions ? { actions: manifest.actions } : {}),
          ...(manifest.minProtocolVersion ? { minProtocolVersion: manifest.minProtocolVersion } : {}),
          files: verifiedFiles.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 }))
        };
        await writeFileAtomic(toolInstalledFile(id), JSON.stringify(installed, null, 2));

        try {
          const entries = await fsp.readdir(idDir, { withFileTypes: true });
          await Promise.all(
            entries
              .filter((e) => e.isDirectory() && e.name !== version)
              .map((e) => rmWithRetry(path.join(idDir, e.name), { recursive: true, force: true }).catch(() => {}))
          );
        } catch { /* ignore cleanup errors */ }

        return installed;
      });
    } catch (err) {
      await rmWithRetry(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async function installTool(sender, toolMeta) {
    const raw = (toolMeta && typeof toolMeta === 'object' && toolMeta.tool) ? toolMeta.tool : toolMeta;
    if (!raw || typeof raw !== 'object') return { success: false, error: '工具信息无效' };
    const id = String(raw.id || raw.toolId || '');
    if (!TOOL_ID_RE.test(id)) return { success: false, error: '工具 ID 无效' };
    if (raw.minAppVersion && compareToolVersion(app.getVersion(), raw.minAppVersion) < 0) {
      return { success: false, error: `请先更新应用（需要 v${raw.minAppVersion} 及以上）` };
    }
    const granted = Array.isArray(raw.grantedPermissions) ? parseStringList(raw.grantedPermissions) : null;
    const baseUrl = (typeof raw.downloadUrl === 'string' && /^https?:\/\//i.test(raw.downloadUrl))
      ? raw.downloadUrl
      : `${toolsStoreBase()}/api/tools/${encodeURIComponent(id)}/download`;
    const downloadUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}t=${Date.now()}`;

    const sendProgress = (payload) => {
      try {
        if (sender && !sender.isDestroyed()) sender.send('tools-progress', payload);
      } catch { /* ignore */ }
    };

    try {
      sendProgress({ id, phase: 'download', index: 0, count: 1, path: `${id}.zip`, received: 0, total: Number(raw.size) || 0 });
      const res = await net.fetch(downloadUrl, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        signal: AbortSignal.timeout(TOOL_FILE_TIMEOUT)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const zipBuf = Buffer.from(await res.arrayBuffer());
      sendProgress({ id, phase: 'download', index: 1, count: 1, path: `${id}.zip`, received: zipBuf.length, total: zipBuf.length });
      const installed = await installFromZipBytes(zipBuf, {
        source: 'store',
        requireHashes: true,
        allowDowngrade: false,
        grantedPermissions: granted,
        fallbackMeta: raw
      });
      return { success: true, installed };
    } catch (e) {
      return { success: false, error: (e && e.message) || '安装工具失败' };
    }
  }

  async function updateOneTool(sender, idOrOpts, grantedPermissions) {
    const id = (idOrOpts && typeof idOrOpts === 'object') ? String(idOrOpts.id || idOrOpts.toolId || '') : String(idOrOpts || '');
    const granted = (idOrOpts && typeof idOrOpts === 'object' && Array.isArray(idOrOpts.grantedPermissions))
      ? idOrOpts.grantedPermissions
      : (Array.isArray(grantedPermissions) ? grantedPermissions : null);
    if (!TOOL_ID_RE.test(id)) return { success: false, error: '工具 ID 无效' };
    const cur = await readInstalledMeta(id);
    if (!cur) return { success: false, error: '工具未安装' };
    const detail = await fetchToolDetail(id);
    const item = (detail && (detail.item || detail.tool)) || detail;
    const latestVer = item && item.version;
    if (!latestVer) return { success: false, error: (detail && detail.error) || '获取商店版本失败' };
    if (compareToolVersion(latestVer, cur.version) <= 0) {
      return { success: false, error: '当前已是最新版本（不允许降级）' };
    }
    const installArg = { ...item };
    if (granted) installArg.grantedPermissions = granted;
    return installTool(sender, installArg);
  }

  async function listInstalledTools() {
    const installed = {};
    let entries = [];
    try {
      entries = await fsp.readdir(toolsRoot(), { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !TOOL_ID_RE.test(entry.name)) continue;
      const meta = await readInstalledMeta(entry.name);
      if (!meta) continue;
      const item = {
        version: String(meta.version),
        installedAt: String(meta.installedAt || ''),
        size: Number(meta.size) || 0
      };
      for (const k of [
        'name', 'desc', 'icon', 'category', 'author', 'authorName',
        'entry', 'source', 'previousVersion', 'permissions', 'grantedPermissions',
        'window', 'network', 'csp', 'actions'
      ]) {
        if (meta[k] !== undefined) item[k] = meta[k];
      }
      installed[entry.name] = item;
    }
    return { success: true, installed };
  }

  async function updateAllTools(sender, opts = {}) {
    const catalog = await fetchToolsManifest({});
    if (!catalog || !catalog.success) return catalog || { success: false, error: '获取目录失败' };
    const items = Array.isArray(catalog.items) ? catalog.items : (Array.isArray(catalog.tools) ? catalog.tools : []);
    const byId = new Map(items.filter((x) => x && x.id).map((x) => [String(x.id), x]));
    const { installed } = await listInstalledTools();
    const autoGrant = !!(opts && opts.autoGrant);
    const results = [];

    for (const [id, info] of Object.entries(installed || {})) {
      if ((info.source || 'store') !== 'store') continue;
      const remote = byId.get(id);
      if (!remote || !remote.version) continue;
      if (compareToolVersion(remote.version, info.version) <= 0) continue;
      const curPerms = new Set(parseStringList(info.grantedPermissions || info.permissions));
      const newPerms = parseStringList(remote.permissions).filter((p) => !curPerms.has(p));
      if (newPerms.length > 0 && !autoGrant) {
        results.push({
          id,
          success: false,
          needsPermissionConfirm: true,
          newPermissions: newPerms,
          version: remote.version
        });
        continue;
      }
      const res = await installTool(sender, remote);
      results.push({
        id,
        success: !!(res && res.success),
        version: remote.version,
        error: res && res.error
      });
    }
    return { success: true, results };
  }

  async function importLocalTool(zipPathOrOpts) {
    const settings = getSettings ? getSettings() : {};
    const devMode = !!(settings && (settings.toolsDevMode || settings.developerMode));
    if (!devMode) {
      return { success: false, error: '请先在设置中开启「开发者模式」后再导入本地工具包' };
    }
    let zipPath = '';
    let granted = null;
    if (typeof zipPathOrOpts === 'string') {
      zipPath = zipPathOrOpts.trim();
    } else if (zipPathOrOpts && typeof zipPathOrOpts === 'object') {
      zipPath = String(zipPathOrOpts.zipPath || zipPathOrOpts.path || '').trim();
      if (Array.isArray(zipPathOrOpts.grantedPermissions)) granted = zipPathOrOpts.grantedPermissions;
    }
    if (!zipPath) {
      const mainWin = getMainWindow ? getMainWindow() : undefined;
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWin, {
        title: '选择本地工具包（.zip）',
        properties: ['openFile'],
        filters: [{ name: '工具包 (.zip)', extensions: ['zip'] }]
      });
      if (canceled || !filePaths || !filePaths.length) {
        return { success: true, canceled: true };
      }
      zipPath = filePaths[0];
    }
    try {
      const zipBuf = await fsp.readFile(zipPath);
      const installed = await installFromZipBytes(zipBuf, {
        source: 'local',
        requireHashes: false,
        allowDowngrade: true,
        grantedPermissions: granted
      });
      return { success: true, installed };
    } catch (e) {
      return { success: false, error: (e && e.message) || '导入本地工具包失败' };
    }
  }

  async function removeTool(idOrOpts, deleteDataArg) {
    const toolId = (idOrOpts && typeof idOrOpts === 'object')
      ? String(idOrOpts.id || idOrOpts.toolId || '')
      : String(idOrOpts || '');
    const deleteData = (idOrOpts && typeof idOrOpts === 'object')
      ? !!idOrOpts.deleteData
      : !!deleteDataArg;
    if (!TOOL_ID_RE.test(toolId)) return { success: false, error: '工具 ID 无效' };
    return withToolLock(toolId, async () => {
      try {
        const manager = getToolWindowManager();
        if (manager) manager.close(toolId);
        await rmWithRetry(path.join(toolsRoot(), toolId), { recursive: true, force: true });
        if (deleteData) {
          await rmWithRetry(toolDataFile(toolId), { force: true }).catch(() => {});
        }
        return { success: true };
      } catch (e) {
        return { success: false, error: e.message || '卸载工具失败' };
      }
    });
  }

  async function getToolEntryUrl(id, entry) {
    if (!TOOL_ID_RE.test(String(id))) return { success: false, error: '工具 ID 无效' };
    const installed = await readInstalledMeta(String(id));
    if (!installed) return { success: false, error: '工具未安装' };
    const entryPath = pickToolEntry(installed, entry);
    if (!entryPath) return { success: false, error: '工具入口文件缺失' };
    const encoded = entryPath.split('/').map(encodeURIComponent).join('/');
    return { success: true, url: `tool://${String(id)}/${encoded}` };
  }

  // ---------- 提交 / 我的投稿 ----------
  async function packInstalledToolZip(id) {
    const installed = await readInstalledMeta(id);
    if (!installed) throw new Error('工具未安装');
    const verDir = toolVersionDir(id, installed.version);
    const entries = [];
    async function walk(dir) {
      const list = await fsp.readdir(dir, { withFileTypes: true });
      for (const item of list) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) await walk(full);
        else if (item.isFile()) {
          const rel = path.relative(verDir, full).replace(/\\/g, '/');
          entries.push({ name: rel, data: await fsp.readFile(full) });
        }
      }
    }
    await walk(verDir);
    if (!entries.some((e) => e.name === 'manifest.json')) {
      const identity = typeof getOjIdentity === 'function' ? getOjIdentity() : null;
      const rawAuthor = Number(installed.author);
      const authorUid = Number.isFinite(rawAuthor) && rawAuthor > 0
        ? Math.floor(rawAuthor)
        : (identity && Number(identity.uid) > 0 ? Math.floor(Number(identity.uid)) : 0);
      const synthManifest = {
        id: installed.id || id,
        name: installed.name || id,
        summary: installed.summary || installed.desc || '',
        description: installed.description || installed.desc || '',
        version: installed.version || '1.0.0',
        author: authorUid,
        authorName: installed.authorName || '',
        category: installed.category || 'other',
        entry: installed.entry || 'index.html',
        icon: installed.icon || '',
        minAppVersion: installed.minAppVersion || '4.0.0',
        protocolVersion: installed.protocolVersion || 1,
        minProtocolVersion: installed.minProtocolVersion || '1.0',
        singleInstance: installed.singleInstance !== false,
        background: !!installed.background,
        window: installed.window || { width: 960, height: 680, minWidth: 480, minHeight: 360 },
        permissions: Array.isArray(installed.permissions) ? installed.permissions : [],
        network: installed.network || { enabled: false, domains: [] },
        csp: installed.csp || { inlineScript: false, wasm: false, iframe: [], dataFont: false },
        actions: Array.isArray(installed.actions) ? installed.actions : [],
        changelog: installed.changelog || ''
      };
      entries.push({
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(synthManifest, null, 2), 'utf8')
      });
    }
    return createZipBuffer(entries);
  }

  async function submitTool(idOrOpts, isUpdate) {
    let zipBuf;
    try {
      if (idOrOpts && typeof idOrOpts === 'object' && (idOrOpts.zipPath || idOrOpts.path)) {
        zipBuf = await fsp.readFile(String(idOrOpts.zipPath || idOrOpts.path));
      } else {
        const id = (idOrOpts && typeof idOrOpts === 'object') ? String(idOrOpts.id || idOrOpts.toolId || '') : String(idOrOpts || '');
        if (!TOOL_ID_RE.test(id)) return { success: false, error: '缺少 zip 文件路径或工具 ID' };
        zipBuf = await packInstalledToolZip(id);
      }
    } catch (e) {
      return { success: false, error: (e && e.message) || '打包工具失败' };
    }
    const url = `${toolsStoreBase()}/api/tools/submit`;
    try {
      const auth = await getOjAuthHeaders(url);
      const headers = { 'Content-Type': 'application/zip', ...auth };
      if (isUpdate !== undefined) headers['X-7FA4-Submit-Mode'] = isUpdate ? 'update' : 'create';
      const res = await net.fetch(url, {
        method: 'POST',
        headers,
        body: zipBuf,
        signal: AbortSignal.timeout(TOOL_FILE_TIMEOUT)
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = null; }
      if (data && typeof data === 'object') {
        if (!res.ok && data.success !== false) {
          return { success: false, status: res.status, error: data.message || data.error || '提交失败' };
        }
        if (res.ok && data.success === undefined) data.success = data.ok !== undefined ? !!data.ok : true;
        return data;
      }
      return res.ok ? { success: true } : { success: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (e) {
      return { success: false, error: (e && e.message) || '提交工具失败' };
    }
  }

  async function myToolSubmissions() {
    const url = `${toolsStoreBase()}/api/tools/my?t=${Date.now()}`;
    try {
      return await fetchStoreJson(url, TOOL_MANIFEST_TIMEOUT, true);
    } catch (e) {
      return { success: false, error: (e && e.message) || '获取投稿列表失败' };
    }
  }

  // ---------- 隔离 KV 存储 (tools-data/<id>.json, 5MB 配额) ----------
  async function readToolKv(id) {
    try {
      const obj = JSON.parse(await fsp.readFile(toolDataFile(id), 'utf8'));
      return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch {
      return {};
    }
  }

  async function storageGet(id, key) {
    const toolId = String(id || '');
    const k = String(key || '');
    if (!TOOL_ID_RE.test(toolId) || !k) return { success: false, error: '参数无效' };
    return withToolLock(`kv:${toolId}`, async () => {
      const map = await readToolKv(toolId);
      return { success: true, value: Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null };
    });
  }

  async function storageSet(id, key, value) {
    const toolId = String(id || '');
    const k = String(key || '');
    if (!TOOL_ID_RE.test(toolId) || !k) return { success: false, error: '参数无效' };
    return withToolLock(`kv:${toolId}`, async () => {
      const map = await readToolKv(toolId);
      map[k] = value === undefined ? null : value;
      const json = JSON.stringify(map);
      if (Buffer.byteLength(json, 'utf8') > TOOL_STORAGE_QUOTA_BYTES) {
        return { success: false, error: '超出单工具 5MB 存储配额' };
      }
      await writeFileAtomic(toolDataFile(toolId), json);
      return { success: true };
    });
  }

  async function storageRemove(id, key) {
    const toolId = String(id || '');
    const k = String(key || '');
    if (!TOOL_ID_RE.test(toolId) || !k) return { success: false, error: '参数无效' };
    return withToolLock(`kv:${toolId}`, async () => {
      const map = await readToolKv(toolId);
      const deleted = Object.prototype.hasOwnProperty.call(map, k);
      if (deleted) {
        delete map[k];
        await writeFileAtomic(toolDataFile(toolId), JSON.stringify(map));
      }
      return { success: true, deleted };
    });
  }

  async function storageClear(id) {
    const toolId = String(id || '');
    if (!TOOL_ID_RE.test(toolId)) return { success: false, error: '工具 ID 无效' };
    return withToolLock(`kv:${toolId}`, async () => {
      await rmWithRetry(toolDataFile(toolId), { force: true }).catch(() => {});
      return { success: true };
    });
  }

  // ---------- 日志 ----------
  const logRing = [];
  const logRate = new Map();
  function toolLog(toolId, level, message) {
    const id = TOOL_ID_RE.test(String(toolId || '')) ? String(toolId) : 'unknown';
    const now = Date.now();
    const rate = logRate.get(id);
    if (!rate || now - rate.start > 60 * 1000) logRate.set(id, { start: now, count: 1 });
    else if (rate.count >= LOG_RATE_LIMIT) return;
    else rate.count += 1;
    const entry = {
      time: new Date().toISOString(),
      toolId: id,
      level: ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info',
      message: String(message || '').slice(0, 512)
    };
    logRing.push(entry);
    if (logRing.length > LOG_RING_SIZE) logRing.splice(0, logRing.length - LOG_RING_SIZE);
    try {
      if (entry.level === 'warn' || entry.level === 'error') console.warn(`[tool:${id}] ${entry.message}`);
      else console.log(`[tool:${id}] ${entry.message}`);
    } catch { /* ignore */ }
  }

  // ---------- IPC 注册 ----------
  handleMainIpc('tools-fetch-manifest', (event, opts) => fetchToolsManifest(opts));
  handleMainIpc('tools-fetch-detail', (event, id) => fetchToolDetail(id));
  handleMainIpc('tools-install', (event, toolMeta) => installTool(event.sender, toolMeta));
  handleMainIpc('tools-update', (event, idOrOpts, granted) => updateOneTool(event.sender, idOrOpts, granted));
  handleMainIpc('tools-update-all', (event, opts) => updateAllTools(event.sender, opts));
  handleMainIpc('tools-import-local', (event, zipPathOrOpts) => importLocalTool(zipPathOrOpts));
  handleMainIpc('tools-list-installed', () => listInstalledTools());
  // 卸载：工具窗口（加载失败页）也要能卸载自身，因此对 'tool' 开放；但必须与调用方绑定，
  // 工具来源只允许卸载自己，其它情况返回明确错误（不再被 isAllowedSender 静默拒绝）。
  handleAllowedIpc('tools-remove', ['main', 'tool'], (event, idOrOpts, deleteData) => {
    const explicitId = (idOrOpts && typeof idOrOpts === 'object')
      ? String(idOrOpts.id || idOrOpts.toolId || '')
      : String(idOrOpts || '');
    if (!TOOL_ID_RE.test(explicitId)) return { success: false, error: '工具 ID 无效，无法卸载' };
    const callerId = resolveCallerToolId(event, explicitId);
    if (!callerId) return { success: false, error: '无法识别调用方工具，卸载已拒绝' };
    if (callerId !== explicitId) return { success: false, error: '工具只能卸载自身' };
    return removeTool(idOrOpts, deleteData);
  });
  handleMainIpc('tools-get-entry-url', (event, id, entry) => getToolEntryUrl(id, entry));
  handleMainIpc('tools-submit', (event, idOrOpts, isUpdate) => submitTool(idOrOpts, isUpdate));
  handleMainIpc('tools-update-remote', (event, idOrOpts) => submitTool(idOrOpts, true));
  handleMainIpc('tools-my-submissions', () => myToolSubmissions());

  handleAllowedIpc('tools-list-background', ['main', 'tool'], () => {
    const manager = getToolWindowManager();
    return { success: true, ids: manager ? manager.listBackgroundIds() : [] };
  });
  handleAllowedIpc('tools-stop-background', ['main', 'tool'], (event, id) => {
    const manager = getToolWindowManager();
    return manager ? manager.stopBackground(id) : { success: true, stopped: false };
  });

  // toolId 一律经 resolveCallerToolId 与调用方绑定：工具来源只能用自身 toolId，
  // 主窗口（工具中心）可代为传任意已安装工具 ID（P2-5）。
  handleAllowedIpc('tool-storage-get', ['tool', 'main'], (event, toolId, key) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return storageGet(id, key);
  });
  handleAllowedIpc('tool-storage-set', ['tool', 'main'], (event, toolId, key, value) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return storageSet(id, key, value);
  });
  handleAllowedIpc('tool-storage-remove', ['tool', 'main'], (event, toolId, key) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return storageRemove(id, key);
  });
  handleAllowedIpc('tool-storage-clear', ['tool', 'main'], (event, toolId) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return storageClear(id);
  });

  handleAllowedIpc('tool-get-users-snapshot', ['tool', 'main'], async () => {
    const snapshot = await requestUsersSnapshot();
    return {
      success: true,
      users: (snapshot && snapshot.users) || {},
      usersJson: (snapshot && snapshot.usersJson) || {},
      ranklistOrder: (snapshot && snapshot.ranklistOrder) || []
    };
  }, 'users.read');

  handleMainIpc('tool-grant-permissions', async (event, toolId, permissions) => {
    const id = TOOL_ID_RE.test(String(toolId || '')) ? String(toolId) : '';
    if (!id) return { success: false, error: '工具 ID 无效' };
    const granted = parseStringList(permissions);
    return withToolLock(id, async () => {
      const meta = await readInstalledMeta(id);
      if (!meta) return { success: false, error: '工具未安装' };
      meta.grantedPermissions = granted;
      await writeFileAtomic(toolInstalledFile(id), JSON.stringify(meta, null, 2));
      return { success: true, granted, grantedPermissions: granted };
    });
  });

  handleAllowedIpc('tool-window-confirm-close', ['tool', 'main'], (event, toolId, allow) => {
    const manager = getToolWindowManager();
    if (!manager) return { success: false, error: '工具窗口服务未就绪' };
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return manager.confirmClose(id, !!allow);
  });

  ipcMain.on('tool-window-set-title', (event, toolId, title) => {
    if (!isAllowedSender(event, ['tool', 'main'])) return;
    const manager = getToolWindowManager();
    const id = resolveCallerToolId(event, toolId);
    if (manager && id) manager.setTitle(id, title);
  });
  ipcMain.on('tool-window-set-dirty', (event, toolId, dirty) => {
    if (!isAllowedSender(event, ['tool', 'main'])) return;
    const manager = getToolWindowManager();
    const id = resolveCallerToolId(event, toolId);
    if (manager && id) manager.markDirty(id, !!dirty);
  });
  ipcMain.on('tool-log', (event, toolId, level, message) => {
    if (!isAllowedSender(event, ['tool', 'main'])) return;
    // 工具来源忽略显式 toolId，强制记到调用方名下，防止日志冒名/污染其它工具日志环。
    const id = resolveCallerToolId(event, toolId);
    if (id) toolLog(id, level, message);
  });

  // ---------- 扩展系统能力：悬浮窗 / 屏幕信息 / 工具自启动 / 声音 ----------
  async function readAutostartMap() {
    try {
      const raw = await fsp.readFile(toolsAutostartFile(), 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  async function writeAutostartMap(map) {
    await writeFileAtomic(toolsAutostartFile(), JSON.stringify(map || {}, null, 2));
  }

  function resolveCallerToolId(event, explicitToolId) {
    const manager = getToolWindowManager();
    const senderToolId = manager ? manager.getToolIdForSender(event.sender) : '';
    return senderToolId || (TOOL_ID_RE.test(String(explicitToolId || '')) ? String(explicitToolId) : '');
  }

  handleAllowedIpc('tool-window-set-options', ['tool', 'main'], (event, toolId, opts) => {
    const manager = getToolWindowManager();
    if (!manager) return { success: false, error: '工具窗口服务未就绪' };
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    const allowOverlay = hasToolPermissionSync(id, 'window.overlay') || hasToolPermissionSync(id, 'timer.float');
    return manager.setWindowOptions(id, opts, allowOverlay);
  });

  handleAllowedIpc('tool-window-show', ['tool', 'main'], (event, toolId) => {
    const manager = getToolWindowManager();
    if (!manager) return { success: false, error: '工具窗口服务未就绪' };
    const id = resolveCallerToolId(event, toolId);
    return id ? manager.show(id) : { success: false, error: '工具 ID 无效' };
  });

  handleAllowedIpc('tool-window-hide', ['tool', 'main'], (event, toolId) => {
    const manager = getToolWindowManager();
    if (!manager) return { success: false, error: '工具窗口服务未就绪' };
    const id = resolveCallerToolId(event, toolId);
    return id ? manager.hide(id) : { success: false, error: '工具 ID 无效' };
  });

  handleAllowedIpc('tool-get-display-info', ['tool', 'main'], () => {
    const manager = getToolWindowManager();
    if (!manager) return { success: false, error: '工具窗口服务未就绪' };
    return manager.getDisplayInfo();
  });

  handleAllowedIpc('tool-autostart-get', ['tool', 'main'], async (event, toolId) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    const map = await readAutostartMap();
    const loginSettings = typeof app.getLoginItemSettings === 'function' ? app.getLoginItemSettings() : { openAtLogin: false };
    return {
      success: true,
      enabled: !!map[id],
      openAtLogin: !!loginSettings.openAtLogin
    };
  }, 'autostart');

  handleAllowedIpc('tool-autostart-set', ['tool', 'main'], async (event, toolId, enabled, opts) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    const map = await readAutostartMap();
    if (enabled) map[id] = { enabled: true, startHidden: !(opts && opts.startHidden === false), updatedAt: Date.now() };
    else delete map[id];
    await writeAutostartMap(map);
    return { success: true, enabled: !!map[id] };
  }, 'autostart');

  handleAllowedIpc('tool-play-sound', ['tool', 'main'], (event, opts) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    const type = String(o.type || 'beep');
    try {
      const { shell } = require('electron');
      if (type === 'beep' && shell && typeof shell.beep === 'function') {
        shell.beep();
      }
    } catch { /* ignore */ }
    const win = getMainWindow ? getMainWindow() : null;
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send('tool-audio-play', {
          type,
          frequency: Number(o.frequency) || 880,
          durationMs: Math.min(5000, Math.max(40, Number(o.durationMs) || 220)),
          volume: Math.min(1, Math.max(0, Number(o.volume ?? 0.6))),
          dataUrl: typeof o.dataUrl === 'string' && o.dataUrl.startsWith('data:audio/') ? o.dataUrl : ''
        });
      } catch { /* ignore */ }
    }
    return { success: true, type };
  }, 'audio');

  async function launchAutostartTools() {
    const manager = getToolWindowManager();
    if (!manager) return;
    const map = await readAutostartMap();
    const ids = Object.keys(map).filter((id) => map[id] && map[id].enabled && TOOL_ID_RE.test(id));
    for (const id of ids) {
      try {
        const meta = await readInstalledMeta(id);
        if (!meta) continue;
        const entryRes = await getToolEntryUrl(id, meta.entry);
        if (!entryRes || !entryRes.success || !entryRes.url) continue;
        const cfg = map[id] || {};
        manager.open({
          id,
          name: meta.name || id,
          version: meta.version || '',
          url: entryRes.url,
          startHidden: cfg.startHidden !== false,
          background: true
        });
      } catch (e) {
        toolLog(id, 'warn', `自启动失败: ${e && e.message}`);
      }
    }
  }

  return {
    toolsRoot,
    toolVersionDir,
    readInstalledMeta,
    pickToolEntry,
    getToolManifestSync,
    buildToolCsp,
    hasToolPermission,
    hasToolPermissionSync,
    toolMimeType,
    isSafeToolRelPath,
    toolLog,
    logRing,
    launchAutostartTools
  };
}

module.exports = {
  registerToolPlatform,
  parseZipBuffer,
  createZipBuffer,
  buildToolCsp,
  canonicalPermission,
  isSafeToolRelPath,
  toolMimeType
};
