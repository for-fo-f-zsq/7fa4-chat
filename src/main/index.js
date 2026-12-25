const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, dialog, session, clipboard, safeStorage, protocol, net, shell, Notification, powerMonitor, systemPreferences } = require('electron');
const fs = require('fs').promises;
const fsCb = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { pathToFileURL } = require('url');

// —— 本地资源特权协议（tool:// 已安装的在线工具），必须在 app ready 之前注册 ——
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'tool',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

const { createProxyMiddleware } = require('http-proxy-middleware');
const { UserStore, migrateLegacy, importLegacyData } = require('./storage');
const { ToolWindowManager } = require('./tool-windows');
const { registerToolPlatform } = require('./tool-platform');
const {
  DEFAULT_OJ_URL,
  OFFICIAL_SERVER_ID,
  normalizeServerUrl,
  resolveProxyTargetBase,
  deriveServerIdFromUrl,
  resolveDbFilename,
} = require('./server-profile');
const { writeFileAtomic, rmWithRetry, renameWithRetry, mkdirWithRetry, writeFileSynced } = require('./lib/fs-atomic');
const { createSecurity } = require('./app/security');
const { createProxyServer } = require('./app/proxy-server');
const { createEngineBridge } = require('./app/engine-bridge');
const { createSettings } = require('./app/settings');
const { SITE_NOTICE_WIDTH, SITE_NOTICE_MARGIN, createSiteNotice } = require('./app/site-notice');
const { registerFilesIpc } = require('./app/files-ipc');
const { createFileDrag } = require('./app/file-drag');
const { createUpdater } = require('./app/updater');
const { registerCacheAndData } = require('./app/cache-and-data');

const rendererEnvUrl = process.env.ELECTRON_RENDERER_URL || '';
let devOriginPort = '';
try { devOriginPort = new URL(rendererEnvUrl).port || ''; } catch { devOriginPort = ''; }

const FLUSH_TIMEOUT_MS = 5000;
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const UPDATE_FIRST_CHECK_DELAY_MS = 30 * 1000;
const isAutostartLaunch = process.argv.includes('--autostart');

let mainWindow = null;
let toolWindowManager = null;
let toolPlatform = null;
let siteNotice = null;
let tray = null;
let minimizeToTray = true;
let forceClose = false;
let pendingRestart = false;
let flushPromise = null;
let flushResolver = null;
let currentApiUrl = DEFAULT_OJ_URL;
let reportedServerId = null;
let currentServerId = OFFICIAL_SERVER_ID;
let userStore = null;
const cachedIconImages = new Map();
const pendingToolUsersReqs = new Map();

const security = createSecurity({
  ipcMain,
  getMainWindow: () => mainWindow,
  getToolWindowManager: () => toolWindowManager,
  getSiteNoticeWindow: () => (siteNotice ? siteNotice.getWindow() : null),
  getToolPlatform: () => toolPlatform,
  getServerPort: () => proxyServer.getServerPort(),
  getDevOriginPort: () => devOriginPort,
});
const { SAFE_URL_PROTOCOLS, isAllowedAppNavigation, isAllowedSender, handleAllowedIpc, handleMainIpc } = security;

const proxyServer = createProxyServer({
  app,
  express,
  session,
  net,
  getCurrentApiUrl: () => currentApiUrl,
  resolveProxyTargetBase,
  getDevOriginPort: () => devOriginPort,
  mainDir: __dirname,
  mountProxyRoutes: (serverApp, proxyTargetBase) => {
    for (const prefix of ['/api', '/logout', '/chat', '/user', '/ranklist']) {
      serverApp.use(prefix, createProxyMiddleware({ target: proxyTargetBase + prefix, changeOrigin: true }));
    }
    serverApp.use('/notices', createProxyMiddleware({ target: proxyTargetBase + '/notices', changeOrigin: true }));
    serverApp.use('/notice', createProxyMiddleware({ target: proxyTargetBase + '/notice', changeOrigin: true }));
  },
});

const engineBridge = createEngineBridge({
  app,
  BrowserWindow,
  ipcMain,
  session,
  mainDir: __dirname,
  isAllowedSender,
  getUserStore: () => userStore,
  getCachedSetting: () => settings.getCachedSetting(),
  getCurrentApiUrl: () => currentApiUrl,
  resolveProxyTargetBase,
  DEFAULT_OJ_URL,
});

function getAppIconPath() {
  return app.isPackaged ? path.join(process.resourcesPath, 'icon/icon.png') : path.join(__dirname, '../../resources/icon/icon.png');
}

function getWindowIconPath() {
  if (process.platform === 'win32') {
    const ico = app.isPackaged ? path.join(process.resourcesPath, 'icon/icon.ico') : path.join(__dirname, '../../resources/icon/icon.ico');
    if (fsCb.existsSync(ico)) return ico;
  }
  return getAppIconPath();
}

