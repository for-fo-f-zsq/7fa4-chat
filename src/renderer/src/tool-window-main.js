import './css/themes/index.css'
import {
  buildInitMessage,
  collectThemeState,
  createAppHostHandlers,
  createToolBridgeHost,
  detectPlatform,
  HOST_BRIDGE_VERSION,
  HOST_PROTOCOL_VERSION,
  isToolProtocolCompatible,
  watchAppTheme,
} from './tools/tool-bridge-host.js'

/**
 * 统一读取宿主桥接对象：支持新版精简 preload 暴露的 `window.toolHost`
 * 与兼容的 `window.api`。仅提供工具窗口允许的最小通道集合。
 */
function resolveHostApi() {
  if (window.api && typeof window.api === 'object') return window.api
  const host = window.toolHost
  if (!host || typeof host.rpc !== 'function') return null
  const onEvent = typeof host.onEvent === 'function' ? host.onEvent.bind(host) : () => () => {}
  const rpc = host.rpc.bind(host)
  return {
    getVersion: () => rpc('get-version'),
    getPlatform: () => rpc('get-platform'),
    openExternal: (url) => rpc('open-external', url),
    selectFile: () => rpc('select-file'),
    selectImage: () => rpc('select-image'),
    downloadFile: (b64, name, mime) => rpc('download-file', b64, name, mime),
    saveFileTo: (filePath, b64) => rpc('save-file-to', filePath, b64),
    exportMarkdownPng: (name, html) => rpc('export-markdown-png', name, html),
    clipboardReadText: () => rpc('clipboard-read-text'),
    clipboardWriteText: (text) => rpc('clipboard-write-text', text),
    notify: (payload) => rpc('notify', payload),
    removeTool: (id, deleteData) => rpc('tools-remove', id, deleteData),
    getToolWindowInit: () => rpc('tool-window-get-init'),
    onToolWindowInit: (cb) => onEvent('tool-window-init', cb),
    onToolWindowEvent: (cb) => onEvent('tool-window-event', cb),
    onToolThemeChanged: (cb) => onEvent('tool-theme-changed', cb),
    onToolAction: (cb) => onEvent('tool-action', cb),
    onToolCloseRequested: (cb) => onEvent('tool-close-requested', cb),
    confirmToolWindowClose: (id, allow) => rpc('tool-window-confirm-close', id, allow),
    setToolWindowOptions: (id, opts) => rpc('tool-window-set-options', id, opts),
    showToolWindow: (id) => rpc('tool-window-show', id),
    hideToolWindow: (id) => rpc('tool-window-hide', id),
    getToolDisplayInfo: () => rpc('tool-get-display-info'),
    sendToolImage: (payload) => rpc('tool-send-image', payload),
    requestToolUsers: () => rpc('tool-users-req'),
    toolGetUsersSnapshot: () => rpc('tool-get-users-snapshot'),
    getToolAutostart: (id) => rpc('tool-autostart-get', id),
    setToolAutostart: (id, enabled, opts) => rpc('tool-autostart-set', id, enabled, opts),
    playToolSound: (opts) => rpc('tool-play-sound', opts),
    toolStorageGet: (id, key) => rpc('tool-storage-get', id, key),
    toolStorageSet: (id, key, value) => rpc('tool-storage-set', id, key, value),
    toolStorageRemove: (id, key) => rpc('tool-storage-remove', id, key),
    toolStorageClear: (id) => rpc('tool-storage-clear', id),
    toolStorageFlush: (id) => rpc('tool-storage-flush', id),
  }
}

/** 仅返回宿主已授予的权限列表（绝不回退到工具声明的 meta.permissions） */
function resolveGrantedPermissions(targetMeta) {
  if (targetMeta && Array.isArray(targetMeta.grantedPermissions)) {
    return targetMeta.grantedPermissions.filter((p) => typeof p === 'string' && p)
  }
  return []
}

function resolveTargetOrigin(url) {
  if (typeof url !== 'string' || !url) return '*'
  try {
    const origin = new URL(url).origin
    return origin && origin !== 'null' ? origin : '*'
  } catch {
    return '*'
  }
}

const LOAD_TIMEOUT_MS = 25000
const VERSION_TIMEOUT_MS = 3000

/**
 * Android 壳用同样的 tool-window.html 打开工具（ToolActivity 加载
 * `http://127.0.0.1:<port>/tool-window.html?toolId=...&url=...`），
 * 但安卓 WebView 没有 Electron preload 初始化脚本，也没有宿主向本页推送 `tool-window-init`，
 * 所以把窗口参数放在 URL 查询串里、模块求值阶段先解析出来。
 * 桌面仍走 `api.getToolWindowInit()`，两者互不影响。
 */
