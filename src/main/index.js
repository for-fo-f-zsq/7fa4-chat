const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, dialog, session, clipboard, safeStorage, protocol, net, shell, Notification, powerMonitor } = require('electron');
const fs = require('fs').promises;
const fsSync = require('fs');
const fsCb = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const nodeNet = require('net');
const dns = require('dns').promises;
const express = require('express');
const { pathToFileURL } = require('url');
let autoUpdater;
try { ({ autoUpdater } = require('electron-updater')); } catch { autoUpdater = null; }

// —— 本地资源特权协议（tool:// 已安装的在线工具）——
// 必须在 app ready 之前注册 scheme 特权；按标准安全源处理，iframe/fetch 才能正常加载。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'tool',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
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
let toolPlatform = null;

let mainWindow;
// 独立工具窗口管理器：提前用 let 声明（null 占位），isAllowedSender 在模块顶层就引用它也不会有 TDZ 问题
let toolWindowManager = null;
let tray = null;
let serverStarted = false;
let serverInstance = null;
// 本地代理服务器实际监听端口：不再固定 1145，由「上次用过的端口 → 端口区间 → 系统分配」依次决定
let serverPort = 0;
// electron-vite 注入的 dev server 地址及其端口（生产为空）；白名单 / cookie 归属都要用它
const rendererEnvUrl = process.env.ELECTRON_RENDERER_URL || '';
let devOriginPort = '';
try { devOriginPort = new URL(rendererEnvUrl).port || ''; } catch { devOriginPort = ''; }
// 端口握手文件：主进程写实际端口，electron.vite.config.js 的 dev 转发每次请求读它跟随
const DEV_PORT_FILE = path.join(os.tmpdir(), '7fa4-chat-dev-port');
function writeDevPortFile(port) {
    if (app.isPackaged) return;
    try {
        if (port > 0) fsCb.writeFileSync(DEV_PORT_FILE, String(port));
        else fsCb.rmSync(DEV_PORT_FILE, { force: true });
    } catch { /* 握手文件写失败只影响 dev 转发，不影响启动 */ }
}
// 上次成功的端口记在 userData 里复用：页面 origin 含端口，端口一变 localStorage / OJ cookie 就清零
const PORT_BAND_START = 20000;
const PORT_BAND_SIZE = 20;

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

// 我们自己的本地窗口页面（独立工具宿主 / 定时悬浮窗）。这些页面在打包态用 loadFile 以 file:// 加载，
// 而全局白名单只放行 http(s)/about/data/blob/devtools/tool，这里按「路径必须以自家页面的产物或源码路径结尾」精确放行，
// 别的 file:// 一律继续拒绝。
const OWN_LOCAL_PAGES = [
    'out/renderer/site-notice.html',
    'src/renderer/site-notice.html',
    'out/renderer/tool-window.html',
    'src/renderer/tool-window.html'
];

function isOwnLocalPagePath(u) {
    try {
        // decodeURIComponent 后再比较：路径里含中文/空格时会变成 %XX；兼容 Windows 反斜杠
        const p = decodeURIComponent(u.pathname || '').replace(/\\/g, '/');
        return OWN_LOCAL_PAGES.some((suffix) => p.endsWith(suffix));
    } catch {
        return false;
    }
}

function isAllowedAppNavigation(rawUrl) {
    if (!rawUrl) return false;
    try {
        const u = new URL(String(rawUrl));
        if (u.protocol === 'about:' || u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'devtools:' || u.protocol === 'tool:') {
            return true;
        }
        // 自有本地页面（见上方 OWN_LOCAL_PAGES）：只放行这两页，其余 file:// 仍然拒绝
        if (u.protocol === 'file:' && isOwnLocalPagePath(u)) return true;
        if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]')) {
            const port = u.port || '80';
            return (serverPort > 0 && port === String(serverPort)) || (!!devOriginPort && port === String(devOriginPort));
        }
    } catch { /* invalid URL */ }
    return false;
}

function matchesAppWindow(win, event) {
    return !!(win && !win.isDestroyed() && event.sender === win.webContents);
}

function isAllowedSender(event, targets = 'main') {
    if (!event || !event.senderFrame || event.senderFrame !== event.sender?.mainFrame) return false;
    const list = Array.isArray(targets) ? targets : [targets];
    const matched = list.some((t) => {
        if (t === 'main') return matchesAppWindow(mainWindow, event);
        if (t === 'tool') return !!(toolWindowManager && toolWindowManager.isToolWebContents(event.sender));
        if (t === 'site-notice') return matchesAppWindow(siteNoticeWin, event);
        return false;
    });
    if (!matched) return false;
    return isAllowedAppNavigation(event.senderFrame.url);
}

function isMainAppSender(event) {
    return isAllowedSender(event, 'main');
}

async function checkToolPermissionForEvent(event, permission) {
    if (!permission || !toolWindowManager || !toolWindowManager.isToolWebContents(event.sender)) return null;
    const toolId = toolWindowManager.getToolIdForSender(event.sender);
    if (!toolId || !toolPlatform || !(await toolPlatform.hasToolPermission(toolId, permission))) {
        return { success: false, code: 'permission_denied', error: `缺少权限：${permission}` };
    }
    return null;
}

function handleAllowedIpc(channel, targets, handler, requiredPermission = '') {
    ipcMain.handle(channel, async (event, ...args) => {
        if (!isAllowedSender(event, targets)) return { success: false, error: '未授权的调用来源' };
        if (requiredPermission) {
            const denied = await checkToolPermissionForEvent(event, requiredPermission);
            if (denied) return denied;
        }
        return handler(event, ...args);
    });
}

function handleMainIpc(channel, handler) {
    return handleAllowedIpc(channel, 'main', handler);
}

// ========== 主进程 JS 引擎桥（渲染端 ↔ 引擎的 IPC 传输） ==========
// 引擎实现位于 src/main/engine/index.js（ENGINE 任务），契约：
//   createEngine({ app?, session, userDataDir?, logger?, store?, getSettings?, fetchImpl?, timers?, now? }) →
//     { start({pollInterval}), stop(), rpc(method,args), on('event', cb), dispose(), flush() }
// 渲染端登录时 rpc('oj-start') 内部即 start，主进程实例化后无需再调 start。
// 渲染端 engine/bridge.js 只认 preload 暴露的 window.api.engine：
//   invoke('rpc', {method,args}) → ipcMain.handle('engine:rpc') → engine.rpc(method,args)
//   事件 → 广播 'engine:event:<name>'（9 个白名单事件，见 .tmp/electron-p1-contract.md §2）。
// P1 施工期引擎模块可能尚未就绪：这里用运行时延迟 require（多候选路径），缺失时只让
// IPC 返回结构化错误 {ok:false,error:{code:'engine_unavailable'}}，不阻塞构建/启动。
const ENGINE_EVENT_NAMES = [
    'oj-status',
    'oj-info',
    'oj-chats',
    'oj-initial-done',
    'oj-token',
    'oj-notices',
    'oj-notice-updated',
    'oj-relogin',
    'oj-error'
];

let engineInstance = null;
let engineInitPromise = null;
let engineLoadError = null;

const engineLogger = {
    info: (...args) => console.log('[engine]', ...args),
    warn: (...args) => console.warn('[engine]', ...args),
    error: (...args) => console.error('[engine]', ...args),
    debug: () => {}
};

// 运行时 require：不能写成静态 require('./engine')，否则引擎模块尚未落地时 electron-vite 构建会直接失败。
function loadEngineModule() {
    const candidates = [
        path.join(__dirname, 'engine'),                  // 打包/构建产物：out/main/engine
        path.join(app.getAppPath(), 'src/main/engine'),  // dev / 未打包：源码树（electron-vite dev 跑 out/main/index.js）
        path.join(__dirname, '../../src/main/engine')    // dev 兜底：out/main → 仓库根
    ];
    for (const candidate of candidates) {
        try {
            const mod = require(candidate);
            if (mod && typeof mod.createEngine === 'function') return mod;
        } catch (e) {
            engineLoadError = e;
        }
    }
    return null;
}

function broadcastEngineEvent(name, data) {
    if (!ENGINE_EVENT_NAMES.includes(name)) {
        console.warn('[engine] 忽略未登记事件:', name);
        return;
    }
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) continue;
        try {
            win.webContents.send('engine:event:' + name, data);
        } catch { /* 窗口正在销毁 */ }
    }
}

function createEngineInstance() {
    const mod = loadEngineModule();
    if (!mod) return null;
    const options = {
        app,
        session: session.defaultSession,
        userDataDir: app.getPath('userData'),
        logger: engineLogger,
        // 引擎把 baseline/seq 持久化到主进程 UserStore（与 SQLite 同一份 data.db）
        store: userStore,
        // 自动重登 / 自定义 API 源站读主进程设置（setting.7c，密码已解密）
        getSettings: () => cachedSetting || {}
    };
    const engine = mod.createEngine(options);
    if (!engine || typeof engine.rpc !== 'function') {
        throw new Error('createEngine() 返回值缺少 rpc()，无法接入 IPC');
    }
    if (typeof engine.on === 'function') {
        engine.on('event', (evt) => {
            const name = evt && evt.name;
            const data = evt && evt.data;
            broadcastEngineEvent(name, data);
        });
    }
    return engine;
}

/** 幂等实例化引擎（失败缓存为 null，IPC 每次返回结构化错误而不是抛异常）。 */
function ensureEngineReady() {
    if (engineInstance) return Promise.resolve(engineInstance);
    if (!engineInitPromise) {
        engineInitPromise = Promise.resolve()
            .then(() => createEngineInstance())
            .then((engine) => {
                engineInstance = engine;
                if (engine) console.log('[engine] 主进程引擎已实例化，IPC 通道 engine:rpc 就绪');
                return engine;
            })
            .catch((e) => {
                engineLoadError = e;
                console.error('[engine] 主进程引擎初始化失败（IPC 将返回结构化错误）:', e && e.message);
                return null;
            });
    }
    return engineInitPromise;
}

function disposeEngine() {
    const engine = engineInstance;
    engineInstance = null;
    engineInitPromise = null;
    if (!engine) return;
    try {
        // 先把 baseline/seq flush 进 SQLite，再停轮询、释放资源
        if (typeof engine.flush === 'function') engine.flush();
    } catch (e) {
        console.error('[engine] flush() 失败:', e && e.message);
    }
    try {
        if (typeof engine.stop === 'function') engine.stop();
    } catch (e) {
        console.error('[engine] stop() 失败:', e && e.message);
    }
    try {
        if (typeof engine.dispose === 'function') engine.dispose();
    } catch (e) {
        console.error('[engine] dispose() 失败:', e && e.message);
    }
}

// 渲染端唯一 RPC 入口（preload 侧把 {channel,payload} 原样转来）。
// 返回统一信封：成功 {ok:true,data}，失败 {ok:false,error:{code,message}}；preload 再展开成 resolve/reject。
/** 主进程侧登录态探测：存在未过期的 OJ 会话 cookie 即视为已登录。
 *  用于引擎 forceFull 重启的边界检查（P2）：引擎内 forceFull 分支跳过 running 保护，
 *  若主进程不拦，登出后 restartEngine({forceFull:true}) 会让引擎在无会话下进入 running。 */
async function hasActiveLoginCookie() {
    try {
        const base = resolveProxyTargetBase(currentApiUrl || DEFAULT_OJ_URL);
        if (!base) return false;
        const cookies = await session.defaultSession.cookies.get({ url: base });
        if (!Array.isArray(cookies) || cookies.length === 0) return false;
        const nowSec = Date.now() / 1000;
        return cookies.some((cookie) => !cookie.expires || cookie.expires <= 0 || cookie.expires > nowSec);
    } catch {
        return false;
    }
}

ipcMain.handle('engine:rpc', async (event, envelope) => {
    if (!isAllowedSender(event, 'main')) {
        return { ok: false, error: { code: 'unauthorized', message: '未授权的调用来源' } };
    }
    const channel = envelope && envelope.channel;
    if (channel !== 'rpc') {
        return { ok: false, error: { code: 'unsupported', message: 'engine:rpc 不支持的通道：' + String(channel) } };
    }
    const payload = (envelope && envelope.payload) || {};
    const method = typeof payload.method === 'string' ? payload.method : '';
    if (!method) {
        return { ok: false, error: { code: 'invalid_args', message: '缺少 RPC method' } };
    }
    const args = payload.args && typeof payload.args === 'object' ? payload.args : {};
    // P2：forceFull 重启必须带登录态（引擎内 forceFull 分支不做 hasSessionCookie 检查）。
    if (method === 'oj-start' && args.forceFull === true && !(await hasActiveLoginCookie())) {
        return { ok: false, error: { code: 'not_logged_in', message: '当前未登录，无法强制重启引擎' } };
    }
    try {
        const engine = await ensureEngineReady();
        if (!engine) {
            const reason = (engineLoadError && engineLoadError.message) || '引擎模块未加载';
            return { ok: false, error: { code: 'engine_unavailable', message: '主进程引擎未就绪：' + reason } };
        }
        const data = await engine.rpc(method, args);
        return { ok: true, data };
    } catch (e) {
        return {
            ok: false,
            error: {
                code: (e && e.code) || 'rpc_failed',
                message: (e && e.message) || String(e || '引擎请求失败')
            }
        };
    }
});

function portRecordFile() { return path.join(app.getPath('userData'), 'local-port'); }
function readRememberedPort() {
    try {
        const p = Number(fsCb.readFileSync(portRecordFile(), 'utf8').trim());
        return (Number.isInteger(p) && p >= 1024 && p < 65536) ? p : 0;
    } catch { return 0; }
}
function rememberPort(port) {
    try { fsCb.writeFileSync(portRecordFile(), String(port)); } catch { /* 记不住就下次重新挑，不影响启动 */ }
}
function portCandidates() {
    const list = [];
    const remembered = readRememberedPort();
    if (remembered) list.push(remembered);
    for (let i = 0; i < PORT_BAND_SIZE; i++) list.push(PORT_BAND_START + i);
    list.push(0); // 兜底：系统分配空闲端口
    return list;
}
const FLUSH_TIMEOUT_MS = 5000;
const isAutostartLaunch = process.argv.includes('--autostart');
let minimizeToTray = true;
let forceClose = false;     // 数据已 flush & checkpoint，允许真正关闭
let pendingRestart = false; // 托盘"重启"：flush 完成后 relaunch
let flushPromise = null;
let flushResolver = null;
let isInstallingUpdate = false;
let currentApiUrl = DEFAULT_OJ_URL;
// 后端自报的 server.id，只用于展示/能力协商；库键始终用 origin 派生值（见 sync-server-id）。
let reportedServerId = null;
let currentServerId = OFFICIAL_SERVER_ID;
let userStore = null; // SQLite 用户数据存储（whenReady 初始化）

function getAppIconPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'icon/icon.png');
  return path.join(__dirname, '../../resources/icon/icon.png');
}

function getWindowIconPath() {
  if (process.platform === 'win32') {
    const ico = app.isPackaged
      ? path.join(process.resourcesPath, 'icon/icon.ico')
      : path.join(__dirname, '../../resources/icon/icon.ico');
    if (fsCb.existsSync(ico)) return ico;
  }
  return getAppIconPath();
}

function closeAuxiliaryWindows() {
  try { closeSiteNoticeWindow(); } catch {}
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
    const canAskRenderer = !!(
      mainWindow
      && !mainWindow.isDestroyed()
      && mainWindow.webContents
      && !mainWindow.webContents.isDestroyed()
      && !mainWindow.webContents.isCrashed()
    );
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
        try {
          mainWindow.webContents.send('app-flush-before-close');
        } catch {
          finish();
        }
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
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'autostart', '7fa4-chat.desktop');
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
        const content = [
          '[Desktop Entry]',
          'Type=Application',
          'Version=1.0',
          'Name=7FA4 Chat',
          'Comment=7FA4 Chat Desktop Client',
          `Exec="${execTarget}" --autostart`,
          'StartupNotify=false',
          'Terminal=false',
          'X-GNOME-Autostart-enabled=true',
          ''
        ].join('\n');
        await fs.writeFile(desktopFile, content, 'utf8');
      } else {
        await fs.rm(desktopFile, { force: true });
      }
    }
  } catch (err) {
    console.error('[Autostart] 设置开机自启动失败:', err && err.message);
  }
}