function getCachedNativeImage(iconPath) {
  if (!iconPath) return null;
  if (cachedIconImages.has(iconPath)) return cachedIconImages.get(iconPath);
  const img = nativeImage.createFromPath(iconPath);
  cachedIconImages.set(iconPath, img);
  return img;
}

function closeAuxiliaryWindows() {
  try { if (siteNotice) siteNotice.closeSiteNoticeWindow(); } catch {}
  try { if (toolWindowManager) toolWindowManager.closeAll(); } catch {}
}

function notifyFlushDone() {
  if (flushResolver) {
    const resolve = flushResolver;
    flushResolver = null;
    resolve();
  }
}

async function ensureFlushedBeforeQuit() {
  if (forceClose) return;
  if (flushPromise) return flushPromise;
  flushPromise = (async () => {
    const canAskRenderer = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isCrashed());
    if (canAskRenderer) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (flushResolver === finish) flushResolver = null;
          resolve();
        };
        flushResolver = finish;
        const timer = setTimeout(finish, FLUSH_TIMEOUT_MS);
        try { mainWindow.webContents.send('app-flush-before-close'); } catch { finish(); }
      });
    }
    if (userStore) {
      try { userStore.checkpoint(); } catch (e) { console.error('[Store] checkpoint 失败:', e.message); }
    }
    forceClose = true;
  })();
  return flushPromise;
}

function getLinuxAutostartFile() {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', '7fa4-chat.desktop');
}

async function applyLaunchAtStartup(enabled) {
  const openAtLogin = !!enabled;
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({ openAtLogin, args: ['--autostart'] });
      return;
    }
    if (process.platform === 'linux') {
      const desktopFile = getLinuxAutostartFile();
      if (openAtLogin) {
        await fs.mkdir(path.dirname(desktopFile), { recursive: true });
        const execTarget = (process.env.APPIMAGE || process.execPath).replace(/"/g, '\\"');
        const content = ['[Desktop Entry]', 'Type=Application', 'Version=1.0', 'Name=7FA4 Chat', 'Comment=7FA4 Chat Desktop Client', `Exec="${execTarget}" --autostart`, 'StartupNotify=false', 'Terminal=false', 'X-GNOME-Autostart-enabled=true', ''].join('\n');
        await fs.writeFile(desktopFile, content, 'utf8');
      } else {
        await fs.rm(desktopFile, { force: true });
      }
    }
  } catch (err) {
    console.error('[Autostart] 设置开机自启动失败:', err && err.message);
  }
}

