'use strict';

// ============================================================================
// Dedicated minimal preload for standalone tool host windows (tool-window.html).
// Exposes ONLY scoped toolHost + tool-window window.api methods.
// Intentionally strips main-window IPC (store*, engine, saveSetting, loadSetting,
// tools-submit, installTool, toolGrantPermissions, update*, camera, cache, etc.).
// ============================================================================

const { contextBridge, ipcRenderer } = require('electron');

function subscribeIpc(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const handler = (_event, data) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

// Allowlisted channels for the generic multiplexed toolHost.rpc bridge
const ALLOWED_RPC_CHANNELS = new Set([
  'get-version',
  'get-platform',
  'open-external',
  'select-file',
  'select-image',
  'download-file',
  'save-file-to',
  'export-markdown-png',
  'clipboard-read-text',
  'clipboard-write-text',
  'notify',
  'tools-remove',
  'tool-window-get-init',
  'tool-window-confirm-close',
  'tool-window-set-options',
  'tool-window-show',
  'tool-window-hide',
  'tool-get-display-info',
  'tool-autostart-get',
  'tool-autostart-set',
  'tool-play-sound',
  'tool-storage-get',
  'tool-storage-set',
  'tool-storage-remove',
  'tool-storage-clear',
  'tool-storage-flush',
  'tool-get-users-snapshot',
  'tool-send-image',
  'tool-users-req',
]);

const ALLOWED_EVENT_CHANNELS = new Set([
  'tool-window-init',
  'tool-window-event',
  'tool-theme-changed',
  'tool-action',
  'tool-close-requested',
  'tool-audio-play',
]);

contextBridge.exposeInMainWorld('toolHost', {
  protocolVersion: '2.0',
  rpc: (channel, ...args) => {
    const ch = String(channel || '');
    if (!ALLOWED_RPC_CHANNELS.has(ch)) {
      return Promise.reject(Object.assign(new Error(`工具窗口禁止调用通道: ${ch}`), { code: 'permission_denied' }));
    }
    return ipcRenderer.invoke(ch, ...args);
  },
  onEvent: (channel, callback) => {
    const ch = String(channel || '');
    if (!ALLOWED_EVENT_CHANNELS.has(ch)) {
      return () => {};
    }
    return subscribeIpc(ch, callback);
  },
});

// Minimal scoped window.api kept backward-compatible with tool-window-main.js
// and tool-bridge-host.js.
contextBridge.exposeInMainWorld('api', {
  getVersion: () => ipcRenderer.invoke('get-version'),
  getPlatform: () => ipcRenderer.invoke('get-platform'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),

  // Files (main process enforces files.read / files.write & writable path whitelist)
  selectFile: () => ipcRenderer.invoke('select-file'),
  selectImage: () => ipcRenderer.invoke('select-image'),
  downloadFile: (base64Data, suggestedName, mime) => ipcRenderer.invoke('download-file', base64Data, suggestedName, mime),
  saveFileTo: (filePath, base64Data) => ipcRenderer.invoke('save-file-to', filePath, base64Data),
  exportMarkdownPng: (suggestedName, html) => ipcRenderer.invoke('export-markdown-png', suggestedName, html),

  // Clipboard (main process enforces clipboard.read / clipboard.write)
  clipboardReadText: () => ipcRenderer.invoke('clipboard-read-text'),
  clipboardWriteText: (text) => ipcRenderer.invoke('clipboard-write-text', text),

  // Notifications
  notify: (payload) => ipcRenderer.invoke('notify', payload && typeof payload === 'object' ? { ...payload } : { title: String(payload ?? '') }),

  // Self-uninstall (main process binds caller toolId)
  removeTool: (id, deleteData) => ipcRenderer.invoke('tools-remove', id, deleteData),

  // Tool window lifecycle & events
  getToolWindowInit: () => ipcRenderer.invoke('tool-window-get-init'),
  onToolWindowInit: (callback) => subscribeIpc('tool-window-init', callback),
  onToolWindowEvent: (callback) => subscribeIpc('tool-window-event', callback),
  onToolThemeChanged: (callback) => subscribeIpc('tool-theme-changed', callback),
  onToolAction: (callback) => subscribeIpc('tool-action', callback),
  onToolCloseRequested: (callback) => subscribeIpc('tool-close-requested', callback),
  setToolWindowTitle: (toolId, title) => ipcRenderer.send('tool-window-set-title', toolId, title),
  setToolWindowDirty: (toolId, dirty) => ipcRenderer.send('tool-window-set-dirty', toolId, dirty),
  confirmToolWindowClose: (toolId, allow) => ipcRenderer.invoke('tool-window-confirm-close', toolId, allow),
  setToolWindowOptions: (toolId, opts) => ipcRenderer.invoke('tool-window-set-options', toolId, opts),
  showToolWindow: (toolId) => ipcRenderer.invoke('tool-window-show', toolId),
  hideToolWindow: (toolId) => ipcRenderer.invoke('tool-window-hide', toolId),
  getToolDisplayInfo: () => ipcRenderer.invoke('tool-get-display-info'),

  // Chat / users bridge
  sendToolImage: (payload) => ipcRenderer.invoke('tool-send-image', payload),
  requestToolUsers: () => ipcRenderer.invoke('tool-users-req'),
  toolGetUsersSnapshot: () => ipcRenderer.invoke('tool-get-users-snapshot'),

  // Autostart / audio
  getToolAutostart: (toolId) => ipcRenderer.invoke('tool-autostart-get', toolId),
  setToolAutostart: (toolId, enabled, opts) => ipcRenderer.invoke('tool-autostart-set', toolId, enabled, opts),
  playToolSound: (opts) => ipcRenderer.invoke('tool-play-sound', opts),

  // Isolated KV storage (main process binds caller toolId)
  toolStorageGet: (toolId, key) => ipcRenderer.invoke('tool-storage-get', toolId, key),
  toolStorageSet: (toolId, key, value) => ipcRenderer.invoke('tool-storage-set', toolId, key, value),
  toolStorageRemove: (toolId, key) => ipcRenderer.invoke('tool-storage-remove', toolId, key),
  toolStorageClear: (toolId) => ipcRenderer.invoke('tool-storage-clear', toolId),
  toolStorageFlush: (toolId) => ipcRenderer.invoke('tool-storage-flush', toolId),

  // Diagnostics
  toolLog: (toolId, level, message) => ipcRenderer.send('tool-log', toolId, level, message),
});

contextBridge.exposeInMainWorld('__7FA4_ELECTRON__', true);
contextBridge.exposeInMainWorld('__7FA4_TOOL_HOST__', true);
