/**
 * tools/shared/bridge-client.js
 *
 * 工具 iframe 侧桥接客户端 — Tool Protocol v2 (向后兼容 v1 宿主)。
 *
 * 协议信封 (v2, 全部走 MessagePort):
 *   工具 → 宿主: { v: 2, t: 'req', id, method, params }
 *   工具 → 宿主: { v: 2, t: 'cancel', id }
 *   宿主 → 工具: { v: 2, t: 'res', id, ok, result?, error?: { code, message, details? } }
 *   双向事件:    { v: 2, t: 'evt', name, data }
 *
 * v1 兼容:
 *   - 若宿主 tool:init 明确为 bridgeVersion === 1 或 protocolVersion '1.x'，发送 v1 无 `v` 字段帧；
 *   - 接收端同时兼容 v1 字符串 error 与 v2 结构化 error 对象。
 *
 * 导出:
 *   - `window.tool7fa4` (唯一推荐的 v2 SDK 入口)
 *   - `window.__toolBridge` / `window.api` (deprecated 兼容垫片，保留给旧工具)
 */

import { TOOL_ERROR_CODES, ToolError } from './bridge/errors.js'
import {
  BRIDGE_VERSION,
  PROTOCOL_VERSION,
  env,
  isReady,
  subscribe,
  request,
  emitEvent,
  initBridge,
  installWindowMessageListener
} from './bridge/rpc.js'
import { tool7fa4, getEnv, onTheme } from './bridge/api-client.js'

installWindowMessageListener()

/* ------------------------------------------------------------------ *
 * window.api —— Deprecated 兼容垫片（保留给尚未迁移的旧工具）
 * ------------------------------------------------------------------ */

const api = {
  /** @deprecated 请使用 window.tool7fa4.request */
  call(method, params, options) {
    return request(method, params, options)
  },

  /** @deprecated 请使用 window.tool7fa4.env.getInit */
  getVersion() {
    if (env.appVersion) return Promise.resolve(env.appVersion)
    return request('getEnv', []).then((r) => {
      if (r && typeof r === 'object' && r.appVersion) env.appVersion = String(r.appVersion)
      return env.appVersion
    })
  },

  /** @deprecated 请使用 window.tool7fa4.env.platform */
  getPlatform() {
    return Promise.resolve(env.platform)
  },

  /** @deprecated 请使用 window.tool7fa4.system.openExternal */
  openExternal(url) {
    return request('openExternal', [String(url || '')])
  },

  /** @deprecated 请使用 window.tool7fa4.files.open */
  selectFile() {
    return request('selectFile', [])
  },

  /** @deprecated 请使用 window.tool7fa4.files.open({ accept: 'image' }) */
  selectImage() {
    return request('selectImage', [])
  },

  /** @deprecated 请使用 window.tool7fa4.files.save */
  downloadFile(base64Data, suggestedName, mime) {
    return request('downloadFile', [base64Data, suggestedName, mime])
  },

  /** @deprecated 请使用 window.tool7fa4.files.saveTo */
  saveFileTo(filePath, base64Data) {
    const p = typeof filePath === 'string' ? filePath : ''
    const data = typeof base64Data === 'string' ? base64Data : ''
    if (!p || !data) {
      return Promise.resolve({ success: false, error: '参数无效' })
    }
    return request('saveFileTo', [p, data])
  },

  /** @deprecated 请使用 window.tool7fa4.files.exportMarkdownPng */
  exportMarkdownPng(suggestedName, html) {
    return request('exportMarkdownPng', [suggestedName, html])
  }
}

function installGlobalApi() {
  if (typeof window === 'undefined') return
  try {
    window.api = api
    if (window.api === api) return
  } catch {
    /* read-only fallback */
  }
  try {
    Object.defineProperty(window, 'api', {
      value: api,
      configurable: true,
      writable: true
    })
  } catch (e) {
    console.error('[tool-bridge] 无法覆盖 window.api（工具将无法调用宿主能力）：', e)
  }
}

installGlobalApi()

/* ------------------------------------------------------------------ *
 * window.__toolBridge —— Deprecated 兼容垫片
 * ------------------------------------------------------------------ */

const toolBridge = {
  version: BRIDGE_VERSION,

  get ready() {
    return isReady()
  },

  getEnv,

  getUsers() {
    return request('getUsers', [])
  },

  onTheme,

  onEvent(name, cb) {
    return subscribe(String(name || ''), cb)
  },

  log(level, message) {
    return request('log', [String(level || 'info'), String(message == null ? '' : message)])
  },

  emitEvent,

  requestClose() {
    return request('closeTool', [])
  }
}

if (typeof window !== 'undefined') {
  if (!window.__toolBridge) {
    window.__toolBridge = toolBridge
  }
  if (!window.tool7fa4) {
    window.tool7fa4 = tool7fa4
  }
}

export {
  tool7fa4,
  toolBridge,
  api,
  ToolError,
  TOOL_ERROR_CODES,
  BRIDGE_VERSION,
  PROTOCOL_VERSION,
  request,
  initBridge
}
export default tool7fa4
