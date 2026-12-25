'use strict';

const fs = require('fs');
const path = require('path');
const { BrowserWindow, dialog, screen } = require('electron');

let toolProtocol;
try {
  toolProtocol = require('../shared/tool-protocol');
} catch {
  toolProtocol = require('./shared/tool-protocol');
}

const {
  PROTOCOL_VERSION,
  TOOL_ID_RE,
  ERROR_CODES,
  isProtocolCompatible: isProtocolVersionCompatible,
  canonicalPermission,
  permissionSatisfied,
  makeToolError,
} = toolProtocol;

const HOST_PROTOCOL_VERSION = PROTOCOL_VERSION;
const DEFAULT_WIDTH = 1024;
const DEFAULT_HEIGHT = 740;
const MIN_WIDTH = 340;
const MIN_HEIGHT = 420;

function resolveToolPreloadPath(preloadPath) {
  if (!preloadPath || typeof preloadPath !== 'string') return preloadPath;
  const candidate = path.join(path.dirname(preloadPath), 'tool-host.js');
  try {
    if (path.basename(preloadPath) !== 'tool-host.js' && fs.existsSync(candidate)) {
      return candidate;
    }
  } catch { /* ignore */ }
  return preloadPath;
}

function isValidToolUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'tool:';
  } catch {
    return false;
  }
}

function isProtocolCompatible(minProtocolVersion) {
  return isProtocolVersionCompatible(minProtocolVersion, HOST_PROTOCOL_VERSION);
}

class ToolWindowManager {
  /**
   * @param {object} opts
   * @param {string} opts.preloadPath
   * @param {string} opts.htmlPath
   * @param {string} [opts.devServerUrl]
   * @param {() => string} [opts.getIconPath]
   * @param {() => { theme?: string, customVars?: Record<string, string>|null }} [opts.getThemeSetting]
   * @param {(id: string) => object|null} [opts.getToolManifest]
   * @param {(ids: string[]) => void} [opts.onBackgroundChanged]
   */
  constructor({
    preloadPath,
    htmlPath,
    devServerUrl = '',
    getIconPath,
    getThemeSetting,
    getToolManifest,
    onBackgroundChanged
  } = {}) {
    this.preloadPath = resolveToolPreloadPath(preloadPath);
    this.htmlPath = htmlPath;
    this.devServerUrl = devServerUrl;
    this.getIconPathFn = typeof getIconPath === 'function' ? getIconPath : null;
    this.getThemeSettingFn = typeof getThemeSetting === 'function' ? getThemeSetting : null;
    this.getToolManifestFn = typeof getToolManifest === 'function' ? getToolManifest : null;
    this.onBackgroundChangedFn = typeof onBackgroundChanged === 'function' ? onBackgroundChanged : null;
    this.entries = new Map(); // toolId -> { win, meta, background, backgroundHidden, dirty, forceClose }
    this.metaByWebContentsId = new Map(); // webContents.id -> meta
    this.pendingEventsByToolId = new Map(); // toolId -> { name, data }
    this.pendingActionsByToolId = new Map(); // toolId -> { id, action, params }
  }

  getEntry(toolId) {
    const id = String(toolId || '');
    const entry = this.entries.get(id);
    if (!entry || !entry.win || entry.win.isDestroyed()) {
      if (entry) this.entries.delete(id);
      return null;
    }
    return entry;
  }

  getWindow(toolId) {
    const entry = this.getEntry(toolId);
    return entry ? entry.win : null;
  }

  isToolWebContents(webContents) {
    if (!webContents) return false;
    for (const [id, entry] of this.entries.entries()) {
      if (!entry || !entry.win || entry.win.isDestroyed()) {
        this.entries.delete(id);
        continue;
      }
      if (entry.win.webContents === webContents) return true;
    }
    return false;
  }

  getToolIdForSender(webContents) {
    if (!webContents) return '';
    const meta = this.metaByWebContentsId.get(webContents.id);
    return meta ? String(meta.id || '') : '';
  }

  getThemeSetting() {
    try {
      const t = this.getThemeSettingFn ? this.getThemeSettingFn() : null;
      return {
        theme: (t && typeof t.theme === 'string' && t.theme) || 'default',
        customVars: t && t.customVars && typeof t.customVars === 'object' ? t.customVars : null
      };
    } catch {
      return { theme: 'default', customVars: null };
    }
  }