// Linux/AppImage 下 execPath 指向临时挂载点，relaunch 后挂载点失效会导致新进程无法启动。
// Electron 官方建议：不要在 AppImage 用 app.relaunch()，而改用"启动新进程后让本进程以优雅方式退出"。
// 统一走 app.quit()（BSD/退出时机干净），并显式重建主进程对象，避免 Linux 直接退出不再打开。
function appRestart() {
  try {
    app.isQuitting = true;
    closeAuxiliaryWindows();
    if (userStore) {
      try { userStore.checkpoint(); } catch {}
      try { userStore.close(); } catch {}
    }
    if (process.platform === 'linux' && process.env.APPIMAGE) {
      // AppImage：app.relaunch() 在 Linux 上不可靠（新实例与旧实例的单实例锁竞态，导致新实例立即退出、看起来"只关闭不重开"）。
      // 改为派生一个分离的等待进程：等本进程退出（单实例锁随之释放）后再执行同一个 AppImage 重新打开。
      const { spawn } = require('child_process');
      const appImage = process.env.APPIMAGE;
      const pid = process.pid;
      // sh 存活循环等 pid 消失 → 再等 1s 让锁/挂载稳定 → exec 变成 AppImage 进程（detached 不受本进程退出影响）
      const script = `while kill -0 ${pid} 2>/dev/null; do sleep 0.2; done; sleep 1; exec "${appImage}"`;
      const child = spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' });
      child.unref();
      app.exit(0); // 数据已 flush 完成，直接退出释放单实例锁
      return;
    }
    app.relaunch();
    app.quit();
  } catch (err) {
    console.error('[Restart] 重启失败:', err && err.message);
    app.quit();
  }
}

function startServer(preferPort) {
    // 返回 Promise<实际端口>（0=失败）；preferPort 用于重启时原地重绑旧端口（页面 origin 已固定）
    return new Promise((resolve) => {
    if (serverStarted) return resolve(serverPort);
    const serverApp = express();

    // 仅放行本机页面/dev server 请求（防 CSRF 借道、DNS rebinding）；端口运行时确定，白名单须在请求时算
    // dev server 端口可能因 5173 被占自增，用 electron-vite 注入的真实端口而非写死 5173
    const loopbackHit = (h, port) => port > 0 && (h === `localhost:${port}` || h === `127.0.0.1:${port}` || h === `[::1]:${port}`);
    const isAllowedHost = (host) => {
        if (!host) return false;
        const h = host.toLowerCase();
        if (loopbackHit(h, serverPort)) return true;
        return loopbackHit(h, Number(devOriginPort) || 0);
    };
    serverApp.use((req, res, next) => {
        const host = (req.headers.host || '').toLowerCase();
        if (!isAllowedHost(host)) return res.status(403).end('Forbidden');
        const origin = req.headers.origin;
        if (origin) {
            let originOk = false;
            try { originOk = isAllowedHost(new URL(origin).host); } catch {}
            if (!originOk) return res.status(403).end('Forbidden');
        }
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            return res.status(403).end('Forbidden');
        }
        next();
    });

    const proxyTargetBase = resolveProxyTargetBase(currentApiUrl);
    serverApp.use('/api', createProxyMiddleware({
        target: proxyTargetBase + '/api',
        changeOrigin: true
    }));
    serverApp.use('/logout', createProxyMiddleware({
        target: proxyTargetBase + '/logout',
        changeOrigin: true
    }));
    serverApp.use('/chat', createProxyMiddleware({
        target: proxyTargetBase + '/chat',
        changeOrigin: true
    }));
    serverApp.use('/user', createProxyMiddleware({
        target: proxyTargetBase + '/user',
        changeOrigin: true
    }));
    serverApp.use('/ranklist', createProxyMiddleware({
        target: proxyTargetBase + '/ranklist',
        changeOrigin: true
    }));
    serverApp.use('/notices', createProxyMiddleware({
        target: proxyTargetBase + '/notices',
        changeOrigin: true
    }));
    serverApp.use('/notice', createProxyMiddleware({
        target: proxyTargetBase + '/notice',
        changeOrigin: true
    }));

    const IMAGE_PROXY_MAX_BYTES = 16 * 1024 * 1024;
    const IMAGE_PROXY_TIMEOUT_MS = 20000;
    const isPrivateIp = (ip) => {
        if (!ip) return true;
        let s = String(ip).trim().toLowerCase();
        if (s.startsWith('::ffff:')) s = s.slice(7);
        const ver = nodeNet.isIP(s);
        if (ver === 4) {
            const p = s.split('.').map(Number);
            if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
            if (p[0] === 169 && p[1] === 254) return true;
            if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
            if (p[0] === 192 && p[1] === 168) return true;
            if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
            return false;
        }
        if (ver === 6) {
            if (s === '::1' || s === '::') return true;
            const first = parseInt(s.split(':')[0] || '0', 16);
            if ((first & 0xfe00) === 0xfc00) return true;
            if ((first & 0xffc0) === 0xfe80) return true;
            return false;
        }
        return false;
    };
    const isPrivateTargetUrl = async (targetUrl) => {
        const rawHost = (targetUrl.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
        if (!rawHost || rawHost === 'localhost' || rawHost.endsWith('.local') || rawHost === '0.0.0.0' || rawHost === '::1') {
            return true;
        }
        if (nodeNet.isIP(rawHost)) return isPrivateIp(rawHost);
        try {
            const addrs = await dns.lookup(rawHost, { all: true });
            if (Array.isArray(addrs) && addrs.some((a) => isPrivateIp(a.address))) return true;
        } catch { /* DNS failure will fail at fetch */ }
        return false;
    };
    serverApp.get('/image-proxy', async (req, res) => {
        const raw = typeof req.query.url === 'string' ? req.query.url : '';
        if (!raw) return res.status(400).type('text/plain').send('missing url');
        let target;
        try { target = new URL(raw); } catch {
            return res.status(400).type('text/plain').send('bad url');
        }
        if ((target.protocol !== 'http:' && target.protocol !== 'https:') || await isPrivateTargetUrl(target)) {
            return res.status(403).type('text/plain').send('forbidden target');
        }
        try {
            const headers = { Accept: 'image/*,*/*;q=0.8' };
            if (session.defaultSession) {
                const cookies = await session.defaultSession.cookies.get({ url: target.href }).catch(() => []);
                if (cookies && cookies.length > 0) {
                    headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
                }
            }
            const upstream = await net.fetch(target.href, {
                headers,
                signal: AbortSignal.timeout(IMAGE_PROXY_TIMEOUT_MS)
            });
            const cl = Number(upstream.headers.get('content-length') || 0);
            if (cl > IMAGE_PROXY_MAX_BYTES) {
                return res.status(413).type('text/plain').send('image too large');
            }
            const buf = Buffer.from(await upstream.arrayBuffer());
            if (buf.length > IMAGE_PROXY_MAX_BYTES) {
                return res.status(413).type('text/plain').send('image too large');
            }
            res.status(upstream.status);
            for (const h of ['content-type', 'cache-control', 'etag', 'last-modified']) {
                const v = upstream.headers.get(h);
                if (v) res.setHeader(h, v);
            }
            res.setHeader('content-length', String(buf.length));
            return res.send(buf);
        } catch {
            return res.status(502).type('text/plain').send('upstream error');
        }
    });

    const rendererDir = app.isPackaged
        ? path.join(__dirname, '../renderer')
        : null;
    if (rendererDir) {
        serverApp.use(express.static(rendererDir));
        serverApp.get('/{*splat}', (req, res) => {
            res.sendFile(path.join(rendererDir, 'index.html'));
        });
    }

    // 端口不再固定（1145 曾被其他账户的进程长期占用且杀不掉，导致应用起不来）：优先复用上次的端口
    // ——页面 origin 含端口，端口一变 localStorage / OJ cookie 就清零；复用不了就在区间里挑，最后交给系统
    const prefer = (Number.isInteger(preferPort) && preferPort > 0) ? preferPort : 0;
    const candidates = prefer ? [prefer, 0] : portCandidates();
    let settled = false;
    const giveUp = () => {
        serverStarted = false;
        serverInstance = null;
        serverPort = 0;
        writeDevPortFile(0);
        if (!settled) { settled = true; resolve(0); }
    };
    const tryListen = (i) => {
        if (i >= candidates.length) return giveUp();
        const want = candidates[i];
        const inst = serverApp.listen(want);
        inst.once('listening', () => {
            serverStarted = true;
            serverInstance = inst;
            serverPort = inst.address().port;
            console.log('Server started on port', serverPort);
            rememberPort(serverPort);
            writeDevPortFile(serverPort);
            inst.on('error', (err) => console.error('Server error:', err));
            if (!settled) { settled = true; resolve(serverPort); }
        });
        inst.once('error', (err) => {
            console.error('[Server] 端口 ' + want + ' 不可用，尝试下一个:', err && err.code || err && err.message);
            inst.close(() => {});
            tryListen(i + 1);
        });
    };
    tryListen(0);
    });
}

function stopServer() {
    // 等端口真正释放后再重启（避免重绑 EADDRINUSE）；刻意不清空 serverPort，重启方要用
    return new Promise((resolve) => {
        if (!serverStarted || !serverInstance) return resolve();
        const inst = serverInstance;
        serverInstance = null;
        serverStarted = false;
        inst.close(() => resolve());
    });
}

// 渲染进程加载：等价地址候选 + 重试，全失败则显示诊断页，避免静默白屏
function rendererUrlCandidates(rawUrl) {
    const list = [];
    const push = (u) => { if (u && !list.includes(u)) list.push(u); };
    push(rawUrl);
    try {
        const u = new URL(rawUrl);
        const port = u.port || (u.protocol === 'https:' ? '443' : '80');
        const scheme = u.protocol === 'https:' ? 'https' : 'http';
        const name = u.hostname;
        if (name === 'localhost') {
            push(scheme + '://127.0.0.1:' + port + '/');
            push(scheme + '://[::1]:' + port + '/');
        } else if (name === '127.0.0.1') {
            push(scheme + '://[::1]:' + port + '/');
        } else if (name === '[::1]' || name === '::1') {
            push(scheme + '://127.0.0.1:' + port + '/');
        }
    } catch { /* 非法 URL 就只试原地址 */ }
    return list;
}

function rendererFailPage(tried) {
    const items = tried
        .map((t) => '<li style="margin:2px 0"><code style="color:#8ab4f8">' + t.url + '</code> → ' + t.err + '</li>')
        .join('');
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>界面加载失败</title></head>'
        + '<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#1b1c1f;color:#e6e6e6;font:14px/1.7 \'Microsoft YaHei\',system-ui,sans-serif">'
        + '<div style="max-width:640px;margin:16px;padding:26px 30px;border:1px solid #34363b;border-radius:12px;background:#232428">'
        + '<h1 style="margin:0 0 6px;font-size:18px;-webkit-app-region:drag">⚠️ 界面加载失败</h1>'
        + '<p style="margin:0 0 12px;color:#9aa0a6;font-size:13px">窗口没能连上渲染进程服务，所以之前显示为空白。</p>'
        + '<ul style="margin:0 0 12px;padding-left:20px;color:#cfd2d6;font-size:13px">' + items + '</ul>'
        + '<p style="margin:0;color:#9aa0a6;font-size:13px">开发模式常见原因：5173 端口被残留进程占用，或 dev server 尚未就绪。<br>'
        + '处理：结束残留的 node/vite 进程后重新执行 <code>npm run dev</code>。<br>'
        + '本窗口可通过托盘图标关闭。</p>'
        + '</div></body></html>';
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
                const code = (err && (err.code || err.errno)) || '';
                const msg = (err && err.message) || String(err);
                if (attempt >= 3) tried.push({ url, err: String(code ? code + ' ' + msg : msg).trim() });
                else await new Promise((r) => setTimeout(r, 500));
            }
        }
    }
    console.error('[Window] 渲染进程加载失败:\n' + tried.map((t) => '  - ' + t.url + ' -> ' + t.err).join('\n'));
    try {
        await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(rendererFailPage(tried)));
    } catch { /* 兜底页都失败就只能空窗口了 */ }
    return false;
}

// 主窗背景色：与渲染层各主题的 --bg-app 对齐（customVars 自定义主题解析不了，落回 default）。
// 只影响「内容还没画出来」的那几帧，不影响任何可见配色。
const WINDOW_BG_BY_THEME = {
    default: '#F7F9FC',
    contrast: '#FCFCFD',
    sand: '#F7F2EA',
    sage: '#F1F5EF',
    graphite: '#16181C',
    midnight: '#0F1626'
};
function windowBackgroundColor() {
    const theme = (cachedSetting && cachedSetting.theme) || 'default';
    return WINDOW_BG_BY_THEME[theme] || WINDOW_BG_BY_THEME.default;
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
        // 无边框窗默认白底：加载/缩放/resize 时会先画一层白再画内容（深色主题下尤其刺眼），
        // 而且每次 resize 多一轮全窗重绘。这里按当前主题给一个实色底，首帧就是主题色。
        backgroundColor: windowBackgroundColor(),
        webPreferences: {
            preload: path.join(__dirname, '../preload/index.js'),
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true
            // backgroundThrottling 用默认值（true）。
            // 旧实现显式关掉它，副作用被低估了：这个选项同时影响 Page Visibility API ——
            // 关掉之后 document.hidden 在窗口最小化/被遮挡时不会变 true，于是渲染层为此写的
            // 优化全部成了死代码（usePollingSync.js:182-208 的后台降频+回唤醒、
            // useAppEffects.js:342 的粒子暂停都在等 visibilitychange）。
            // 现在恢复默认：窗口不可见时粒子/动效真正停下、轮询降频到 10s，回到前台立刻补一轮。
        }
    });
    mainWindow.setMenuBarVisibility(false);
    if (process.platform === 'win32' && iconPath) {
        try {
            const winIcon = nativeImage.createFromPath(iconPath);
            if (!winIcon.isEmpty() && typeof mainWindow.setIcon === 'function') {
                mainWindow.setIcon(winIcon);
            }
        } catch {}
        if (typeof mainWindow.setAppDetails === 'function') {
            try {
                mainWindow.setAppDetails({
                    appId: 'com.7fa4.chat',
                    appIconPath: iconPath,
                    appIconIndex: 0,
                    relaunchDisplayName: '7FA4 Chat'
                });
            } catch {}
        }
    }

    // 统一应用级页面缩放快捷键：Ctrl/Cmd + = / + 放大，Ctrl/Cmd + - 缩小，Ctrl/Cmd + 0 复位
    // （Electron 默认菜单的放大加速键只认 Ctrl+Plus，主键盘 = 不匹配，这里手动接管保证一致）
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return
        if (!input.control && !input.meta) return
        const key = String(input.key || '').toLowerCase()
        if (key === '=' || key === '+') {
            event.preventDefault()
            mainWindow.webContents.setZoomLevel(mainWindow.webContents.getZoomLevel() + 1)
        } else if (key === '-') {
            event.preventDefault()
            mainWindow.webContents.setZoomLevel(mainWindow.webContents.getZoomLevel() - 1)
        } else if (key === '0') {
            event.preventDefault()
            mainWindow.webContents.setZoomLevel(0)
        } else if (key === 'w') {
            // Ctrl/Cmd+W：关闭窗口（走下面的 close 拦截：托盘/确认后放行）
            event.preventDefault()
            mainWindow.close()
        }
    });

    // 开发态用 electron-vite 注入的地址，失败自动重试/换候选，最终兜底诊断页
    // 本地服务没起来时不能再回退到 1145（那是别人的进程），直接显示诊断页
    const rendererUrl = process.env.ELECTRON_RENDERER_URL
        || (serverPort > 0 ? 'http://127.0.0.1:' + serverPort : '');
    if (rendererUrl) {
        loadRenderer(mainWindow, rendererUrlCandidates(rendererUrl)).catch((err) => {
            console.error('[Window] loadRenderer 异常:', err && err.message);
        });
    } else {
        const tried = [{ url: '(本地服务未启动)', err: '端口绑定失败，详见主进程日志' }];
        mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(rendererFailPage(tried))).catch(() => {});
    }

    mainWindow.on('close', (event) => {
        if (minimizeToTray && !app.isQuitting && !forceClose) {
            event.preventDefault();
            mainWindow.hide();
            return;
        }
        // 真正关闭前：先通知渲染进程落盘，再 checkpoint SQLite，最后才放行关闭
        if (!forceClose) {
            event.preventDefault();
            ensureFlushedBeforeQuit().then(() => {
                closeAuxiliaryWindows();
                if (pendingRestart) {
                    pendingRestart = false;
                    appRestart();
                    return;
                }
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
                else app.quit();
            });
            return;
        }
    });

    mainWindow.on('session-end', () => {
        app.isQuitting = true;
        if (userStore) {
            try { userStore.checkpoint(); } catch {}
            try { userStore.close(); } catch {}
        }
    });

    // 拦截 Ctrl/Cmd+R 与 F5 刷新：刷新会清空内存数据（10s 定时器未到点会丢未保存数据）
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && (input.key === 'F5' || input.key === 'r' || input.key === 'R')) {
            if (input.key === 'F5' || input.control || input.meta) {
                event.preventDefault();
            }
        }
    });

    // --- 最大化状态推送（按钮图标实时刷新） ---
    const sendMaximizedState = () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('window-maximized', mainWindow.isMaximized());
        }
    };
    mainWindow.on('maximize', sendMaximizedState);
    mainWindow.on('unmaximize', sendMaximizedState);
    // Aero Snap（拖到屏幕顶部）等场景可能不触发 maximize 事件，用防抖 resize 兜底
    let _maxStateTimer = null;
    mainWindow.on('resize', () => {
        if (_maxStateTimer) clearTimeout(_maxStateTimer);
        _maxStateTimer = setTimeout(() => {            _maxStateTimer = null;
            sendMaximizedState();
        }, 100);
    });
    mainWindow.webContents.once('did-finish-load', sendMaximizedState);

    // --- 窗口状态推送（focused/visible/minimized）---
    // 渲染层原来每条通知都要 await 一次 getWindowState() IPC 才知道窗口是不是前台
    // （useUnreadNotifications.js:155；启动批量同步时会连成一串 IPC）。
    // 这里改成主进程在窗口状态变化时主动推，preload 缓存一份，渲染层读本地缓存即可（0 IPC）。
    const sendWindowState = () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        try {
            mainWindow.webContents.send('window-state', {
                visible: mainWindow.isVisible(),
                focused: mainWindow.isFocused(),
                minimized: mainWindow.isMinimized()
            });
        } catch { /* 窗口正在销毁 */ }
    };
    for (const ev of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore']) {
        mainWindow.on(ev, sendWindowState);
    }
    mainWindow.webContents.once('did-finish-load', sendWindowState);

    mainWindow.on('closed', () => {
        mainWindow = null;
        closeAuxiliaryWindows();
    });
}

