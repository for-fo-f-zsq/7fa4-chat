// 网页版启动引导：只在 web 构建里被 src/main.js 动态 import。
//
// 注意加载顺序：必须先装 window.api（web-api），因为很多模块在 import 期就会读
// window.api 上的方法（如 useChatLifecycle 挂载时的 loadSetting）；再装引擎后端。
// 两者都发生在 createApp/mount 之前，所以 Vue 组件拿到的都是最终实现。

import { installWebApi } from './web-api.js'
import { createWebEngine } from '../engine/web-engine.js'
import { setEngineBackend } from '../engine/bridge.js'

/**
 * 安装纯浏览器网页版运行时（window.api + web-lite 引擎后端）。
 * @returns {object} 引擎实例，便于调试或单测直接操作。
 */
export function installWebRuntime() {
  installWebApi({ platform: 'web', isNative: false })
  const engine = createWebEngine({ strategy: 'web-lite' })
  setEngineBackend(engine)
  // 暴露给控制台排查用；不参与任何业务逻辑。
  if (typeof window !== 'undefined') window.__7FA4_WEB_ENGINE__ = engine
  return engine
}
