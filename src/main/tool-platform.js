'use strict';

// ============================================================================
// 工具平台 v2（Electron 主进程门面 + IPC 注册）
// 子模块见 src/main/tools/:
//   - csp.js         动态 CSP 与 window 配置规范化
//   - store.js       官方商店 API / 离线缓存 / 元数据 / 权限 / 安装卸载
//   - submissions.js 打包投稿 / 我的投稿
//   - kv-store.js    隔离 KV 存储 (5MB 配额, LRU + 防抖原子落盘)
//   - system-caps.js 悬浮窗 / 屏幕信息 / 工具自启动 / 声音中继
// ============================================================================

const path = require('path');

let toolProtocol;
try {
  toolProtocol = require('../shared/tool-protocol');
} catch {
  toolProtocol = require('./shared/tool-protocol');
}

const {
  ERROR_CODES,
  compareSemver,
  canonicalPermission,
  permissionSatisfied,
  makeToolError
} = toolProtocol;

const {
  writeFileAtomic: defaultWriteFileAtomic,
  rmWithRetry: defaultRmWithRetry,
  renameWithRetry: defaultRenameWithRetry,
  mkdirWithRetry: defaultMkdirWithRetry,
  writeFileSynced: defaultWriteFileSynced
} = require('./lib/fs-atomic');
const { mimeFromPath } = require('./lib/mime');
const { isSafeZipRelPath, parseZipBuffer, createZipBuffer } = require('./lib/zip');
const { buildToolCsp } = require('./tools/csp');
const { createKvStore } = require('./tools/kv-store');
const { createToolStore } = require('./tools/store');
const { createToolSubmissions } = require('./tools/submissions');
const { createSystemCaps } = require('./tools/system-caps');

const {
  OFFICIAL_SERVER_ID,
  resolveToolsSubdir,
  resolveToolsCatalogCacheName,
  resolveToolsStoreBase
} = require('./server-profile');

const TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const TOOL_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const TOOL_SHA256_RE = /^[0-9a-f]{64}$/;
const TOOL_MANIFEST_TIMEOUT = 20000;
const TOOL_FILE_TIMEOUT = 60000;
const MAX_ZIP_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const LOG_RATE_LIMIT = 100;
const LOG_RING_SIZE = 500;

const isSafeToolRelPath = isSafeZipRelPath;

function toolMimeType(file) {
  return mimeFromPath(file, '');
}