function createTray() {
    if (tray) return;
    const icon = nativeImage.createFromPath(getAppIconPath());
    tray = new Tray(icon);
    const contextMenu = Menu.buildFromTemplate([
        { label: '显示窗口', click: () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } } },
        { label: '重启', click: () => {
            pendingRestart = true;
            app.isQuitting = true;
            ensureFlushedBeforeQuit().then(() => {
                pendingRestart = false;
                appRestart();
            });
        }},
        { label: '退出', click: () => {
            app.isQuitting = true;
            ensureFlushedBeforeQuit().then(() => {
                closeAuxiliaryWindows();
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
                app.quit();
            });
        }}
    ]);
    tray.setToolTip('7FA4 Chat');
    tray.setContextMenu(contextMenu);
    tray.on('click', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
}

if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId('com.7fa4.chat');
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
        }
    });

    app.whenReady().then(async () => {
        try {
            // 注册 tool:// 协议：tool://<id>/<relpath> → userData/tools/<id>/<当前版本>/<relpath>
            // 版本号以 installed.json 为准（版本目录不可变，升级只改 installed.json 指向）；防路径穿越
            protocol.handle('tool', async (request) => {
                try {
                    if (!toolPlatform) return new Response('Service Unavailable', { status: 503 });
                    const url = new URL(request.url);
                    const id = url.hostname;
                    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
                    // 一次性清理工具源 localStorage 中的 7fa4_tool_draft:*（遵循 script-src 'self' CSP）
                    if (rel === '__7fa4_clear_drafts.js') {
                        return new Response(
                            "try{Object.keys(localStorage).forEach(function(k){if(k.indexOf('7fa4_tool_draft:')===0)localStorage.removeItem(k);});}catch(e){}",
                            { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } }
                        );
                    }
                    const installed = await toolPlatform.readInstalledMeta(id);
                    if (!installed) return new Response('Not Found', { status: 404 });
                    const entry = rel || toolPlatform.pickToolEntry(installed);
                    if (!entry || !toolPlatform.isSafeToolRelPath(entry)) return new Response('Not Found', { status: 404 });
                    if (Array.isArray(installed.files) && installed.files.length > 0) {
                        if (!installed.files.some((f) => f && f.path === entry)) {
                            return new Response('Not Found', { status: 404 });
                        }
                    }
                    const root = toolPlatform.toolVersionDir(id, installed.version);
                    const resolved = path.resolve(root, entry);
                    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
                        return new Response('Forbidden', { status: 403 });
                    }
                    const response = await net.fetch(pathToFileURL(resolved).toString());
                    if (!response.ok) return response;
                    const headers = new Headers(response.headers);
                    const mime = toolPlatform.toolMimeType(resolved);
                    if (mime) headers.set('Content-Type', mime);
                    headers.set('Cache-Control', 'no-cache');
                    headers.set('X-Content-Type-Options', 'nosniff');
                    if (mime && mime.startsWith('text/html')) {
                        const manifest = toolPlatform.getToolManifestSync(id);
                        headers.set('Content-Security-Policy', toolPlatform.buildToolCsp(manifest));
                        if (pendingToolDraftClear.has(id)) {
                            pendingToolDraftClear.delete(id);
                            const rawHtml = await response.text();
                            const tag = '<script src="/__7fa4_clear_drafts.js"></script>';
                            const patched = /<head[^>]*>/i.test(rawHtml)
                                ? rawHtml.replace(/<head[^>]*>/i, (m) => m + tag)
                                : tag + rawHtml;
                            return new Response(patched, {
                                status: response.status,
                                statusText: response.statusText,
                                headers
                            });
                        }
                    }
                    return new Response(response.body, {
                        status: response.status,
                        statusText: response.statusText,
                        headers
                    });
                } catch (err) {
                    return new Response('Not Found', { status: 404 });
                }
            });
            const setting = await loadSettingFromFile();
            // 迁移旧版明文密码：磁盘上仍是明文时立即加密重写
            if (setting.loginPassword && !String(setting.loginPassword).startsWith(PWD_ENC_PREFIX)) {
                await saveSettingToFile(setting);
            }
            if (setting.minimizeToTray !== undefined) minimizeToTray = setting.minimizeToTray;
            await applyLaunchAtStartup(setting.launchAtStartup !== false);
            if (setting.apiUrl) {
                currentApiUrl = normalizeServerUrl(setting.apiUrl);
                if (currentApiUrl !== setting.apiUrl) {
                    setting.apiUrl = currentApiUrl;
                    await saveSettingToFile(setting);
                }
            }
            currentServerId = deriveServerIdFromUrl(currentApiUrl);
            if (setting.serverId !== currentServerId) {
                setting.serverId = currentServerId;
                await saveSettingToFile(setting);
            }
            // 按 serverId 打开对应 SQLite 用户数据存储（7fa4-oj 继续使用老 data.db，零迁移）
            try {
                const dbFile = resolveDbFilename(currentServerId);
                userStore = new UserStore(path.join(app.getPath('userData'), dbFile)).init();
            } catch (e) {
                console.error('[Store] SQLite 初始化失败:', e.message);
            }
            // 与设置面板默认值保持一致（面板默认勾选开启）
            autoUpdateEnabled = setting.autoUpdate !== false;

            // 主进程 JS 引擎：app ready 后尽早实例化（IPC handler 已在模块顶层注册）。
            // 引擎自身不阻塞启动：模块未就绪时只影响 engine:rpc 的返回值，窗口/工具/proxy 不受影响。
            ensureEngineReady();

            toolWindowManager = new ToolWindowManager({
                preloadPath: path.join(__dirname, '../preload/index.js'),
                htmlPath: app.isPackaged
                    ? path.join(__dirname, '../renderer/tool-window.html')
                    : path.join(app.getAppPath(), 'src/renderer/tool-window.html'),
                devServerUrl: rendererEnvUrl,
                getIconPath: getWindowIconPath,
                getThemeSetting: () => ({
                    theme: (cachedSetting && cachedSetting.theme) || 'default',
                    customVars: (cachedSetting && cachedSetting.customVars) || null
                }),
                getToolManifest: (id) => (toolPlatform ? toolPlatform.getToolManifestSync(id) : null),
                onBackgroundChanged: (ids) => {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        try { mainWindow.webContents.send('tools-background-changed', { ids }); } catch {}
                    }
                }
            });

            // 延迟启动已开启自启动的后台/悬浮工具，避免阻塞主窗口首屏渲染
            setTimeout(() => {
                if (toolPlatform && typeof toolPlatform.launchAutostartTools === 'function') {
                    toolPlatform.launchAutostartTools().catch(() => {});
                }
            }, 1500);

            // 放行受信任页面（主窗）的摄像头/麦克风 media 权限请求（#20 macOS/Linux 摄像头取景）
            if (session.defaultSession) {
                session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
                    const url = (details && details.requestingUrl) || (webContents && !webContents.isDestroyed() ? webContents.getURL() : '');
                    const isMain = !!(mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents);
                    const isTool = !!(toolWindowManager && toolWindowManager.isToolWebContents(webContents));
                    if (permission === 'media') {
                        callback(isMain && isAllowedAppNavigation(url));
                        return;
                    }
                    if ((isMain || isTool) && isAllowedAppNavigation(url)) {
                        // P1-11：剪贴板读取不再自动放行。工具必须走主进程 'clipboard-read-text'
                        // （按 clipboard.read 逐方法校验）；主窗渲染层也没有 navigator.clipboard.readText
                        // 调用方（粘贴走 paste 事件 / 主进程通道），因此这里直接拒绝。
                        if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') {
                            callback(true);
                            return;
                        }
                    }
                    callback(false);
                });
            }

            powerMonitor.on('shutdown', () => {
                app.isQuitting = true;
                if (userStore) {
                    try { userStore.checkpoint(); } catch {}
                    try { userStore.close(); } catch {}
                }
            });

            cleanupDragTempDir();
            // 限制所有窗口的新窗口弹出与顶层越界跳转
            app.on('web-contents-created', (_event, contents) => {
                contents.setWindowOpenHandler(({ url }) => {
                    try {
                        const parsed = new URL(url);
                        if (SAFE_URL_PROTOCOLS.has(parsed.protocol)) {
                            shell.openExternal(url).catch(() => {});
                        }
                    } catch { /* ignore invalid external url */ }
                    return { action: 'deny' };
                });
                contents.on('will-navigate', (navEvent, url) => {
                    if (contents.getType() !== 'window') return;
                    if (!isAllowedAppNavigation(url)) {
                        navEvent.preventDefault();
                    }
                });
            });

            // 先启动本地代理并取得实际端口，再创建窗口（窗口要 loadURL 到该端口）
            await startServer();
            createWindow();
            createTray();
            initAutoUpdater();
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
            if (pendingRestart) {
                pendingRestart = false;
                appRestart();
                return;
            }
            app.quit();
        });
        return;
    }
    closeAuxiliaryWindows();
});

app.on('will-quit', () => {
    // 清掉 dev 端口握手文件，避免下次 dev 转发读到已失效的端口
    writeDevPortFile(0);
    // 应用退出：停引擎轮询并释放（引擎内部 flush baseline / 关定时器）
    disposeEngine();
    cleanupDragTempDir({ all: true });
    closeAuxiliaryWindows();
    if (userStore) {
        try { userStore.checkpoint(); } catch {}
        try { userStore.close(); } catch {}
    }
});

app.on('window-all-closed', () => {
    // 用户主动退出（托盘/菜单"退出"）：即使 minimizeToTray 也强制退出
    // 原因：close 拦截（flush）会中断 app.quit() 的首次流程，窗口随后被强制关闭，
    // 若这里不兜底，minimizeToTray=true 时应用会留在托盘/任务栏不退出
    if (app.isQuitting) { app.quit(); return; }
    if (!minimizeToTray && process.platform !== 'darwin') app.quit();
});

handleAllowedIpc('get-version', ['main', 'tool'], () => app.getVersion());

// 客户端平台（反馈客户端信息按 OS 细分：windows/linux/macos；web/android 由各自适配层提供）
handleAllowedIpc('get-platform', ['main', 'tool'], () => {
  const p = process.platform;
  if (p === 'win32') return 'windows';
  if (p === 'darwin') return 'macos';
  if (p === 'linux') return 'linux';
  return 'desktop';
});

let cachedSetting = null;

// ========== 密码加密存储（safeStorage：Windows DPAPI / macOS Keychain / Linux keyring） ==========
const PWD_ENC_PREFIX = 'enc7f:';

function encryptPassword(value) {
    if (typeof value !== 'string' || !value) return value;
    try {
        if (safeStorage.isEncryptionAvailable()) {
            return PWD_ENC_PREFIX + safeStorage.encryptString(value).toString('base64');
        }
        console.warn('[setting] safeStorage 不可用，密码将以明文保存（Linux 无 keyring 时）');
    } catch (e) {
        console.error('[setting] 密码加密失败，回退明文:', e.message);
    }
    return value;
}

function decryptPassword(value) {
    if (typeof value !== 'string' || !value.startsWith(PWD_ENC_PREFIX)) return value;
    try {
        return safeStorage.decryptString(Buffer.from(value.slice(PWD_ENC_PREFIX.length), 'base64'));
    } catch (e) {
        console.error('[setting] 密码解密失败（keyring 变化？）:', e.message);
        return '';
    }
}

function cloneCredsMap(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [sid, rec] of Object.entries(raw)) {
        if (!sid || !rec || typeof rec !== 'object') continue;
        out[sid] = {
            keepLogin: !!rec.keepLogin,
            username: typeof rec.username === 'string' ? rec.username : '',
            password: typeof rec.password === 'string' ? rec.password : '',
        };
    }
    return out;
}

async function loadSettingFromFile() {
    try {
        const filePath = path.join(app.getPath('userData'), 'setting.7c');
        const content = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(content);
        if (parsed.loginPassword) parsed.loginPassword = decryptPassword(parsed.loginPassword);
        const creds = cloneCredsMap(parsed.credentialsByServer);
        for (const sid of Object.keys(creds)) {
            if (creds[sid].password) creds[sid].password = decryptPassword(creds[sid].password);
        }
        // 迁移旧版全局凭据到对应 serverId 槽位
        const legacySid = deriveServerIdFromUrl(normalizeServerUrl(parsed.apiUrl || DEFAULT_OJ_URL));
        if (!creds[legacySid] && (parsed.loginUsername || parsed.loginPassword)) {
            creds[legacySid] = {
                keepLogin: !!parsed.keepLogin,
                username: typeof parsed.loginUsername === 'string' ? parsed.loginUsername : '',
                password: typeof parsed.loginPassword === 'string' ? parsed.loginPassword : '',
            };
        }
        parsed.credentialsByServer = creds;
        cachedSetting = parsed;
    } catch { cachedSetting = { credentialsByServer: {} }; }
    return cachedSetting;
}

async function saveSettingToFile(data) {
    const nextData = { ...(data || {}) };
    nextData.credentialsByServer = cloneCredsMap(nextData.credentialsByServer || (cachedSetting && cachedSetting.credentialsByServer));
    cachedSetting = nextData;
    try {
        const filePath = path.join(app.getPath('userData'), 'setting.7c');
        const toSave = { ...nextData };
        if (toSave.loginPassword) toSave.loginPassword = encryptPassword(toSave.loginPassword);
        const encCreds = {};
        for (const [sid, rec] of Object.entries(nextData.credentialsByServer || {})) {
            encCreds[sid] = {
                keepLogin: !!rec.keepLogin,
                username: rec.username || '',
                password: rec.password ? encryptPassword(rec.password) : '',
            };
        }
        toSave.credentialsByServer = encCreds;
        await fs.writeFile(filePath, JSON.stringify(toSave), 'utf8');
        return true;
    } catch { return false; }
}

handleMainIpc('load-setting', async () => {
    if (!cachedSetting) await loadSettingFromFile();
    return JSON.parse(JSON.stringify(cachedSetting));
});

