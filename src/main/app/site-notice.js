'use strict';

// ========== 屏幕右下角强制站点通知窗（file://renderer/site-notice.html） + 原生系统通知 ==========
const SITE_NOTICE_WIDTH = 380;
const SITE_NOTICE_MIN_H = 100;
const SITE_NOTICE_MAX_H = 440;
const SITE_NOTICE_MARGIN = 12;

function createSiteNotice({
  app,
  BrowserWindow,
  Notification,
  ipcMain,
  shell,
  handleAllowedIpc,
  isAllowedSender,
  getMainWindow,
  getCachedSetting,
  rendererEnvUrl,
  siteNoticePreloadPath,
  siteNoticeHtmlPath,
  siteNoticeBottomRightPos,
  pinAlwaysOnTop,
  SAFE_URL_PROTOCOLS,
}) {
  const activeNotifications = new Set();
  let siteNoticeHeight = 140;
  let siteNoticeWin = null;
  let siteNoticeState = null;

  function showAndFocusMainWindow(chatType, targetId) {
    const mainWindow = getMainWindow();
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
    const cachedSetting = getCachedSetting();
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
        pinAlwaysOnTop(siteNoticeWin);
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
        preload: siteNoticePreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    pinAlwaysOnTop(siteNoticeWin);
    try { siteNoticeWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
    siteNoticeWin.on('closed', () => {
      siteNoticeWin = null;
    });
    if (!app.isPackaged && rendererEnvUrl) {
      const base = rendererEnvUrl.replace(/\/+$/, '');
      siteNoticeWin.loadURL(`${base}/site-notice.html`).catch(() => {});
    } else {
      siteNoticeWin.loadFile(siteNoticeHtmlPath);
    }
    siteNoticeWin.webContents.on('did-finish-load', () => {
      if (!siteNoticeWin || siteNoticeWin.isDestroyed()) return;
      if (!siteNoticeState) { closeSiteNoticeWindow(); return; }
      siteNoticeWin.webContents.send('site-notice-state', siteNoticeState);
      pinAlwaysOnTop(siteNoticeWin);
      siteNoticeWin.showInactive();
      siteNoticeWin.moveTop();
    });
  }

  function sync(payload) {
    if (!payload || !payload.notice) {
      closeSiteNoticeWindow();
      return;
    }
    openOrUpdateSiteNoticeWindow(payload);
  }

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
      const mainWindow = getMainWindow();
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

  return {
    getWindow: () => siteNoticeWin,
    showAndFocusMainWindow,
    sync,
    openOrUpdateSiteNoticeWindow,
    closeSiteNoticeWindow,
  };
}

module.exports = {
  SITE_NOTICE_WIDTH,
  SITE_NOTICE_MIN_H,
  SITE_NOTICE_MAX_H,
  SITE_NOTICE_MARGIN,
  createSiteNotice,
};
