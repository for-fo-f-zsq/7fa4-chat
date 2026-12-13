// 多后端（Server Profile）统一 URL 解析与分区路径工具（主进程与引擎共用，零依赖）。
//   - jx.7fa4.cn / in.7fa4.cn 同属官方 '7fa4-oj'，共用老 data.db、tools/ 与 :8888 端口；
//   - 自定义后端使用完整 origin（不强加 :8888），按 serverId 隔离 data-<id>.db、tools/<id>/ 与商店缓存。

const DEFAULT_OJ_URL = 'https://jx.7fa4.cn';
const DEFAULT_OJ_BASE_URL = 'https://jx.7fa4.cn:8888';
const OFFICIAL_SERVER_ID = '7fa4-oj';
const OFFICIAL_HOSTS = new Set(['jx.7fa4.cn', 'in.7fa4.cn']);

function parseUrlSafe(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
}

function isOfficialOjUrl(raw) {
  const u = parseUrlSafe(raw);
  return !!(u && OFFICIAL_HOSTS.has(u.hostname.toLowerCase()));
}

function sanitizeServerId(raw, fallback = OFFICIAL_SERVER_ID) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
  if (!s || s === '.' || s === '..') return fallback;
  return s.slice(0, 64);
}

/** 规范化用户填入的后端 URL：官方 OJ 自动升级 https；自定义保留显式协议与端口 */
function normalizeServerUrl(raw) {
  const u = parseUrlSafe(raw);
  if (!u) return DEFAULT_OJ_URL;
  const host = u.hostname.toLowerCase();
  if (OFFICIAL_HOSTS.has(host)) {
    return `https://${host}`;
  }
  const proto = u.protocol === 'http:' ? 'http:' : 'https:';
  return `${proto}//${u.host}`.replace(/\/+$/, '');
}

/** 代理与引擎实际请求的 origin：仅官方 OJ 无显式端口时补 :8888 */
function resolveProxyTargetBase(raw) {
  const u = parseUrlSafe(raw);
  if (!u) return DEFAULT_OJ_BASE_URL;
  const host = u.hostname.toLowerCase();
  if (OFFICIAL_HOSTS.has(host)) {
    return u.port ? `${u.protocol}//${u.host}` : `https://${host}:8888`;
  }
  return `${u.protocol}//${u.host}`.replace(/\/+$/, '');
}

function deriveServerIdFromUrl(raw, reportedServerId) {
  if (isOfficialOjUrl(raw)) return OFFICIAL_SERVER_ID;
  if (reportedServerId && String(reportedServerId).trim()) {
    return sanitizeServerId(reportedServerId, OFFICIAL_SERVER_ID);
  }
  const u = parseUrlSafe(raw);
  if (!u) return OFFICIAL_SERVER_ID;
  const hostWithPort = u.port ? `${u.hostname}_${u.port}` : u.hostname;
  return sanitizeServerId(hostWithPort, OFFICIAL_SERVER_ID);
}

function resolveDbFilename(serverId) {
  const id = sanitizeServerId(serverId, OFFICIAL_SERVER_ID);
  return id === OFFICIAL_SERVER_ID ? 'data.db' : `data-${id}.db`;
}

function resolveToolsSubdir(serverId) {
  const id = sanitizeServerId(serverId, OFFICIAL_SERVER_ID);
  return id === OFFICIAL_SERVER_ID ? '' : id;
}

function resolveToolsCatalogCacheName(serverId) {
  const id = sanitizeServerId(serverId, OFFICIAL_SERVER_ID);
  return id === OFFICIAL_SERVER_ID ? 'tools-catalog-cache.json' : `tools-catalog-cache-${id}.json`;
}

function resolveToolsStoreBase(apiUrl, serverId, siteUrlOverride = '') {
  const id = sanitizeServerId(serverId, OFFICIAL_SERVER_ID);
  const override = String(siteUrlOverride || '').trim().replace(/\/+$/, '');
  if (id === OFFICIAL_SERVER_ID) {
    if (override) return override;
    return `${resolveProxyTargetBase(apiUrl || DEFAULT_OJ_URL)}/7fa4-chat`;
  }
  return resolveProxyTargetBase(apiUrl);
}

module.exports = {
  DEFAULT_OJ_URL,
  DEFAULT_OJ_BASE_URL,
  OFFICIAL_SERVER_ID,
  isOfficialOjUrl,
  sanitizeServerId,
  normalizeServerUrl,
  resolveProxyTargetBase,
  deriveServerIdFromUrl,
  resolveDbFilename,
  resolveToolsSubdir,
  resolveToolsCatalogCacheName,
  resolveToolsStoreBase,
};
