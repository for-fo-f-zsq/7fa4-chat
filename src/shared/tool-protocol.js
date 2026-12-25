'use strict';

// ============================================================================
// Tool Protocol v2 — Single Source of Truth
// Shared constants, SemVer comparison, permission normalization, error helpers,
// and manifest v1/v2 validation & transparent upgrade.
// ============================================================================

const PROTOCOL_VERSION = '2.0';
const MANIFEST_VERSION = 2;

const TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const TOOL_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;

const ERROR_CODES = Object.freeze({
  permission_denied: 'permission_denied',
  not_supported: 'not_supported',
  invalid_params: 'invalid_params',
  quota_exceeded: 'quota_exceeded',
  rate_limited: 'rate_limited',
  aborted: 'aborted',
  no_host: 'no_host',
  internal: 'internal',
});

const CANONICAL_PERMISSIONS = Object.freeze([
  'files.read',
  'files.write',
  'clipboard.read',
  'clipboard.write',
  'notify',
  'shell.open',
  'users.read',
  'chat.share',
  'chat.insert',
  'chat.context',
  'chat.action',
  'window.overlay',
  'autostart',
  'audio',
  'display',
  'tools.invoke',
  'theme',
  'storage',
  'logs',
  'window',
]);

const PERMISSION_LABELS = Object.freeze({
  files: '读写本地文件',
  'files.read': '读取本地文件',
  'files.write': '保存/写入本地文件',
  clipboard: '读写剪贴板',
  'clipboard.read': '读取剪贴板',
  'clipboard.write': '写入剪贴板',
  notify: '发送系统通知',
  'shell.open': '打开外部链接',
  'users.read': '读取用户列表',
  'chat.share': '向聊天发送图片/文件',
  'chat.insert': '向输入框插入草稿',
  'chat.context': '读取当前会话信息',
  'chat.action': '接收聊天消息操作',
  'window.overlay': '悬浮窗/置顶窗口控制',
  'timer.float': '悬浮计时器窗口',
  autostart: '随应用自启动',
  audio: '播放提示音',
  display: '读取屏幕信息',
  'tools.invoke': '调用其他工具',
  theme: '读取应用主题',
  storage: '使用隔离本地存储',
  logs: '写入诊断日志',
  window: '控制自身窗口标题与状态',
});

/**
 * Parent permission -> covered granular permissions (legacy umbrella compat).
 * Reverse never holds (files.read does not satisfy files.write).
 */
const PERMISSION_PARENTS = Object.freeze({
  'files.read': 'files',
  'files.write': 'files',
  'clipboard.read': 'clipboard',
  'clipboard.write': 'clipboard',
});

/**
 * One-way legacy implication: granted -> required.
 */
const PERMISSION_IMPLIED = Object.freeze({
  'window.overlay': Object.freeze(['timer.float']),
});

const BUILTIN_PERMISSIONS = Object.freeze(['theme', 'storage', 'logs', 'window']);

function parseStringList(val) {
  if (!Array.isArray(val)) return [];
  const out = [];
  const seen = new Set();
  for (const item of val) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isSafeRelPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(p)) return false;
  const segs = p.split(/[\\/]+/);
  return segs.every((s) => s && s !== '.' && s !== '..');
}

// ---------- SemVer (supports prerelease & build metadata) ----------

const NUMERIC_IDENT_RE = /^\d+$/;

