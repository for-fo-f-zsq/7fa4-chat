'use strict';

// ============================================================================
// 扩展系统能力：悬浮窗 / 屏幕信息 / 工具自启动 / 声音中继
// ============================================================================

const fsp = require('fs/promises');

function createSystemCaps(ctx) {
  const {
    app,
    handleAllowedIpc,
    getToolWindowManager,
    getMainWindow,
    toolsAutostartFile,
    writeFileAtomic,
    readInstalledMeta,
    getToolEntryUrl,
    hasToolPermissionSync,
    toolLog,
    TOOL_ID_RE
  } = ctx;

  async function readAutostartMap() {
    try {
      const raw = await fsp.readFile(toolsAutostartFile(), 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  async function writeAutostartMap(map) {
    await writeFileAtomic(toolsAutostartFile(), JSON.stringify(map || {}, null, 2));
  }

  function resolveCallerToolId(event, explicitToolId) {
    const manager = getToolWindowManager();
    const senderToolId = manager ? manager.getToolIdForSender(event.sender) : '';
    return senderToolId || (TOOL_ID_RE.test(String(explicitToolId || '')) ? String(explicitToolId) : '');
  }

  function registerSystemCapsIpc() {
    handleAllowedIpc('tool-window-set-options', ['tool', 'main'], (event, toolId, opts) => {
      const manager = getToolWindowManager();
      if (!manager) return { success: false, error: '工具窗口服务未就绪' };
      const id = resolveCallerToolId(event, toolId);
      if (!id) return { success: false, error: '工具 ID 无效' };
      const allowOverlay = hasToolPermissionSync(id, 'window.overlay') || hasToolPermissionSync(id, 'timer.float');
      return manager.setWindowOptions(id, opts, allowOverlay);
    });

    handleAllowedIpc('tool-window-show', ['tool', 'main'], (event, toolId) => {
      const manager = getToolWindowManager();
      if (!manager) return { success: false, error: '工具窗口服务未就绪' };
      const id = resolveCallerToolId(event, toolId);
      return id ? manager.show(id) : { success: false, error: '工具 ID 无效' };
    });

    handleAllowedIpc('tool-window-hide', ['tool', 'main'], (event, toolId) => {
      const manager = getToolWindowManager();
      if (!manager) return { success: false, error: '工具窗口服务未就绪' };
      const id = resolveCallerToolId(event, toolId);
      return id ? manager.hide(id) : { success: false, error: '工具 ID 无效' };
    });

    handleAllowedIpc('tool-get-display-info', ['tool', 'main'], () => {
      const manager = getToolWindowManager();
      if (!manager) return { success: false, error: '工具窗口服务未就绪' };
      return manager.getDisplayInfo();
    });

    handleAllowedIpc('tool-autostart-get', ['tool', 'main'], async (event, toolId) => {
      const id = resolveCallerToolId(event, toolId);
      if (!id) return { success: false, error: '工具 ID 无效' };
      const map = await readAutostartMap();
      const loginSettings = typeof app.getLoginItemSettings === 'function' ? app.getLoginItemSettings() : { openAtLogin: false };
      return {
        success: true,
        enabled: !!map[id],
        openAtLogin: !!loginSettings.openAtLogin
      };
    }, 'autostart');

    handleAllowedIpc('tool-autostart-set', ['tool', 'main'], async (event, toolId, enabled, opts) => {
      const id = resolveCallerToolId(event, toolId);
      if (!id) return { success: false, error: '工具 ID 无效' };
      const map = await readAutostartMap();
      if (enabled) map[id] = { enabled: true, startHidden: !(opts && opts.startHidden === false), updatedAt: Date.now() };
      else delete map[id];
      await writeAutostartMap(map);
      return { success: true, enabled: !!map[id] };
    }, 'autostart');

    handleAllowedIpc('tool-play-sound', ['tool', 'main'], (event, opts) => {
      const o = opts && typeof opts === 'object' ? opts : {};
      const type = String(o.type || 'beep');
      try {
        const { shell } = require('electron');
        if (type === 'beep' && shell && typeof shell.beep === 'function') {
          shell.beep();
        }
      } catch { /* ignore */ }
      const win = getMainWindow ? getMainWindow() : null;
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('tool-audio-play', {
            type,
            frequency: Number(o.frequency) || 880,
            durationMs: Math.min(5000, Math.max(40, Number(o.durationMs) || 220)),
            volume: Math.min(1, Math.max(0, Number(o.volume ?? 0.6))),
            dataUrl: typeof o.dataUrl === 'string' && o.dataUrl.startsWith('data:audio/') ? o.dataUrl : ''
          });
        } catch { /* ignore */ }
      }
      return { success: true, type };
    }, 'audio');
  }

  async function launchAutostartTools() {
    const manager = getToolWindowManager();
    if (!manager) return;
    const map = await readAutostartMap();
    const ids = Object.keys(map).filter((id) => map[id] && map[id].enabled && TOOL_ID_RE.test(id));
    for (const id of ids) {
      try {
        const meta = await readInstalledMeta(id);
        if (!meta) continue;
        const entryRes = await getToolEntryUrl(id, meta.entry);
        if (!entryRes || !entryRes.success || !entryRes.url) continue;
        const cfg = map[id] || {};
        manager.open({
          id,
          name: meta.name || id,
          version: meta.version || '',
          url: entryRes.url,
          startHidden: cfg.startHidden !== false,
          background: true
        });
      } catch (e) {
        toolLog(id, 'warn', `自启动失败: ${e && e.message}`);
      }
    }
  }

  return {
    readAutostartMap,
    writeAutostartMap,
    resolveCallerToolId,
    registerSystemCapsIpc,
    launchAutostartTools
  };
}

module.exports = {
  createSystemCaps
};
