/**
 * tools/shared/sdk.js —— 7FA4-Chat 工具插件 SDK 入口
 *
 * 使用方式：
 *   1. 在打包工具（Vite）项目中：`import tool7fa4 from '../../shared/sdk.js'`
 *   2. 在纯静态 HTML 工具中：如果工具运行在 7FA4-Chat 工具窗口内，
 *      宿主会自动注入 `window.tool7fa4`（也可直接拷贝或引入本文件）。
 */
export { tool7fa4, toolBridge, api, default } from './bridge-client.js'
