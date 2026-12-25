// 浏览器版 window.api（网页版方案 A：轻客户端）。
//
// 公共工具（设置、加密解密、事件总线、文件选择、剪贴板、版本/日志/赞助、工具中心空实现）
// 抽离到 ./shared-api-helpers.js；本文件保留网页端专属行为与 window.api 装配。

import { chatStore, openChatDb, chatDbMessageCount } from './chat-store-idb.js'
import {
  copyImage,
  copyText,
  createEmitter,
  createToolCenterStubs,
  exportMarkdownPngWith,
  fetchChangelog,
  fetchSponsors,
  fetchVersionInfo,
  getStorageCacheSize,
  importJsonBackup,
  loadUsersDb,
  noopAsync,
  normalizeNotifPayload,
  pickFile,
  readSetting,
  saveSetting,
  unsupported,
  unsubNoop,
} from './shared-api-helpers.js'

export { openChatDb, chatDbMessageCount }

let activePlatform = 'web'
const { on, emit } = createEmitter('web-api')

function saveAndShare(base64Data, suggestedName, mime) {
  try {
    const a = document.createElement('a')
    a.href = `data:${mime || 'application/octet-stream'};base64,${base64Data}`
    a.download = suggestedName || 'download'
    document.body.appendChild(a)
    a.click()
    a.remove()
    return { success: true, path: suggestedName }
  } catch (e) {
    return { success: false, error: (e && e.message) || '保存失败' }
  }
}

// ---------- 通知（Web Notification） ----------
function hasWebNotification() {
  return typeof window !== 'undefined' && 'Notification' in window
}

async function requestWebPermission() {
  if (!hasWebNotification()) return 'unsupported'
  const cur = window.Notification.permission
  if (cur === 'granted' || cur === 'denied') return cur
  try {
    const ret = window.Notification.requestPermission()
    if (ret && typeof ret.then === 'function') {
      const p = await ret
      return p || window.Notification.permission || 'default'
    }
    return window.Notification.permission || 'default'
  } catch {
    return window.Notification.permission || 'default'
  }
}

async function notifyWeb(payload) {
  if (!hasWebNotification()) return false
  let perm = window.Notification.permission
  // 只有「发送测试通知」才主动索权：正常收消息时不能在后台弹权限框。
  if (payload.test) perm = await requestWebPermission()
  if (perm !== 'granted') return false
  try {
    const n = new window.Notification(payload.title, {
      body: payload.body,
      tag: payload.id,
      renotify: payload.count > 1,
      silent: true,
    })
    n.onclick = () => {
      try { window.focus() } catch {}
      emit('notifClick', { chatType: payload.chatType, targetId: payload.targetId })
      try { n.close() } catch {}
    }
    return true
  } catch {
    return false
  }
}

function isNativeShell() {
  return typeof window !== 'undefined' && window.__7FA4_NATIVE__ === true
}

/**
 * 创建浏览器版 window.api 对象（纯对象，不依赖 window 之外的宿主能力）。
 * @param {object} [opts]
 * @param {string} [opts.platform]
 */