handleMainIpc('save-setting', async (event, data) => {
    const prevSetting = cachedSetting ? JSON.parse(JSON.stringify(cachedSetting)) : { credentialsByServer: {} };
    const oldMinimizeToTray = minimizeToTray;
    const oldApiUrl = prevSetting.apiUrl;
    const oldAutoUpdate = autoUpdateEnabled;
    const oldLaunchAtStartup = prevSetting.launchAtStartup !== false;
    const apiChanged = data && data.apiUrl !== undefined && data.apiUrl !== oldApiUrl;
    const nextApiUrl = apiChanged ? normalizeServerUrl(data.apiUrl) : oldApiUrl;
    const nextServerId = apiChanged ? deriveServerIdFromUrl(nextApiUrl) : currentServerId;
    const serverChanged = apiChanged && nextServerId !== currentServerId;

    // 合并按 serverId 隔离的凭据：
    // - 同 server 保存时，把顶层 keepLogin/loginUsername/loginPassword 同步进 credentialsByServer[currentServerId]
    // - 切换 server 时，先把旧 server 的凭据保留在 prevServerId 下，再用 nextServerId 的凭据回填顶层字段
    const merged = { ...(data || {}) };
    const creds = cloneCredsMap(prevSetting.credentialsByServer);
    const incomingCreds = cloneCredsMap(data && data.credentialsByServer);
    Object.assign(creds, incomingCreds);
    if (!serverChanged) {
        if (merged.keepLogin === false && !merged.loginUsername && !merged.loginPassword) {
            delete creds[currentServerId];
        } else if (merged.keepLogin || merged.loginUsername || merged.loginPassword) {
            creds[currentServerId] = {
                keepLogin: !!merged.keepLogin,
                username: merged.loginUsername || '',
                password: merged.loginPassword || '',
            };
        }
    } else {
        const nextCred = creds[nextServerId] || { keepLogin: false, username: '', password: '' };
        merged.keepLogin = !!nextCred.keepLogin;
        merged.loginUsername = nextCred.username || '';
        merged.loginPassword = nextCred.password || '';
        merged.apiUrl = nextApiUrl;
        merged.serverId = nextServerId;
    }
    merged.credentialsByServer = creds;

    const result = await saveSettingToFile(merged);
    if (data && data.minimizeToTray !== undefined && data.minimizeToTray !== oldMinimizeToTray) {
        minimizeToTray = data.minimizeToTray;
    }
    // 主题变了：同步主窗底色，避免深色主题下 resize/缩放的闪白（见 createWindow 里的 backgroundColor）
    if (data && data.theme !== undefined && mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.setBackgroundColor(windowBackgroundColor()); } catch {}
    }
    if (data && data.launchAtStartup !== undefined && (data.launchAtStartup !== false) !== oldLaunchAtStartup) {
        await applyLaunchAtStartup(data.launchAtStartup !== false);
    }
    if (apiChanged) {
        const prevApiUrl = currentApiUrl;
        const prevServerId = currentServerId;
        currentApiUrl = nextApiUrl;
        try {
            await stopServer();
            await startServer(serverPort);
        } catch (e) {
            console.error('[Server] 切换后端重启代理失败，已回滚:', e && e.message);
            currentApiUrl = prevApiUrl;
            currentServerId = prevServerId;
            await saveSettingToFile({ ...prevSetting, apiUrl: prevApiUrl, serverId: prevServerId }).catch(() => {});
            try { await startServer(serverPort); } catch {}
            return { success: false, error: `切换后端失败，已回滚至原地址: ${(e && e.message) || '未知错误'}` };
        }
        if (serverChanged) {
            // 清理上一后端的会话 Cookie 与前端登录态；若新后端保存了密码则标记自动登录
            const hasSavedCred = !!(merged.keepLogin && merged.loginUsername && merged.loginPassword);
            try {
                if (session.defaultSession && typeof session.defaultSession.clearStorageData === 'function') {
                    await session.defaultSession.clearStorageData({ storages: ['cookies'] });
                }
            } catch {}
            if (mainWindow && !mainWindow.isDestroyed()) {
                try {
                    await mainWindow.webContents.executeJavaScript(
                        `try{localStorage.removeItem('7fa4_logined');localStorage.removeItem('7fa4_self');localStorage.removeItem('7fa4_last_uid');${hasSavedCred ? "localStorage.setItem('7fa4_auto_login','1');" : "localStorage.removeItem('7fa4_auto_login');"}}catch(e){}`
                    );
                } catch {}
            }
            usersDbPromise = null;
            disposeEngine();
            try { if (userStore && typeof userStore.close === 'function') userStore.close(); } catch {}
            currentServerId = nextServerId;
            try {
                const dbFile = resolveDbFilename(currentServerId);
                userStore = new UserStore(path.join(app.getPath('userData'), dbFile)).init();
            } catch (e) {
                console.error('[Store] 切换后端初始化 SQLite 失败:', e.message);
                userStore = null;
            }
            engineLoadError = null;
            await ensureEngineReady();
            // 自动更新源始终走官方 GitLab（jx），仅刷新检查
            applyUpdateFeedUrl();
            if (mainWindow && !mainWindow.isDestroyed()) {
                try { mainWindow.webContents.reload(); } catch {}
            }
        } else if (engineInstance && typeof engineInstance.rpc === 'function') {
            engineInstance.rpc('oj-reconnect', {}).catch(() => {});
            applyUpdateFeedUrl();
        }
        if (app.isPackaged && autoUpdater) {
            autoUpdater.checkForUpdates().catch(err => console.error('[Updater] API变更后检查更新失败:', err.message));
        }
    }
    if (data && data.autoUpdate !== undefined && data.autoUpdate !== oldAutoUpdate) {
        autoUpdateEnabled = data.autoUpdate;
        if (autoUpdateEnabled) {
            startUpdateCheckTimer();
        } else {
            stopUpdateCheckTimer();
        }
    }
    if (toolWindowManager && data && typeof data === 'object') {
        toolWindowManager.broadcast('tool-theme-changed', {
            theme: data.theme || 'default',
            customVars: data.customVars || null
        });
    }
    return result;
});

// ========== 系统通知（Electron 原生 Notification） ==========
const activeNotifications = new Set();

function showAndFocusMainWindow(chatType, targetId) {
    if (!mainWindow || mainWindow.isDestroyed()) return { success: false };
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    if (chatType && targetId != null && targetId !== '') {
        mainWindow.webContents.send('notif-click', { chatType, targetId });
    }
    return { success: true };
}

handleAllowedIpc('notify', ['main', 'tool'], (e, payload) => {
    if (cachedSetting && cachedSetting.notifDesktop === false) {
        return { success: true, skipped: true };
    }
    if (!payload || typeof payload !== 'object') {
        return { success: false, error: '通知内容无效' };
    }
    if (typeof Notification.isSupported === 'function' && !Notification.isSupported()) {
        return { success: false, error: '当前系统不支持系统通知' };
    }
    const title = String(payload.title || payload.sender || '7FA4 Chat');
    const body = String(payload.body || payload.content || '');
    const chatType = payload.chatType;
    const targetId = payload.targetId;
    try {
        const notif = new Notification({ title, body, silent: true });
        activeNotifications.add(notif);
        const cleanup = () => activeNotifications.delete(notif);
        notif.on('click', () => {
            cleanup();
            showAndFocusMainWindow(chatType, targetId);
        });
        notif.on('close', cleanup);
        notif.on('failed', cleanup);
        notif.show();
        return { success: true };
    } catch (err) {
        return { success: false, error: String((err && err.message) || err) };
    }
}, 'notify');

// ========== 屏幕右下角强制站点通知窗（file://renderer/site-notice.html） ==========
const SITE_NOTICE_WIDTH = 380;
const SITE_NOTICE_MIN_H = 100;
const SITE_NOTICE_MAX_H = 440;
const SITE_NOTICE_MARGIN = 12;
let siteNoticeHeight = 140;
let siteNoticeWin = null;
let siteNoticeState = null;

function siteNoticePagePath() {
    return app.isPackaged
        ? path.join(__dirname, '../renderer/site-notice.html')
        : path.join(app.getAppPath(), 'src/renderer/site-notice.html');
}

function siteNoticeBottomRightPos(height = siteNoticeHeight) {
    const { workArea } = screen.getPrimaryDisplay();
    return {
        x: workArea.x + workArea.width - SITE_NOTICE_WIDTH - SITE_NOTICE_MARGIN,
        y: workArea.y + workArea.height - height - SITE_NOTICE_MARGIN
    };
}

function closeSiteNoticeWindow() {
    siteNoticeState = null;
    if (siteNoticeWin && !siteNoticeWin.isDestroyed()) {
        try { siteNoticeWin.destroy(); } catch {}
    }
    siteNoticeWin = null;
}

function openOrUpdateSiteNoticeWindow(payload) {
    siteNoticeState = payload;
    if (siteNoticeWin && !siteNoticeWin.isDestroyed()) {
        try { siteNoticeWin.webContents.send('site-notice-state', siteNoticeState); } catch {}
        const pos = siteNoticeBottomRightPos(siteNoticeHeight);
        try {
            siteNoticeWin.setAlwaysOnTop(true, 'screen-saver');
            siteNoticeWin.setBounds({ x: pos.x, y: pos.y, width: SITE_NOTICE_WIDTH, height: siteNoticeHeight });
            if (!siteNoticeWin.isVisible()) siteNoticeWin.showInactive();
            else siteNoticeWin.moveTop();
        } catch {}
        return;
    }

    const pos = siteNoticeBottomRightPos(siteNoticeHeight);
    siteNoticeWin = new BrowserWindow({
        width: SITE_NOTICE_WIDTH,
        height: siteNoticeHeight,
        x: pos.x,
        y: pos.y,
        frame: false,
        transparent: true,
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        closable: false,
        skipTaskbar: true,
        hasShadow: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
            preload: path.join(__dirname, '../preload/site-notice.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    siteNoticeWin.setAlwaysOnTop(true, 'screen-saver');
    try { siteNoticeWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
    siteNoticeWin.on('closed', () => {
        siteNoticeWin = null;
    });
    if (!app.isPackaged && rendererEnvUrl) {
        const base = rendererEnvUrl.replace(/\/+$/, '');
        siteNoticeWin.loadURL(`${base}/site-notice.html`).catch(() => {});
    } else {
        siteNoticeWin.loadFile(siteNoticePagePath());
    }
    siteNoticeWin.webContents.on('did-finish-load', () => {
        if (!siteNoticeWin || siteNoticeWin.isDestroyed()) return;
        if (!siteNoticeState) { closeSiteNoticeWindow(); return; }
        siteNoticeWin.webContents.send('site-notice-state', siteNoticeState);
        siteNoticeWin.setAlwaysOnTop(true, 'screen-saver');
        siteNoticeWin.showInactive();
        siteNoticeWin.moveTop();
    });
}

ipcMain.on('site-notice-sync', (event, payload) => {
    if (!isAllowedSender(event, 'main')) return;
    if (!payload || !payload.notice) {
        closeSiteNoticeWindow();
        return;
    }
    openOrUpdateSiteNoticeWindow(payload);
});

ipcMain.on('site-notice-resize', (event, raw) => {
    if (!isAllowedSender(event, 'site-notice')) return;
    const h = Math.round(Number(raw));
    if (!Number.isFinite(h) || h <= 0) return;
    const next = Math.min(SITE_NOTICE_MAX_H, Math.max(SITE_NOTICE_MIN_H, h));
    if (next === siteNoticeHeight && (!siteNoticeWin || siteNoticeWin.isDestroyed())) return;
    siteNoticeHeight = next;
    if (!siteNoticeWin || siteNoticeWin.isDestroyed()) return;
    const pos = siteNoticeBottomRightPos(next);
    siteNoticeWin.setBounds({ x: pos.x, y: pos.y, width: SITE_NOTICE_WIDTH, height: next });
});

ipcMain.on('site-notice-cmd', (event, payload) => {
    if (!isAllowedSender(event, 'site-notice')) return;
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'noticed' || payload.type === 'checked') {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('site-notice-action', { type: payload.type, id: payload.id });
        }
        return;
    }
    if (payload.type === 'jump') {
        try {
            const u = new URL(String(payload.url || ''));
            if (SAFE_URL_PROTOCOLS.has(u.protocol)) shell.openExternal(u.href);
        } catch {}
    }
});

// ========== 独立工具窗口 IPC（#25） ==========
const pendingToolUsersReqs = new Map(); // reqId -> { resolve, timer }

handleMainIpc('open-tool-window', (event, payload) => {
    if (!toolWindowManager) return { success: false, error: '工具窗口服务未就绪' };
    return toolWindowManager.open(payload);
});

handleAllowedIpc('tool-window-get-init', ['tool'], (event) => {
    if (!toolWindowManager) return null;
    return toolWindowManager.getInitMetaForSender(event.sender);
});

handleAllowedIpc('tool-send-image', ['tool', 'main'], (event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: '主窗口未就绪' };
    showAndFocusMainWindow();
    mainWindow.webContents.send('tool-send-image', payload);
    return { success: true };
}, 'chat.share');

handleAllowedIpc('tool-users-req', ['tool', 'main'], async () => {
    const fallback = { users: {}, usersJson: {}, ranklistOrder: [] };
    if (!mainWindow || mainWindow.isDestroyed()) return fallback;
    const reqId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            pendingToolUsersReqs.delete(reqId);
            resolve(fallback);
        }, 5000);
        pendingToolUsersReqs.set(reqId, { resolve, timer });
        try {
            mainWindow.webContents.send('tool-users-req', reqId);
        } catch {
            clearTimeout(timer);
            pendingToolUsersReqs.delete(reqId);
            resolve(fallback);
        }
    });
}, 'users.read');

ipcMain.on('tool-users-res', (event, reqId, snapshot) => {
    if (!isAllowedSender(event, 'main')) return;
    const entry = pendingToolUsersReqs.get(reqId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingToolUsersReqs.delete(reqId);
    entry.resolve(snapshot && typeof snapshot === 'object' ? snapshot : { users: {}, usersJson: {}, ranklistOrder: [] });
});


handleMainIpc('window-minimize', () => { if (mainWindow) mainWindow.minimize(); });
handleMainIpc('window-maximize', () => { if (mainWindow) mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); });
handleMainIpc('window-close', () => { if (mainWindow) mainWindow.close(); });
handleMainIpc('window-is-maximized', () => mainWindow ? mainWindow.isMaximized() : false);

handleMainIpc('get-window-state', () => {
    if (!mainWindow) return { visible: false, focused: false, minimized: false };
    return { visible: mainWindow.isVisible(), focused: mainWindow.isFocused(), minimized: mainWindow.isMinimized() };
});

function senderBrowserWindow(event) {
    const win = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    if (win && !win.isDestroyed()) return win;
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}

handleAllowedIpc('clipboard-write-text', ['main', 'tool'], async (event, text) => {
    clipboard.writeText(String(text ?? ''));
    return { success: true };
}, 'clipboard.write');

// 剪贴板读取：工具桥 clipboardReadText 走这里（P1-11，逐方法校验 clipboard.read）。
// 主窗口也允许（聊天输入框粘贴图片等场景复用），工具来源按 clipboard.read 授权判定。
handleAllowedIpc('clipboard-read-text', ['main', 'tool'], async () => {
    const text = clipboard.readText();
    return { success: true, value: typeof text === 'string' ? text : '' };
}, 'clipboard.read');

// --- 文件操作 (base64) ---
// 工具类「直接写回原文件」（Ctrl+S 覆盖已保存过的文件）的路径白名单：
// 只有本进程曾通过保存/打开对话框返回给渲染层的路径才可直写，
// 否则渲染层一旦被注入就能往任意路径落文件。
const writableFilePaths = new Set();

handleAllowedIpc('select-file', ['main', 'tool'], async (event) => {
    const parent = senderBrowserWindow(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, { properties: ['openFile'], title: '选择要发送的文件' });
    if (canceled || !filePaths.length) return { success: false, canceled: true };
    try {
        const buf = await fs.readFile(filePaths[0]);
        const ext = path.extname(filePaths[0]).toLowerCase();
        const mimeMap = {
            '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
            '.bmp': 'image/bmp', '.webp': 'image/webp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
            '.pdf': 'application/pdf', '.zip': 'application/zip', '.rar': 'application/x-rar-compressed',
            '.7z': 'application/x-7z-compressed', '.tar': 'application/x-tar', '.gz': 'application/gzip',
            '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.avi': 'video/x-msvideo',
            '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv',
            '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        };
        writableFilePaths.add(filePaths[0]);
        return {
            success: true,
            name: path.basename(filePaths[0]),
            // 原始绝对路径：工具类（Markdown 等）据此实现「Ctrl+S 写回原文件」；
            // 同时记入白名单 —— 用户主动选过的文件才允许被工具覆写。
            path: filePaths[0],
            size: buf.length,
            data: buf.toString('base64'),
            mime: mimeMap[ext] || 'application/octet-stream'
        };
    } catch (e) { return { success: false, error: e.message }; }
}, 'files.read');

handleAllowedIpc('select-image', ['main', 'tool'], async (event) => {
    const parent = senderBrowserWindow(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, {
        properties: ['openFile'],
        title: '选择表情图片',
        filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'ico'] }]
    });
    if (canceled || !filePaths.length) return { success: false, canceled: true };
    try {
        const buf = await fs.readFile(filePaths[0]);
        const ext = path.extname(filePaths[0]).toLowerCase();
        const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.bmp': 'image/bmp', '.webp': 'image/webp', '.ico': 'image/x-icon' };
        writableFilePaths.add(filePaths[0]);
        return {
            success: true,
            name: path.basename(filePaths[0]),
            path: filePaths[0], // 同上：供图片编辑器「保存」写回原文件
            size: buf.length,
            data: buf.toString('base64'),
            mime: mimeMap[ext] || 'image/png'
        };
    } catch (e) { return { success: false, error: e.message }; }
}, 'files.read');

