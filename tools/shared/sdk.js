/**
 * tools/shared/sdk.js —— 7FA4-Chat 工具插件 SDK v2 入口
 *
 * 使用方式：
 *   1. 在打包工具（Vite）项目中：`import tool7fa4, { ToolError } from '../../shared/sdk.js'`
 *   2. 在纯静态 HTML 工具中：如果工具运行在 7FA4-Chat 工具窗口内，
 *      宿主会通过 `window.tool7fa4` 提供统一 v2 SDK。
 */
export {
  tool7fa4,
  toolBridge,
  api,
  ToolError,
  TOOL_ERROR_CODES,
  BRIDGE_VERSION,
  PROTOCOL_VERSION,
  request,
  initBridge,
  default
} from './bridge-client.js'