function appRestart() {
  try {
    app.isQuitting = true;
    closeAuxiliaryWindows();
    if (userStore) {
      try { userStore.checkpoint(); } catch {}
      try { userStore.close(); } catch {}
    }
    if (process.platform === 'linux' && process.env.APPIMAGE) {
      const { spawn } = require('child_process');
      const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done; sleep 1; exec "${process.env.APPIMAGE}"`;
      spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' }).unref();
      app.exit(0);
      return;
    }
    app.relaunch();
    app.quit();
  } catch (err) {
    console.error('[Restart] 重启失败:', err && err.message);
    app.quit();
  }
}

function gitlabLatestPackage() {
  const base = currentServerId === OFFICIAL_SERVER_ID ? currentApiUrl : DEFAULT_OJ_URL;
  return `${base.replace(/\/+$/, '')}:9080/api/v4/projects/886/packages/generic/7FA4-Chat/latest`;
}

function siteSponsorsUrl() {
  const base = currentServerId === OFFICIAL_SERVER_ID ? currentApiUrl : DEFAULT_OJ_URL;
  return `${base.replace(/\/+$/, '')}:8888/7fa4-chat/api/sponsors`;
}

const updater = createUpdater({
  app,
  dialog,
  handleMainIpc,
  getMainWindow: () => mainWindow,
  getGitlabLatestPackage: gitlabLatestPackage,
  ensureFlushedBeforeQuit,
  closeAuxiliaryWindows,
  getUserStore: () => userStore,
  updateCheckIntervalMs: UPDATE_CHECK_INTERVAL_MS,
  updateFirstCheckDelayMs: UPDATE_FIRST_CHECK_DELAY_MS,
});

const cacheAndData = registerCacheAndData({
  app,
  dialog,
  session,
  handleMainIpc,
  getMainWindow: () => mainWindow,
  getUserStore: () => userStore,
  getEngineInstance: () => engineBridge.getInstance(),
  getToolWindowManager: () => toolWindowManager,
  getServerId: () => currentServerId,
  OFFICIAL_SERVER_ID,
  resolveDbFilename,
  usersDbPath: app.isPackaged ? path.join(__dirname, '../renderer/users.7c') : path.join(app.getAppPath(), 'public/users.7c'),
});

const WINDOW_BG_BY_THEME = { default: '#F7F9FC', contrast: '#FCFCFD', sand: '#F7F2EA', sage: '#F1F5EF', graphite: '#16181C', midnight: '#0F1626' };
function windowBackgroundColor() {
  const cached = settings.getCachedSetting();
  const theme = (cached && cached.theme) || 'default';
  return WINDOW_BG_BY_THEME[theme] || WINDOW_BG_BY_THEME.default;
}

const settings = createSettings({
  app,
  safeStorage,
  session,
  normalizeServerUrl,
  deriveServerIdFromUrl,
  DEFAULT_OJ_URL,
  handleMainIpc,
  hooks: {
    getMinimizeToTray: () => minimizeToTray,
    setMinimizeToTray: (v) => { minimizeToTray = v; },
    getAutoUpdateEnabled: () => updater.isEnabled(),
    getCurrentApiUrl: () => currentApiUrl,
    setCurrentApiUrl: (v) => { currentApiUrl = v; },
    getCurrentServerId: () => currentServerId,
    setCurrentServerId: (v) => { currentServerId = v; },
    getToolWindowManager: () => toolWindowManager,
    onThemeChanged: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.setBackgroundColor(windowBackgroundColor()); } catch {}
      }
    },
    applyLaunchAtStartup,
    startProxyServer: () => proxyServer.startServer(proxyServer.getServerPort()),
    restartProxyServer: async () => {
      const port = proxyServer.getServerPort();
      await proxyServer.stopServer();
      await proxyServer.startServer(port);
    },
    onServerChanged: async (nextServerId, hasSavedCred) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try {
          await mainWindow.webContents.executeJavaScript(
            `try{localStorage.removeItem('7fa4_logined');localStorage.removeItem('7fa4_self');localStorage.removeItem('7fa4_last_uid');${hasSavedCred ? "localStorage.setItem('7fa4_auto_login','1');" : "localStorage.removeItem('7fa4_auto_login');"}}catch(e){}`,
          );
        } catch {}
      }
      cacheAndData.clearUsersDbCache();
      engineBridge.disposeEngine();
      try { if (userStore && typeof userStore.close === 'function') userStore.close(); } catch {}
      currentServerId = nextServerId;
      try {
        userStore = new UserStore(path.join(app.getPath('userData'), resolveDbFilename(currentServerId))).init();
      } catch (e) {
        console.error('[Store] 切换后端初始化 SQLite 失败:', e.message);
        userStore = null;
      }
      engineBridge.clearLoadError();
      await engineBridge.ensureEngineReady();
      updater.applyUpdateFeedUrl();
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.reload(); } catch {}
      }
    },
    onApiUrlChangedSameServer: () => {
      const engine = engineBridge.getInstance();
      if (engine && typeof engine.rpc === 'function') {
        engine.rpc('oj-reconnect', {}).catch(() => {});
        updater.applyUpdateFeedUrl();
      }
    },
    onApiChangedCheckUpdate: () => {
      if (!app.isPackaged) return;
      const u = updater.getAutoUpdater();
      if (u) u.checkForUpdates().catch((err) => console.error('[Updater] API变更后检查更新失败:', err.message));
    },
    onAutoUpdateChanged: (enabled) => updater.setEnabled(enabled),
  },
});

const siteNoticeBottomRightPos = (height = 140) => {
  const { workArea } = screen.getPrimaryDisplay();
  return {
    x: workArea.x + workArea.width - SITE_NOTICE_WIDTH - SITE_NOTICE_MARGIN,
    y: workArea.y + workArea.height - height - SITE_NOTICE_MARGIN,
  };
};

siteNotice = createSiteNotice({
  app,
  BrowserWindow,
  Notification,
  ipcMain,
  shell,
  handleAllowedIpc,
  isAllowedSender,
  getMainWindow: () => mainWindow,
  getCachedSetting: () => settings.getCachedSetting(),
  rendererEnvUrl,
  siteNoticePreloadPath: path.join(__dirname, '../preload/site-notice.js'),
  siteNoticeHtmlPath: app.isPackaged ? path.join(__dirname, '../renderer/site-notice.html') : path.join(app.getAppPath(), 'src/renderer/site-notice.html'),
  siteNoticeBottomRightPos,
  pinAlwaysOnTop: (siteNoticeWin) => siteNoticeWin.setAlwaysOnTop(true, 'screen-saver'),
  SAFE_URL_PROTOCOLS,
});

ipcMain.on('site-notice-sync', (event, payload) => {
  if (!isAllowedSender(event, 'main')) return;
  siteNotice.sync(payload);
});

const filesIpc = registerFilesIpc({
  app,
  dialog,
  session,
  net,
  shell,
  BrowserWindow,
  handleAllowedIpc,
  handleMainIpc,
  getMainWindow: () => mainWindow,
  getServerId: () => currentServerId,
  OFFICIAL_SERVER_ID,
  katexCssPath: app.isPackaged
    ? path.join(process.resourcesPath, 'katex', 'katex.min.css')
    : path.join(app.getAppPath(), 'node_modules', 'katex', 'dist', 'katex.min.css'),
});

const fileDrag = createFileDrag({
  app,
  nativeImage,
  ipcMain,
  isAllowedSender,
  getCachedNativeImage,
  getAppIconPath,
  filesCacheDir: filesIpc.filesCacheDir,
});

// 渲染进程加载：等价地址候选 + 重试，全失败则显示诊断页，避免静默白屏
function rendererUrlCandidates(rawUrl) {
  const list = [];
  const push = (u) => { if (u && !list.includes(u)) list.push(u); };
  push(rawUrl);
  try {
    const u = new URL(rawUrl);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    const scheme = u.protocol === 'https:' ? 'https' : 'http';
    if (u.hostname === 'localhost') { push(`${scheme}://127.0.0.1:${port}/`); push(`${scheme}://[::1]:${port}/`); }
    else if (u.hostname === '127.0.0.1') push(`${scheme}://[::1]:${port}/`);
    else if (u.hostname === '[::1]' || u.hostname === '::1') push(`${scheme}://127.0.0.1:${port}/`);
  } catch {}
  return list;
}

function rendererFailPage(tried) {
  const items = tried.map((t) => `<li style="margin:2px 0"><code style="color:#8ab4f8">${t.url}</code> → ${t.err}</li>`).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>界面加载失败</title></head><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#1b1c1f;color:#e6e6e6;font:14px/1.7 'Microsoft YaHei',system-ui,sans-serif"><div style="max-width:640px;margin:16px;padding:26px 30px;border:1px solid #34363b;border-radius:12px;background:#232428"><h1 style="margin:0 0 6px;font-size:18px;-webkit-app-region:drag">⚠️ 界面加载失败</h1><p style="margin:0 0 12px;color:#9aa0a6;font-size:13px">窗口没能连上渲染进程服务，所以之前显示为空白。</p><ul style="margin:0 0 12px;padding-left:20px;color:#cfd2d6;font-size:13px">${items}</ul><p style="margin:0;color:#9aa0a6;font-size:13px">请检查端口或重启应用，本窗口可通过托盘图标关闭。</p></div></body></html>`;
}

async function loadRenderer(win, candidates) {
  const tried = [];
  for (const url of candidates) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await win.loadURL(url);
        if (url !== candidates[0] || attempt > 1) console.log('[Window] 渲染进程已加载（备用地址）:', url);
        return true;
      } catch (err) {
        const msg = String(((err && (err.code || err.errno)) ? `${err.code || err.errno} ` : '') + ((err && err.message) || err)).trim();
        if (attempt >= 3) tried.push({ url, err: msg });
        else await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  console.error('[Window] 渲染进程加载失败:\n' + tried.map((t) => `  - ${t.url} -> ${t.err}`).join('\n'));
  try { await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(rendererFailPage(tried))); } catch {}
  return false;
}

