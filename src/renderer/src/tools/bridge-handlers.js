/**
 * 工具宿主桥接 — 宿主默认 RPC 方法表（落到 window.api / store / v2 chatBridge hooks）。
 */
import {
  assertNonEmptyString,
  assertOptionalString,
  assertString,
  clonePlain,
  normalizeLogLevel,
  objectParam,
  paramAt,
  TOOL_BRIDGE_MAX_FILE_BYTES,
  TOOL_ERROR_CODES,
  ToolBridgeError,
} from './bridge-protocol.js'
import { detectPlatform } from './bridge-theme.js'

/**
 * 组装宿主 RPC 的默认 methods（全部落到现有 window.api / store / utils）。
 *
 * @param {{
 *   api?: object, store?: object, usersJson?: object, ranklistOrder?: any[],
 *   toolId?: string, platform?: 'desktop'|'android'|'web',
 *   chatBridge?: object,
 *   onChatInsertDraft?: Function,
 *   onChatShareFile?: Function,
 *   onChatGetActiveContext?: Function,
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
    chatBridge = null,
    onChatInsertDraft = null,
    onChatShareFile = null,
    onChatGetActiveContext = null,
  } = options

  function requireApi(name) {
    const fn = api && api[name]
    if (typeof fn !== 'function') {
      throw new ToolBridgeError(
        `当前客户端暂不支持该操作（${name}），请更新应用`,
        TOOL_ERROR_CODES.not_supported,
      )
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
        'path',
      )
      const base64 = assertNonEmptyString(
        paramAt(params, 1, 'base64') ?? paramAt(params, 1, 'data'),
        'base64',
      )
      if (Math.floor((base64.length / 4) * 3) > TOOL_BRIDGE_MAX_FILE_BYTES) {
        return { success: false, error: '文件超过 32MiB 上限', code: 'file_too_large' }
      }
      const result = await requireApi('saveFileTo')(filePath, base64)
      if (result && typeof result === 'object') return result
      return { success: result !== false, path: filePath }
    },

    // 剪贴板读取必须走宿主 IPC（按 clipboard.read 逐方法校验）。
    // 已移除不安全的 navigator.clipboard.readText() 浏览器回退，缺失时返回 not_supported。
    clipboardReadText: async () => {
      const fn = optionalApi('clipboardReadText')
      if (!fn) {
        throw new ToolBridgeError('当前宿主不支持读取剪贴板', TOOL_ERROR_CODES.not_supported)
      }
      const res = await fn()
      if (res && typeof res === 'object') {
        if (res.success === false) {
          throw new ToolBridgeError(
            res.error || '读取剪贴板失败',
            res.code || TOOL_ERROR_CODES.internal,
          )
        }
        return typeof res.value === 'string' ? res.value : ''
      }
      return typeof res === 'string' ? res : ''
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

    chatInsertDraft: (params, ctx) => {
      const payload = objectParam(params, 'draft')
      const fn =
        typeof onChatInsertDraft === 'function'
          ? onChatInsertDraft
          : chatBridge && typeof chatBridge.insertDraft === 'function'
            ? chatBridge.insertDraft.bind(chatBridge)
            : optionalApi('chatInsertDraft')
      if (!fn) {
        throw new ToolBridgeError('当前宿主不支持插入草稿到聊天', TOOL_ERROR_CODES.not_supported)
      }
      return fn({ ...payload, toolId }, ctx)
    },

    chatShareFile: (params, ctx) => {
      const payload = objectParam(params, 'file')
      const buf = payload.buffer instanceof ArrayBuffer ? payload.buffer : null
      if (buf && buf.byteLength > TOOL_BRIDGE_MAX_FILE_BYTES) {
        throw new ToolBridgeError('文件超过 32MiB 上限', TOOL_ERROR_CODES.quota_exceeded)
      }
      const b64 = typeof payload.base64 === 'string' ? payload.base64 : typeof payload.data === 'string' ? payload.data : ''
      if (b64 && Math.floor((b64.length / 4) * 3) > TOOL_BRIDGE_MAX_FILE_BYTES) {
        throw new ToolBridgeError('文件超过 32MiB 上限', TOOL_ERROR_CODES.quota_exceeded)
      }
      const fn =
        typeof onChatShareFile === 'function'
          ? onChatShareFile
          : chatBridge && typeof chatBridge.shareFile === 'function'
            ? chatBridge.shareFile.bind(chatBridge)
            : optionalApi('chatShareFile')
      if (!fn) {
        throw new ToolBridgeError('当前宿主不支持分享文件到聊天', TOOL_ERROR_CODES.not_supported)
      }
      return fn({ ...payload, toolId }, ctx)
    },

    chatGetActiveContext: (_params, ctx) => {
      const fn =
        typeof onChatGetActiveContext === 'function'
          ? onChatGetActiveContext
          : chatBridge && typeof chatBridge.getActiveContext === 'function'
            ? chatBridge.getActiveContext.bind(chatBridge)
            : optionalApi('chatGetActiveContext')
      if (!fn) {
        throw new ToolBridgeError('当前宿主不支持获取当前会话上下文', TOOL_ERROR_CODES.not_supported)
      }
      return fn({ toolId }, ctx)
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