  getInitMetaForSender(webContents) {
    if (!webContents) return null;
    const meta = this.metaByWebContentsId.get(webContents.id);
    if (!meta) return null;
    const pendingEvent = this.pendingEventsByToolId.get(meta.id) || null;
    if (pendingEvent) this.pendingEventsByToolId.delete(meta.id);
    const pendingAction = this.pendingActionsByToolId.get(meta.id) || null;
    if (pendingAction) this.pendingActionsByToolId.delete(meta.id);
    return {
      ...meta,
      pendingEvent,
      pendingAction,
      themeSetting: this.getThemeSetting()
    };
  }

  listBackgroundIds() {
    const ids = [];
    for (const [id, entry] of this.entries.entries()) {
      if (!entry || !entry.win || entry.win.isDestroyed()) {
        this.entries.delete(id);
        continue;
      }
      if (entry.background && entry.backgroundHidden) ids.push(id);
    }
    ids.sort();
    return ids;
  }

  _notifyBackgroundChanged() {
    if (this.onBackgroundChangedFn) {
      try {
        this.onBackgroundChangedFn(this.listBackgroundIds());
      } catch { /* ignore */ }
    }
  }

  // 工具窗口未保存状态：dirty=true 时关闭窗口先发 tool-close-requested
  markDirty(toolId, dirty) {
    const id = String(toolId || '');
    const entry = this.getEntry(id);
    if (!entry) return { success: false, error: '工具窗口未打开' };
    entry.dirty = !!dirty;
    return { success: true, dirty: entry.dirty };
  }

  setDirty(toolId, dirty) {
    return this.markDirty(toolId, dirty);
  }