function createWindow() {
  const iconPath = getWindowIconPath();
  const startHidden = isAutostartLaunch && minimizeToTray !== false;
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 830,
    frame: true,
    autoHideMenuBar: true,
    show: !startHidden,
    icon: iconPath,
    backgroundColor: windowBackgroundColor(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  if (process.platform === 'win32' && iconPath) {
    try {
      const winIcon = getCachedNativeImage(iconPath);
      if (winIcon && !winIcon.isEmpty() && typeof mainWindow.setIcon === 'function') mainWindow.setIcon(winIcon);
    } catch {}
    if (typeof mainWindow.setAppDetails === 'function') {
      try { mainWindow.setAppDetails({ appId: 'com.7fa4.chat', appIconPath: iconPath, appIconIndex: 0, relaunchDisplayName: '7FA4 Chat' }); } catch {}
    }
  }

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || ((input.control || input.meta) && (input.key === 'r' || input.key === 'R'))) {
      event.preventDefault();
      return;
    }
    if (!input.control && !input.meta) return;
    const key = String(input.key || '').toLowerCase();
    if (key === '=' || key === '+') { event.preventDefault(); mainWindow.webContents.setZoomLevel(mainWindow.webContents.getZoomLevel() + 1); }
    else if (key === '-') { event.preventDefault(); mainWindow.webContents.setZoomLevel(mainWindow.webContents.getZoomLevel() - 1); }
    else if (key === '0') { event.preventDefault(); mainWindow.webContents.setZoomLevel(0); }
    else if (key === 'w') { event.preventDefault(); mainWindow.close(); }
  });

  const serverPort = proxyServer.getServerPort();
  const rendererUrl = process.env.ELECTRON_RENDERER_URL || (serverPort > 0 ? `http://127.0.0.1:${serverPort}` : '');
  if (rendererUrl) {
    loadRenderer(mainWindow, rendererUrlCandidates(rendererUrl)).catch((err) => console.error('[Window] loadRenderer 异常:', err && err.message));
  } else {
    mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(rendererFailPage([{ url: '(本地服务未启动)', err: '端口绑定失败，详见主进程日志' }]))).catch(() => {});
  }

  mainWindow.on('close', (event) => {
    if (minimizeToTray && !app.isQuitting && !forceClose) { event.preventDefault(); mainWindow.hide(); return; }
    if (!forceClose) {
      event.preventDefault();
      ensureFlushedBeforeQuit().then(() => {
        closeAuxiliaryWindows();
        if (pendingRestart) { pendingRestart = false; appRestart(); return; }
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
        else app.quit();
      });
    }
  });
  mainWindow.on('session-end', () => {
    app.isQuitting = true;
    if (userStore) { try { userStore.checkpoint(); } catch {} try { userStore.close(); } catch {} }
  });

  const sendMaximizedState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window-maximized', mainWindow.isMaximized());
  };
  mainWindow.on('maximize', sendMaximizedState);
  mainWindow.on('unmaximize', sendMaximizedState);
  let maxStateTimer = null;
  mainWindow.on('resize', () => {
    if (maxStateTimer) clearTimeout(maxStateTimer);
    maxStateTimer = setTimeout(() => { maxStateTimer = null; sendMaximizedState(); }, 100);
  });
  mainWindow.webContents.once('did-finish-load', sendMaximizedState);

  const sendWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.send('window-state', {
        visible: mainWindow.isVisible(),
        focused: mainWindow.isFocused(),
        minimized: mainWindow.isMinimized(),
      });
    } catch {}
  };
  for (const ev of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) mainWindow.on(ev, sendWindowState);
  mainWindow.webContents.once('did-finish-load', sendWindowState);
  mainWindow.on('closed', () => { mainWindow = null; closeAuxiliaryWindows(); });
}

