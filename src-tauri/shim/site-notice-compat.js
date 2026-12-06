/* 7FA4 Tauri 版站内通知窗兼容层（经典脚本，document start 由 Rust 注入）。
 *
 * 旧桌面壳版该页面靠 preload 暴露 window.siteNotice（ipcRenderer 的 onState/markRead/confirmCheck/openJump/resize）。
 * Tauri 1.8 通过 `window.__TAURI__.event.listen` 收 `site-notice-state`、用 `window.__TAURI__.tauri.invoke('rpc', ...)` 发命令。
 */
(() => {
  'use strict'
  const stateListeners = new Set()
  const INVOKE_TIMEOUT_MS = 30000
  let lastState = null

  function emit(payload) {
    lastState = payload
    for (const cb of Array.from(stateListeners)) {
      try {
        cb(payload)
      } catch (err) {
        console.warn('[7fa4-site-notice] listener error:', err)
      }
    }
  }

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

  function hasContent(payload) {
    return !!payload && typeof payload === 'object' && Object.keys(payload).length > 0
  }

  function connect() {
    const listen =
      window.__TAURI__ && window.__TAURI__.event && typeof window.__TAURI__.event.listen === 'function'
        ? window.__TAURI__.event.listen.bind(window.__TAURI__.event)
        : null
    if (!listen) return
    listen('site-notice-state', (event) => {
      const payload = event && 'payload' in event ? event.payload : event
      if (hasContent(payload)) emit(payload)
    }).catch((err) => console.warn('[7fa4-site-notice] listen site-notice-state failed:', err))
  }

  window.siteNotice = {
    onState(callback) {
      if (typeof callback !== 'function') return () => {}
      stateListeners.add(callback)
      if (lastState) {
        try {
          callback(lastState)
        } catch (err) {
          console.warn('[7fa4-site-notice] listener error:', err)
        }
      }
      return () => stateListeners.delete(callback)
    },
    markRead(id) {
      post('site-notice-cmd', { payload: { type: 'noticed', id } })
    },
    confirmCheck(id) {
      post('site-notice-cmd', { payload: { type: 'checked', id } })
    },
    openJump(url) {
      post('site-notice-cmd', { payload: { type: 'jump', url } })
    },
    resize(height) {
      const value = Number(height)
      if (!Number.isFinite(value) || value <= 0) return
      post('site-notice-resize', { height: value })
    },
  }

  let connected = false
  function initBridge() {
    if (connected) return
    const hasTauri =
      window.__TAURI__ &&
      ((window.__TAURI__.tauri && typeof window.__TAURI__.tauri.invoke === 'function') ||
        (window.__TAURI__.event && typeof window.__TAURI__.event.listen === 'function'))
    if (!hasTauri) return
    connected = true
    post('site-notice-get-state', {}).then((data) => {
      if (data && hasContent(data.state)) emit(data.state)
    })
    connect()
  }
  initBridge()
  if (!connected) {
    window.addEventListener('DOMContentLoaded', initBridge, { once: true })
  }
})()
