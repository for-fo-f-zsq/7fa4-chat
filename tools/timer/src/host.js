/**
 * 宿主适配层：把 timer 引擎用到的「工具 SDK」形状映射到 Electron 5.0.0 的
 * tools/shared/bridge-client.js（tool:init + MessageChannel RPC）。
 *
 * 早期桌面壳迁移版里 timer 曾通过 TP2 工具 SDK 访问：
 *   - tool.ready                       → 等宿主握手完成
 *   - tool.supports('ext.timer.float.open') → 探测悬浮窗能力
 *   - tool.call('ext.timer.float.*', …)     → 悬浮窗打开/关闭/配置
 *   - tool.on('ext.timer.float.*', cb)      → 悬浮窗命令 / 关闭 / 拖动事件
 *   - tool.storage.get/set                  → 工具私有持久化
 *   - tool.notify('ext.timer.float.update') → 单向推送悬浮窗状态
 *
 * Electron 侧的换算：
 *   - tool.ready  → window.tool7fa4.getInit()（bridge-client 暴露的握手 Promise）
 *   - tool.storage → window.tool7fa4.storage（storageGet/Set/Remove/Clear，失败回落 localStorage）
 *   - tool.call   → window.api.call(method, [payload])（通用 RPC；method 名去掉 ext. 前缀转驼峰）
 *   - tool.notify → window.__toolBridge.emitEvent(name, data)（单向 evt 帧）
 *   - tool.on     → window.__toolBridge.onEvent(name, cb)（宿主→工具事件订阅）
 *   - tool.supports('ext.timer.float.open') → 恒为 false：
 *     Electron 5.0.0 的 src/renderer/src/tools/tool-bridge-host.js 不再暴露 timer-float
 *     相关方法/IPC（宿主只提供 getUsers/storage/files/clipboard/window/chat 等），
 *     所以计时器悬浮窗在 Electron 下自动降级隐藏（UI 由 timer.floatSupported 控制），
 *     计时主体功能不受影响。等宿主补回 timerFloat* 方法后，把 supports 改成探测即可。
 */

const FLOAT_RPC_MAP = {
  'ext.timer.float.open': 'timerFloatOpen',
  'ext.timer.float.close': 'timerFloatClose',
  'ext.timer.float.updateConfig': 'timerFloatUpdateConfig',
  'ext.timer.float.isOpen': 'timerFloatIsOpen'
}

export function createTimerHost() {
  const bridge = typeof window !== 'undefined' ? window.__toolBridge : null
  const sdk = typeof window !== 'undefined' ? window.tool7fa4 : null
  const api = typeof window !== 'undefined' ? window.api : null

  return {
    /** 宿主握手：bridge-client 的 getInit() 在 tool:init 后 resolve */
    ready: sdk && typeof sdk.getInit === 'function' ? sdk.getInit() : Promise.resolve(),

    /** 能力探测：Electron 5.0.0 宿主暂未实现悬浮窗扩展 */
    supports: () => false,

    /** 通用 RPC：TP2 的 ext.* 方法名映射成 Electron 宿主方法名 */
    call(method, payload) {
      if (!api || typeof api.call !== 'function') return Promise.reject(new Error('[timer] window.api 不可用'))
      const rpc = FLOAT_RPC_MAP[method] || method
      return api.call(rpc, [payload])
    },

    /** 单向事件（悬浮窗状态推送）；宿主未实现时为安全空操作 */
    notify(name, data) {
      if (bridge && typeof bridge.emitEvent === 'function') {
        try {
          return bridge.emitEvent(name, data)
        } catch {
          return false
        }
      }
      return false
    },

    /** 宿主事件订阅；Electron 侧仅 action/theme 等标准事件可用 */
    on(name, cb) {
      if (bridge && typeof bridge.onEvent === 'function') return bridge.onEvent(name, cb)
      return () => {}
    },

    /** 工具私有持久化：落到宿主的 tool-data/<id>/storage.json（不可用时回落 localStorage） */
    storage: sdk && sdk.storage ? sdk.storage : null
  }
}