function readQueryToolMeta() {
  try {
    const params = new URLSearchParams(location.search)
    const id = params.get('toolId')
    if (!id) return null
    const meta = {
      id,
      name: params.get('name') || '',
      url: params.get('url') || '',
      version: params.get('version') || '',
      platform: params.get('platform') || '',
    }
    const event = params.get('event')
    if (event) {
      try {
        meta.pendingEvent = JSON.parse(event)
      } catch {
        /* 非法 JSON 忽略 */
      }
    }
    const action = params.get('action')
    if (action) {
      try {
        meta.pendingAction = JSON.parse(action)
      } catch {
        /* 非法 JSON 忽略 */
      }
    }
    return meta
  } catch {
    return null
  }
}

const queryToolMeta = readQueryToolMeta()

const frameEl = document.getElementById('tool-frame')
const loadingEl = document.getElementById('tool-loading')
const errorEl = document.getElementById('tool-error')
const errorMsgEl = document.getElementById('tool-error-msg')
const retryBtn = document.getElementById('tool-retry')
const uninstallBtn = document.getElementById('tool-uninstall')

let meta = null
let appVersion = ''
let bridge = null
let bridgeReady = false
let pendingToolEvent = null
let loadTimer = null
let stopThemeWatch = null
let unsubscribeThemeSync = null
let unsubscribeInit = null
let unsubscribeToolEvent = null
let unsubscribeToolAction = null
let unsubscribeCloseReq = null
let versionPromise = null
const appliedCustomVars = new Set()

function isValidCssVarName(name) {
  return typeof name === 'string' && /^--[A-Za-z0-9_-]+$/.test(name)
}

function isValidCssVarValue(val) {
  return typeof val === 'string' && val.length > 0 && !/[;{}]/.test(val)
}

function applyHostTheme(themeSetting) {
  const root = document.documentElement
  if (!root) return

  for (const name of appliedCustomVars) {
    root.style.removeProperty(name)
  }
  appliedCustomVars.clear()

  for (const cls of [...root.classList]) {
    if (cls.startsWith('theme-')) root.classList.remove(cls)
  }

  if (!themeSetting || typeof themeSetting !== 'object') return
  const theme = typeof themeSetting.theme === 'string' ? themeSetting.theme.trim() : 'default'
  if (theme && theme !== 'default' && theme !== 'custom' && /^[A-Za-z0-9_-]+$/.test(theme)) {
    root.classList.add(`theme-${theme}`)
  }
  if (theme === 'custom' && themeSetting.customVars && typeof themeSetting.customVars === 'object') {
    for (const [k, v] of Object.entries(themeSetting.customVars)) {
      if (isValidCssVarName(k) && isValidCssVarValue(v)) {
        root.style.setProperty(k, v)
        appliedCustomVars.add(k)
      }
    }
  }
}

function setStatus(state, message = '') {
  if (loadingEl) loadingEl.hidden = state !== 'loading'
  if (errorEl) errorEl.hidden = state !== 'error'
  if (state === 'error' && errorMsgEl) {
    errorMsgEl.textContent = message || '工具加载失败，请检查文件是否完整或稍后重试'
  }
}

function clearLoadTimeout() {
  if (loadTimer) {
    clearTimeout(loadTimer)
    loadTimer = null
  }
}

function startLoadTimeout() {
  clearLoadTimeout()
  loadTimer = setTimeout(() => {
    loadTimer = null
    setStatus('error', '工具加载超时，请稍后重试')
  }, LOAD_TIMEOUT_MS)
}

function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(fallback), ms)
    Promise.resolve(promise).then(finish, () => finish(fallback))
  })
}

function ensureVersion() {
  if (!versionPromise) {
    versionPromise = (async () => {
      try {
        const hostApi = resolveHostApi()
        if (hostApi && typeof hostApi.getVersion === 'function') {
          const val = await hostApi.getVersion()
          if (typeof val === 'string') appVersion = val
        }
      } catch (err) {
        console.warn('[tool-window] 获取版本号失败:', err)
      }
      return appVersion
    })()
  }
  return versionPromise
}