  setTitle(toolId, title) {
    const win = this.getWindow(toolId);
    if (!win) return { success: false, error: '工具窗口未打开' };
    try {
      win.setTitle(String(title || '工具'));
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message || '设置标题失败' };
    }
  }

  show(toolId) {
    const id = String(toolId || '');
    const entry = this.getEntry(id);
    if (!entry) return { success: false, error: '工具窗口未打开' };
    try {
      if (entry.win.isMinimized()) entry.win.restore();
      entry.win.show();
      entry.win.focus();
      if (entry.backgroundHidden) {
        entry.backgroundHidden = false;
        this._notifyBackgroundChanged();
      }
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message || '显示窗口失败' };
    }
  }

  hide(toolId) {
    const id = String(toolId || '');
    const entry = this.getEntry(id);
    if (!entry) return { success: false, error: '工具窗口未打开' };
    try {
      entry.win.hide();
      if (entry.background) {
        entry.backgroundHidden = true;
        this._notifyBackgroundChanged();
      }
      return { success: true, hidden: true };
    } catch (e) {
      return { success: false, error: e.message || '隐藏窗口失败' };
    }
  }

  getDisplayInfo() {
    try {
      const mapDisplay = (d) => ({
        id: d.id,
        bounds: d.bounds,
        workArea: d.workArea,
        scaleFactor: d.scaleFactor || 1,
        rotation: d.rotation || 0,
        internal: !!d.internal
      });
      const primary = mapDisplay(screen.getPrimaryDisplay());
      const displays = screen.getAllDisplays().map(mapDisplay);
      return { success: true, primary, displays };
    } catch (e) {
      return { success: false, error: e.message || '获取屏幕信息失败' };
    }
  }

  setWindowOptions(toolId, opts = {}, allowOverlay = false) {
    const id = String(toolId || '');
    const entry = this.getEntry(id);
    if (!entry) return { success: false, error: '工具窗口未打开' };
    const win = entry.win;
    const o = opts && typeof opts === 'object' ? opts : {};
    try {
      if (typeof o.title === 'string') win.setTitle(o.title);
      if (typeof o.resizable === 'boolean') win.setResizable(o.resizable);

      const hasOverlayKeys =
        o.alwaysOnTop !== undefined ||
        o.skipTaskbar !== undefined ||
        o.ignoreMouseEvents !== undefined ||
        o.visibleOnAllWorkspaces !== undefined ||
        o.opacity !== undefined ||
        o.bounds !== undefined;
      if (hasOverlayKeys && !allowOverlay) {
        return makeToolError(ERROR_CODES.permission_denied, '缺少权限：window.overlay');
      }

      if (o.alwaysOnTop !== undefined) {
        if (typeof o.alwaysOnTop === 'object' && o.alwaysOnTop !== null) {
          win.setAlwaysOnTop(!!o.alwaysOnTop.enabled, o.alwaysOnTop.level || 'floating');
        } else {
          win.setAlwaysOnTop(!!o.alwaysOnTop, o.alwaysOnTop ? 'floating' : 'normal');
        }
      }
      if (typeof o.skipTaskbar === 'boolean') {
        win.setSkipTaskbar(o.skipTaskbar);
      }
      if (o.ignoreMouseEvents !== undefined) {
        if (typeof o.ignoreMouseEvents === 'object' && o.ignoreMouseEvents !== null) {
          win.setIgnoreMouseEvents(!!o.ignoreMouseEvents.ignore, { forward: !!o.ignoreMouseEvents.forward });
        } else {
          win.setIgnoreMouseEvents(!!o.ignoreMouseEvents, { forward: !!o.forward });
        }
      }
      if (typeof o.visibleOnAllWorkspaces === 'boolean') {
        win.setVisibleOnAllWorkspaces(o.visibleOnAllWorkspaces, { visibleOnFullScreen: true });
      }
      if (typeof o.opacity === 'number' && Number.isFinite(o.opacity)) {
        win.setOpacity(Math.min(1, Math.max(0.05, o.opacity)));
      }
      if (o.bounds && typeof o.bounds === 'object') {
        const cur = win.getBounds();
        const next = {
          x: Number.isFinite(Number(o.bounds.x)) ? Math.round(Number(o.bounds.x)) : cur.x,
          y: Number.isFinite(Number(o.bounds.y)) ? Math.round(Number(o.bounds.y)) : cur.y,
          width: Number.isFinite(Number(o.bounds.width)) ? Math.max(80, Math.round(Number(o.bounds.width))) : cur.width,
          height: Number.isFinite(Number(o.bounds.height)) ? Math.max(40, Math.round(Number(o.bounds.height))) : cur.height
        };
        win.setBounds(next);
      }
      if (o.visible === true) this.show(id);
      else if (o.visible === false) this.hide(id);

      return { success: true, bounds: win.getBounds() };
    } catch (e) {
      return { success: false, error: e.message || '更新窗口属性失败' };
    }
  }

  sendAction(toolId, payload) {
    const id = String(toolId || '');
    const action = payload && typeof payload === 'object' ? (payload.action || payload.name) : '';
    if (!id || !action) return { success: false, error: '事件参数无效' };
    const ev = { id, action: String(action), params: payload.params !== undefined ? payload.params : (payload.data !== undefined ? payload.data : null) };
    const win = this.getWindow(id);
    if (!win) return { success: false, error: '工具窗口未打开' };
    try {
      if (win.webContents.isLoading()) this.pendingActionsByToolId.set(id, ev);
      else win.webContents.send('tool-action', ev);
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message || '发送事件失败' };
    }
  }

  confirmClose(toolId, allow = true) {
    const id = String(toolId || '');
    if (!allow) return { success: true, closed: false };
    const entry = this.getEntry(id);
    if (!entry) return { success: true, closed: false };
    entry.dirty = false;
    try {
      if (entry.background) {
        entry.backgroundHidden = true;
        entry.win.hide();
        this._notifyBackgroundChanged();
        return { success: true, closed: false, hidden: true };
      }
      entry.forceClose = true;
      entry.win.close();
      return { success: true, closed: true };
    } catch (e) {
      return { success: false, error: e.message || '关闭窗口失败' };
    }
  }

  stopBackground(toolId) {
    const id = String(toolId || '');
    const entry = this.getEntry(id);
    let stopped = false;
    if (entry) {
      entry.forceClose = true;
      entry.dirty = false;
      entry.backgroundHidden = false;
      try {
        entry.win.close();
        stopped = true;
      } catch { /* ignore */ }
    }
    this._notifyBackgroundChanged();
    return { success: true, stopped };
  }

  broadcast(channel, payload) {
    for (const [id, entry] of this.entries.entries()) {
      if (!entry || !entry.win || entry.win.isDestroyed()) {
        this.entries.delete(id);
        continue;
      }
      try {
        entry.win.webContents.send(channel, payload);
      } catch { /* ignore closing window */ }
    }
  }

  open(rawPayload) {
    if (!rawPayload || typeof rawPayload !== 'object') {
      return { success: false, error: '工具参数无效' };
    }
    const id = String(rawPayload.id || '');
    const name = String(rawPayload.name || id || '工具');
    const url = String(rawPayload.url || '');
    const version = String(rawPayload.version || '');
    const pendingEvent = rawPayload.event && typeof rawPayload.event === 'object' && typeof rawPayload.event.name === 'string'
      ? { name: rawPayload.event.name, data: rawPayload.event.data }
      : null;
    const actionName = typeof rawPayload.action === 'string' && rawPayload.action.trim()
      ? rawPayload.action.trim()
      : '';
    const pendingAction = actionName
      ? { id, action: actionName, params: rawPayload.params !== undefined ? rawPayload.params : null }
      : null;

    if (!TOOL_ID_RE.test(id)) return { success: false, error: '工具 ID 无效' };
    if (!isValidToolUrl(url)) return { success: false, error: '工具地址无效' };

    const existingEntry = this.getEntry(id);
    if (existingEntry) {
      const existing = existingEntry.win;
      const wasBgHidden = existingEntry.backgroundHidden;
      existingEntry.backgroundHidden = false;
      if (wasBgHidden) this._notifyBackgroundChanged();
      if (existing.isMinimized()) existing.restore();
      if (!existing.isVisible()) existing.show();
      existing.focus();
      if (pendingAction) {
        try {
          existing.webContents.send('tool-action', pendingAction);
        } catch { /* ignore */ }
      }
      if (pendingEvent) {
        try {
          existing.webContents.send('tool-window-event', pendingEvent);
        } catch { /* ignore */ }
      }
      return { success: true, reused: true };
    }

    const manifest = this.getToolManifestFn ? this.getToolManifestFn(id) : null;
    if (manifest && !isProtocolCompatible(manifest.minProtocolVersion)) {
      return {
        success: false,
        error: `工具「${name}」要求宿主协议 ≥${manifest.minProtocolVersion || '1.0'}，当前宿主支持 ${HOST_PROTOCOL_VERSION}，请升级 7FA4 Chat`
      };
    }

    const winCfg = (manifest && manifest.window && typeof manifest.window === 'object') ? manifest.window : {};
    const permissions = Array.isArray(manifest && manifest.permissions) ? manifest.permissions : [];
    const grantedPermissions = Array.isArray(manifest && manifest.grantedPermissions)
      ? manifest.grantedPermissions
      : permissions;
    const allowOverlay = grantedPermissions.some((p) => {
      const c = canonicalPermission(p);
      return permissionSatisfied(c, 'window.overlay');
    });

    const isTransparent = !!(allowOverlay && winCfg.transparent);
    const isFrameless = !!(allowOverlay && winCfg.frame === false);
    const isAlwaysOnTop = !!(allowOverlay && winCfg.alwaysOnTop);
    const isSkipTaskbar = !!(allowOverlay && winCfg.skipTaskbar);
    const isVisibleAllWs = !!(allowOverlay && winCfg.visibleOnAllWorkspaces);
    const startHidden = !!(rawPayload.startHidden || winCfg.startHidden);

    const floorW = allowOverlay ? 120 : MIN_WIDTH;
    const floorH = allowOverlay ? 40 : MIN_HEIGHT;
    const width = Math.max(floorW, Math.round(Number(winCfg.width) || DEFAULT_WIDTH));
    const height = Math.max(floorH, Math.round(Number(winCfg.height) || DEFAULT_HEIGHT));
    const minWidth = Math.min(width, Math.max(floorW, Math.round(Number(winCfg.minWidth ?? winCfg.min_width) || floorW)));
    const minHeight = Math.min(height, Math.max(floorH, Math.round(Number(winCfg.minHeight ?? winCfg.min_height) || floorH)));
    const background = !!(winCfg.background || rawPayload.background);

    if (pendingEvent) this.pendingEventsByToolId.set(id, pendingEvent);
    if (pendingAction) this.pendingActionsByToolId.set(id, pendingAction);

    const iconPath = this.getIconPathFn ? this.getIconPathFn() : undefined;
    const winOpts = {
      width,
      height,
      minWidth,
      minHeight,
      title: name,
      icon: iconPath,
      frame: !isFrameless,
      transparent: isTransparent,
      alwaysOnTop: isAlwaysOnTop,
      skipTaskbar: isSkipTaskbar,
      resizable: winCfg.resizable !== false,
      show: !(startHidden && background),
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        sandbox: true
      }
    };
    if (isTransparent) winOpts.backgroundColor = '#00000000';
    if (Number.isFinite(Number(winCfg.x))) winOpts.x = Math.round(Number(winCfg.x));
    if (Number.isFinite(Number(winCfg.y))) winOpts.y = Math.round(Number(winCfg.y));

    const win = new BrowserWindow(winOpts);
    win.setMenuBarVisibility(false);
    if (isAlwaysOnTop) win.setAlwaysOnTop(true, 'floating');
    if (isVisibleAllWs) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    const wcId = win.webContents.id;
    const meta = {
      id,
      name,
      url,
      version,
      background,
      protocolVersion: HOST_PROTOCOL_VERSION,
      minProtocolVersion: (manifest && manifest.minProtocolVersion) || HOST_PROTOCOL_VERSION,
      permissions,
      grantedPermissions,
      previousVersion: (manifest && manifest.previousVersion) || null,
      singleInstance: true
    };
    const entry = {
      win,
      meta,
      background,
      backgroundHidden: !!(startHidden && background),
      dirty: false,
      forceClose: false
    };
    this.entries.set(id, entry);
    this.metaByWebContentsId.set(wcId, meta);
    if (entry.backgroundHidden) this._notifyBackgroundChanged();

    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (!input.control && !input.meta) return;
      const key = String(input.key || '').toLowerCase();
      if (key === '=' || key === '+') {
        event.preventDefault();
        win.webContents.setZoomLevel(win.webContents.getZoomLevel() + 1);
      } else if (key === '-') {
        event.preventDefault();
        win.webContents.setZoomLevel(win.webContents.getZoomLevel() - 1);
      } else if (key === '0') {
        event.preventDefault();
        win.webContents.setZoomLevel(0);
      } else if (key === 'w') {
        event.preventDefault();
        win.close();
      }
    });

    win.on('close', (event) => {
      if (entry.forceClose) return;
      if (entry.dirty) {
        event.preventDefault();
        try {
          win.webContents.send('tool-close-requested', { id });
        } catch { /* ignore */ }
      } else if (entry.background) {
        event.preventDefault();
        entry.backgroundHidden = true;
        win.hide();
        this._notifyBackgroundChanged();
      }
    });

    win.on('closed', () => {
      const wasBg = entry.background || entry.backgroundHidden;
      if (this.entries.get(id) === entry) this.entries.delete(id);
      this.metaByWebContentsId.delete(wcId);
      this.pendingEventsByToolId.delete(id);
      this.pendingActionsByToolId.delete(id);
      if (wasBg) this._notifyBackgroundChanged();
    });

    win.webContents.on('will-prevent-unload', (event) => {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'question',
        buttons: ['放弃并关闭', '取消'],
        defaultId: 1,
        cancelId: 1,
        title: '未保存的更改',
        message: '当前内容尚未保存，确定要关闭窗口吗？'
      });
      if (choice === 0) event.preventDefault();
    });

    win.webContents.on('did-finish-load', () => {
      if (win.isDestroyed()) return;
      const ev = this.pendingEventsByToolId.get(id) || null;
      if (ev) this.pendingEventsByToolId.delete(id);
      const act = this.pendingActionsByToolId.get(id) || null;
      if (act) this.pendingActionsByToolId.delete(id);
      try {
        win.webContents.send('tool-window-init', {
          ...meta,
          pendingEvent: ev,
          pendingAction: act,
          themeSetting: this.getThemeSetting()
        });
      } catch { /* ignore */ }
    });

    if (this.devServerUrl) {
      const base = this.devServerUrl.replace(/\/+$/, '');
      win.loadURL(`${base}/tool-window.html`).catch((err) => {
        console.error(`[ToolWindow] 加载工具窗失败 (${id}):`, err && err.message);
      });
    } else {
      win.loadFile(this.htmlPath).catch((err) => {
        console.error(`[ToolWindow] 加载工具窗失败 (${id}):`, err && err.message);
      });
    }

    return { success: true, reused: false };
  }

  close(toolId) {
    const id = String(toolId || '');
    const entry = this.getEntry(id);
    if (!entry) return;
    entry.forceClose = true;
    const wcId = entry.win.webContents.id;
    this.entries.delete(id);
    this.metaByWebContentsId.delete(wcId);
    try {
      entry.win.destroy();
    } catch { /* ignore */ }
  }

  closeAll() {
    for (const id of [...this.entries.keys()]) {
      this.close(id);
    }
  }
}

module.exports = { ToolWindowManager };
