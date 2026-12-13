/**
 * 工具宿主桥接（宿主侧）
 *
 * 负责 7FA4 Chat 宿主与 iframe 内工具之间的 RPC / 事件通道：
 *   - 工具 → 宿主 RPC：{ t:'req', id, method, params }  → { t:'res', id, ok, result?, error? }
 *   - 宿主 → 工具事件：{ t:'evt', name, data }
 *   - 工具 → 宿主事件：{ t:'evt', name, data }（ready / close / 其它，见 spec §6）
 *
 * 本模块刻意不 import Vue / store / utils：
 *   - RPC 方法表由 createAppHostHandlers() 组装后注入；
 *   - DOM / iframe / MessagePort 生命周期由 ToolHost.vue 负责。
 * 这样既方便在 node 下直接单测，也能被其它宿主（如未来的独立窗口）复用。
 */

/** iframe load 后宿主发给工具的初始化消息类型 */
export const TOOL_INIT_TYPE = 'tool:init'

/**
 * getEnv().theme.tokens 中携带的 CSS 变量清单。
 * 全部取自 themes/default.css（:root），各主题会覆盖同名变量；
 * 工具侧按同名 CSS 变量注入即可跟随应用换肤。
 */
export const TOOL_THEME_TOKENS = Object.freeze([
  '--bg-app',
  '--bg-sidebar',
  '--bg-sidebar-hover',
  '--bg-input',
  '--bg-input-focus',
  '--bg-code-block',
  '--bg-code-inline',
  '--bg-gradient-end',
  '--bg-modal-overlay',
  '--border-light',
  '--border-row',
  '--text-primary',
  '--text-secondary',
  '--text-placeholder',
  '--text-link',
  '--text-error',
  '--text-hint',
  '--text-on-accent',
  '--accent',
  '--accent-hover',
  '--accent-active',
  '--accent-light',
  '--accent-outline',
  '--message-self-bg',
  '--message-self-text',
  '--message-other-bg',
  '--shadow-card',
  '--shadow-card-hover',
  '--shadow-dropdown',
  '--shadow-modal',
  '--shadow-input',
  '--radius',
  '--radius-lg',
  '--font-size-base',
  '--font-size-small',
  '--font-size-large',
  '--danger',
  '--danger-hover',
  '--success',
  '--warning',
  '--scrollbar-thumb',
  '--scrollbar-thumb-hover',
  '--divider-bg',
  '--bg-group-detail',
  '--palette-1',
  '--palette-2',
  '--palette-3',
  '--palette-4',
])

/** 桥接协议参数 / 状态错误（带 code，方便工具侧区分“参数错”与“API 不可用”） */
export class ToolBridgeError extends Error {
  constructor(message, code = 'tool_bridge_error') {
    super(message)
    this.name = 'ToolBridgeError'
    this.code = code
  }
}

/** 统一的错误转字符串（RPC 响应里的 error 字段只放人类可读字符串） */
export function formatError(err) {
  if (!err) return '未知错误'
  if (typeof err === 'string') return err
  if (typeof err.message === 'string' && err.message) return err.message
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

function getDocument() {
  return typeof document !== 'undefined' ? document : null
}

/** 深拷贝成可结构化克隆的普通对象（Vue reactive Proxy 不能直接 postMessage） */
export function clonePlain(value) {
  if (value == null) return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return value
  }
}

/**
 * 从 RPC 的 params 里取第 index 个参数。兼容三种来自不同 bridge-client 实现的写法：
 *   params = [a, b, c]      → JSON-RPC 风格，按位置取（推荐）
 *   params = { url, ... }   → 单参数对象，按 key 取；没有 key 时 index=0 视为整个对象
 *   params = 'value'        → 单个标量，index=0 视为该值
 */
export function paramAt(params, index, key) {
  if (params == null) return undefined
  if (Array.isArray(params)) return params[index]
  if (typeof params === 'object') {
    if (key && Object.prototype.hasOwnProperty.call(params, key)) return params[key]
    return index === 0 ? params : undefined
  }
  return index === 0 ? params : undefined
}

