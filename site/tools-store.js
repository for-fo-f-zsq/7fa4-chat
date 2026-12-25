'use strict';

/**
 * 7FA4 Chat 官方工具商店与审核后台（路由入口与对外门面）。
 *
 * 子模块：
 *   - site/tools/dev-auth.js         开发者令牌签发/校验与审核审计
 *   - site/tools/package.js          ZIP 包提取、manifest 校验与摘要映射
 *   - site/tools/public-handlers.js  公开目录/详情/下载/图标 + 作者提交与查询
 *   - site/tools/admin-handlers.js   管理审核队列、上架/驳回/下架/恢复/删除与统计
 */

const path = require('path');
const crypto = require('crypto');
const adminAuth = require('./admin-auth');
const { sendJson } = require('./lib/http');
const { createJsonStore } = require('./lib/fs-store');
const { compareSemver } = require('./lib/semver');
const { parseZip, buildZip } = require('./lib/zip');
const { createDevAuth } = require('./tools/dev-auth');
const { createPublicHandlers } = require('./tools/public-handlers');
const { createAdminHandlers } = require('./tools/admin-handlers');

const DATA_DIR = process.env.TOOLS_DATA_DIR || path.join(__dirname, 'data', 'tools');
const CATALOG_FILE = path.join(DATA_DIR, 'catalog.json');
const SUBMISSIONS_FILE = path.join(DATA_DIR, 'submissions.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const PACKAGES_DIR = path.join(DATA_DIR, 'packages');
const SECRET_FILE = path.join(DATA_DIR, '.secret');

const MAX_LOGS = 1000;
const MAX_JSON_BYTES = 1024 * 1024;

const onStoreError = (err) => console.error('[tools-store] 写入失败:', err);
const catalogStore = createJsonStore(CATALOG_FILE, { onError: onStoreError });
const submissionsStore = createJsonStore(SUBMISSIONS_FILE, { onError: onStoreError });
const logsStore = createJsonStore(LOGS_FILE, { onError: onStoreError });

async function appendLog(entry) {
  const record = {
    id: 'tl_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
    timestamp: new Date().toISOString(),
    ...entry
  };
  await logsStore.update((items) => [record, ...items].slice(0, MAX_LOGS));
  return record;
}

const devAuth = createDevAuth({
  dataDir: DATA_DIR,
  secretFile: SECRET_FILE,
  maxJsonBytes: MAX_JSON_BYTES
});

const publicHandlers = createPublicHandlers({
  dataDir: DATA_DIR,
  catalogStore,
  submissionsStore,
  appendLog,
  resolveDeveloper: devAuth.resolveDeveloper
});

const adminHandlers = createAdminHandlers({
  dataDir: DATA_DIR,
  packagesDir: PACKAGES_DIR,
  maxLogs: MAX_LOGS,
  maxJsonBytes: MAX_JSON_BYTES,
  catalogStore,
  submissionsStore,
  logsStore,
  appendLog,
  auditAdmin: devAuth.auditAdmin
});

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Dev-Token, X-OJ-Uid, X-OJ-Username, X-Admin-Password'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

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
    await publicHandlers.handleCatalog(req, res, url);
    return true;
  }

  if (pathname === '/api/tools/dev/token' && req.method === 'POST') {
    await devAuth.handleDevToken(req, res);
    return true;
  }

  if (pathname === '/api/tools/submit' && req.method === 'POST') {
    await publicHandlers.handleSubmit(req, res);
    return true;
  }

  if (pathname === '/api/tools/my' && req.method === 'GET') {
    await publicHandlers.handleMySubmissions(req, res);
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
      await adminHandlers.handleAdminQueue(req, res);
      return true;
    }
    if (pathname === '/api/tools/admin/logs' && req.method === 'GET') {
      await adminHandlers.handleAdminLogs(req, res, url);
      return true;
    }

    const adminAction = /^\/api\/tools\/admin\/([a-z0-9][a-z0-9_-]{1,48})\/(approve|reject|takedown|restore)$/.exec(pathname);
    if (adminAction && req.method === 'POST') {
      const [, id, action] = adminAction;
      if (action === 'approve') await adminHandlers.handleAdminApprove(req, res, id);
      else if (action === 'reject') await adminHandlers.handleAdminReject(req, res, id);
      else if (action === 'takedown') await adminHandlers.handleAdminTakedown(req, res, id);
      else if (action === 'restore') await adminHandlers.handleAdminRestore(req, res, id);
      return true;
    }

    const adminDel = /^\/api\/tools\/admin\/([a-z0-9][a-z0-9_-]{1,48})$/.exec(pathname);
    if (adminDel && req.method === 'DELETE') {
      await adminHandlers.handleAdminDelete(req, res, adminDel[1], url);
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
  }

  // 公开工具详情 / 下载 / 图标
  const dlMatch = /^\/api\/tools\/([a-z0-9][a-z0-9_-]{1,48})\/download$/.exec(pathname);
  if (dlMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    await publicHandlers.handleDownload(req, res, dlMatch[1]);
    return true;
  }

  const iconMatch = /^\/api\/tools\/([a-z0-9][a-z0-9_-]{1,48})\/icon$/.exec(pathname);
  if (iconMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    await publicHandlers.handleIcon(req, res, iconMatch[1]);
    return true;
  }

  const detailMatch = /^\/api\/tools\/([a-z0-9][a-z0-9_-]{1,48})$/.exec(pathname);
  if (detailMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    await publicHandlers.handleDetail(req, res, detailMatch[1]);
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
  getAdminStats: adminHandlers.getAdminStats
};
