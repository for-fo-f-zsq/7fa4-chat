// Android Capacitor 启动引导：安装 android-api + android-full 策略的 web-engine。

import { installAndroidApi, imageProxyFetch } from './android-api.js'
import {
  chatDbMessageCount,
  loadBaselines,
  saveBaselines,
  clearBaselines,
} from './chat-store-idb.js'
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

const androidBaselineStorage = {
  load: (uid) => loadBaselines(uid, { isEnabled: () => true }),
  save: (uid, baselines) => saveBaselines(uid, baselines, { isEnabled: () => true }),
  clear: (uid) => clearBaselines(uid, { isEnabled: () => true }),
}

/**
 * 安装 Android Capacitor 运行时（window.api + android-full 引擎后端）。
 * @returns {object} 引擎实例
 */
export function installAndroidRuntime() {
  let engineRef = null
  installAndroidApi({
    onAppStateChange: (isActive) => {
      try {
        engineRef?.rpc?.('oj-set-visibility', { visible: !!isActive })
      } catch {}
    },
  })
  const engine = createWebEngine({
    strategy: 'android-full',
    getBaseUrl: resolveAndroidBaseUrl,
    // 本地库为空（首次安装 / 清数据）才全量首爬；之后启动用缓存 + 轻量增量。
    fullCrawl: async () => (await chatDbMessageCount({ isEnabled: () => true })) === 0,
    baselineStorage: androidBaselineStorage,
    imageProxyFetch,
  })
  engineRef = engine
  setEngineBackend(engine)
  if (typeof window !== 'undefined') window.__7FA4_WEB_ENGINE__ = engine
  return engine
}