/** 把 params 规整成单个对象参数 */
export function objectParam(params, label = '参数') {
  if (params == null) return {}
  if (Array.isArray(params)) {
    const first = params[0]
    if (first == null) return {}
    if (typeof first !== 'object' || Array.isArray(first)) throw new ToolBridgeError(`${label}必须是对象`)
    return first
  }
  if (typeof params !== 'object') throw new ToolBridgeError(`${label}必须是对象`)
  return params
}

export function assertString(value, label) {
  if (typeof value !== 'string') throw new ToolBridgeError(`参数 ${label} 必须是字符串`)
  return value
}

export function assertNonEmptyString(value, label) {
  const str = assertString(value, label)
  if (!str.trim()) throw new ToolBridgeError(`参数 ${label} 不能为空`)
  return str
}

export function assertOptionalString(value, label, fallback = '') {
  if (value == null) return fallback
  return assertString(value, label)
}

/** 工具桥单文件上限 32MiB：与主进程 save-file-to 限额一致，超限在宿主侧直接拒绝，
 *  避免把几百 MB 的 base64 通过 MessagePort → IPC 搬运两次（P1-1）。 */
export const TOOL_BRIDGE_MAX_FILE_BYTES = 32 * 1024 * 1024

/* ------------------------------------------------------------------ */
/* 主题                                                                 */
/* ------------------------------------------------------------------ */

function guessImageMime(name) {
  const ext = String(name || '').toLowerCase().split('.').pop()
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'svg') return 'image/svg+xml'
  return 'image/png'
}

/** 规整「发送图片」载荷：支持 data URL 剥离、base64/data 双字段、按文件名推断 MIME；空载荷返回 null */
export function normalizeSendImagePayload(payload) {
  if (!payload || typeof payload !== 'object') return null
  const rawData = typeof payload.data === 'string' ? payload.data.trim() : ''
  const rawUrl = typeof payload.dataUrl === 'string' ? payload.dataUrl.trim() : ''
  const raw = rawData || rawUrl
  if (!raw) return null
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(raw)
  const base64 = (match ? match[2] : raw).trim()
  if (!base64) return null
  const name = typeof payload.name === 'string' ? payload.name.trim() : ''
  const mime = match
    ? match[1]
    : typeof payload.mime === 'string' && payload.mime
      ? payload.mime
      : guessImageMime(name)
  return { data: base64, base64, mime, name }
}

/** 按 --bg-app 的亮度判断是否深色（与 useThemeEditor.js 的 isDarkTheme 口径一致） */
export function isDarkColor(color) {  if (typeof color !== 'string' || !color) return false
  const c = color.trim()
  let r = 255
  let g = 255
  let b = 255
  if (c.startsWith('#')) {
    const hex = c.slice(1)
    // #RGB / #RGBA 逐位扩展；#RRGGBB / #RRGGBBAA 直接取前 6 位
    const expanded = hex.length === 3 || hex.length === 4 ? hex.split('').map((x) => x + x).join('') : hex
    const full = expanded.slice(0, 6)
    if (full.length < 6) return false
    r = parseInt(full.slice(0, 2), 16)
    g = parseInt(full.slice(2, 4), 16)
    b = parseInt(full.slice(4, 6), 16)
    if ([r, g, b].some((n) => Number.isNaN(n))) return false
  } else {
    const nums = c.match(/\d+/g)
    if (!nums || nums.length < 3) return false
    r = Number(nums[0])
    g = Number(nums[1])
    b = Number(nums[2])
  }
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5
}

/**
 * 读取当前应用主题的 CSS 变量。
 * @param {Document} [doc]
 * @returns {Record<string, string>} CSS 变量名 → 计算值
 */