function createTray() {
  if (tray) return;
  tray = new Tray(getCachedNativeImage(getAppIconPath()));
  const focusMain = () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } };
  tray.setToolTip('7FA4 Chat');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: focusMain },
    { label: '重启', click: () => { pendingRestart = true; app.isQuitting = true; ensureFlushedBeforeQuit().then(() => { pendingRestart = false; appRestart(); }); } },
    { label: '退出', click: () => { app.isQuitting = true; ensureFlushedBeforeQuit().then(() => { closeAuxiliaryWindows(); if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close(); app.quit(); }); } },
  ]));
  tray.on('click', focusMain);
}

if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') app.setAppUserModelId('com.7fa4.chat');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); }
  });

  app.whenReady().then(async () => {
    try {
      protocol.handle('tool', async (request) => {
        try {
          if (!toolPlatform) return new Response('Service Unavailable', { status: 503 });
          const url = new URL(request.url);
          const id = url.hostname;
          const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
          if (rel === '__7fa4_clear_drafts.js') {
            return new Response(
              "try{Object.keys(localStorage).forEach(function(k){if(k.indexOf('7fa4_tool_draft:')===0)localStorage.removeItem(k);});}catch(e){}",
              { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } },
            );
          }
          const installed = await toolPlatform.readInstalledMeta(id);
          if (!installed) return new Response('Not Found', { status: 404 });
          const entry = rel || toolPlatform.pickToolEntry(installed);
          if (!entry || !toolPlatform.isSafeToolRelPath(entry)) return new Response('Not Found', { status: 404 });
          if (Array.isArray(installed.files) && installed.files.length > 0 && !installed.files.some((f) => f && f.path === entry)) {
            return new Response('Not Found', { status: 404 });
          }
          const root = toolPlatform.toolVersionDir(id, installed.version);
          const resolved = path.resolve(root, entry);
          if (resolved !== root && !resolved.startsWith(root + path.sep)) return new Response('Forbidden', { status: 403 });
          const response = await net.fetch(pathToFileURL(resolved).toString());
          if (!response.ok) return response;
          const headers = new Headers(response.headers);
          const mime = toolPlatform.toolMimeType(resolved);
          if (mime) headers.set('Content-Type', mime);
          headers.set('Cache-Control', 'no-cache');
          headers.set('X-Content-Type-Options', 'nosniff');
          if (mime && mime.startsWith('text/html')) {
            headers.set('Content-Security-Policy', toolPlatform.buildToolCsp(toolPlatform.getToolManifestSync(id)));
            if (cacheAndData.pendingToolDraftClear.has(id)) {
              cacheAndData.pendingToolDraftClear.delete(id);
              const rawHtml = await response.text();
              const tag = '<script src="/__7fa4_clear_drafts.js"></script>';
              const patched = /<head[^>]*>/i.test(rawHtml) ? rawHtml.replace(/<head[^>]*>/i, (m) => m + tag) : tag + rawHtml;
              return new Response(patched, { status: response.status, statusText: response.statusText, headers });
            }
          }
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        } catch {
          return new Response('Not Found', { status: 404 });
        }
      });

      const setting = await settings.loadSettingFromFile();
      let settingDirty = Boolean(setting.loginPassword && !String(setting.loginPassword).startsWith(settings.PWD_ENC_PREFIX));
      if (setting.minimizeToTray !== undefined) minimizeToTray = setting.minimizeToTray;
      if (setting.apiUrl) {
        currentApiUrl = normalizeServerUrl(setting.apiUrl);
        if (currentApiUrl !== setting.apiUrl) { setting.apiUrl = currentApiUrl; settingDirty = true; }
      }
      currentServerId = deriveServerIdFromUrl(currentApiUrl);
      if (setting.serverId !== currentServerId) { setting.serverId = currentServerId; settingDirty = true; }
      if (settingDirty) await settings.saveSettingToFile(setting);

      try { userStore = new UserStore(path.join(app.getPath('userData'), resolveDbFilename(currentServerId))).init(); }
      catch (e) { console.error('[Store] SQLite 初始化失败:', e.message); }
      updater.setInitialEnabled(setting.autoUpdate !== false);
      engineBridge.ensureEngineReady();

      toolWindowManager = new ToolWindowManager({
        preloadPath: path.join(__dirname, '../preload/index.js'),
        htmlPath: app.isPackaged ? path.join(__dirname, '../renderer/tool-window.html') : path.join(app.getAppPath(), 'src/renderer/tool-window.html'),
        devServerUrl: rendererEnvUrl,
        getIconPath: getWindowIconPath,
        getThemeSetting: () => {
          const cached = settings.getCachedSetting();
          return { theme: (cached && cached.theme) || 'default', customVars: (cached && cached.customVars) || null };
        },
        getToolManifest: (id) => (toolPlatform ? toolPlatform.getToolManifestSync(id) : null),
        onBackgroundChanged: (ids) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            try { mainWindow.webContents.send('tools-background-changed', { ids }); } catch {}
          }
        },
      });
      setTimeout(() => {
        if (toolPlatform && typeof toolPlatform.launchAutostartTools === 'function') toolPlatform.launchAutostartTools().catch(() => {});
      }, 1500);

      if (session.defaultSession) {
        session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
          const url = (details && details.requestingUrl) || (webContents && !webContents.isDestroyed() ? webContents.getURL() : '');
          const isMain = !!(mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents);
          const isTool = !!(toolWindowManager && toolWindowManager.isToolWebContents(webContents));
          if (permission === 'media') {
            if (!(isMain && isAllowedAppNavigation(url))) { callback(false); return; }
            if (process.platform === 'darwin' && systemPreferences && typeof systemPreferences.getMediaAccessStatus === 'function') {
              const status = systemPreferences.getMediaAccessStatus('microphone');
              if (status === 'not-determined' && typeof systemPreferences.askForMediaAccess === 'function') {
                systemPreferences.askForMediaAccess('microphone').then((g) => callback(!!g)).catch(() => callback(false));
                return;
              }
              if (status === 'denied' || status === 'restricted') { callback(false); return; }
            }
            callback(true);
            return;
          }
          if ((isMain || isTool) && isAllowedAppNavigation(url) && (permission === 'clipboard-sanitized-write' || permission === 'fullscreen')) {
            callback(true);
            return;
          }
          callback(false);
        });
      }

      powerMonitor.on('shutdown', () => {
        app.isQuitting = true;
        if (userStore) { try { userStore.checkpoint(); } catch {} try { userStore.close(); } catch {} }
      });

      app.on('web-contents-created', (_event, contents) => {
        contents.setWindowOpenHandler(({ url }) => {
          try { if (SAFE_URL_PROTOCOLS.has(new URL(url).protocol)) shell.openExternal(url).catch(() => {}); } catch {}
          return { action: 'deny' };
        });
        contents.on('will-navigate', (navEvent, url) => {
          if (contents.getType() === 'window' && !isAllowedAppNavigation(url)) navEvent.preventDefault();
        });
      });

      await proxyServer.startServer();
      createWindow();
      createTray();
      updater.initAutoUpdater();
      const launchAtStartupEnabled = setting.launchAtStartup !== false;
      setImmediate(() => {
        fileDrag.cleanupDragTempDir();
        applyLaunchAtStartup(launchAtStartupEnabled).catch(() => {});
      });
    } catch (err) {
      console.error('Startup error:', err);
      dialog.showErrorBox('启动错误', err.message || String(err));
    }
  });
}

