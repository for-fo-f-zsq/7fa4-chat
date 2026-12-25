// Android Capacitor 原生平台适配器（window.api 实现）。
//
// 公共工具抽离至 ./shared-api-helpers.js；媒体拉取/保存/分享抽离至 ./android-media.js；
// 本地通知抽离至 ./android-notify.js；本地消息持久化委托给 chat-store-idb.js（IndexedDB）。

import { CapacitorCookies } from '@capacitor/core'
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { createIdbChatStore } from './chat-store-idb.js'
import {
  downloadFile,
  downloadUrl,
  exportData,
  imageProxyFetch,
  isAllowedExternalUrl,
  saveAndShare,
} from './android-media.js'
import {
  ensureNotifSetup,
  notify as notifyAndroid,
  requestAndroidNotificationPermission,
  setNotifClickHandler,
} from './android-notify.js'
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
  pickFile,
  readSetting,
  saveSetting,
  unsupported,
  unsubNoop,
} from './shared-api-helpers.js'

export { imageProxyFetch }

const { on, emit } = createEmitter('android-api')
const backHandlers = new Set()
let nativeLifecycleBound = false
const androidChatStore = createIdbChatStore({ isEnabled: () => true })

setNotifClickHandler((payload) => emit('notifClick', payload))

function onAndroidBack(cb) {
  if (typeof cb !== 'function') return () => {}
  backHandlers.add(cb)
  return () => {
    backHandlers.delete(cb)
  }
}

async function androidExit(minimize = true) {
  try {
    if (minimize && typeof App.minimizeApp === 'function') {
      await App.minimizeApp()
    } else {
      await App.exitApp()
    }
  } catch {}
}

function bindNativeLifecycle(onStateChange) {
  if (nativeLifecycleBound) return
  nativeLifecycleBound = true
  try {
    App.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) emit('flushBeforeClose')
      emit('windowState', { visible: !!isActive, focused: !!isActive, minimized: !isActive })
      if (typeof onStateChange === 'function') {
        try { onStateChange(!!isActive) } catch {}
      }
    }).catch?.(() => {})
  } catch {}
  try {
    App.addListener('backButton', ({ canGoBack }) => {
      for (const handler of [...backHandlers].reverse()) {
        try {
          if (handler({ canGoBack }) === true) return
        } catch {}
      }
      // 兼容旧的全局钩子
      if (typeof window !== 'undefined' && typeof window.__7fa4AndroidBack === 'function') {
        try {
          if (window.__7fa4AndroidBack() === true) return
        } catch {}
      }
      if (canGoBack) {
        try { window.history.back() } catch {}
      } else {
        androidExit(true)
      }
    }).catch?.(() => {})
  } catch {}
}

export function createAndroidApi() {
  return {
    getVersion: async () => (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'),
    getPlatform: async () => 'android',
    loadSetting: async () => readSetting(),
    saveSetting,

    notify: notifyAndroid,
    requestNotificationPermission: requestAndroidNotificationPermission,
    onNotifClick: on('notifClick'),

    // Android 导航与生命周期
    onAndroidBack,
    androidExit,
    onAppFlushBeforeClose: on('flushBeforeClose'),
    appFlushDone: () => {},

    // 窗口相关（Android 为单活动应用）
    windowMinimize: () => androidExit(true),
    windowMaximize: noopAsync,
    windowClose: () => androidExit(true),
    windowIsMaximized: async () => false,
    onWindowMaximized: unsubNoop,
    getWindowState: async () => ({
      visible: typeof document !== 'undefined' && document.visibilityState === 'visible',
      focused: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true,
      minimized: typeof document !== 'undefined' && document.hidden === true,
    }),
    onWindowState: on('windowState'),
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
    downloadFile,
    downloadUrl,
    saveFileTo: unsupported,
    startFileDrag: unsupported,
    imageProxy: imageProxyFetch,
    openExternal: async (url) => {
      if (!isAllowedExternalUrl(url)) return
      try {
        await Browser.open({ url: String(url) })
      } catch {
        try { window.open(String(url), '_blank') } catch {}
      }
    },

    // 本地聊天库（委托 chat-store-idb.js）
    storeInit: (uid) => androidChatStore.init(uid),
    storeLoadConvos: (uid) => androidChatStore.loadConvos(uid),
    storeLoadLastMessages: (uid) => androidChatStore.loadLastMessages(uid),
    storeLoadMessages: (uid, kind, cid, limit, before) => androidChatStore.loadMessages(uid, kind, cid, limit, before),
    storeSaveAll: (uid, data) => androidChatStore.saveAll(uid, data),
    storeLoadPrefs: (uid) => androidChatStore.loadPrefs(uid),
    storeSavePrefs: (uid, entries) => androidChatStore.savePrefs(uid, entries),
    storeCleanMessages: (uid, keepPerConvo) => androidChatStore.cleanMessages(uid, keepPerConvo),
    storeExportAll: (uid) => androidChatStore.exportAll(uid),
    storeImportAll: (uid, data) => androidChatStore.importAll(uid, data),

    // 更新：Android 读取 GitLab 最新 APK release（下载走浏览器/外链）
    checkForUpdate: async () => ({ status: 'not-packaged' }),
    downloadUpdate: async () => ({ status: 'not-packaged' }),
    installUpdate: async () => ({ status: 'not-packaged' }),
    onUpdateStatus: unsubNoop,
    fetchVersionInfo,
    fetchChangelog,
    setBadgeCount: async () => ({ success: true }),
    fetchSponsors,

    exportData,
    importData: importJsonBackup,
    getCacheSize: getStorageCacheSize,
    clearCache: async () => await androidChatStore.clearAll(),
    loadUsersDb: () => loadUsersDb(true),
    clearSessionCookies: async () => {
      try {
        await CapacitorCookies.clearAllCookies()
        return { success: true }
      } catch (e) {
        return { success: false, error: (e && e.message) || '清理 Cookie 失败' }
      }
    },
    exportMarkdownPng: (suggestedName, html) => exportMarkdownPngWith(saveAndShare, suggestedName, html),

    // 工具中心在 Android 上不支持，保留空实现防崩溃
    ...createToolCenterStubs(),

    syncSiteNotice: () => {},
    onSiteNoticeAction: unsubNoop,
  }
}

/**
 * 安装 Android Capacitor 版 window.api，并绑定原生前后台/返回键事件。
 * @param {object} [opts]
 * @param {(isActive: boolean) => void} [opts.onAppStateChange]
 */
export function installAndroidApi({ onAppStateChange } = {}) {
  if (typeof window === 'undefined') return null
  window.__7FA4_WEB__ = false
  window.__7FA4_NATIVE__ = true
  window.__7FA4_PLATFORM__ = 'android'
  if (!window.api) window.api = createAndroidApi()

  bindNativeLifecycle(onAppStateChange)
  if (!window.__7FA4_ANDROID_FLUSH_BOUND__) {
    window.__7FA4_ANDROID_FLUSH_BOUND__ = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') emit('flushBeforeClose')
    })
    window.addEventListener('pagehide', () => emit('flushBeforeClose'))
  }
  ensureNotifSetup().catch?.(() => {})
  return window.api
}
