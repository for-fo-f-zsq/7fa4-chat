/**
 * 计时器工具入口（Electron 5.0.0 独立工具包版）。
 *
 * 与旧 4.0.3 入口的差异：
 *   - 源码不再从 src/renderer/src/views/tools/timer/ 引用（该目录随 5.0.0 迁移已删除）；
 *   - 本工具自带 src/** 全部源码（Vue 组件 / 计时引擎 / 持久化 / 声音资源），
 *     通过 tools/shared 的 bridge-client 与宿主通信，可独立构建成静态包；
 *   - 宿主能力（用户快照、storage、悬浮窗）统一经 src/host.js 适配，
 *     计时引擎模块求值期不再直接访问 window.api。
 *
 * 注意：bridge-client 必须第一个 import —— 它负责在 tool:init 到达前装好
 * window.api / window.__toolBridge / window.tool7fa4，并把 RPC 调用排队 flush。
 */
import '../../shared/bridge-client.js'
import '../../shared/tool-base.css'

import { createApp } from 'vue'
import TimerTool from './TimerTool.vue'
import { initTimer } from './timerStore.js'
import { createTimerHost } from './host.js'
import { initUsers } from './users.js'

// 先挂载：模板只读 timer 的响应式默认值，宿主数据就绪后自动刷新。
createApp(TimerTool).mount('#app')

// 用户名单（选人下拉）与计时引擎初始化互不依赖，并行发起。
initUsers()

initTimer(createTimerHost()).catch((error) => {
  // 宿主不可用（独立打开 / tool:init 超时）时退化为纯本地计时，不阻塞 UI。
  console.warn('[timer] 宿主初始化失败，退化为本地计时：', error)
})