app.on('before-quit', (event) => {
  app.isQuitting = true;
  if (!forceClose) {
    event.preventDefault();
    ensureFlushedBeforeQuit().then(() => {
      closeAuxiliaryWindows();
      if (pendingRestart) { pendingRestart = false; appRestart(); return; }
      app.quit();
    });
    return;
  }
  closeAuxiliaryWindows();
});

app.on('will-quit', () => {
  proxyServer.writeDevPortFile(0);
  engineBridge.disposeEngine();
  fileDrag.cleanupDragTempDir({ all: true });
  closeAuxiliaryWindows();
  if (userStore) { try { userStore.checkpoint(); } catch {} try { userStore.close(); } catch {} }
});

app.on('window-all-closed', () => {
  if (app.isQuitting) { app.quit(); return; }
  if (!minimizeToTray && process.platform !== 'darwin') app.quit();
});

handleAllowedIpc('get-version', ['main', 'tool'], () => app.getVersion());
handleAllowedIpc('get-platform', ['main', 'tool'], () => (process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'desktop'));
handleMainIpc('window-minimize', () => { if (mainWindow) mainWindow.minimize(); });
handleMainIpc('window-maximize', () => { if (mainWindow) mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); });
handleMainIpc('window-close', () => { if (mainWindow) mainWindow.close(); });
handleMainIpc('window-is-maximized', () => (mainWindow ? mainWindow.isMaximized() : false));
handleMainIpc('get-window-state', () => (!mainWindow ? { visible: false, focused: false, minimized: false } : { visible: mainWindow.isVisible(), focused: mainWindow.isFocused(), minimized: mainWindow.isMinimized() }));
handleAllowedIpc('clipboard-write-text', ['main', 'tool'], async (_e, text) => { clipboard.writeText(String(text ?? '')); return { success: true }; }, 'clipboard.write');
handleAllowedIpc('clipboard-read-text', ['main', 'tool'], async () => ({ success: true, value: typeof clipboard.readText() === 'string' ? clipboard.readText() : '' }), 'clipboard.read');
handleAllowedIpc('clipboard-write-image', ['main', 'tool'], async (_e, base64Data) => {
  try {
    const img = nativeImage.createFromBuffer(Buffer.from(base64Data, 'base64'));
    if (img.isEmpty()) return { success: false };
    clipboard.writeImage(img);
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}, 'clipboard.write');
handleAllowedIpc('open-external', ['main', 'tool'], (_e, url) => {
  try { if (!SAFE_URL_PROTOCOLS.has(new URL(url).protocol)) return { success: false }; } catch { return { success: false }; }
  shell.openExternal(url);
  return { success: true };
}, 'shell.open');

// 独立工具窗口 IPC
async function requestToolUsersSnapshot() {
  const fallback = { users: {}, usersJson: {}, ranklistOrder: [] };
  if (!mainWindow || mainWindow.isDestroyed()) return fallback;
  const reqId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pendingToolUsersReqs.delete(reqId); resolve(fallback); }, 5000);
    pendingToolUsersReqs.set(reqId, { resolve, timer });
    try { mainWindow.webContents.send('tool-users-req', reqId); }
    catch { clearTimeout(timer); pendingToolUsersReqs.delete(reqId); resolve(fallback); }
  });
}