export function collectThemeTokens(doc = getDocument()) {
  const tokens = {}
  const docEl = doc && doc.documentElement
  if (!docEl) return tokens
  const view = doc.defaultView || (typeof window !== 'undefined' ? window : null)
  let style = null
  try {
    style = view && view.getComputedStyle ? view.getComputedStyle(docEl) : null
  } catch {
    style = null
  }
  // Chromium 支持 for...of 枚举 CSSStyleDeclaration 的全部自定义属性，全量下发可避免漏 token；
  // 失败时退回 TOOL_THEME_TOKENS 白名单（老引擎 / 测试环境）。
  if (style) {
    try {
      for (const name of style) {
        if (typeof name === 'string' && name.startsWith('--')) {
          const value = style.getPropertyValue(name).trim()
          if (value) tokens[name] = value
        }
      }
    } catch {
      /* ignore */
    }
  }
  for (const name of TOOL_THEME_TOKENS) {
    if (tokens[name]) continue
    const value = style ? style.getPropertyValue(name).trim() : ''
    if (value) tokens[name] = value
  }
  // 自定义主题（setting.theme='custom'）通过 root.style.setProperty 写入内联样式，不在样式表里
  const inline = docEl.style
  if (inline && typeof inline.length === 'number') {
    for (let i = 0; i < inline.length; i += 1) {
      const name = inline[i]
      if (typeof name === 'string' && name.startsWith('--')) {
        const value = inline.getPropertyValue(name).trim()
        if (value) tokens[name] = value
      }
    }
  }
  return tokens
}

/**
 * 当前主题快照：tokens + 深色标记 + 主题名。
 * 形状与工具侧 bridge-client 约定一致：{ tokens, name, dark }；
 * 因为 JSON 可序列化，也用于 watchAppTheme 的比较。
 */
export function collectThemeState(doc = getDocument()) {
  const docEl = doc && doc.documentElement
  const tokens = collectThemeTokens(doc)
  let name = 'default'
  const className = docEl && typeof docEl.className === 'string' ? docEl.className : ''
  const match = /(?:^|\s)theme-([A-Za-z0-9_-]+)/.exec(className)
  if (match) name = match[1]
  return {
    tokens,
    name,
    dark: isDarkColor(tokens['--bg-app']),
  }
}

function serializeTheme(doc) {
  try {
    return JSON.stringify(collectThemeState(doc))
  } catch {
    return ''
  }
}

/**
 * 监听应用主题变化（换主题 / 自定义变量变化）。
 * MutationObserver 覆盖 class/style 属性变化，定时器兜底其它途径（例如异步写 CSS 变量）。
 * @param {(state: ReturnType<typeof collectThemeState>) => void} onChange
 * @param {{ intervalMs?: number, doc?: Document }} [options]
 * @returns {() => void} 停止监听
 */