function parseStringList(val) {
  if (!Array.isArray(val)) return [];
  return val
    .filter((v) => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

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
    writeFileAtomic = defaultWriteFileAtomic,
    rmWithRetry = defaultRmWithRetry,
    renameWithRetry = defaultRenameWithRetry,
    mkdirWithRetry = defaultMkdirWithRetry,
    writeFileSynced = defaultWriteFileSynced,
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

  // ---------- 日志 ----------
  const logRing = [];
  const logRate = new Map();
  function toolLog(toolId, level, message) {
    const id = TOOL_ID_RE.test(String(toolId || '')) ? String(toolId) : 'unknown';
    const now = Date.now();
    const rate = logRate.get(id);
    if (!rate || now - rate.start > 60 * 1000) logRate.set(id, { start: now, count: 1 });
    else if (rate.count >= LOG_RATE_LIMIT) {
      return makeToolError(ERROR_CODES.rate_limited, `工具日志超出限流（${LOG_RATE_LIMIT}/min）`);
    }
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
    return { success: true };
  }

  // ---------- 子模块装配 ----------
  const kvStore = createKvStore({
    app,
    toolDataFile,
    withToolLock,
    writeFileAtomic,
    rmWithRetry,
    toolLog,
    TOOL_ID_RE,
    ERROR_CODES,
    makeToolError
  });

  const store = createToolStore({
    app,
    dialog,
    session,
    net,
    getToolWindowManager,
    getMainWindow,
    getSettings,
    getOjIdentity,
    writeFileAtomic,
    rmWithRetry,
    renameWithRetry,
    mkdirWithRetry,
    writeFileSynced,
    toolsRoot,
    toolsCatalogCacheFile,
    toolVersionDir,
    toolInstalledFile,
    toolDataFile,
    toolsStoreBase,
    withToolLock,
    clearToolKvCache: kvStore.clearToolKvCache,
    parseStringList,
    toolProtocol,
    TOOL_ID_RE,
    TOOL_VERSION_RE,
    TOOL_SHA256_RE,
    TOOL_MANIFEST_TIMEOUT,
    TOOL_FILE_TIMEOUT,
    MAX_ZIP_DOWNLOAD_BYTES
  });

  const submissions = createToolSubmissions({
    net,
    getOjIdentity,
    readInstalledMeta: store.readInstalledMeta,
    toolVersionDir,
    toolsStoreBase,
    getOjAuthHeaders: store.getOjAuthHeaders,
    fetchStoreJson: store.fetchStoreJson,
    TOOL_ID_RE,
    TOOL_MANIFEST_TIMEOUT,
    TOOL_FILE_TIMEOUT
  });

  const systemCaps = createSystemCaps({
    app,
    handleAllowedIpc,
    getToolWindowManager,
    getMainWindow,
    toolsAutostartFile,
    writeFileAtomic,
    readInstalledMeta: store.readInstalledMeta,
    getToolEntryUrl: store.getToolEntryUrl,
    hasToolPermissionSync: store.hasToolPermissionSync,
    toolLog,
    TOOL_ID_RE
  });

  const { resolveCallerToolId } = systemCaps;

  // ---------- IPC 注册 ----------
  handleMainIpc('tools-fetch-manifest', (event, opts) => store.fetchToolsManifest(opts));
  handleMainIpc('tools-fetch-detail', (event, id) => store.fetchToolDetail(id));
  handleMainIpc('tools-install', (event, toolMeta) => store.installTool(event.sender, toolMeta));
  handleMainIpc('tools-update', (event, idOrOpts, granted) => store.updateOneTool(event.sender, idOrOpts, granted));
  handleMainIpc('tools-update-all', (event, opts) => store.updateAllTools(event.sender, opts));
  handleMainIpc('tools-import-local', (event, zipPathOrOpts) => store.importLocalTool(zipPathOrOpts));
  handleMainIpc('tools-list-installed', () => store.listInstalledTools());
  handleAllowedIpc('tools-remove', ['main', 'tool'], (event, idOrOpts, deleteData) => {
    const explicitId = (idOrOpts && typeof idOrOpts === 'object')
      ? String(idOrOpts.id || idOrOpts.toolId || '')
      : String(idOrOpts || '');
    if (!TOOL_ID_RE.test(explicitId)) return makeToolError(ERROR_CODES.invalid_params, '工具 ID 无效，无法卸载');
    const callerId = resolveCallerToolId(event, explicitId);
    if (!callerId) return makeToolError(ERROR_CODES.permission_denied, '无法识别调用方工具，卸载已拒绝');
    if (callerId !== explicitId) return makeToolError(ERROR_CODES.permission_denied, '工具只能卸载自身');
    return store.removeTool(idOrOpts, deleteData);
  });
  handleMainIpc('tools-get-entry-url', (event, id, entry) => store.getToolEntryUrl(id, entry));
  handleMainIpc('tools-submit', (event, idOrOpts, isUpdate) => submissions.submitTool(idOrOpts, isUpdate));
  handleMainIpc('tools-update-remote', (event, idOrOpts) => submissions.submitTool(idOrOpts, true));
  handleMainIpc('tools-my-submissions', () => submissions.myToolSubmissions());

  handleAllowedIpc('tools-list-background', ['main', 'tool'], () => {
    const manager = getToolWindowManager();
    return { success: true, ids: manager ? manager.listBackgroundIds() : [] };
  });
  handleAllowedIpc('tools-stop-background', ['main', 'tool'], (event, id) => {
    const manager = getToolWindowManager();
    return manager ? manager.stopBackground(id) : { success: true, stopped: false };
  });

  handleAllowedIpc('tool-storage-get', ['tool', 'main'], (event, toolId, key) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return kvStore.storageGet(id, key);
  });
  handleAllowedIpc('tool-storage-set', ['tool', 'main'], (event, toolId, key, value) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return kvStore.storageSet(id, key, value);
  });
  handleAllowedIpc('tool-storage-remove', ['tool', 'main'], (event, toolId, key) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return { success: false, error: '工具 ID 无效' };
    return kvStore.storageRemove(id, key);
  });
  handleAllowedIpc('tool-storage-clear', ['tool', 'main'], (event, toolId) => {
    const id = resolveCallerToolId(event, toolId);
    if (!id) return makeToolError(ERROR_CODES.invalid_params, '工具 ID 无效');
    return kvStore.storageClear(id);
  });
  handleAllowedIpc('tool-storage-flush', ['tool', 'main'], (event, toolId) => {
    const id = toolId ? resolveCallerToolId(event, toolId) : '';
    return kvStore.flushToolStorage(id || undefined);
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
      const meta = await store.readInstalledMeta(id);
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
    const id = resolveCallerToolId(event, toolId);
    if (id) toolLog(id, level, message);
  });

  systemCaps.registerSystemCapsIpc();

  return {
    toolsRoot,
    toolVersionDir,
    readInstalledMeta: store.readInstalledMeta,
    pickToolEntry: store.pickToolEntry,
    getToolManifestSync: store.getToolManifestSync,
    buildToolCsp,
    hasToolPermission: store.hasToolPermission,
    hasToolPermissionSync: store.hasToolPermissionSync,
    toolMimeType,
    isSafeToolRelPath,
    toolLog,
    logRing,
    flushToolStorage: kvStore.flushToolStorage,
    launchAutostartTools: systemCaps.launchAutostartTools
  };
}

module.exports = {
  registerToolPlatform,
  parseZipBuffer,
  createZipBuffer,
  buildToolCsp,
  canonicalPermission,
  permissionSatisfied,
  compareSemver,
  MAX_ZIP_DOWNLOAD_BYTES,
  isSafeToolRelPath,
  toolMimeType
};