function currentEnv() {
  const granted = resolveGrantedPermissions(meta)
  return {
    toolId: (meta && meta.id) || '',
    appVersion,
    platform: (meta && meta.platform) || detectPlatform(),
    theme: collectThemeState(),
    version: (meta && meta.version) || '',
    grantedPermissions: granted,
    permissions: granted,
    previousVersion: (meta && meta.previousVersion) || null,
    bridgeVersion: HOST_BRIDGE_VERSION,
    protocolVersion: HOST_PROTOCOL_VERSION,
    minProtocolVersion: (meta && meta.minProtocolVersion) || HOST_PROTOCOL_VERSION,
  }
}

function pushTheme() {
  if (bridge) bridge.emit('theme', collectThemeState())
}

function disconnectBridge() {
  bridgeReady = false
  if (!bridge) return
  try {
    bridge.dispose()
  } catch {
    /* ignore */
  }
  bridge = null
}

function connectBridge() {
  disconnectBridge()
  const win = frameEl && frameEl.contentWindow
  if (!win || typeof MessageChannel === 'undefined') return
  try {
    const channel = new MessageChannel()
    const hostApi = resolveHostApi()
    const resolvedPlatform = (meta && meta.platform) || detectPlatform()
    const handlers = createAppHostHandlers({
      api: hostApi,
      toolId: (meta && meta.id) || '',
      platform: resolvedPlatform,
    })
    handlers.getUsers = () => {
      if (!hostApi || typeof hostApi.requestToolUsers !== 'function') {
        return { users: {}, usersJson: {}, ranklistOrder: [] }
      }
      return hostApi.requestToolUsers()
    }
    handlers.closeTool = () => {
      setTimeout(() => window.close(), 0)
      return { success: true }
    }

    const granted = resolveGrantedPermissions(meta)
    bridge = createToolBridgeHost({
      port: channel.port1,
      handlers,
      env: currentEnv,
      grantedPermissions: () => resolveGrantedPermissions(meta),
      onReady: () => {
        bridgeReady = true
        pushTheme()
        if (pendingToolEvent && pendingToolEvent.name) {
          const ev = pendingToolEvent
          pendingToolEvent = null
          bridge.emit(ev.name, ev.data)
        }
      },
      onClose: () => window.close(),
      onEvent: (name, data) => {
        if (name === 'sendImage') {
          if (hostApi && typeof hostApi.sendToolImage === 'function') {
            hostApi.sendToolImage(data).catch((err) => {
              console.warn('[tool-window] 转发 sendImage 失败:', err)
            })
          }
          return
        }
        console.warn(`[tool-window] 未处理的工具事件: ${name}`, data)
      },
      onError: (err) => console.warn('[tool-window] bridge 错误:', err),
    })

    const targetOrigin = resolveTargetOrigin(meta && meta.url)
    win.postMessage(
      buildInitMessage({
        appVersion,
        platform: resolvedPlatform,
        theme: collectThemeState(),
        hostSettings: meta?.hostSettings || null,
        pendingAction: meta?.pendingAction || null,
        // 协议协商字段（Tool Protocol v2）
        toolId: (meta && meta.id) || '',
        version: (meta && meta.version) || '',
        grantedPermissions: granted,
        permissions: granted,
        previousVersion: (meta && meta.previousVersion) || null,
        singleInstance: true,
        capabilities: Object.keys(handlers),
        bridgeVersion: HOST_BRIDGE_VERSION,
        protocolVersion: HOST_PROTOCOL_VERSION,
        minProtocolVersion: (meta && meta.minProtocolVersion) || HOST_PROTOCOL_VERSION,
      }),
      targetOrigin,
      [channel.port2],
    )
  } catch (err) {
    console.warn('[tool-window] 建立工具桥接失败:', err)
    bridge = null
  }
}

function loadToolFrame() {
  if (!meta || !meta.url) {
    setStatus('error', '工具地址无效，请从工具列表重新打开')
    return
  }
  setStatus('loading')
  startLoadTimeout()
  frameEl.src = meta.url
}

function startWithMeta(initMeta) {
  if (!initMeta || !initMeta.url) return
  // 协议协商：工具声明的最低协议版本高于宿主时展示错误页，而不是加载出空白窗口。
  if (!isToolProtocolCompatible(initMeta.minProtocolVersion)) {
    setStatus('error', `该工具要求更高的宿主协议版本（≥${initMeta.minProtocolVersion || ''}），请升级 7FA4 Chat 后再试`)
    return
  }
  if (initMeta.pendingEvent && initMeta.pendingEvent.name) {
    if (bridge && bridgeReady) {
      bridge.emit(initMeta.pendingEvent.name, initMeta.pendingEvent.data)
    } else {
      pendingToolEvent = initMeta.pendingEvent
    }
  }
  if (meta && meta.id === initMeta.id && meta.url === initMeta.url) return
  meta = initMeta
  document.title = meta.name || meta.id || '工具'
  if (meta.themeSetting) applyHostTheme(meta.themeSetting)
  loadToolFrame()
}