handleMainIpc('open-tool-window', (_e, payload) => (!toolWindowManager ? { success: false, error: '工具窗口服务未就绪' } : toolWindowManager.open(payload)));
handleAllowedIpc('tool-window-get-init', ['tool'], (event) => (!toolWindowManager ? null : toolWindowManager.getInitMetaForSender(event.sender)));
handleAllowedIpc('tool-send-image', ['tool', 'main'], (_e, payload) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '主窗口未就绪' };
  siteNotice.showAndFocusMainWindow();
  mainWindow.webContents.send('tool-send-image', payload);
  return { success: true };
}, 'chat.share');
handleAllowedIpc('tool-users-req', ['tool', 'main'], requestToolUsersSnapshot, 'users.read');
ipcMain.on('tool-users-res', (event, reqId, snapshot) => {
  if (!isAllowedSender(event, 'main')) return;
  const entry = pendingToolUsersReqs.get(reqId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingToolUsersReqs.delete(reqId);
  entry.resolve(snapshot && typeof snapshot === 'object' ? snapshot : { users: {}, usersJson: {}, ranklistOrder: [] });
});

handleMainIpc('sync-server-id', async (_e, reportedId) => {
  const reported = String(reportedId || '').trim();
  if (reported) reportedServerId = reported;
  return { success: true, serverId: currentServerId, reportedId: reportedServerId, switched: false };
});

// SQLite 用户数据存储 IPC
function storeReady() {
  if (userStore) return true;
  console.error('[Store] 存储未初始化');
  return false;
}
ipcMain.on('app-flush-done', (event) => { if (isAllowedSender(event, 'main')) notifyFlushDone(); });
handleMainIpc('store-init', async (_e, uid) => {
  if (!storeReady()) return { success: false, error: '存储未初始化' };
  if (uid == null) return { success: false, error: '缺少 uid' };
  try { return migrateLegacy(userStore, path.join(app.getPath('userData'), 'data', `${uid}.7c`), Number(uid)); }
  catch (e) { return { success: false, error: e.message }; }
});
handleMainIpc('store-load-convos', async (_e, uid) => (!storeReady() ? { success: false, error: '存储未初始化' } : userStore.loadConvos(Number(uid))));
handleMainIpc('store-save-all', async (_e, uid, data) => {
  if (!storeReady()) return { success: false, error: '存储未初始化' };
  if (!data || typeof data !== 'object') return { success: false, error: 'data 需为对象' };
  return userStore.saveAll(Number(uid), data);
});
handleMainIpc('store-load-messages', async (_e, uid, kind, cid, limit, before) => (!storeReady() ? { success: false, error: '存储未初始化' } : userStore.loadMessages(Number(uid), kind, Number(cid), limit, before)));
handleMainIpc('store-load-last-messages', async (_e, uid) => (!storeReady() ? { success: false, error: '存储未初始化' } : userStore.loadLastMessages(Number(uid))));
handleMainIpc('store-load-prefs', async (_e, uid) => (!storeReady() ? { success: false, error: '存储未初始化' } : userStore.loadPrefs(Number(uid))));
handleMainIpc('store-export-all', async (_e, uid) => (!storeReady() ? { success: false, error: '存储未初始化' } : userStore.exportAll(Number(uid))));
handleMainIpc('store-import-all', async (_e, uid, data) => {
  if (!storeReady()) return { success: false, error: '存储未初始化' };
  if (!data || typeof data !== 'object') return { success: false, error: '备份数据格式异常' };
  return importLegacyData(userStore, Number(uid), data);
});

async function getOjIdentity() {
  let uid = 0;
  let username = '';
  const engine = engineBridge.getInstance();
  if (engine && typeof engine.snapshot === 'function') {
    try {
      const self = (engine.snapshot() || {}).self;
      if (self) { uid = Number(self.id != null ? self.id : self.uid) || 0; username = String(self.nickname || self.username || '').trim(); }
    } catch {}
  }
  const cached = settings.getCachedSetting();
  if (!(uid > 0) && cached && Number(cached.uid) > 0) uid = Number(cached.uid);
  if (!username && cached && typeof cached.loginUsername === 'string') username = cached.loginUsername.trim();
  return uid > 0 ? { uid, username } : null;
}

toolPlatform = registerToolPlatform({
  app,
  ipcMain,
  dialog,
  session,
  net,
  handleAllowedIpc,
  handleMainIpc,
  isAllowedSender,
  getToolWindowManager: () => toolWindowManager,
  getMainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined),
  getSettings: () => settings.getCachedSetting() || {},
  getCurrentApiUrl: () => currentApiUrl,
  getServerId: () => currentServerId,
  getOjIdentity,
  writeFileAtomic,
  rmWithRetry,
  renameWithRetry,
  mkdirWithRetry,
  writeFileSynced,
  requestUsersSnapshot: requestToolUsersSnapshot,
});

handleMainIpc('fetch-changelog', async () => {
  try {
    const res = await net.fetch(`${gitlabLatestPackage()}/CHANGELOG?t=${Date.now()}`, { cache: 'no-store', headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { success: false, error: `HTTP ${res.status}` };
    const markdown = await res.text();
    return (!markdown || !markdown.trim()) ? { success: false, error: '更新日志为空' } : { success: true, markdown };
  } catch (e) { return { success: false, error: e.message || '获取更新日志失败' }; }
});

handleMainIpc('fetch-sponsors', async () => {
  try {
    const res = await net.fetch(`${siteSponsorsUrl()}?t=${Date.now()}`, { cache: 'no-store', headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Pragma: 'no-cache' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { success: false, list: [], error: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.list) ? data.list : null);
    return list ? { success: true, list } : { success: false, list: [], error: '赞助名单格式异常' };
  } catch (e) { return { success: false, list: [], error: e.message || '网络错误' }; }
});

handleMainIpc('set-badge-count', (_e, count) => {
  try { app.setBadgeCount(count || 0); return { success: true }; }
  catch (e) { return { success: false, error: e.message }; }
});