// 拍照：调**系统相机应用**取图，不自建取景器（用户 2026-10-02 决策）。
// Windows 11 / macOS 都自带相机且能出图；自己用 getUserMedia 画取景器要处理权限、
// 前后摄、镜像、非安全上下文等一堆边角，且拍出来的图还要再走一遍压缩，属于重复造轮子。
//
// 判定「用户拍了哪张」的策略：调用前后各列一次系统图片目录（Pictures / 桌面 / 相机胶卷），
// 取差集（新增文件）→ 按 mtime 取最新一张 → 读成 base64 返回。
// 之所以轮询而非用 fs.watch：跨平台差异大（Windows 是 ReadDirectoryChangesW，
// 网络盘 / 重定向目录会静默失效），而拍照本身是低频操作，1s 轮询完全够用且行为可预期。
//
// ⚠️ 「用户没拍照就退出相机」必须靠**窗口焦点**判定，不能只等差集超时（2026-10-02 修）：
// 相机是独立进程/窗口，拉起时本窗口 blur、用户关掉相机后本窗口 focus 回来。
// 只靠差集的话，差集永远是空 → 白等满 90s 才返回 canceled，
// 表现为「退出相机后再点拍照按钮没反应」（按钮被 cameraBusy 锁住 90 秒）。
// 判定顺序：先看有没有新图（用户拍完随手关相机 = 最常见路径，命中即走），
// 否则一旦「曾经 blur 过、现在又 focus 回来且已经过一轮扫描」就判定用户放弃 → 立即返回。
const cameraWaiters = new Set();

handleMainIpc('cancel-camera', async () => {
    // 用户主动点了「取消」：作废所有正在等待的拍照请求
    for (const w of [...cameraWaiters]) w.canceled = true;
    return { success: true };
});

