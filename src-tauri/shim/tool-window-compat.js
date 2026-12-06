/* 7FA4 Tauri 版工具宿主页兼容层（经典脚本，document start 由 Rust 注入）。
 *
 * 工具页（dist/tool-window.html → tool-bridge-host）依赖 window.api 的
 * getToolWindowInit 等。Rust 建工具窗时注入 `window.__7FA4_TOOL_META__`（toolId 等），
 * 这里把需要窗口身份的调用覆盖成带 toolId 的 Tauri 1.8 `invoke('rpc', ...)`。
 *
 * 其余 window.api 方法仍由 api-shim 提供（本脚本在 shim 之后注入）。
 */
(() => {
  'use strict'
  const meta = window.__7FA4_TOOL_META__ || null
  const api = window.api
  if (!api) return

  const INVOKE_TIMEOUT_MS = 30000
  function post(method, args) {
    const tauriInvoke =
      window.__TAURI__ && window.__TAURI__.tauri && typeof window.__TAURI__.tauri.invoke === 'function'
        ? window.__TAURI__.tauri.invoke.bind(window.__TAURI__.tauri)
        : null
    if (!tauriInvoke) return Promise.resolve(null)
    let timer = null
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), INVOKE_TIMEOUT_MS)
    })
    return Promise.race([
      Promise.resolve().then(() => tauriInvoke('rpc', { method, args: args || {} })),
      timeoutPromise,
    ])
      .then((data) => {
        if (timer) clearTimeout(timer)
        return data
      })
      .catch(() => {
        if (timer) clearTimeout(timer)
        return null
      })
  }

  if (meta && meta.id) {
    // 对齐旧桌面壳 `getInitMetaForSender`：按 toolId 返回 init 元数据 + themeSetting。
    api.getToolWindowInit = function getToolWindowInit() {
      return post('tool-window-get-init', { toolId: meta.id })
    }
    api.getCachedToolMeta = function getCachedToolMeta() {
      return meta
    }
  }
})()
