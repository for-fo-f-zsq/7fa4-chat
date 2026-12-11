// Electron 桌面壳（5.x 基座）启动引导：只在 src/renderer/src/main.js 检出 window.__7FA4_ELECTRON__ 时动态 import。
//
// 分工：
// - window.api：由 src/preload/index.js 的 contextBridge 注入（原生窗口/文件/剪贴板/存储/通知/更新），
//   与 5.0.0 的桌面端 shim 暴露的方法名一致，渲染层无需感知外壳差异。
// - window.api.engine：同一 preload 注入的引擎传输（invoke('rpc',…) / listen(name,cb)），
//   引擎实例跑在主进程 src/main/engine/**，渲染层经 IPC（engine:rpc / engine:event:*）通信。
//
// 注意：Electron 下绝不能注入浏览器后端（web-engine），否则 bridge.js 的 engineEnv()
// 会优先落到浏览器 fetch 而不是主进程 IPC。web-engine 只在网页版由 web-bootstrap.js 注入。

/**
 * 安装 Electron 桌面壳运行时：壳标记 + 排查日志。
 * 引擎传输由 preload 的 window.api.engine 提供，此处不做任何后端注入。
 */
export function installElectronRuntime() {
  document.documentElement.classList.add('electron-shell')
  console.log('[electron] 桌面壳运行时已就绪（引擎走主进程 IPC：engine:rpc / engine:event:*）')
}