function parseSemver(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (s.startsWith('v') || s.startsWith('V')) s = s.slice(1).trim();
  if (!s) return { major: 0, minor: 0, patch: 0, pre: [] };

  // Strip build metadata (+...)
  const plusIdx = s.indexOf('+');
  if (plusIdx >= 0) s = s.slice(0, plusIdx);

  // Split prerelease (-...)
  const dashIdx = s.indexOf('-');
  const corePart = dashIdx >= 0 ? s.slice(0, dashIdx) : s;
  const prePart = dashIdx >= 0 ? s.slice(dashIdx + 1) : '';

  const core = corePart.split('.').map((p) => {
    const n = parseInt(p.trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });

  const pre = prePart
    ? prePart.split('.').filter(Boolean).map((id) => (NUMERIC_IDENT_RE.test(id) ? Number(id) : id))
    : [];

  return {
    major: core[0] || 0,
    minor: core[1] || 0,
    patch: core[2] || 0,
    extra: core.length > 3 ? core.slice(3) : [],
    pre,
  };
}

/**
 * Compare two SemVer strings.
 * Returns -1 if a < b, 0 if a == b, 1 if a > b.
 * Properly orders prereleases per SemVer 2.0.0:
 *   1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-beta < 1.0.0-beta.2 < 1.0.0-beta.11 < 1.0.0-rc.1 < 1.0.0
 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  // Handle non-standard 4+ numeric segments (e.g. 1.2.3.4)
  const extraLen = Math.max(pa.extra.length, pb.extra.length);
  for (let i = 0; i < extraLen; i++) {
    const x = pa.extra[i] || 0;
    const y = pb.extra[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }

  const aHasPre = pa.pre.length > 0;
  const bHasPre = pb.pre.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre) return 1; // release > prerelease
  if (!bHasPre) return -1;

  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    if (i >= pa.pre.length) return -1; // shorter prerelease has lower precedence
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    const xNum = typeof x === 'number';
    const yNum = typeof y === 'number';
    if (xNum && yNum) return x > y ? 1 : -1;
    if (xNum && !yNum) return -1; // numeric < non-numeric
    if (!xNum && yNum) return 1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

function isProtocolCompatible(minProtocolVersion, hostVersion = PROTOCOL_VERSION) {
  const min = String(minProtocolVersion == null ? '' : minProtocolVersion).trim();
  if (!min) return true;
  return compareSemver(min, hostVersion) <= 0;
}

// ---------- Permissions ----------

function canonicalPermission(permission) {
  const lowered = String(permission || '').trim().toLowerCase();
  switch (lowered) {
    case 'files':
      return 'files';
    case 'files.read':
    case 'file.read':
      return 'files.read';
    case 'files.write':
    case 'file.write':
      return 'files.write';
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
    case 'chat.insert':
    case 'chat-insert':
      return 'chat.insert';
    case 'chat.context':
    case 'chat-context':
      return 'chat.context';
    case 'chat.action':
    case 'chat-action':
      return 'chat.action';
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

function permissionSatisfied(granted, required) {
  if (!granted || !required) return false;
  if (granted === required) return true;
  if (PERMISSION_PARENTS[required] === granted) return true;
  const implied = PERMISSION_IMPLIED[required];
  return Array.isArray(implied) && implied.includes(granted);
}

// ---------- Structured Error Helper ----------

function makeToolError(code, message, details) {
  const safeCode = ERROR_CODES[code] || ERROR_CODES.internal;
  const msg = String(message || safeCode);
  const err = {
    success: false,
    code: safeCode,
    error: msg,
    message: msg,
  };
  if (details !== undefined) err.details = details;
  return err;
}

// ---------- Manifest v2 validation & transparent v1 upgrade ----------

function validateManifest(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      errors: ['manifest.json 必须是 JSON 对象'],
      manifest: null,
      upgradedFrom: null,
    };
  }

  const rawManifestVer = Number(raw.manifestVersion);
  const isV2 = rawManifestVer === MANIFEST_VERSION;
  const upgradedFrom = isV2 ? null : (Number.isFinite(rawManifestVer) && rawManifestVer > 0 ? rawManifestVer : 1);

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !TOOL_ID_RE.test(id)) {
    errors.push(`工具 ID 格式非法：${raw.id}`);
  }

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!version || !TOOL_VERSION_RE.test(version)) {
    errors.push(`工具版本号格式非法：${raw.version}`);
  }

  const entryRaw = typeof raw.entry === 'string' && raw.entry.trim() ? raw.entry.trim() : 'index.html';
  if (!isSafeRelPath(entryRaw)) {
    errors.push(`入口文件路径非法：${entryRaw}`);
  }

  const rawPerms = parseStringList(raw.permissions);
  const permissions = [];
  const seenPerms = new Set();
  for (const p of rawPerms) {
    const canon = canonicalPermission(p) || p;
    if (!seenPerms.has(canon)) {
      seenPerms.add(canon);
      permissions.push(canon);
    }
  }

  const netObj = raw.network && typeof raw.network === 'object' && !Array.isArray(raw.network)
    ? raw.network
    : {};
  const networkDomains = parseStringList(netObj.domains);
  const network = {
    enabled: Boolean(netObj.enabled || networkDomains.length > 0),
    domains: networkDomains,
  };

  const cspObj = raw.csp && typeof raw.csp === 'object' && !Array.isArray(raw.csp)
    ? raw.csp
    : {};
  const iframeRaw = cspObj.iframe;
  const csp = {
    inlineScript: !!(cspObj.inlineScript ?? cspObj.inline_script),
    wasm: !!cspObj.wasm,
    dataFont: !!(cspObj.dataFont ?? cspObj.data_font),
    iframe: Array.isArray(iframeRaw)
      ? parseStringList(iframeRaw)
      : (iframeRaw === true ? ['https:'] : []),
  };

  const windowObj = raw.window && typeof raw.window === 'object' && !Array.isArray(raw.window)
    ? { ...raw.window }
    : {};

  const summary = String(raw.summary || raw.description || raw.desc || '');
  const description = String(raw.description || raw.summary || raw.desc || '');
  const minProtocolVersion = typeof raw.minProtocolVersion === 'string' && raw.minProtocolVersion.trim()
    ? raw.minProtocolVersion.trim()
    : (isV2 ? PROTOCOL_VERSION : '1.0');

  const manifest = {
    manifestVersion: MANIFEST_VERSION,
    id,
    name: String(raw.name || id),
    version,
    summary,
    description,
    desc: description,
    icon: String(raw.icon || 'fas fa-puzzle-piece'),
    category: String(raw.category || 'other'),
    author: raw.author !== undefined ? raw.author : null,
    authorName: String(raw.authorName || ''),
    entry: entryRaw,
    minAppVersion: typeof raw.minAppVersion === 'string' ? raw.minAppVersion.trim() : null,
    protocolVersion: raw.protocolVersion != null ? raw.protocolVersion : (isV2 ? PROTOCOL_VERSION : '1.0'),
    minProtocolVersion,
    singleInstance: raw.singleInstance !== false,
    background: !!(raw.background || windowObj.background),
    window: windowObj,
    permissions,
    network,
    csp,
    actions: Array.isArray(raw.actions) ? raw.actions : [],
    ...(Array.isArray(raw.files) ? { files: raw.files } : {}),
    ...(typeof raw.changelog === 'string' ? { changelog: raw.changelog } : {}),
  };

  return {
    ok: errors.length === 0,
    errors,
    manifest,
    upgradedFrom,
  };
}

module.exports = {
  PROTOCOL_VERSION,
  MANIFEST_VERSION,
  TOOL_ID_RE,
  TOOL_VERSION_RE,
  ERROR_CODES,
  CANONICAL_PERMISSIONS,
  PERMISSION_LABELS,
  PERMISSION_PARENTS,
  PERMISSION_IMPLIED,
  BUILTIN_PERMISSIONS,
  parseStringList,
  isSafeRelPath,
  parseSemver,
  compareSemver,
  isProtocolCompatible,
  canonicalPermission,
  permissionSatisfied,
  makeToolError,
  validateManifest,
};
