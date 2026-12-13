// 网页版启动引导：只在 web 构建里被 src/main.js 动态 import。
//
// 注意加载顺序：必须先装 window.api（web-api），因为很多模块在 import 期就会读
// window.api 上的方法（如 useChatLifecycle 挂载时的 loadSetting）；再装引擎后端。
// 两者都发生在 createApp/mount 之前，所以 Vue 组件拿到的都是最终实现。

import { installWebApi, chatDbMessageCount } from './web-api.js'
import { createWebEngine } from '../engine/web-engine.js'
import { setEngineBackend } from '../engine/bridge.js'

/**
 * 解析 Android Capacitor 下的真实 OJ 服务器根地址（默认 https://jx.7fa4.cn:8888）。
 * 每次请求动态读取 localStorage 里的 apiUrl，用户在登录页切换站点后立即生效。
 */
export function resolveAndroidBaseUrl() {
  let raw = 'https://jx.7fa4.cn'
  try {
    const obj = JSON.parse(localStorage.getItem('7fa4_setting') || '{}')
    if (obj && typeof obj.apiUrl === 'string' && obj.apiUrl.trim()) raw = obj.apiUrl.trim()
  } catch {}
  raw = raw.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`
  try {
    const u = new URL(raw)
    if (!u.port && /^(jx|in)\.7fa4\.cn$/i.test(u.hostname)) u.port = '8888'
    return u.origin
  } catch {
    return raw
  }
}

/**
 * 安装网页版/Android Capacitor 运行时（window.api + 浏览器引擎后端）。
 * @param {object} [opts]
 * @param {boolean} [opts.android] 为 true 时按 Android 原生壳标记并指向真实 OJ baseUrl
 * @returns {object} 引擎实例，便于调试或单测直接操作。
 */
export function installWebRuntime({ android = false } = {}) {
  installWebApi(android ? { platform: 'android', isNative: true } : { platform: 'web', isNative: false })
  const engine = createWebEngine(android ? {
    getBaseUrl: resolveAndroidBaseUrl,
    // 本地库为空（首次安装 / 清数据）才全量首爬；之后启动用缓存 + 轻量增量。
    fullCrawl: async () => (await chatDbMessageCount()) === 0,
  } : undefined)
  setEngineBackend(engine)
  // 暴露给控制台排查用；不参与任何业务逻辑。
  if (typeof window !== 'undefined') window.__7FA4_WEB_ENGINE__ = engine
  return engine
}