if (frameEl) {
  frameEl.addEventListener('load', async () => {
    if (!meta || !meta.url) return
    clearLoadTimeout()
    setStatus('ready')
    await withTimeout(ensureVersion(), VERSION_TIMEOUT_MS, '')
    connectBridge()
  })
  frameEl.addEventListener('error', () => {
    clearLoadTimeout()
    setStatus('error', '工具页面加载失败，请检查文件是否完整或稍后重试')
  })
}

if (retryBtn) {
  retryBtn.addEventListener('click', () => {
    disconnectBridge()
    if (frameEl) frameEl.src = 'about:blank'
    setTimeout(loadToolFrame, 0)
  })
}

if (uninstallBtn) {
  uninstallBtn.addEventListener('click', async () => {
    const hostApi = resolveHostApi()
    if (!meta || !meta.id || !hostApi || typeof hostApi.removeTool !== 'function') return
    try {
      await hostApi.removeTool(meta.id, false)
      window.close()
    } catch (err) {
      setStatus('error', '卸载失败：' + String((err && err.message) || err))
    }
  })
}

function cleanup() {
  clearLoadTimeout()
  disconnectBridge()
  if (stopThemeWatch) {
    stopThemeWatch()
    stopThemeWatch = null
  }
  if (unsubscribeThemeSync) {
    unsubscribeThemeSync()
    unsubscribeThemeSync = null
  }
  if (unsubscribeInit) {
    unsubscribeInit()
    unsubscribeInit = null
  }
  if (unsubscribeToolEvent) {
    unsubscribeToolEvent()
    unsubscribeToolEvent = null
  }
  if (unsubscribeToolAction) {
    unsubscribeToolAction()
    unsubscribeToolAction = null
  }
  if (unsubscribeCloseReq) {
    unsubscribeCloseReq()
    unsubscribeCloseReq = null
  }
}

window.addEventListener('beforeunload', cleanup)

async function bootstrap() {
  ensureVersion()
  const hostApi = resolveHostApi()
  stopThemeWatch = watchAppTheme(() => pushTheme())
  if (hostApi && typeof hostApi.onToolThemeChanged === 'function') {
    unsubscribeThemeSync = hostApi.onToolThemeChanged((themeSetting) => {
      applyHostTheme(themeSetting)
      pushTheme()
    })
  }
  if (hostApi && typeof hostApi.onToolWindowEvent === 'function') {
    unsubscribeToolEvent = hostApi.onToolWindowEvent((ev) => {
      if (!ev || typeof ev.name !== 'string' || !ev.name) return
      if (bridge && bridgeReady) bridge.emit(ev.name, ev.data)
      else pendingToolEvent = ev
    })
  }
  if (hostApi && typeof hostApi.onToolWindowInit === 'function') {
    unsubscribeInit = hostApi.onToolWindowInit((initMeta) => startWithMeta(initMeta))
  }
  if (hostApi && typeof hostApi.onToolAction === 'function') {
    unsubscribeToolAction = hostApi.onToolAction((ev) => {
      if (!ev || (ev.id && meta && ev.id !== meta.id)) return
      if (bridge && bridgeReady) bridge.emit('action', ev)
      else pendingToolEvent = { name: 'action', data: ev }
    })
  }
  if (hostApi && typeof hostApi.onToolCloseRequested === 'function') {
    unsubscribeCloseReq = hostApi.onToolCloseRequested((ev) => {
      if (ev && ev.id && meta && ev.id !== meta.id) return
      if (bridge && bridgeReady) bridge.emit('window-close-requested', ev || {})
      else if (meta && meta.id && typeof hostApi.confirmToolWindowClose === 'function') {
        hostApi.confirmToolWindowClose(meta.id, true)
      }
    })
  }
  if (hostApi && typeof hostApi.getToolWindowInit === 'function' && !queryToolMeta) {
    try {
      const initMeta = await hostApi.getToolWindowInit()
      if (initMeta && initMeta.url) {
        startWithMeta(initMeta)
      } else if (initMeta && initMeta.themeSetting) {
        applyHostTheme(initMeta.themeSetting)
      }
    } catch (err) {
      console.warn('[tool-window] 获取初始化信息失败:', err)
    }
  }
  // Android：参数来自 URL（上面已解析），没有宿主推送 init 事件。
  if (queryToolMeta) {
    startWithMeta(queryToolMeta)
  }
}

bootstrap()
