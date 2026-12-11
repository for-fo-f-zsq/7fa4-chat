import './css/themes/index.css'
import {
  buildInitMessage,
  collectThemeState,
  createAppHostHandlers,
  createToolBridgeHost,
  HOST_PROTOCOL_VERSION,
  isToolProtocolCompatible,
  watchAppTheme,
} from './tools/tool-bridge-host.js'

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
        if (window.api && typeof window.api.getVersion === 'function') {
          const val = await window.api.getVersion()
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
  return {
    toolId: (meta && meta.id) || '',
    appVersion,
    platform: (meta && meta.platform) || 'desktop',
    theme: collectThemeState(),
    version: (meta && meta.version) || '',
    permissions: Array.isArray(meta && meta.permissions) ? meta.permissions : [],
    previousVersion: (meta && meta.previousVersion) || null,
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
    const handlers = createAppHostHandlers({
      api: window.api || null,
      toolId: (meta && meta.id) || '',
      platform: (meta && meta.platform) || 'desktop',
    })
    handlers.getUsers = () => {
      if (!window.api || typeof window.api.requestToolUsers !== 'function') {
        return { users: {}, usersJson: {}, ranklistOrder: [] }
      }
      return window.api.requestToolUsers()
    }
    handlers.closeTool = () => {
      setTimeout(() => window.close(), 0)
      return { success: true }
    }

    bridge = createToolBridgeHost({
      port: channel.port1,
      handlers,
      env: currentEnv,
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
          if (window.api && typeof window.api.sendToolImage === 'function') {
            window.api.sendToolImage(data).catch((err) => {
              console.warn('[tool-window] 转发 sendImage 失败:', err)
            })
          }
          return
        }
        console.warn(`[tool-window] 未处理的工具事件: ${name}`, data)
      },
      onError: (err) => console.warn('[tool-window] bridge 错误:', err),
    })

    win.postMessage(
      buildInitMessage({
        appVersion,
        platform: (meta && meta.platform) || 'desktop',
        theme: collectThemeState(),
        hostSettings: meta?.hostSettings || null,
        pendingAction: meta?.pendingAction || null,
        // 协议协商字段（docs/tools/工具开发协议.md §5.1）
        toolId: (meta && meta.id) || '',
        version: (meta && meta.version) || '',
        permissions: Array.isArray(meta && meta.permissions) ? meta.permissions : [],
        previousVersion: (meta && meta.previousVersion) || null,
        singleInstance: true,
        capabilities: Object.keys(handlers),
        protocolVersion: HOST_PROTOCOL_VERSION,
        minProtocolVersion: (meta && meta.minProtocolVersion) || HOST_PROTOCOL_VERSION,
      }),
      '*',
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
    if (!meta || !meta.id || !window.api || typeof window.api.removeTool !== 'function') return
    try {
      await window.api.removeTool(meta.id, false)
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
  stopThemeWatch = watchAppTheme(() => pushTheme())
  if (window.api && typeof window.api.onToolThemeChanged === 'function') {
    unsubscribeThemeSync = window.api.onToolThemeChanged((themeSetting) => {
      applyHostTheme(themeSetting)
      pushTheme()
    })
  }
  if (window.api && typeof window.api.onToolWindowEvent === 'function') {
    unsubscribeToolEvent = window.api.onToolWindowEvent((ev) => {
      if (!ev || typeof ev.name !== 'string' || !ev.name) return
      if (bridge && bridgeReady) bridge.emit(ev.name, ev.data)
      else pendingToolEvent = ev
    })
  }
  if (window.api && typeof window.api.onToolWindowInit === 'function') {
    unsubscribeInit = window.api.onToolWindowInit((initMeta) => startWithMeta(initMeta))
  }
  if (window.api && typeof window.api.onToolAction === 'function') {
    unsubscribeToolAction = window.api.onToolAction((ev) => {
      if (!ev || (ev.id && meta && ev.id !== meta.id)) return
      if (bridge && bridgeReady) bridge.emit('action', ev)
      else pendingToolEvent = { name: 'action', data: ev }
    })
  }
  if (window.api && typeof window.api.onToolCloseRequested === 'function') {
    unsubscribeCloseReq = window.api.onToolCloseRequested((ev) => {
      if (ev && ev.id && meta && ev.id !== meta.id) return
      if (bridge && bridgeReady) bridge.emit('window-close-requested', ev || {})
      else if (meta && meta.id && typeof window.api.confirmToolWindowClose === 'function') {
        window.api.confirmToolWindowClose(meta.id, true)
      }
    })
  }
  if (window.api && typeof window.api.getToolWindowInit === 'function' && !queryToolMeta) {
    try {
      const initMeta = await window.api.getToolWindowInit()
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
