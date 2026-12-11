// Electron 桌面壳（5.x 基座）启动引导：只在 app/main.js 检出 window.__7FA4_ELECTRON__ 时动态 import。
//
// 分工（P0 临时形态，P1 会替换）：
// - window.api：由 src/preload/index.js 的 contextBridge 注入（原生窗口/文件/剪贴板/存储/通知/更新），
//   与 5.0.0 的 Tauri shim 暴露的方法名一致，渲染层无需感知外壳差异。
// - 引擎后端：暂用 app/engine/web-engine.js（浏览器侧实现）：渲染层 origin 就是主进程本地服务，
//   /chat、/api 等相对请求经 http-proxy-middleware 代理到 OJ，cookie 与 4.0.3 行为一致。
//   P1 目标：把这套引擎下沉到主进程 JS，通过 IPC RPC/事件替代（提高稳定性和后台能力）。

import { createWebEngine } from '../engine/web-engine.js'
import { setEngineBackend } from '../engine/bridge.js'

/**
 * 安装 Electron 桌面壳运行时（window.api 已由 preload 提供，这里只装引擎后端）。
 * @returns {object} 引擎实例，便于控制台排查。
 */
export function installElectronRuntime() {
  document.documentElement.classList.add('electron-shell')
  const engine = createWebEngine()
  setEngineBackend(engine)
  if (typeof window !== 'undefined') window.__7FA4_ELECTRON_ENGINE__ = engine
  console.log('[electron] 引擎后端已注入（web-engine 浏览器实现；P1 将下沉主进程）')
  return engine
}