handleMainIpc('launch-camera', async (event) => {
    const os = require('os');
    const { spawn } = require('child_process');
    const home = os.homedir();

    // 候选目录：各平台相机默认存放位置
    const dirs = process.platform === 'win32'
        ? [path.join(home, 'Pictures'), path.join(home, 'Pictures', 'Camera Roll'), path.join(home, 'Desktop')]
        : process.platform === 'darwin'
            ? [path.join(home, 'Pictures'), path.join(home, 'Pictures', 'Photo Booth Library'), path.join(home, 'Desktop')]
            : [path.join(home, 'Pictures'), path.join(home, 'Desktop')];

    const IMG_RE = /\.(jpe?g|png|heic|webp|bmp)$/i;
    const listImages = async () => {
        const set = new Map(); // absPath -> mtimeMs
        for (const d of dirs) {
            try {
                const names = await fs.readdir(d);
                for (const n of names) {
                    if (!IMG_RE.test(n)) continue;
                    const abs = path.join(d, n);
                    try {
                        const st = await fs.stat(abs);
                        if (st.isFile()) set.set(abs, st.mtimeMs);
                    } catch { /* 读不到就跳过 */ }
                }
            } catch { /* 目录不存在就跳过 */ }
        }
        return set;
    };

    // 先启动相机，避免「快照→启动」之间漏掉用户的连拍
    const before = await listImages();
    const beforeTime = Date.now();

    try {
        if (process.platform === 'win32') {
            // Windows 11 相机有 AUMID；旧版回退 microsoft.windows.camera:
            spawn('cmd', ['/c', 'start', '', 'microsoft.windows.camera:'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        } else if (process.platform === 'darwin') {
            spawn('open', ['-a', 'Photo Booth'], { detached: true, stdio: 'ignore' }).unref();
        } else {
            // Linux：无统一相机应用，给出明确提示交由渲染层展示
            return { success: false, error: '当前系统请用「文件」选择图片' };
        }
    } catch (e) {
        return { success: false, error: '打开相机失败：' + (e.message || '') };
    }

    // 焦点探针：记录「本窗口是否因拉起相机而失焦过」。
    // 相机自己关掉后 focus 回来 = 用户放弃（除非这期间已经有新图了）。
    const win = mainWindow;
    const waiter = { blurred: false, canceled: false };
    cameraWaiters.add(waiter);
    const onBlur = () => { waiter.blurred = true; };
    const onFocus = () => { waiter.refocused = true; };
    waiter.refocused = false;
    if (win && !win.isDestroyed()) {
        win.on('blur', onBlur);
        win.on('focus', onFocus);
    }

    const done = (v) => {
        cameraWaiters.delete(waiter);
        if (win && !win.isDestroyed()) {
            win.removeListener('blur', onBlur);
            win.removeListener('focus', onFocus);
        }
        return v;
    };

    // 轮询等待新图片出现：最多 90s，每 1s 检查一次。
    const DEADLINE = Date.now() + 90000;
    while (Date.now() < DEADLINE) {
        await new Promise((r) => setTimeout(r, 1000));
        if (waiter.canceled) return done({ success: false, canceled: true });

        const now = await listImages();
        let newest = null;
        for (const [abs, mtime] of now) {
            if (before.has(abs)) continue;
            // 只认「比启动时刻新」的文件，避免差集里混进别的进程刚落的图
            if (mtime < beforeTime - 5000) continue;
            if (!newest || mtime > newest[1]) newest = [abs, mtime];
        }
        if (newest) {
            try {
                const buf = await fs.readFile(newest[0]);
                const ext = path.extname(newest[0]).toLowerCase();
                const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.bmp': 'image/bmp', '.webp': 'image/webp', '.heic': 'image/heic' };
                return done({
                    success: true,
                    name: path.basename(newest[0]),
                    path: newest[0],
                    size: buf.length,
                    data: buf.toString('base64'),
                    mime: mimeMap[ext] || 'image/jpeg'
                });
            } catch (e) {
                return done({ success: false, error: '读取照片失败：' + (e.message || '') });
            }
        }

        // 没有新图，但相机窗口「已经关掉了」→ 用户没拍照就退出，立即收尾。
        // 必须等一轮扫描后才认：blur→focus 可能只是启动瞬间的抖动。
        if (waiter.blurred && waiter.refocused) {
            // 再多等一拍，确认文件不是正在写入（有些相机是关窗后才落盘）
            await new Promise((r) => setTimeout(r, 1200));
            const after = await listImages();
            let late = null;
            for (const [abs, mtime] of after) {
                if (before.has(abs)) continue;
                if (mtime < beforeTime - 5000) continue;
                if (!late || mtime > late[1]) late = [abs, mtime];
            }
            if (late) {
                try {
                    const buf = await fs.readFile(late[0]);
                    const ext = path.extname(late[0]).toLowerCase();
                    const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.bmp': 'image/bmp', '.webp': 'image/webp', '.heic': 'image/heic' };
                    return done({
                        success: true,
                        name: path.basename(late[0]),
                        path: late[0],
                        size: buf.length,
                        data: buf.toString('base64'),
                        mime: mimeMap[ext] || 'image/jpeg'
                    });
                } catch { /* 落到下面的 canceled */ }
            }
            return done({ success: false, canceled: true });
        }
    }
    return done({ success: false, canceled: true });
});

handleAllowedIpc('download-file', ['main', 'tool'], async (event, base64Data, suggestedName, mime) => {
    try {
        const parent = senderBrowserWindow(event);
        const { canceled, filePath: savePath } = await dialog.showSaveDialog(parent, { defaultPath: suggestedName || 'download' });
        if (canceled || !savePath) return { success: false, canceled: true };
        const buf = Buffer.from(base64Data, 'base64');
        await fs.writeFile(savePath, buf);
        writableFilePaths.add(savePath); // 记入白名单，后续 Ctrl+S 可直接覆写
        return { success: true, path: savePath };
    } catch (e) { return { success: false, error: e.message }; }
}, 'files.write');

// 微信/QQ 风格：点击收到的文件直接下载到系统下载目录并用系统默认应用打开
function filesCacheDir() {
    const dir = path.join(app.getPath('userData'), 'files-cache', currentServerId || OFFICIAL_SERVER_ID);
    fsSync.mkdirSync(dir, { recursive: true });
    return dir;
}

const MIME_EXT_MAP = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'image/svg+xml': '.svg',
    'image/avif': '.avif',
    'audio/webm': '.webm',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/wav': '.wav',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'text/plain': '.txt',
};

function inferCacheExt(name, mime) {
    const ext = path.extname(name || '').slice(0, 16);
    if (ext && /^\.[a-z0-9]{1,12}$/i.test(ext)) return ext.toLowerCase();
    const key = String(mime || '').split(';')[0].trim().toLowerCase();
    return MIME_EXT_MAP[key] || '';
}

handleMainIpc('file-cache-fetch', async (event, payload) => {
    try {
        const rawUrl = String((payload && payload.url) || '').trim();
        if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
            return { ok: false, error: '无效的文件 URL' };
        }
        const rawName = String((payload && payload.name) || '').replace(/[\\/:*?"<>|\r\n\0]/g, '_').trim();
        const urlHash = crypto.createHash('sha256').update(rawUrl).digest('hex').slice(0, 24);
        const reqMime = String((payload && payload.mime) || '').split(';')[0].trim().toLowerCase();
        const cacheDir = filesCacheDir();
        const hintedExt = inferCacheExt(rawName, reqMime);
        const makeCacheName = (ext) => {
            if (rawName && rawName !== 'file') {
                const base = rawName.slice(0, 80);
                return path.extname(base) ? `${urlHash}-${base}` : `${urlHash}-${base}${ext}`;
            }
            return `${urlHash}${ext}`;
        };
        const hintedPath = path.join(cacheDir, makeCacheName(hintedExt));
        if (hintedExt && fsSync.existsSync(hintedPath)) {
            const buf = await fs.readFile(hintedPath);
            const mime = reqMime || 'application/octet-stream';
            return { ok: true, path: hintedPath, cached: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
        }
        const ses = session.defaultSession;
        const res = await ses.fetch(rawUrl, { method: 'GET' });
        if (!res || !res.ok) {
            return { ok: false, error: `HTTP ${res ? res.status : '?'}` };
        }
        const arr = await res.arrayBuffer();
        const buf = Buffer.from(arr);
        if (buf.length > 16 * 1024 * 1024) {
            return { ok: false, error: '文件超过 16MB 缓存上限' };
        }
        const resMime = (res.headers && res.headers.get && (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()) || '';
        const mime = resMime || reqMime || 'application/octet-stream';
        const finalExt = inferCacheExt(rawName, mime);
        const filePath = path.join(cacheDir, makeCacheName(finalExt));
        await writeFileAtomic(filePath, buf);
        return { ok: true, path: filePath, cached: false, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
    } catch (e) {
        return { ok: false, error: (e && e.message) || '缓存文件失败' };
    }
});

handleMainIpc('show-item-in-folder', async (event, targetPath) => {
    try {
        const p = path.resolve(String(targetPath || ''));
        const cacheRoot = path.resolve(app.getPath('userData'), 'files-cache');
        const dlRoot = path.resolve(app.getPath('downloads'));
        if (!p.startsWith(cacheRoot + path.sep) && !p.startsWith(dlRoot + path.sep)) {
            return { success: false, error: '不允许打开该目录' };
        }
        if (!fsSync.existsSync(p)) {
            return { success: false, error: '文件不存在' };
        }
        shell.showItemInFolder(p);
        return { success: true };
    } catch (e) {
        return { success: false, error: (e && e.message) || '打开文件夹失败' };
    }
});

const SAFE_OPEN_EXTS = new Set([
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.txt', '.md', '.csv', '.json', '.xml', '.log',
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif',
    '.mp3', '.wav', '.m4a', '.ogg', '.webm', '.flac',
    '.mp4', '.mov', '.mkv', '.avi',
    '.zip', '.7z', '.rar', '.tar', '.gz',
]);
const MAX_REMOTE_FILE_BYTES = 32 * 1024 * 1024;

// 远程文件（消息里只带 url 的附件）统一下载到 files-cache/<serverId>/，
// 供「点击打开」「拖到桌面」两处复用；命中缓存直接返回路径。
async function ensureCachedRemoteFile(rawUrl, suggestedName, mime) {
    const urlStr = String(rawUrl || '').trim();
    if (!urlStr || !(await isAllowedRemoteFileUrl(urlStr))) return { ok: false, error: '无效或不允许的文件地址' };
    const rawName = String(suggestedName || 'file').replace(/[\\/:*?"<>|\r\n\0]/g, '_').trim();
    const urlHash = crypto.createHash('sha256').update(urlStr).digest('hex').slice(0, 24);
    const cacheDir = filesCacheDir();
    const makePath = (ext) => {
        if (rawName && rawName !== 'file') {
            const base = rawName.slice(0, 80);
            return path.join(cacheDir, path.extname(base) ? `${urlHash}-${base}` : `${urlHash}-${base}${ext}`);
        }
        return path.join(cacheDir, `${urlHash}${ext}`);
    };
    let ext = inferCacheExt(rawName, mime);
    let filePath = makePath(ext);
    if (!fsSync.existsSync(filePath)) {
        const res = await session.defaultSession.fetch(urlStr, { method: 'GET' });
        if (!res || !res.ok) return { ok: false, error: `获取文件失败（HTTP ${res ? res.status : '?'}）` };
        const cl = Number(res.headers && res.headers.get && res.headers.get('content-length') || 0);
        if (cl > MAX_REMOTE_FILE_BYTES) return { ok: false, error: '文件超过 32MB 上限' };
        const resMime = (res.headers && res.headers.get && (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()) || '';
        ext = inferCacheExt(rawName, resMime || mime);
        filePath = makePath(ext);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_REMOTE_FILE_BYTES) return { ok: false, error: '文件超过 32MB 上限' };
        await writeFileAtomic(filePath, buf);
    }
    return { ok: true, path: filePath };
}

function isPrivateHostSimple(hostname) {
    const rawHost = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!rawHost || rawHost === 'localhost' || rawHost.endsWith('.local') || rawHost === '0.0.0.0' || rawHost === '::1') {
        return true;
    }
    if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(rawHost)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(rawHost)) return true;
    return false;
}

function isPrivateAddress(addr) {
    if (!addr) return true;
    if (isPrivateHostSimple(addr)) return true;
    const a = String(addr).toLowerCase();
    if (a === '::1' || a === '::' || /^f[cd][0-9a-f]{2}:/i.test(a) || /^fe80:/i.test(a)) return true;
    // IPv4-mapped IPv6（::ffff:127.0.0.1）按内嵌 IPv4 再判一次
    const mapped = a.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (mapped) return isPrivateHostSimple(mapped[1]);
    return false;
}

// 公网才允许取；域名要先解析，任一 A/AAAA 落在内网/环回/链路本地即拒绝（防 DNS 指向内网）。
async function isAllowedRemoteFileUrl(rawUrl) {
    if (!isSafeRemoteFileUrl(rawUrl) && !/^https?:\/\//i.test(String(rawUrl || '').trim())) return false;
    let host;
    try {
        host = new URL(String(rawUrl || '').trim()).hostname;
    } catch {
        return false;
    }
    if (!host) return false;
    if (isPrivateHostSimple(host)) return false;
    if (nodeNet.isIP(host)) return !isPrivateAddress(host);
    try {
        const addrs = await dns.lookup(host, { all: true });
        if (!addrs.length) return false;
        return addrs.every((it) => !isPrivateAddress(it.address));
    } catch {
        return false;
    }
}

handleMainIpc('download-file-from-url', async (event, rawUrl, suggestedName, mime) => {
    try {
        const urlStr = String(rawUrl || '').trim();
        if (!urlStr || !(await isAllowedRemoteFileUrl(urlStr))) return { success: false, error: '无效或不允许的文件地址' };
        const safeName = String(suggestedName || 'download').replace(/[\\/:*?"<>|\r\n\0]/g, '_').trim() || 'download';
        const resDlg = await dialog.showSaveDialog(mainWindow, { defaultPath: path.join(app.getPath('downloads'), safeName) });
        if (resDlg.canceled || !resDlg.filePath) return { success: false, canceled: true };
        const ses = session.defaultSession;
        const res = await ses.fetch(urlStr, { method: 'GET' });
        if (!res || !res.ok) return { success: false, error: `下载失败（HTTP ${res ? res.status : '?'}）` };
        const cl = Number(res.headers && res.headers.get && res.headers.get('content-length') || 0);
        if (cl > MAX_REMOTE_FILE_BYTES) return { success: false, error: '文件超过 32MB 下载上限' };
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_REMOTE_FILE_BYTES) return { success: false, error: '文件超过 32MB 下载上限' };
        await writeFileAtomic(resDlg.filePath, buf);
        return { success: true, path: resDlg.filePath };
    } catch (e) {
        return { success: false, error: (e && e.message) || '下载失败' };
    }
});

handleMainIpc('open-file-from-url', async (event, rawUrl, suggestedName, mime) => {
    try {
        const urlStr = String(rawUrl || '').trim();
        if (!urlStr || !(await isAllowedRemoteFileUrl(urlStr))) return { success: false, error: '无效或不允许的文件地址' };
        const cached = await ensureCachedRemoteFile(urlStr, suggestedName, mime);
        if (!cached.ok) return { success: false, error: cached.error };
        const filePath = cached.path;
        const finalExt = path.extname(filePath).toLowerCase();
        if (!SAFE_OPEN_EXTS.has(finalExt)) {
            shell.showItemInFolder(filePath);
            return {
                success: true,
                path: filePath,
                revealed: true,
                message: '出于安全考虑，已定位到文件所在位置，请手动确认后打开',
            };
        }
        const openErr = await shell.openPath(filePath);
        if (openErr) return { success: false, error: openErr, path: filePath };
        return { success: true, path: filePath };
    } catch (e) {
        return { success: false, error: (e && e.message) || '打开文件失败' };
    }
});

handleMainIpc('cache-file-from-url', async (event, rawUrl, suggestedName, mime) => {
    try {
        const cached = await ensureCachedRemoteFile(String(rawUrl || '').trim(), suggestedName, mime);
        return cached.ok ? { success: true, path: cached.path } : { success: false, error: cached.error };
    } catch (e) {
        return { success: false, error: (e && e.message) || '缓存文件失败' };
    }
});

handleMainIpc('sync-server-id', async (event, reportedId) => {
    try {
        // 库键只由规范化 origin（含端口）决定，reportedId 仅作展示/能力协商，绝不再切库：
        // 否则「启动按 URL 开一个库、登录后按 reportedId 再开一个库」会导致同一条消息被两库重复写入。
        const reported = String(reportedId || '').trim();
        if (reported) reportedServerId = reported;
        return { success: true, serverId: currentServerId, reportedId: reportedServerId, switched: false };
    } catch (e) {
        return { success: false, error: (e && e.message) || '同步 serverId 失败' };
    }
});

handleMainIpc('open-downloaded-file', async (event, base64Data, suggestedName) => {
    try {
        const downloadsDir = app.getPath('downloads');
        await fs.mkdir(downloadsDir, { recursive: true });
        const rawName = path.basename(String(suggestedName || 'download')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download';
        const parsed = path.parse(rawName);
        const buf = Buffer.from(String(base64Data || ''), 'base64');
        let targetPath = path.join(downloadsDir, rawName);
        for (let idx = 1; idx < 100; idx++) {
            try {
                const st = await fs.stat(targetPath);
                if (st.size === buf.length) {
                    const existing = await fs.readFile(targetPath);
                    if (existing.equals(buf)) break;
                }
                targetPath = path.join(downloadsDir, `${parsed.name} (${idx})${parsed.ext}`);
            } catch {
                break;
            }
        }
        await fs.writeFile(targetPath, buf);
        const openErr = await shell.openPath(targetPath);
        if (openErr) return { success: false, path: targetPath, error: openErr };
        return { success: true, path: targetPath };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 从 URL 下载（主进程侧抓取后再落盘）。
// ⚠️ 必须放在主进程：渲染层 fetch 远程资源会被 CORS 拦（渲染进程源是本地服务端口，远程站点
// 通常不带 access-control-allow-origin），表现为「Failed to fetch」；而 <img> 加载不受同源
// 策略限制，所以图能显示却下不下来。Node 侧没有同源策略，抓取稳定。
handleAllowedIpc('download-url', ['main', 'tool'], async (event, url, suggestedName) => {
    try {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return { success: false, error: '地址无效' };
        const parent = senderBrowserWindow(event);
        const { canceled, filePath: savePath } = await dialog.showSaveDialog(parent, { defaultPath: suggestedName || 'download' });
        if (canceled || !savePath) return { success: false, canceled: true };
        const res = await net.fetch(url);
        if (!res.ok) return { success: false, error: 'HTTP ' + res.status };
        const buf = Buffer.from(await res.arrayBuffer());
        await fs.writeFile(savePath, buf);
        writableFilePaths.add(savePath); // 记入白名单，后续 Ctrl+S 可直接覆写
        return { success: true, path: savePath, size: buf.length };
    } catch (e) { return { success: false, error: (e && e.message) || '下载失败' }; }
}, 'files.write');

// 覆盖写入已保存过的文件（不弹对话框）。unsupported 表示路径不受信，
// 渲染层据此回落到「另存为」对话框，而不是直接报失败。
// 限额 32MiB（P1-1）：工具桥 saveFileTo 与下载链路共用同一上限，避免单条 IPC 塞进
// 几百 MB 的 base64 把主进程内存打爆；超限返回结构化错误而不是 OOM。
const SAVE_FILE_TO_MAX_BYTES = 32 * 1024 * 1024;
handleAllowedIpc('save-file-to', ['main', 'tool'], async (event, filePath, base64Data) => {
    try {
        if (typeof filePath !== 'string' || !filePath) return { success: false, unsupported: true };
        if (!path.isAbsolute(filePath)) return { success: false, unsupported: true };
        if (!writableFilePaths.has(filePath)) return { success: false, unsupported: true };
        if (typeof base64Data !== 'string' || !base64Data) return { success: false, error: '文件内容为空' };
        // base64 长度上限按 4/3 膨胀率折算，先估算解码后大小，避免无谓解码。
        if (Math.floor((base64Data.length / 4) * 3) > SAVE_FILE_TO_MAX_BYTES) {
            return { success: false, error: '文件超过 32MiB 上限', code: 'file_too_large' };
        }
        const buf = Buffer.from(base64Data, 'base64');
        if (buf.length > SAVE_FILE_TO_MAX_BYTES) {
            return { success: false, error: '文件超过 32MiB 上限', code: 'file_too_large' };
        }
        await fs.writeFile(filePath, buf);
        return { success: true, path: filePath, size: buf.length };
    } catch (e) { return { success: false, error: e.message }; }
}, 'files.write');

// ========== #19 文件消息拖出保存 ==========
const DRAG_TMP_TTL_MS = 10 * 60 * 1000;
const DRAG_MAX_BYTES = 128 * 1024 * 1024;
let cachedDragIcon = null;

function dragTempRoot() {
    return path.join(app.getPath('temp'), '7fa4-chat-drag');
}

function cleanupDragTempDir({ all = false } = {}) {
    try {
        const root = dragTempRoot();
        if (all) {
            fsCb.rmSync(root, { recursive: true, force: true });
            return;
        }
        if (!fsCb.existsSync(root)) return;
        const now = Date.now();
        for (const name of fsCb.readdirSync(root)) {
            const p = path.join(root, name);
            try {
                const st = fsCb.statSync(p);
                if (now - st.mtimeMs > DRAG_TMP_TTL_MS) {
                    fsCb.rmSync(p, { recursive: true, force: true });
                }
            } catch { /* ignore */ }
        }
    } catch { /* ignore */ }
}

function sanitizeDragFileName(rawName) {
    const segments = String(rawName || 'file').split(/[\\/]+/).filter(Boolean);
    const tail = segments.length ? segments[segments.length - 1] : 'file';
    const safeChars = tail.replace(/[\0<>:"/\\|?*\x00-\x1f]/g, '_').trim();
    const cleaned = safeChars.replace(/^\.+/, '').replace(/[. ]+$/, '');
    if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
    if (cleaned.length <= 180) return cleaned;
    const ext = path.extname(cleaned).slice(0, 24);
    const stem = cleaned.slice(0, Math.max(1, 180 - ext.length));
    return stem + ext;
}

function getDragIcon() {
    if (cachedDragIcon && !cachedDragIcon.isEmpty()) return cachedDragIcon;
    try {
        const img = nativeImage.createFromPath(getAppIconPath());
        if (img && !img.isEmpty()) {
            cachedDragIcon = img.resize({ width: 32, height: 32 });
            return cachedDragIcon;
        }
    } catch { /* fallback below */ }
    // 1x1 transparent PNG fallback so startDrag always receives a valid non-empty NativeImage
    const fallbackPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
    );
    cachedDragIcon = nativeImage.createFromBuffer(fallbackPng);
    return cachedDragIcon;
}

ipcMain.on('start-file-drag', (event, payload) => {
    if (!isAllowedSender(event, 'main')) return;
    if (!payload || typeof payload !== 'object') return;
    const rawPath = typeof payload.path === 'string' ? payload.path : '';
    if (rawPath) {
        try {
            const resolved = path.resolve(rawPath);
            const cacheRoot = path.resolve(filesCacheDir());
            if (resolved.startsWith(cacheRoot + path.sep) && fsCb.existsSync(resolved)) {
                event.sender.startDrag({ file: resolved, icon: getDragIcon() });
            }
        } catch (err) {
            console.warn('[Drag] 拖出缓存文件失败:', err && err.message);
        }
        return;
    }
    const rawB64 = typeof payload.dataB64 === 'string' ? payload.dataB64 : '';
    if (!rawB64) return;
    const cleanB64 = rawB64.replace(/^data:[^;,]+;base64,/i, '');
    try {
        const buf = Buffer.from(cleanB64, 'base64');
        if (!buf.length || buf.length > DRAG_MAX_BYTES) return;
        cleanupDragTempDir();
        const root = dragTempRoot();
        fsCb.mkdirSync(root, { recursive: true });
        const dragDir = fsCb.mkdtempSync(path.join(root, 'd-'));
        const safeName = sanitizeDragFileName(payload.name);
        const filePath = path.join(dragDir, safeName);
        if (!path.resolve(filePath).startsWith(path.resolve(dragDir) + path.sep)) return;
        fsCb.writeFileSync(filePath, buf);
        event.sender.startDrag({ file: filePath, icon: getDragIcon() });
    } catch (err) {
        console.warn('[Drag] 启动文件拖出失败:', err && err.message);
    }
});

// 导出 Markdown 为 PNG：保存对话框选路径 + offscreen 渲染截图（替代原 tool-export-markdown-to-png）
handleAllowedIpc('export-markdown-png', ['main', 'tool'], async (event, suggestedName, html) => {
    let exportWin = null;
    let tmpHtml = null;
    try {
        if (typeof html !== 'string' || !html) throw new Error('内容无效');
        const defName = (typeof suggestedName === 'string' && suggestedName) ? suggestedName.replace(/\.(md|markdown)$/i, '.png') : 'export.png';
        const parent = senderBrowserWindow(event);
        const { canceled, filePath: outPath } = await dialog.showSaveDialog(parent, {
            defaultPath: defName,
            filters: [{ name: 'PNG 图片', extensions: ['png'] }]
        });
        if (canceled || !outPath) return { success: false, canceled: true };

        const WIDTH = 900;
        const PAD = 28;
        // 引入 KaTeX 样式与字体，保证公式排版正确（file:// 相对 css 解析字体）。
        // 打包后读安装包 resources/katex（构建期由 scripts/sync-katex-assets.mjs 生成，
        // 只含 katex.min.css + woff2 字体）；开发模式回落到 node_modules。
        // 这样做是为了让运行时不再依赖 node_modules/katex 整个包（3.8MB，含源码/全格式字体）。
        const katexCssPath = app.isPackaged
            ? path.join(process.resourcesPath, 'katex', 'katex.min.css')
            : path.join(app.getAppPath(), 'node_modules', 'katex', 'dist', 'katex.min.css');
        const katexCssUrl = pathToFileURL(katexCssPath).href;
        const template = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="${katexCssUrl}">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body { width: ${WIDTH}px; padding: ${PAD}px; background: #ffffff; color: #1a1a2e;
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif;
  font-size: 14px; line-height: 1.7; overflow: hidden; }
#content { width: 100%; }
#content h1, #content h2, #content h3, #content h4, #content h5, #content h6 {
  color: #1a1a2e; margin: 1em 0 0.5em; line-height: 1.3; }
#content h1 { font-size: 1.7em; border-bottom: 1px solid #e2e4e8; padding-bottom: 0.3em; }
#content h2 { font-size: 1.4em; border-bottom: 1px solid #e2e4e8; padding-bottom: 0.25em; }
#content h3 { font-size: 1.2em; }
#content p { margin: 0.6em 0; }
#content ul, #content ol { padding-left: 1.6em; margin: 0.6em 0; }
#content li { margin: 0.2em 0; }
#content a { color: #2b6cb0; }
#content blockquote { border-left: 3px solid #d0d2d8; padding-left: 12px; margin: 0.8em 0; color: #5a5c66; }
#content code { background: #eef0f3; padding: 2px 6px; border-radius: 4px;
  font-family: Consolas, Monaco, monospace; font-size: 0.9em; color: inherit; }
#content pre { background: #f6f8fa; padding: 12px 14px; border-radius: 8px;
  overflow-x: auto; margin: 0.8em 0; color: #24292e; }
#content pre code { background: transparent; padding: 0; }
#content table { border-collapse: collapse; margin: 0.8em 0; }
#content th, #content td { border: 1px solid #e2e4e8; padding: 6px 12px; }
#content th { background: #f2f4f7; }
#content img { max-width: 100%; }
#content hr { border: none; border-top: 1px solid #e2e4e8; margin: 1.2em 0; }
</style></head><body><div id="content"></div></body></html>`;

        tmpHtml = path.join(app.getPath('temp'), `7fa4-md-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`);
        await fs.writeFile(tmpHtml, template, 'utf8');
        exportWin = new BrowserWindow({
            width: WIDTH + PAD * 2,
            height: 600,
            show: false,
            frame: false,
            webPreferences: {
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                paintWhenInitiallyHidden: true,
                backgroundThrottling: false
            }
        });
        await exportWin.loadFile(tmpHtml);
        await exportWin.webContents.executeJavaScript(`document.getElementById('content').innerHTML = ${JSON.stringify(html)};`);
        await new Promise(r => setTimeout(r, 150));
        const dims = await exportWin.webContents.executeJavaScript(
            `JSON.stringify({ w: document.getElementById('content').scrollWidth, h: document.documentElement.scrollHeight })`
        );
        const { w, h } = JSON.parse(dims);
        exportWin.setContentSize(Math.max(Math.round(w + PAD * 2), 1), Math.max(Math.round(h), 1));
        await new Promise(r => setTimeout(r, 150));
        const image = await exportWin.webContents.capturePage({ x: 0, y: 0, width: Math.round(w + PAD * 2), height: Math.round(h) });
        if (image.isEmpty()) throw new Error('截图失败');
        await fs.writeFile(outPath, image.toPNG());
        return { success: true, path: outPath };
    } catch (e) {
        return { success: false, error: e.message || '导出失败' };
    } finally {
        if (exportWin && !exportWin.isDestroyed()) exportWin.destroy();
        if (tmpHtml) { try { await fs.unlink(tmpHtml); } catch {} }
    }
}, 'files.write');

handleAllowedIpc('clipboard-write-image', ['main', 'tool'], async (event, base64Data) => {
    try {
        const buf = Buffer.from(base64Data, 'base64');
        const img = nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return { success: false };
        clipboard.writeImage(img);
        return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
}, 'clipboard.write');

handleAllowedIpc('open-external', ['main', 'tool'], (event, url) => {
    try {
        const parsed = new URL(url);
        if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) return { success: false };
    } catch { return { success: false }; }
    shell.openExternal(url);
    return { success: true };
}, 'shell.open');

// ========== SQLite 用户数据存储（data.db，AES-256-GCM 加密） ==========
// 取代旧的单文件 data/<uid>.7c：拆分 convos/messages/prefs/kv 四表 + 事务写入 + 加密
function storeReady() {
    if (userStore) return true;
    console.error('[Store] 存储未初始化');
    return false;
}

// 渲染进程数据落盘完成后通知主进程（配合 ensureFlushedBeforeQuit）
ipcMain.on('app-flush-done', (event) => {
    if (!isAllowedSender(event, 'main')) return;
    notifyFlushDone();
});

handleMainIpc('store-init', async (event, uid) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    if (uid == null) return { success: false, error: '缺少 uid' };
    try {
        const legacyPath = path.join(app.getPath('userData'), 'data', `${uid}.7c`);
        const r = migrateLegacy(userStore, legacyPath, Number(uid));
        return r;
    } catch (e) {
        return { success: false, error: e.message };
    }
});

handleMainIpc('store-load-convos', async (event, uid) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    return userStore.loadConvos(Number(uid));
});

// 全量快照（唯一保存通道）：会话元数据 + 偏好 + 待写消息，单事务原子
handleMainIpc('store-save-all', async (event, uid, data) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    if (!data || typeof data !== 'object') return { success: false, error: 'data 需为对象' };
    return userStore.saveAll(Number(uid), data);
});

handleMainIpc('store-load-messages', async (event, uid, kind, cid, limit, before) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    return userStore.loadMessages(Number(uid), kind, Number(cid), limit, before);
});

// 每个会话最新一条消息（会话列表预览/排序）
handleMainIpc('store-load-last-messages', async (event, uid) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    return userStore.loadLastMessages(Number(uid));
});

handleMainIpc('store-load-prefs', async (event, uid) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    return userStore.loadPrefs(Number(uid));
});

// 全量导出（备份）：所有会话元数据 + 全部消息（解密）+ 偏好
handleMainIpc('store-export-all', async (event, uid) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    return userStore.exportAll(Number(uid));
});

// 恢复备份：把备份 JSON 写入 SQLite（消息按会话归属，事务批量）
handleMainIpc('store-import-all', async (event, uid, data) => {
    if (!storeReady()) return { success: false, error: '存储未初始化' };
    if (!data || typeof data !== 'object') return { success: false, error: '备份数据格式异常' };
    return importLegacyData(userStore, Number(uid), data);
});

// ========== GitLab 静态资源（项目 886） ==========
// 自建后端已全部下线：客户端更新、更新日志、赞助名单全部改读公开的 GitLab 项目 886
// （发布包只保留 latest/，赞助名单放在仓库 assets/sponsors.json）。
// 9080 站点：官方镜像（jx/in）跟随所选 API 网址；自建/第三方后端统一走 jx.7fa4.cn:9080
function gitlabWebBase() {
    const base = currentServerId === OFFICIAL_SERVER_ID
        ? currentApiUrl
        : DEFAULT_OJ_URL;
    return `${base.replace(/\/+$/, '')}:9080`;
}
function gitlabApiBase() {
    return `${gitlabWebBase()}/api/v4/projects/886`;
}
function gitlabLatestPackage() {
    return `${gitlabApiBase()}/packages/generic/7FA4-Chat/latest`;
}
// 赞助名单：公开仓库的 assets/sponsors.json，匿名 raw 即可读取
function gitlabSponsorsFile() {
    return `${gitlabApiBase()}/repository/files/assets%2Fsponsors.json/raw?ref=master`;
}

// ========== 在线工具平台 v2（src/main/tool-platform.js） ==========
const RETRYABLE_FS_CODES = new Set(['EIO', 'EBUSY', 'EPERM', 'ENOTEMPTY']);

async function retryFs(op, { retries = 5, baseDelayMs = 60 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await op();
        } catch (err) {
            lastErr = err;
            const code = err && err.code;
            if (!RETRYABLE_FS_CODES.has(code) || attempt === retries) {
                throw err;
            }
            const delay = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 30);
            await new Promise((r) => setTimeout(r, delay));
        }
    }
    throw lastErr;
}

function mkdirWithRetry(dir) {
    return retryFs(() => fs.mkdir(dir, { recursive: true }));
}

function rmWithRetry(target, opts = { recursive: true, force: true }) {
    return retryFs(() => fs.rm(target, opts));
}

function renameWithRetry(src, dest) {
    return retryFs(() => fs.rename(src, dest));
}

async function writeFileSynced(dest, data) {
    return retryFs(async () => {
        const fh = await fs.open(dest, 'w');
        try {
            if (Buffer.isBuffer(data)) {
                let offset = 0;
                while (offset < data.length) {
                    const { bytesWritten } = await fh.write(data, offset, data.length - offset);
                    if (bytesWritten <= 0) break;
                    offset += bytesWritten;
                }
            } else {
                await fh.writeFile(data, 'utf8');
            }
            await fh.sync();
        } finally {
            await fh.close().catch(() => {});
        }
    });
}

async function writeFileAtomic(file, data) {
    await mkdirWithRetry(path.dirname(file));
    const rand = crypto.randomBytes(4).toString('hex');
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${rand}`;
    await writeFileSynced(tmp, data);
    try {
        await renameWithRetry(tmp, file);
    } catch (e) {
        await rmWithRetry(tmp, { force: true }).catch(() => {});
        throw e;
    }
}

async function requestToolUsersSnapshot() {
    const fallback = { users: {}, usersJson: {}, ranklistOrder: [] };
    if (!mainWindow || mainWindow.isDestroyed()) return fallback;
    const reqId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            pendingToolUsersReqs.delete(reqId);
            resolve(fallback);
        }, 5000);
        pendingToolUsersReqs.set(reqId, { resolve, timer });
        try {
            mainWindow.webContents.send('tool-users-req', reqId);
        } catch {
            clearTimeout(timer);
            pendingToolUsersReqs.delete(reqId);
            resolve(fallback);
        }
    });
}

async function getOjIdentity() {
    let uid = 0;
    let username = '';
    if (engineInstance && typeof engineInstance.snapshot === 'function') {
        try {
            const snap = engineInstance.snapshot();
            const self = snap && snap.self;
            if (self) {
                uid = Number(self.id != null ? self.id : self.uid) || 0;
                username = String(self.nickname || self.username || '').trim();
            }
        } catch { /* ignore */ }
    }
    if (!(uid > 0) && cachedSetting && Number(cachedSetting.uid) > 0) {
        uid = Number(cachedSetting.uid);
    }
    if (!username && cachedSetting && typeof cachedSetting.loginUsername === 'string') {
        username = cachedSetting.loginUsername.trim();
    }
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
    getSettings: () => cachedSetting || {},
    getCurrentApiUrl: () => currentApiUrl,
    getServerId: () => currentServerId,
    getOjIdentity,
    writeFileAtomic,
    rmWithRetry,
    renameWithRetry,
    mkdirWithRetry,
    writeFileSynced,
    requestUsersSnapshot: requestToolUsersSnapshot
});

// ========== 自动更新 ==========
let updateDownloaded = false;
let autoUpdateEnabled = false;
let updateCheckTimer = null;
let updatePingTimer = null;
let isDownloading = false;
// 定时检查更新：4 小时一次（旧值 30 秒，属于纯噪声；手动检查走 check-for-update IPC 不受影响）
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
// 启动后多久做第一次自动检查（避开首屏；用户手动点「检查更新」不受此延迟影响）
const UPDATE_FIRST_CHECK_DELAY_MS = 30 * 1000;

// electron-updater 的更新源固定指向 GitLab 项目 886 的 latest/ 包目录。
// GitLab 侧每次发版只保留最新一版包（见 .github/workflows/release.yml）。
function applyUpdateFeedUrl() {
    if (!autoUpdater) return;
    const feedUrl = gitlabLatestPackage();
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
    console.log('[Updater] 更新源已设为:', feedUrl);
}

function initAutoUpdater() {
    if (!app.isPackaged || !autoUpdater) return;

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;

    // 让更新源跟随"API网址"设置（外网用户设 jx、内网用户设 in）
    applyUpdateFeedUrl();

    autoUpdater.on('checking-for-update', () => {
        console.log('[Updater] 正在检查更新...');
        if (mainWindow) mainWindow.webContents.send('update-status', { status: 'checking' });
    });

    autoUpdater.on('update-available', (info) => {
        console.log('[Updater] 发现新版本:', info.version);
        // 仅在未下载且未在下载中时发送 available 状态，避免覆盖 downloading/downloaded 状态
        if (mainWindow && !isDownloading && !updateDownloaded) mainWindow.webContents.send('update-status', { status: 'available', info });
        // 自动更新模式：自动下载（避免重复下载）
        if (autoUpdateEnabled && !isDownloading && !updateDownloaded) {
            isDownloading = true;
            if (mainWindow) mainWindow.webContents.send('update-status', { status: 'downloading', progress: { percent: 0 } });
            autoUpdater.downloadUpdate().catch(err => {
                console.error('[Updater] 自动下载失败:', err.message);
                isDownloading = false;
            });
        }
    });

    autoUpdater.on('update-not-available', (info) => {
        console.log('[Updater] 当前已是最新版本');
        if (mainWindow) mainWindow.webContents.send('update-status', { status: 'not-available', info });
    });

    autoUpdater.on('error', (err) => {
        console.error('[Updater] 更新错误:', err.message);
        isDownloading = false;
        if (mainWindow) mainWindow.webContents.send('update-status', { status: 'error', error: err.message });
    });

    autoUpdater.on('download-progress', (progress) => {
        console.log(`[Updater] 下载进度: ${progress.percent.toFixed(1)}%`);
        if (mainWindow) mainWindow.webContents.send('update-status', { status: 'downloading', progress });
    });

    autoUpdater.on('update-downloaded', (info) => {
        console.log('[Updater] 更新下载完成:', info.version);
        // 验证下载的文件是否存在
        if (process.platform === 'linux') {
            try {
                const pendingDir = path.join(app.getPath('userData'), '..', '.cache', '7fa4-chat-updater', 'pending');
                const pendingFiles = fsCb.readdirSync(pendingDir).filter(f => f.endsWith('.AppImage'));
                if (pendingFiles.length === 0) {
                    console.error('[Updater] 下载完成但 pending 目录为空，可能下载失败');
                    isDownloading = false;
                    if (mainWindow) mainWindow.webContents.send('update-status', { status: 'error', error: '下载文件未找到' });
                    return;
                }
                const filePath = path.join(pendingDir, pendingFiles[0]);
                const stat = fsCb.statSync(filePath);
                if (stat.size < 1024 * 1024) {
                    console.error('[Updater] 下载文件过小:', stat.size, 'bytes');
                    isDownloading = false;
                    if (mainWindow) mainWindow.webContents.send('update-status', { status: 'error', error: '下载文件不完整' });
                    return;
                }
                console.log('[Updater] 下载文件验证通过:', filePath, stat.size, 'bytes');
            } catch (e) {
                console.error('[Updater] 验证下载文件失败:', e.message);
            }
        }
        updateDownloaded = true;
        isDownloading = false;
        if (mainWindow) mainWindow.webContents.send('update-status', { status: 'downloaded', info });
        // 自动更新模式：弹窗提示重启
        if (autoUpdateEnabled) {
            dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: '更新就绪',
                message: `新版本 v${info.version} 已下载完成`,
                detail: '重启应用以完成更新',
                buttons: ['稍后重启', '立即重启'],
                defaultId: 1,
                noLink: true
            }).then(({ response }) => {
                if (response === 1) {
                    performQuitAndInstall();
                }
            });
        }
    });

    // 启动后延迟检查一次（避开首屏加载），之后交给 startUpdateCheckTimer 的长周期定时器。
    // 旧实现是「启动立即查 + 每 30 秒一次」：每次 checkForUpdates 都要走一次网络请求
    // 外加 electron-updater 自己的缓存/日志磁盘写，对一天开 10 小时的客户端纯属噪声。
    if (updatePingTimer) clearTimeout(updatePingTimer);
    updatePingTimer = setTimeout(() => {
        updatePingTimer = null;
        if (!updateDownloaded && autoUpdateEnabled) {
            autoUpdater.checkForUpdates().catch(err => {
                console.error('[Updater] 检查更新失败:', err.message);
            });
        }
    }, UPDATE_FIRST_CHECK_DELAY_MS);
    if (typeof updatePingTimer.unref === 'function') updatePingTimer.unref();

    startUpdateCheckTimer();
}

function startUpdateCheckTimer() {
    stopUpdateCheckTimer();
    if (!app.isPackaged || !autoUpdateEnabled) return;
    updateCheckTimer = setInterval(() => {
        if (!updateDownloaded) {
            autoUpdater.checkForUpdates().catch(err => {
                console.error('[Updater] 定时检查更新失败:', err.message);
            });
        }
    }, UPDATE_CHECK_INTERVAL_MS);
    // 定时器不应该拖住进程退出
    if (typeof updateCheckTimer.unref === 'function') updateCheckTimer.unref();
}

function stopUpdateCheckTimer() {
    if (updateCheckTimer) {
        clearInterval(updateCheckTimer);
        updateCheckTimer = null;
    }
}

handleMainIpc('check-for-update', async () => {
    if (!app.isPackaged || !autoUpdater) return { status: 'not-packaged' };
    try {
        const result = await autoUpdater.checkForUpdates();
        return { status: 'checking', version: result.updateInfo.version };
    } catch (e) {
        return { status: 'error', error: e.message };
    }
});

handleMainIpc('download-update', async () => {
    if (!app.isPackaged || !autoUpdater) return { status: 'not-packaged' };
    try {
        await autoUpdater.downloadUpdate();
        return { status: 'downloading' };
    } catch (e) {
        return { status: 'error', error: e.message };
    }
});

async function performQuitAndInstall() {
    if (isInstallingUpdate) return;
    isInstallingUpdate = true;
    if (process.platform === 'linux' && process.env.APPIMAGE) {
        try {
            const pendingDir = path.join(app.getPath('userData'), '..', '.cache', '7fa4-chat-updater', 'pending');
            const pendingFiles = fsCb.readdirSync(pendingDir).filter(f => f.endsWith('.AppImage'));
            if (pendingFiles.length > 0) {
                const newAppImage = path.join(pendingDir, pendingFiles[0]);
                const currentAppImage = process.env.APPIMAGE;
                const newPath = path.join(path.dirname(currentAppImage), pendingFiles[0]);
                try { fsCb.unlinkSync(newPath); } catch {}
                fsCb.copyFileSync(newAppImage, newPath);
                fsCb.chmodSync(newPath, 0o755);
                console.log('[Updater] 新 AppImage 已复制到:', newPath);
            } else {
                console.warn('[Updater] pending 目录中没有找到 AppImage 文件');
            }
        } catch (e) {
            console.error('[Updater] 复制新 AppImage 失败:', e.message);
        }
    }
    app.isQuitting = true;
    await ensureFlushedBeforeQuit();
    closeAuxiliaryWindows();
    if (userStore) {
        try { userStore.checkpoint(); } catch {}
        try { userStore.close(); } catch {}
    }
    try {
        autoUpdater.quitAndInstall();
    } catch (e) {
        console.error('[Updater] quitAndInstall 失败:', e.message);
        app.quit();
    }
}

handleMainIpc('install-update', () => {
    if (!updateDownloaded) return;
    return performQuitAndInstall();
});

// ========== 获取远程 CHANGELOG（GitLab latest/CHANGELOG，Markdown，渲染层自行渲染） ==========
handleMainIpc('fetch-changelog', async () => {
    try {
        // 同样要绕开缓存：GitLab 包文件的 ETag 不随内容变化
        const res = await net.fetch(`${gitlabLatestPackage()}/CHANGELOG?t=${Date.now()}`, {
            cache: 'no-store',
            headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
            signal: AbortSignal.timeout(15000)
        });
        if (!res.ok) return { success: false, error: `HTTP ${res.status}` };
        const markdown = await res.text();
        if (!markdown || markdown.trim().length === 0) {
            return { success: false, error: '更新日志为空' };
        }
        return { success: true, markdown };
    } catch (e) {
        return { success: false, error: e.message || '获取更新日志失败' };
    }
});

// ========== 赞助列表（站点后台接口 :8888/7fa4-chat/api/sponsors） ==========
function siteSponsorsUrl() {
    const base = currentServerId === OFFICIAL_SERVER_ID
        ? currentApiUrl
        : DEFAULT_OJ_URL;
    return `${base.replace(/\/+$/, '')}:8888/7fa4-chat/api/sponsors`;
}
handleMainIpc('fetch-sponsors', async () => {
    try {
        const res = await net.fetch(`${siteSponsorsUrl()}?t=${Date.now()}`, {
            cache: 'no-store',
            headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
            signal: AbortSignal.timeout(10000)
        });
        if (!res.ok) return { success: false, list: [], error: `HTTP ${res.status}` };
        const data = await res.json().catch(() => null);
        const list = Array.isArray(data) ? data : (data && Array.isArray(data.list) ? data.list : null);
        if (list) return { success: true, list };
        return { success: false, list: [], error: '赞助名单格式异常' };
    } catch (e) {
        return { success: false, list: [], error: e.message || '网络错误' };
    }
});

// 任务栏图标未读数
handleMainIpc('set-badge-count', (event, count) => {
    try { app.setBadgeCount(count || 0); return { success: true }; }
    catch (e) { return { success: false, error: e.message }; }
});

// 导出数据到文件（备份）
handleMainIpc('export-data', async (event, data) => {
    try {
        const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
            title: '导出聊天数据',
            defaultPath: `7fa4-chat-backup-${Date.now()}.json`,
            filters: [{ name: 'JSON', extensions: ['json'] }]
        });
        if (canceled || !filePath) return { success: false, canceled: true };
        await fs.writeFile(filePath, data, 'utf8');
        return { success: true, path: filePath };
    } catch (e) { return { success: false, error: e.message }; }
}, 'files.write');

// 从文件导入数据（恢复）
handleMainIpc('import-data', async () => {
    try {
        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            title: '导入聊天数据',
            properties: ['openFile'],
            filters: [{ name: 'JSON', extensions: ['json'] }]
        });
        if (canceled || !filePaths.length) return { success: false, canceled: true };
        const content = await fs.readFile(filePaths[0], 'utf8');
        return { success: true, data: content };
    } catch (e) { return { success: false, error: e.message }; }
});

// 获取本地缓存大小与分类占用（userData 目录）
handleMainIpc('get-cache-size', async () => {
    try {
        const userDataDir = app.getPath('userData');
        async function calcPathSize(targetPath) {
            try {
                const st = await fs.stat(targetPath);
                if (!st.isDirectory()) return st.size;
                let sum = 0;
                const entries = await fs.readdir(targetPath, { withFileTypes: true });
                for (const entry of entries) {
                    sum += await calcPathSize(path.join(targetPath, entry.name));
                }
                return sum;
            } catch {
                return 0;
            }
        }

        const sid = currentServerId || OFFICIAL_SERVER_ID;
        const dbFile = resolveDbFilename(sid);
        const isOfficial = sid === OFFICIAL_SERVER_ID;
        const chatFiles = isOfficial
            ? ['data', dbFile, `${dbFile}-wal`, `${dbFile}-shm`]
            : [dbFile, `${dbFile}-wal`, `${dbFile}-shm`];
        const chatFileSet = new Set(chatFiles);
        const toolPkgFiles = isOfficial
            ? ['tools']
            : [path.join('tools', sid)];
        const toolDataFiles = isOfficial
            ? ['tools-data', 'tools-catalog-cache.json']
            : [path.join('tools-data', sid), `tools-catalog-cache-${sid}.json`];
        const filesCacheFiles = [path.join('files-cache', sid)];
        const updateLogFiles = ['pending-updates', 'logs'];
        const webCacheFiles = [
            'Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
            'Local Storage', 'IndexedDB', 'Session Storage', 'Shared Dictionary',
        ];
        const webCacheSet = new Set(webCacheFiles);
        const updateLogSet = new Set(updateLogFiles);

        // 聊天记录与数据库（仅当前后端）
        let chatSize = 0;
        for (const f of chatFiles) chatSize += await calcPathSize(path.join(userDataDir, f));

        // 附件与图片缓存（仅当前后端）
        let filesCacheSize = 0;
        for (const f of filesCacheFiles) filesCacheSize += await calcPathSize(path.join(userDataDir, f));

        // 已安装工具包（官方为 tools 根目录直属项；自定义后端为 tools/<sid>）
        let toolsPkgSize = 0;
        let otherBackendsSize = 0;
        if (isOfficial) {
            try {
                const entries = await fs.readdir(path.join(userDataDir, 'tools'), { withFileTypes: true });
                for (const entry of entries) {
                    const sz = await calcPathSize(path.join(userDataDir, 'tools', entry.name));
                    // 含点的子目录通常是自定义后端域名（如 chat.forfof.cloud）
                    if (entry.isDirectory() && entry.name.includes('.')) otherBackendsSize += sz;
                    else toolsPkgSize += sz;
                }
            } catch {}
        } else {
            toolsPkgSize = await calcPathSize(path.join(userDataDir, 'tools', sid));
            try {
                const entries = await fs.readdir(path.join(userDataDir, 'tools'), { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.name === sid) continue;
                    otherBackendsSize += await calcPathSize(path.join(userDataDir, 'tools', entry.name));
                }
            } catch {}
        }

        // 工具草稿缓存与插件数据（仅当前后端的 tools-data，不含会自动重建的商店目录缓存 tools-catalog-cache*.json）
        let toolsDataSize = 0;
        if (isOfficial) {
            try {
                const entries = await fs.readdir(path.join(userDataDir, 'tools-data'), { withFileTypes: true });
                for (const entry of entries) {
                    const sz = await calcPathSize(path.join(userDataDir, 'tools-data', entry.name));
                    if (entry.isDirectory()) otherBackendsSize += sz;
                    else toolsDataSize += sz;
                }
            } catch {}
        } else {
            toolsDataSize += await calcPathSize(path.join(userDataDir, 'tools-data', sid));
            try {
                const entries = await fs.readdir(path.join(userDataDir, 'tools-data'), { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.name === sid) continue;
                    otherBackendsSize += await calcPathSize(path.join(userDataDir, 'tools-data', entry.name));
                }
            } catch {}
        }

        // 其他后端的附件缓存
        try {
            const entries = await fs.readdir(path.join(userDataDir, 'files-cache'), { withFileTypes: true });
            for (const entry of entries) {
                if (entry.name === sid) continue;
                otherBackendsSize += await calcPathSize(path.join(userDataDir, 'files-cache', entry.name));
            }
        } catch {}

        let updatesSize = 0;
        for (const f of updateLogFiles) updatesSize += await calcPathSize(path.join(userDataDir, f));

        let webCacheSize = 0;
        for (const f of webCacheFiles) webCacheSize += await calcPathSize(path.join(userDataDir, f));
        const currentCatalogName = isOfficial ? 'tools-catalog-cache.json' : `tools-catalog-cache-${sid}.json`;
        webCacheSize += await calcPathSize(path.join(userDataDir, currentCatalogName));

        // 其余顶层项：其他后端 DB / catalog 归入 otherBackendsSize，真正配置/状态文件归入 otherSize
        let otherSize = 0;
        const handledTop = new Set(['tools', 'tools-data', 'files-cache', currentCatalogName, ...chatFileSet, ...updateLogSet, ...webCacheSet]);
        try {
            const topEntries = await fs.readdir(userDataDir, { withFileTypes: true });
            for (const entry of topEntries) {
                if (handledTop.has(entry.name)) continue;
                const sz = await calcPathSize(path.join(userDataDir, entry.name));
                if (
                    entry.name === 'data' ||
                    /^data(-.*)?\.db(-wal|-shm)?$/i.test(entry.name) ||
                    /^tools-catalog-cache.*\.json$/i.test(entry.name)
                ) {
                    otherBackendsSize += sz;
                } else {
                    otherSize += sz;
                }
            }
        } catch {}

        const totalSize = chatSize + toolsPkgSize + toolsDataSize + filesCacheSize + updatesSize + webCacheSize + otherBackendsSize + otherSize;
        const categories = [
            { key: 'chat', label: '聊天记录与数据库', size: chatSize, color: '#4f7cf7', clearable: true },
            { key: 'files-cache', label: '附件与图片缓存', size: filesCacheSize, color: '#06b6d4', clearable: true },
            { key: 'tools-pkg', label: '已安装工具包', size: toolsPkgSize, color: '#22c55e', clearable: false },
            { key: 'tools-data', label: '工具草稿缓存与插件数据', size: toolsDataSize, color: '#14b8a6', clearable: true },
            { key: 'webcache', label: '界面与网页缓存', size: webCacheSize, color: '#8b5cf6', clearable: true },
            { key: 'updates', label: '更新包与日志', size: updatesSize, color: '#f59e0b', clearable: true },
            { key: 'other-backends', label: '其他后端数据', size: otherBackendsSize, color: '#64748b', clearable: false },
            { key: 'other', label: '配置与状态文件', size: otherSize, color: '#94a3b8', clearable: false },
        ];
        return { success: true, serverId: sid, size: chatSize, totalSize, categories };
    } catch (e) { return { success: false, error: e.message }; }
});

const pendingToolDraftClear = new Set();
// 定向清理指定分类缓存
handleMainIpc('clear-cache-categories', async (event, payload) => {
    try {
        const p = payload && typeof payload === 'object' ? payload : {};
        const cats = Array.isArray(p.categories) ? p.categories.map((c) => String(c)) : [];
        if (cats.length === 0) return { success: false, error: '未选择任何清理项' };
        const userDataDir = app.getPath('userData');
        const cleared = [];

        async function removeUnlockedContents(dirPath) {
            try {
                const entries = await fs.readdir(dirPath, { withFileTypes: true });
                for (const entry of entries) {
                    const full = path.join(dirPath, entry.name);
                    if (entry.isDirectory()) {
                        await removeUnlockedContents(full);
                        await fs.rmdir(full).catch(() => {});
                    } else {
                        await fs.unlink(full).catch(() => {});
                    }
                }
            } catch {}
        }

        if (cats.includes('chat')) {
            const numUid = p.uid != null && p.uid !== '' ? Number(p.uid) : NaN;
            if (!Number.isFinite(numUid) || numUid <= 0) {
                return { success: false, error: '清理聊天记录需要先登录账号' };
            }
            const dataDir = path.join(userDataDir, 'data');
            await fs.rm(path.join(dataDir, `${numUid}.7c`), { force: true });
            if (userStore) {
                userStore.cleanAllMessages(numUid);
                try {
                    if (userStore.db) {
                        userStore.db.prepare('DELETE FROM kv WHERE key=?').run(`engine-baselines:${numUid}`);
                        userStore.db.prepare('DELETE FROM kv WHERE key=?').run(`engine:baselines:${numUid}`);
                        userStore.db.pragma('wal_checkpoint(TRUNCATE)');
                        userStore.db.exec('VACUUM');
                    } else if (typeof userStore.setKV === 'function') {
                        userStore.setKV(`engine-baselines:${numUid}`, '');
                    }
                } catch {}
            }
            if (engineInstance && engineInstance._internals && engineInstance._internals.state) {
                const st = engineInstance._internals.state;
                if (st.lastSendTimes) st.lastSendTimes.clear();
                if (st.sameSecond) st.sameSecond.clear();
                if (st.backfill) st.backfill.clear();
            }
            cleared.push('chat');
        }

        if (cats.includes('files-cache')) {
            const sid = currentServerId || OFFICIAL_SERVER_ID;
            const fcDir = path.join(userDataDir, 'files-cache', sid);
            await removeUnlockedContents(fcDir);
            await fs.rm(fcDir, { recursive: true, force: true }).catch(() => {});
            cleared.push('files-cache');
        }

        if (cats.includes('tools-data') || cats.includes('tools')) {
            // 1) 关闭正在运行的独立工具窗口，防止内存里的草稿在关闭时又写回磁盘
            try {
                if (toolWindowManager && typeof toolWindowManager.closeAll === 'function') {
                    toolWindowManager.closeAll();
                }
            } catch {}
            const sid = currentServerId || OFFICIAL_SERVER_ID;
            const clearedToolIds = new Set(['calculator', 'image', 'markdown', 'graph_editor', 'math', 'timer']);
            if (sid === OFFICIAL_SERVER_ID) {
                // 官方工具数据在 tools-data 根目录，只删文件不删其他后端的子目录
                const tdRoot = path.join(userDataDir, 'tools-data');
                try {
                    const entries = await fs.readdir(tdRoot, { withFileTypes: true });
                    for (const entry of entries) {
                        if (!entry.isDirectory()) {
                            if (entry.name.endsWith('.json')) clearedToolIds.add(entry.name.slice(0, -5));
                            await fs.rm(path.join(tdRoot, entry.name), { force: true }).catch((e) => console.error('[cache] 删除失败:', entry.name, e.message));
                        }
                    }
                } catch {}
                try {
                    const toolDirs = await fs.readdir(path.join(userDataDir, 'tools'), { withFileTypes: true });
                    for (const entry of toolDirs) {
                        if (entry.isDirectory() && !entry.name.includes('.')) clearedToolIds.add(entry.name);
                    }
                } catch {}
            } else {
                const tdDir = path.join(userDataDir, 'tools-data', sid);
                try {
                    const entries = await fs.readdir(tdDir, { withFileTypes: true });
                    for (const entry of entries) {
                        if (!entry.isDirectory() && entry.name.endsWith('.json')) {
                            clearedToolIds.add(entry.name.slice(0, -5));
                        }
                    }
                } catch {}
                try {
                    const toolDirs = await fs.readdir(path.join(userDataDir, 'tools', sid), { withFileTypes: true });
                    for (const entry of toolDirs) {
                        if (entry.isDirectory()) clearedToolIds.add(entry.name);
                    }
                } catch {}
                await removeUnlockedContents(tdDir);
                await fs.rm(tdDir, { recursive: true, force: true }).catch((e) => console.error('[cache] 删除失败:', tdDir, e.message));
            }
            // 2) 标记待清理工具 ID：下次打开 tool://<id> 时注入同源脚本同步清除 localStorage 中的 7fa4_tool_draft:*
            //    （Chromium BrowsingDataRemover 对自定义 tool:// 协议可能静默忽略 clearStorageData）
            for (const id of clearedToolIds) {
                if (id && /^[a-z0-9][a-z0-9_-]*$/i.test(id)) pendingToolDraftClear.add(id);
            }
            if (session.defaultSession && typeof session.defaultSession.clearStorageData === 'function') {
                for (const id of clearedToolIds) {
                    if (!id || !/^[a-z0-9][a-z0-9_-]*$/i.test(id)) continue;
                    await session.defaultSession.clearStorageData({
                        origin: `tool://${id}`,
                        storages: ['localstorage', 'indexdb', 'cachestorage'],
                    }).catch(() => {});
                }
            }
            cleared.push('tools-data');
        }

        if (cats.includes('webcache')) {
            if (session.defaultSession) {
                await session.defaultSession.clearCache().catch(() => {});
                if (typeof session.defaultSession.clearCodeCaches === 'function') {
                    await session.defaultSession.clearCodeCaches({}).catch(() => {});
                }
                if (typeof session.defaultSession.clearStorageData === 'function') {
                    await session.defaultSession.clearStorageData({
                        storages: ['cachestorage', 'shadercache', 'serviceworkers', 'websql'],
                    }).catch(() => {});
                }
            }
            for (const dirName of ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache']) {
                await removeUnlockedContents(path.join(userDataDir, dirName));
            }
            cleared.push('webcache');
        }

        if (cats.includes('updates')) {
            await removeUnlockedContents(path.join(userDataDir, 'pending-updates'));
            await fs.rm(path.join(userDataDir, 'pending-updates'), { recursive: true, force: true }).catch(() => {});
            await removeUnlockedContents(path.join(userDataDir, 'logs'));
            await fs.rm(path.join(userDataDir, 'logs'), { recursive: true, force: true }).catch(() => {});
            cleared.push('updates');
        }

        return { success: true, cleared };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 清理本地缓存（按登录用户隔离清理旧 .7c 与 SQLite 消息表，禁止未登录时误删全库）
handleMainIpc('clear-cache', async (event, uid) => {
    try {
        const numUid = uid != null && uid !== '' ? Number(uid) : NaN;
        if (!Number.isFinite(numUid) || numUid <= 0) {
            return { success: false, error: '未登录，无法清理缓存' };
        }
        const dataDir = path.join(app.getPath('userData'), 'data');
        await fs.rm(path.join(dataDir, `${numUid}.7c`), { force: true });
        if (userStore) {
            userStore.cleanAllMessages(numUid);
            try {
                if (userStore.db) {
                    userStore.db.prepare('DELETE FROM kv WHERE key=?').run(`engine-baselines:${numUid}`);
                    userStore.db.prepare('DELETE FROM kv WHERE key=?').run(`engine:baselines:${numUid}`);
                    userStore.db.pragma('wal_checkpoint(TRUNCATE)');
                    userStore.db.exec('VACUUM');
                } else if (typeof userStore.setKV === 'function') {
                    userStore.setKV(`engine-baselines:${numUid}`, '');
                }
            } catch {}
        }
        if (engineInstance && engineInstance._internals && engineInstance._internals.state) {
            const st = engineInstance._internals.state;
            if (st.lastSendTimes) st.lastSendTimes.clear();
            if (st.sameSecond) st.sameSecond.clear();
            if (st.backfill) st.backfill.clear();
        }
        return { success: true };
    } catch (e) { return { success: false, error: e.message }; }
});

// ========== 用户姓名数据库（users.7c，AES-256-GCM 加密） ==========
// 由 scripts/encrypt-users.mjs 生成；密钥与此处保持一致。
// 主进程直接读取解密，不依赖 HTTP 静态服务（dev / 打包行为一致，避免 404）。
const USERS_DB_PASSPHRASE = '7fa4-chat::users-db::v1';

function getUsersDbPath() {
    if (app.isPackaged) return path.join(__dirname, '../renderer/users.7c');
    return path.join(app.getAppPath(), 'public/users.7c');
}

// users.7c 是静态资源（262KB，随客户端分发）：解密一次缓存住，避免每次调用都读文件 + 解密 + 解析。
// 旧实现在 App.vue 首屏期间同步做一遍，属于启动期的串行重活。
let usersDbPromise = null;
handleMainIpc('load-users-db', async () => {
    // users.7c 是官方 OJ 的 UID→姓名映射表；非官方后端必须返回空表，避免 UID 撞号张冠李戴
    if (currentServerId !== OFFICIAL_SERVER_ID) {
        return { success: true, data: {} };
    }
    if (usersDbPromise) return usersDbPromise;
    usersDbPromise = (async () => {
        try {
            const payload = JSON.parse(await fs.readFile(getUsersDbPath(), 'utf8'));
            const key = crypto.createHash('sha256').update(USERS_DB_PASSPHRASE).digest();
            const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
            decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
            const dec = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]);
            return { success: true, data: JSON.parse(dec.toString('utf8')) };
        } catch (e) {
            // 失败不缓存（下次还给它一次机会）
            usersDbPromise = null;
            return { success: false, error: e.message || '加载用户数据库失败' };
        }
    })();
    return usersDbPromise;
});

// ========== 退出登录 ==========
// 退出登录：清除会话 cookie（含 HttpOnly），渲染进程 document.cookie 无法删除 HttpOnly cookie
handleMainIpc('clear-session-cookies', async () => {
    try {
        const ses = session.defaultSession;
        if (ses) {
            await ses.cookies.flushStore();
            await ses.clearStorageData({ storages: ['cookies'] });
        }
        return { success: true };
    } catch (e) { return { success: false, error: e.message || '清除失败' }; }
});


