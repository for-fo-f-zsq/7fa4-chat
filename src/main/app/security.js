'use strict';

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

// 我们自己的本地窗口页面（独立工具宿主 / 站点通知窗）。这些页面在打包态用 loadFile 以 file:// 加载，
// 而全局白名单只放行 http(s)/about/data/blob/devtools/tool，这里按「路径必须以自家页面的产物或源码路径结尾」精确放行，
// 别的 file:// 一律继续拒绝。
const OWN_LOCAL_PAGES = [
  'out/renderer/site-notice.html',
  'src/renderer/site-notice.html',
  'out/renderer/tool-window.html',
  'src/renderer/tool-window.html',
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

function matchesAppWindow(win, event) {
  return !!(win && !win.isDestroyed() && event.sender === win.webContents);
}

function createSecurity({
  ipcMain,
  getMainWindow,
  getToolWindowManager,
  getSiteNoticeWindow,
  getToolPlatform,
  getServerPort,
  getDevOriginPort,
}) {
  function isAllowedAppNavigation(rawUrl) {
    if (!rawUrl) return false;
    try {
      const u = new URL(String(rawUrl));
      if (
        u.protocol === 'about:'
        || u.protocol === 'data:'
        || u.protocol === 'blob:'
        || u.protocol === 'devtools:'
        || u.protocol === 'tool:'
      ) {
        return true;
      }
      if (u.protocol === 'file:' && isOwnLocalPagePath(u)) return true;
      if (
        u.protocol === 'http:'
        && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]')
      ) {
        const port = u.port || '80';
        const serverPort = getServerPort();
        const devOriginPort = getDevOriginPort();
        return (serverPort > 0 && port === String(serverPort)) || (!!devOriginPort && port === String(devOriginPort));
      }
    } catch { /* invalid URL */ }
    return false;
  }

  function isAllowedSender(event, targets = 'main') {
    if (!event || !event.senderFrame || event.senderFrame !== event.sender?.mainFrame) return false;
    const list = Array.isArray(targets) ? targets : [targets];
    const mainWindow = getMainWindow();
    const toolWindowManager = getToolWindowManager();
    const siteNoticeWin = getSiteNoticeWindow();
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
    const toolWindowManager = getToolWindowManager();
    const toolPlatform = getToolPlatform();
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

  return {
    SAFE_URL_PROTOCOLS,
    isOwnLocalPagePath,
    isAllowedAppNavigation,
    matchesAppWindow,
    isAllowedSender,
    isMainAppSender,
    checkToolPermissionForEvent,
    handleAllowedIpc,
    handleMainIpc,
  };
}

module.exports = {
  SAFE_URL_PROTOCOLS,
  OWN_LOCAL_PAGES,
  isOwnLocalPagePath,
  matchesAppWindow,
  createSecurity,
};
