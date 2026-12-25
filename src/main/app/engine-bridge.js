'use strict';

const path = require('path');

// ========== 主进程 JS 引擎桥（渲染端 ↔ 引擎的 IPC 传输） ==========
const ENGINE_EVENT_NAMES = [
  'oj-status',
  'oj-info',
  'oj-chats',
  'oj-initial-done',
  'oj-token',
  'oj-notices',
  'oj-notice-updated',
  'oj-relogin',
  'oj-error',
];

function createEngineBridge({
  app,
  BrowserWindow,
  ipcMain,
  session,
  mainDir,
  isAllowedSender,
  getUserStore,
  getCachedSetting,
  getCurrentApiUrl,
  resolveProxyTargetBase,
  DEFAULT_OJ_URL,
}) {
  let engineInstance = null;
  let engineInitPromise = null;
  let engineLoadError = null;

  const engineLogger = {
    info: (...args) => console.log('[engine]', ...args),
    warn: (...args) => console.warn('[engine]', ...args),
    error: (...args) => console.error('[engine]', ...args),
    debug: () => {},
  };

  function loadEngineModule() {
    const candidates = [
      path.join(mainDir, 'engine'),
      path.join(app.getAppPath(), 'src/main/engine'),
      path.join(mainDir, '../../src/main/engine'),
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
    const engine = mod.createEngine({
      app,
      session: session.defaultSession,
      userDataDir: app.getPath('userData'),
      logger: engineLogger,
      store: getUserStore(),
      getSettings: () => getCachedSetting() || {},
    });
    if (!engine || typeof engine.rpc !== 'function') {
      throw new Error('createEngine() 返回值缺少 rpc()，无法接入 IPC');
    }
    if (typeof engine.on === 'function') {
      engine.on('event', (evt) => broadcastEngineEvent(evt && evt.name, evt && evt.data));
    }
    return engine;
  }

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
    try { if (typeof engine.flush === 'function') engine.flush(); } catch (e) { console.error('[engine] flush() 失败:', e && e.message); }
    try { if (typeof engine.stop === 'function') engine.stop(); } catch (e) { console.error('[engine] stop() 失败:', e && e.message); }
    try { if (typeof engine.dispose === 'function') engine.dispose(); } catch (e) { console.error('[engine] dispose() 失败:', e && e.message); }
  }

  async function hasActiveLoginCookie() {
    try {
      const base = resolveProxyTargetBase(getCurrentApiUrl() || DEFAULT_OJ_URL);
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
    if (!method) return { ok: false, error: { code: 'invalid_args', message: '缺少 RPC method' } };
    const args = payload.args && typeof payload.args === 'object' ? payload.args : {};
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
          message: (e && e.message) || String(e || '引擎请求失败'),
        },
      };
    }
  });

  return {
    getInstance: () => engineInstance,
    clearLoadError: () => { engineLoadError = null; },
    ensureEngineReady,
    disposeEngine,
  };
}

module.exports = {
  ENGINE_EVENT_NAMES,
  createEngineBridge,
};