export function createWebApi({ platform } = {}) {
  const resolvedPlatform = () => platform || activePlatform || 'web'
  return {
    getVersion: async () => (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'),
    getPlatform: async () => resolvedPlatform(),
    loadSetting: async () => readSetting(),
    saveSetting,

    notify: async (payloadOrTitle, bodyArg, chatTypeArg, targetIdArg) =>
      notifyWeb(normalizeNotifPayload(payloadOrTitle, bodyArg, chatTypeArg, targetIdArg)),
    requestNotificationPermission: async () => requestWebPermission(),
    onNotifClick: on('notifClick'),

    // ---- 窗口：网页版没有独立窗口，全部降级 ----
    windowMinimize: noopAsync,
    windowMaximize: noopAsync,
    windowClose: noopAsync,
    windowIsMaximized: async () => false,
    onWindowMaximized: unsubNoop,
    getWindowState: async () => ({
      visible: typeof document !== 'undefined' && document.visibilityState === 'visible',
      focused: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true,
      minimized: typeof document !== 'undefined' && document.hidden === true,
    }),
    onWindowState: unsubNoop,
    getCachedWindowState: async () => ({
      visible: typeof document !== 'undefined' && document.visibilityState === 'visible',
      focused: true,
      minimized: false,
    }),

    clipboardWriteText: copyText,
    clipboardWriteImage: copyImage,

    selectFile: () => pickFile(null),
    selectImage: () => pickFile('image/*'),
    launchCamera: () => pickFile('image/*', true),
    cancelCamera: async () => ({ success: true }),
    downloadFile: (base64Data, suggestedName, mime) => saveAndShare(base64Data, suggestedName, mime),
    // 网页端按 URL 下载受同源策略约束，返回 unsupported 让调用方回落到「取 base64 → downloadFile」。
    downloadUrl: unsupported,
    saveFileTo: unsupported,
    startFileDrag: unsupported,
    openExternal: async (url) => {
      try {
        window.open(String(url), '_blank')
      } catch {}
    },

    // ---- 本地聊天库：Android 原生壳启用 IndexedDB（4.0.3 语义）；网页版仍为空实现 ----
    storeInit: (uid) => chatStore.init(uid),
    storeLoadConvos: (uid) => chatStore.loadConvos(uid),
    storeLoadLastMessages: (uid) => chatStore.loadLastMessages(uid),
    storeLoadMessages: (uid, kind, cid, limit, before) => chatStore.loadMessages(uid, kind, cid, limit, before),
    storeSaveAll: (uid, data) => chatStore.saveAll(uid, data),
    storeLoadPrefs: (uid) => chatStore.loadPrefs(uid),
    storeExportAll: (uid) => chatStore.exportAll(uid),
    storeImportAll: (uid, data) => chatStore.importAll(uid, data),

    // ---- 生命周期：页面隐藏/离开时让渲染层尽力落盘 ----
    onAppFlushBeforeClose: on('flushBeforeClose'),
    appFlushDone: () => {},

    // ---- 更新：网页版由站点部署更新，只读 GitLab 最新 release 用于版本页展示 ----
    checkForUpdate: async () => ({ status: 'not-packaged' }),
    downloadUpdate: async () => ({ status: 'not-packaged' }),
    installUpdate: async () => ({ status: 'not-packaged' }),
    onUpdateStatus: unsubNoop,
    fetchVersionInfo,
    fetchChangelog,
    setBadgeCount: async () => ({ success: true }),
    fetchSponsors,

    // ---- 数据备份 / 缓存 ----
    exportData: async (data) => saveAndShare(
      btoa(unescape(encodeURIComponent(String(data)))),
      `7fa4-chat-backup-${Date.now()}.json`,
      'application/json',
    ),
    importData: importJsonBackup,
    getCacheSize: getStorageCacheSize,
    clearCache: async () => {
      if (!isNativeShell()) return { success: true }
      return await chatStore.clearAll()
    },
    loadUsersDb: () => loadUsersDb(false),
    clearSessionCookies: async () => {
      try {
        document.cookie.split(';').forEach((c) => {
          const name = c.split('=')[0].trim()
          if (name) document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`
        })
        return { success: true }
      } catch (e) {
        return { success: false, error: (e && e.message) || '清理 Cookie 失败' }
      }
    },
    exportMarkdownPng: (suggestedName, html) => exportMarkdownPngWith(saveAndShare, suggestedName, html),

    // ---- 工具中心：方案 A 不做工具，给空实现让 UI 不炸 ----
    ...createToolCenterStubs(),

    // ---- 站点公告窗口：网页版没有独立公告窗，公告由渲染层内嵌展示 ----
    syncSiteNotice: () => {},
    onSiteNoticeAction: unsubNoop,
  }
}

/**
 * 安装浏览器版 window.api，并打上网页版运行时标记（src/utils/env.js 依赖这些标记）。
 * 必须在 Vue 应用 mount 之前调用。
 */
export function installWebApi({ platform = 'web', isNative = false } = {}) {
  if (typeof window === 'undefined') return null
  activePlatform = platform
  window.__7FA4_WEB__ = platform !== 'android'
  window.__7FA4_NATIVE__ = !!isNative
  window.__7FA4_PLATFORM__ = platform
  if (!window.api) window.api = createWebApi({ platform })

  // 页面隐藏/离开时通知渲染层落盘（对应桌面端的 close 拦截 flush）；只注册一次。
  if (!window.__7FA4_WEB_FLUSH_BOUND__) {
    window.__7FA4_WEB_FLUSH_BOUND__ = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') emit('flushBeforeClose')
    })
    window.addEventListener('pagehide', () => emit('flushBeforeClose'))
  }
  return window.api
}