export function watchAppTheme(onChange, options = {}) {
  const { intervalMs = 1500, doc = getDocument() } = options
  const target = doc && doc.documentElement
  if (!target || typeof onChange !== 'function') return () => {}
  let disposed = false
  let last = serializeTheme(doc)

  function check() {
    if (disposed) return
    const next = serializeTheme(doc)
    if (next === last) return
    last = next
    try {
      onChange(collectThemeState(doc))
    } catch (err) {
      // 主题推送失败不能影响工具使用
      console.warn('[tool-bridge] theme push failed:', err)
    }
  }

  let observer = null
  try {
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(check)
      observer.observe(target, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    }
  } catch {
    observer = null
  }

  let timer = null
  if (intervalMs > 0 && typeof setInterval === 'function') {
    timer = setInterval(check, intervalMs)
  }

  return function stop() {
    disposed = true
    try {
      if (observer) observer.disconnect()
    } catch {
      /* ignore */
    }
    if (timer) {
      try {
        clearInterval(timer)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 组装宿主 RPC 的默认 methods（全部落到现有 window.api / store / utils）。
 *
 * @param {{
 *   api?: object, store?: object, usersJson?: object, ranklistOrder?: any[],
 *   toolId?: string, platform?: 'desktop'|'android',
 * }} options
 * @returns {Record<string, (params: any, ctx?: object) => any>}
 */
export function createAppHostHandlers(options = {}) {
  const {
    api = null,
    store = null,
    usersJson = null,
    ranklistOrder = null,
    toolId = '',
    platform = null,
  } = options

  function requireApi(name) {
    const fn = api && api[name]
    if (typeof fn !== 'function') {
      throw new ToolBridgeError(`当前客户端暂不支持该操作（${name}），请更新应用`, 'api_unavailable')
    }
    return fn.bind(api)
  }

  function optionalApi(name) {
    const fn = api && api[name]
    return typeof fn === 'function' ? fn.bind(api) : null
  }

  return {
    getUsers: async () => {
      if (store && store.users && Object.keys(store.users).length > 0) {
        return {
          users: clonePlain(store.users),
          usersJson: clonePlain(usersJson || {}),
          ranklistOrder: clonePlain(ranklistOrder || []),
        }
      }
      const snapFn = optionalApi('toolGetUsersSnapshot')
      if (snapFn) {
        try {
          const snap = await snapFn()
          if (snap && typeof snap === 'object') return snap
        } catch {}
      }
      return {
        users: clonePlain((store && store.users) || {}),
        usersJson: clonePlain(usersJson || {}),
        ranklistOrder: clonePlain(ranklistOrder || []),
      }
    },

    getVersion: () => requireApi('getVersion')(),

    // 桌面 preload 的 getPlatform 返回 windows/macos/linux/desktop，与工具契约的
    // desktop/android 不一致（web-api 才有 android/web）。统一从宿主注入的 platform
    // （或 window 标记）派生，保证工具拿到的值与 getEnv 一致。
    getPlatform: () => (typeof platform === 'string' && platform ? platform : detectPlatform()),

    openExternal: (params) => {
      const url = assertNonEmptyString(paramAt(params, 0, 'url'), 'url')
      return requireApi('openExternal')(url)
    },

    selectFile: () => requireApi('selectFile')(),

    selectImage: () => requireApi('selectImage')(),

    downloadFile: (params) => {
      const base64 = assertNonEmptyString(paramAt(params, 0, 'base64'), 'base64')
      const name = assertOptionalString(paramAt(params, 1, 'name'), 'name', `tool-${toolId || 'file'}.bin`)
      const mime = assertOptionalString(paramAt(params, 2, 'mime'), 'mime', 'application/octet-stream')
      return requireApi('downloadFile')(base64, name, mime)
    },

    exportMarkdownPng: (params) => {
      const name = assertOptionalString(paramAt(params, 0, 'name'), 'name', `tool-${toolId || 'markdown'}.png`)
      // 允许空 Markdown（导出空白画布），只校验类型，与 preload 的行为保持一致
      const content = assertString(paramAt(params, 1, 'content') ?? '', 'content')
      return requireApi('exportMarkdownPng')(name, content)
    },

    storageGet: (params) => {
      const key = assertNonEmptyString(paramAt(params, 0, 'key'), 'key')
      return requireApi('toolStorageGet')(toolId, key)
    },

    storageSet: (params) => {
      const key = assertNonEmptyString(paramAt(params, 0, 'key'), 'key')
      const value = paramAt(params, 1, 'value')
      return requireApi('toolStorageSet')(toolId, key, value)
    },

    storageRemove: (params) => {
      const key = assertNonEmptyString(paramAt(params, 0, 'key'), 'key')
      return requireApi('toolStorageRemove')(toolId, key)
    },

    storageClear: () => requireApi('toolStorageClear')(toolId),

    filesOpen: (params) => {
      const opts = params && typeof params === 'object' ? params : {}
      const isImage = opts.image === true || (typeof opts.accept === 'string' && opts.accept.includes('image'))
      return requireApi(isImage ? 'selectImage' : 'selectFile')()
    },

    filesSave: (params) => {
      const opts = params && typeof params === 'object' ? params : {}
      if (opts.markdownPng || opts.html !== undefined) {
        const name = assertOptionalString(opts.name, 'name', `tool-${toolId || 'markdown'}.png`)
        const content = assertString(opts.html ?? opts.content ?? '', 'content')
        return requireApi('exportMarkdownPng')(name, content)
      }
      const base64 = assertNonEmptyString(opts.base64 ?? opts.dataB64, 'base64')
      const name = assertOptionalString(opts.name, 'name', `tool-${toolId || 'file'}.bin`)
      const mime = assertOptionalString(opts.mime, 'mime', 'application/octet-stream')
      return requireApi('downloadFile')(base64, name, mime)
    },

    // P1-1：工具窗口「Ctrl+S 写回原文件」断链修复。
    // 之前 api 故意不提供 saveFileTo，工具只能每次走另存为对话框。现在补齐：
    // 宿主校验 path / base64 类型与 32MiB 限额后转发 preload.saveFileTo → 主进程
    // 'save-file-to'（主进程仍做 writableFilePaths 白名单 + 权限 files.write 校验）。
    // 返回形状与 filesSave/downloadFile 一致：{ success, path?, error?, code? }；
    // 旧版主进程只返回裸值时兜底成 { success, path }，保证工具侧判断分支不崩。
    saveFileTo: async (params) => {
      const filePath = assertNonEmptyString(
        paramAt(params, 0, 'path') ?? paramAt(params, 0, 'filePath'),
        'path'
      )
      const base64 = assertNonEmptyString(
        paramAt(params, 1, 'base64') ?? paramAt(params, 1, 'data'),
        'base64'
      )
      if (Math.floor((base64.length / 4) * 3) > TOOL_BRIDGE_MAX_FILE_BYTES) {
        return { success: false, error: '文件超过 32MiB 上限', code: 'file_too_large' }
      }
      const result = await requireApi('saveFileTo')(filePath, base64)
      if (result && typeof result === 'object') return result
      return { success: result !== false, path: filePath }
    },

    // P1-11：剪贴板读取必须走主进程 'clipboard-read-text'（按 clipboard.read 逐方法
    // 校验）。此前直接调 navigator.clipboard.readText()，绕过权限体系且与桌面端行为不一致。
    clipboardReadText: async () => {
      const fn = optionalApi('clipboardReadText')
      if (fn) {
        const res = await fn()
        if (res && typeof res === 'object') {
          if (res.success === false) return ''
          return typeof res.value === 'string' ? res.value : ''
        }
        return typeof res === 'string' ? res : ''
      }
      // 旧宿主（无该 IPC）才退回浏览器剪贴板：只读能力，不构成权限升级。
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        return navigator.clipboard.readText()
      }
      return ''
    },

    clipboardWriteText: (params) => {
      const text = assertString(paramAt(params, 0, 'text') ?? '', 'text')
      return requireApi('clipboardWriteText')(text)
    },

    notify: (params) => {
      const title = assertString(paramAt(params, 0, 'title') ?? '', 'title')
      const body = assertString(paramAt(params, 1, 'body') ?? '', 'body')
      return requireApi('notify')({ title, body, chatType: 'tool', targetId: toolId || '' })
    },

    windowSetTitle: (params) => {
      const title = assertString(paramAt(params, 0, 'title') ?? '', 'title')
      if (typeof document !== 'undefined' && title) document.title = title
      const fn = optionalApi('setToolWindowTitle')
      return fn ? fn(toolId, title) : { success: true }
    },

    windowSetDirty: (params) => {
      const dirty = !!paramAt(params, 0, 'dirty')
      const fn = optionalApi('setToolWindowDirty')
      return fn ? fn(toolId, dirty) : { success: true }
    },

    windowConfirmClose: (params) => {
      const raw = paramAt(params, 0, 'allow')
      const allow = raw === undefined ? true : !!raw
      const fn = optionalApi('confirmToolWindowClose')
      return fn ? fn(toolId, allow) : { success: true }
    },

    windowSetOptions: (params) => {
      const opts = objectParam(paramAt(params, 0, 'options'), 'options')
      return requireApi('setToolWindowOptions')(toolId, opts)
    },

    windowShow: () => requireApi('showToolWindow')(toolId),

    windowHide: () => requireApi('hideToolWindow')(toolId),

    windowSetBounds: (params) => {
      const bounds = objectParam(paramAt(params, 0, 'bounds'), 'bounds')
      return requireApi('setToolWindowOptions')(toolId, { bounds })
    },

    windowSetAlwaysOnTop: (params) => {
      const flag = !!paramAt(params, 0, 'enabled')
      const level = paramAt(params, 1, 'level')
      return requireApi('setToolWindowOptions')(toolId, {
        alwaysOnTop: level ? { enabled: flag, level: String(level) } : flag,
      })
    },

    windowSetIgnoreMouseEvents: (params) => {
      const ignore = !!paramAt(params, 0, 'ignore')
      const opts = paramAt(params, 1, 'options')
      const forward = !!(opts && typeof opts === 'object' && opts.forward)
      return requireApi('setToolWindowOptions')(toolId, {
        ignoreMouseEvents: { ignore, forward },
      })
    },

    getDisplayInfo: () => requireApi('getToolDisplayInfo')(),

    autostartGet: () => requireApi('getToolAutostart')(toolId),

    autostartSet: (params) => {
      const enabled = !!paramAt(params, 0, 'enabled')
      const opts = paramAt(params, 1, 'options')
      return requireApi('setToolAutostart')(toolId, enabled, opts && typeof opts === 'object' ? opts : undefined)
    },

    playSound: (params) => {
      const opts = paramAt(params, 0, 'options')
      return requireApi('playToolSound')(opts && typeof opts === 'object' ? opts : { type: 'beep' })
    },

    chatShareImage: (params) => {
      const dataUrl = assertNonEmptyString(paramAt(params, 0, 'dataUrl') ?? paramAt(params, 0, 'data'), 'dataUrl')
      return requireApi('sendToolImage')({ dataUrl, toolId })
    },

    log: (params) => {
      const level = normalizeLogLevel(paramAt(params, 0, 'level'))
      const message = String(paramAt(params, 1, 'message') ?? '')
      const fn = optionalApi('toolLog')
      if (fn) return fn(toolId, level, message)
      return { success: true }
    },

  }
}

/**
 * 构造 iframe load 后通过 window.postMessage 发送的初始化消息。
 * ToolHost 用 iframe.contentWindow.postMessage(buildInitMessage(env), '*', [port2]) 发送。
 * theme 为可选项（工具侧据此避免首屏闪白），无则不带该字段。
 *
 * 协议协商字段（docs/tools/工具开发协议.md §5.1）：
 *   - bridgeVersion / protocolVersion：宿主当前实现的桥接协议版本；
 *   - toolId / version / permissions / previousVersion / singleInstance：本次会话的工具上下文；
 *   - capabilities：宿主本会话实际注册的 RPC 方法名（工具据此判断可选能力）；
 *   - minProtocolVersion：工具声明的最低协议版本（宿主已在校验不过时拒绝打开）。
 */
export const HOST_BRIDGE_VERSION = 1
export const HOST_PROTOCOL_VERSION = '1.0'

/** 解析 `major.minor` 版本号；容忍脏数据（非数字段按 0 处理） */
function parseProtocolVersion(raw) {
  const parts = String(raw == null ? '' : raw)
    .trim()
    .split('.')
    .map((part) => parseInt(part, 10))
    .map((num) => (Number.isFinite(num) && num >= 0 ? num : 0))
  return [parts[0] || 0, parts[1] || 0]
}

/**
 * 工具要求的最低协议版本是否被当前宿主满足。
 * `minProtocolVersion` 为空时按宿主版本处理（等价于兼容）。
 */
export function isToolProtocolCompatible(minProtocolVersion, hostVersion = HOST_PROTOCOL_VERSION) {
  const min = String(minProtocolVersion == null ? '' : minProtocolVersion).trim()
  if (!min) return true
  const [minMajor, minMinor] = parseProtocolVersion(min)
  const [hostMajor, hostMinor] = parseProtocolVersion(hostVersion)
  if (minMajor !== hostMajor) return minMajor < hostMajor
  return minMinor <= hostMinor
}

export function buildInitMessage(env = {}) {
  const {
    appVersion = '',
    platform = 'desktop',
    theme = null,
    hostSettings = null,
    pendingAction = null,
    toolId = '',
    version = '',
    permissions = null,
    previousVersion = null,
    singleInstance = true,
    capabilities = null,
    bridgeVersion = HOST_BRIDGE_VERSION,
    protocolVersion = HOST_PROTOCOL_VERSION,
    minProtocolVersion = HOST_PROTOCOL_VERSION,
  } = env || {}
  const message = {
    type: TOOL_INIT_TYPE,
    appVersion: typeof appVersion === 'string' ? appVersion : '',
    platform: typeof platform === 'string' && platform ? platform : 'desktop',
    bridgeVersion: Number.isFinite(Number(bridgeVersion)) ? Number(bridgeVersion) : HOST_BRIDGE_VERSION,
    protocolVersion: String(protocolVersion || HOST_PROTOCOL_VERSION),
    minProtocolVersion: String(minProtocolVersion || HOST_PROTOCOL_VERSION),
    singleInstance: singleInstance !== false,
  }
  if (theme && typeof theme === 'object') message.theme = theme
  if (hostSettings && typeof hostSettings === 'object') message.hostSettings = hostSettings
  if (pendingAction && typeof pendingAction === 'object') message.action = pendingAction
  if (typeof toolId === 'string' && toolId) message.toolId = toolId
  if (typeof version === 'string' && version) message.version = version
  if (typeof previousVersion === 'string' && previousVersion) message.previousVersion = previousVersion
  if (Array.isArray(permissions)) {
    message.permissions = permissions.filter((item) => typeof item === 'string' && item)
  }
  if (Array.isArray(capabilities)) {
    message.capabilities = capabilities.filter((item) => typeof item === 'string' && item)
  }
  return message
}

/** 探测平台：Android 原生壳返回 android，其余（桌面端 / 纯网页）统一按 desktop 处理 */
export function detectPlatform(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return 'desktop'
  return 'desktop'
}

function normalizeTheme(rawTheme) {
  const theme = rawTheme && typeof rawTheme === 'object' ? rawTheme : {}
  const tokens = theme.tokens && typeof theme.tokens === 'object' ? theme.tokens : {}
  let name = 'default'
  if (typeof theme.name === 'string' && theme.name) name = theme.name
  else if (typeof theme.theme === 'string' && theme.theme) name = theme.theme
  return { tokens, name, dark: !!theme.dark }
}

function normalizeEnv(raw) {
  const env = raw && typeof raw === 'object' ? raw : {}
  const platform = env.platform === 'android' ? 'android' : 'desktop'
  return {
    appVersion: typeof env.appVersion === 'string' ? env.appVersion : '',
    platform,
    theme: normalizeTheme(env.theme),
  }
}

function normalizeLogLevel(level) {
  const value = typeof level === 'string' ? level.toLowerCase() : 'info'
  return ['debug', 'info', 'warn', 'error', 'log'].includes(value) ? value : 'info'
}

/**
 * 创建宿主侧桥接实例。
 *
 * @param {{
 *   port?: MessagePort,                     // 与 iframe 通信的 port1（推荐）
 *   post?: (message: any) => void,          // 自定义发送函数（不传则用 port.postMessage）
 *   handlers?: Record<string, Function>,    // 业务 RPC 方法表，见 createAppHostHandlers
 *   env?: object | (() => object),          // getEnv 返回值，支持函数形式以读取最新值
 *   onLog?: (level: string, message: string) => void,
 *   onReady?: (data: any) => void,          // 工具发来 {t:'evt',name:'ready'}
 *   onClose?: (data: any) => void,          // 工具发来 {t:'evt',name:'close'}
 *   onEvent?: (name: string, data: any) => void,
 *   onError?: (err: any) => void,
 * }} options
 */
export function createToolBridgeHost(options = {}) {
  const {
    port = null,
    post = null,
    handlers = {},
    env = {},
    onLog = null,
    onReady = null,
    onClose = null,
    onEvent = null,
    onError = null,
  } = options

  let boundPort = null
  let disposed = false

  function reportError(err) {
    if (typeof onError === 'function') {
      try {
        onError(err)
      } catch {
        /* ignore */
      }
    }
  }

  function send(message) {
    if (disposed) return false
    try {
      if (typeof post === 'function') post(message)
      else if (boundPort) boundPort.postMessage(message)
      else return false
      return true
    } catch (err) {
      reportError(err)
      return false
    }
  }

  /** 向工具推送事件 { t:'evt', name, data } */
  function emit(name, data) {
    if (typeof name !== 'string' || !name) return false
    return send({ t: 'evt', name, data })
  }

  function reply(id, ok, payload = {}) {
    const message = { t: 'res', id, ok }
    if (ok) {
      if (Object.prototype.hasOwnProperty.call(payload, 'result')) message.result = payload.result
    } else {
      message.error = payload.error || '未知错误'
    }
    return send(message)
  }

  const builtinHandlers = {
    getEnv: () => normalizeEnv(typeof env === 'function' ? env() : env),
    log: (params) => {
      const level = normalizeLogLevel(paramAt(params, 0, 'level'))
      const rawMessage = paramAt(params, 1, 'msg')
      const message = typeof rawMessage === 'string' ? rawMessage : rawMessage == null ? '' : String(rawMessage)
      if (typeof onLog === 'function') {
        try {
          onLog(level, message)
        } catch {
          /* ignore */
        }
      } else {
        const logger = console[level] || console.log
        try {
          logger(`[tool${toolLabel()}] ${message}`)
        } catch {
          /* ignore */
        }
      }
      return true
    },
  }

  function toolLabel() {
    try {
      const currentEnv = typeof env === 'function' ? env() : env
      return currentEnv && currentEnv.toolId ? `:${currentEnv.toolId}` : ''
    } catch {
      return ''
    }
  }

  function handleRequest(message) {
    const id = message.id
    const method = message.method
    if (typeof method !== 'string' || !method) {
      reply(id, false, { error: '无效的 RPC 方法名' })
      return
    }
    const handler = Object.prototype.hasOwnProperty.call(handlers, method) ? handlers[method] : builtinHandlers[method]
    if (typeof handler !== 'function') {
      reply(id, false, { error: `未实现的宿主方法: ${method}` })
      return
    }
    let result
    try {
      result = handler(message.params, { method, id })
    } catch (err) {
      reply(id, false, { error: formatError(err) })
      return
    }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(
        (value) => reply(id, true, { result: value }),
        (err) => reply(id, false, { error: formatError(err) }),
      )
    } else {
      reply(id, true, { result })
    }
  }

  function handleToolEvent(message) {
    const name = message.name
    if (typeof name !== 'string' || !name) return
    const data = message.data
    try {
      if (name === 'ready') {
        if (typeof onReady === 'function') onReady(data)
      } else if (name === 'close') {
        if (typeof onClose === 'function') onClose(data)
      } else if (typeof onEvent === 'function') {
        onEvent(name, data)
      }
    } catch (err) {
      reportError(err)
    }
  }

  /** 处理工具发来的消息；参数可以是 MessageEvent 或原始消息对象（便于单测） */
  function handleMessage(eventOrMessage) {
    if (disposed) return
    let data = null
    if (eventOrMessage && typeof eventOrMessage === 'object') {
      if ('t' in eventOrMessage) data = eventOrMessage
      else if ('data' in eventOrMessage) data = eventOrMessage.data
    }
    if (!data || typeof data !== 'object') return
    if (data.t === 'req') handleRequest(data)
    else if (data.t === 'evt') handleToolEvent(data)
  }

  function unbindPort() {
    if (!boundPort) return
    try {
      boundPort.removeEventListener('message', handleMessage)
    } catch {
      /* ignore */
    }
    try {
      if (typeof boundPort.close === 'function') boundPort.close()
    } catch {
      /* ignore */
    }
    boundPort = null
  }

  /** 绑定（或换绑）MessagePort；会在构造时自动绑定传入的 port */
  function bindPort(nextPort) {
    if (!nextPort || typeof nextPort.addEventListener !== 'function') {
      throw new ToolBridgeError('无效的 MessagePort')
    }
    unbindPort()
    boundPort = nextPort
    boundPort.addEventListener('message', handleMessage)
    try {
      if (typeof boundPort.start === 'function') boundPort.start()
    } catch {
      /* ignore */
    }
    return api
  }

  /** 断开端口并停止响应，工具关闭 / 宿主卸载时调用 */
  function dispose() {
    disposed = true
    unbindPort()
  }

  const api = {
    bindPort,
    dispose,
    emit,
    handleMessage,
    get disposed() {
      return disposed
    },
  }

  if (port) bindPort(port)

  return api
}
