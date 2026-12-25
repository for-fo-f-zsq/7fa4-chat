// 统一平台能力与运行时画像注册表（单一事实来源）。
//
// 职责：
// 1. 运行时画像 getRuntimeProfile()：区分 'electron' | 'android' | 'web' | 'self-hosted-web'，
//    并推导 isNative、authMode、baseUrlMode。
// 2. 宿主静态能力 getHostCapabilities()：声明 16 项 HostCapabilities。
// 3. 生效能力 resolveEffectiveCapabilities() / useCapabilities()：合并宿主能力与服务端协商能力
//    （store.serverCaps / store.fileLimit / store.tokenLimit），给出可直接用于 gating 的派生字段。
//
// 本模块所有核心函数均为纯函数（可通过 ctx 参数注入 window/location/webBuild），
// 不做顶层副作用，方便 Node 单测在无 Electron/浏览器全局环境下直接 import。
import { computed } from 'vue'
import { store } from '../store.js'

const OFFICIAL_OJ_HOST_RE = /^(jx|in)\.7fa4\.cn$/i
const DEFAULT_MAX_MSG_BYTES = 102400 // 与 src/main/engine/constants.js MAX_MSG_LENGTH 一致

function resolveWindow(ctx) {
  if (ctx && 'window' in ctx) return ctx.window || null
  return typeof window !== 'undefined' ? window : null
}

function resolveLocation(ctx) {
  if (ctx && 'location' in ctx) return ctx.location || null
  return typeof location !== 'undefined' ? location : null
}

/**
 * 网页版构建标记：由 vite.web.config.mjs 的 define 注入 true，桌面/安卓配置注入 false。
 * 用 typeof 兜底，保证桌面 bundle 与 Node 单测不会因未定义变量报错。
 */
export function isWebBuild(ctx) {
  if (ctx && typeof ctx.webBuild === 'boolean') return ctx.webBuild
  return typeof __7FA4_WEB_BUILD__ !== 'undefined' && __7FA4_WEB_BUILD__ === true
}

/**
 * 安卓壳：Capacitor Android 容器，或旧壳在引导脚本里注入 window.__7FA4_RPC__.platform === 'android'。
 */
export function isAndroidShell(ctx) {
  const win = resolveWindow(ctx)
  if (!win) return false
  const rpc = win.__7FA4_RPC__
  return (!!rpc && rpc.platform === 'android') || win.__7FA4_PLATFORM__ === 'android'
}

/** Electron 桌面壳（5.x 基座）：preload 通过 contextBridge 暴露 window.api 与 __7FA4_ELECTRON__。 */
export function isElectronShell(ctx) {
  const win = resolveWindow(ctx)
  return !!win && win.__7FA4_ELECTRON__ === true
}

/** 桌面壳：Electron 5.x；安卓/网页返回 false。 */
export function isDesktopShell(ctx) {
  const win = resolveWindow(ctx)
  if (!win) return false
  if (isAndroidShell(ctx)) return false
  return win.__7FA4_ELECTRON__ === true
}

/**
 * 是否运行在「网页版」运行时（与 Electron 桌面壳、Android 容器区分）。
 * 保持与历史 env.js 完全一致的判定优先级：
 *   1. 若 __7FA4_RPC__.platform === 'android'，绝不是纯浏览器；
 *   2. 构建期 __7FA4_WEB_BUILD__ === true 时直接按 web 语义；
 *   3. 否则看 __7FA4_WEB__ === true && __7FA4_NATIVE__ !== true && __7FA4_PLATFORM__ !== 'android'。
 */
export function isWebBrowser(ctx) {
  const win = resolveWindow(ctx)
  if (win && win.__7FA4_RPC__ && win.__7FA4_RPC__.platform === 'android') {
    return false
  }
  if (isWebBuild(ctx)) return true
  if (!win) return false
  return (
    win.__7FA4_WEB__ === true &&
    win.__7FA4_NATIVE__ !== true &&
    win.__7FA4_PLATFORM__ !== 'android'
  )
}

/**
 * 自建后端网页版：网页版不在官方 OJ 域名（jx/in.7fa4.cn）下。
 */
export function isSelfHostedWeb(ctx) {
  if (!isWebBrowser(ctx)) return false
  const loc = resolveLocation(ctx)
  if (!loc) return false
  return !OFFICIAL_OJ_HOST_RE.test(String(loc.hostname || ''))
}

/**
 * 推导运行时画像（纯函数）。
 * @param {object} [ctx] 可选注入 { window, location, webBuild }
 * @returns {{
 *   target: 'electron' | 'android' | 'web' | 'self-hosted-web',
 *   isNative: boolean,
 *   authMode: 'in-app' | 'oj-cookie' | 'self-hosted-cookie',
 *   baseUrlMode: 'configurable' | 'same-origin',
 * }}
 */
export function getRuntimeProfile(ctx) {
  let target = 'web'
  if (isElectronShell(ctx)) {
    target = 'electron'
  } else if (isAndroidShell(ctx)) {
    target = 'android'
  } else if (isSelfHostedWeb(ctx)) {
    target = 'self-hosted-web'
  } else if (isWebBrowser(ctx)) {
    target = 'web'
  }

  const isNative = target === 'electron' || target === 'android'
  const authMode =
    isNative
      ? 'in-app'
      : target === 'self-hosted-web'
        ? 'self-hosted-cookie'
        : 'oj-cookie'
  const baseUrlMode = isNative ? 'configurable' : 'same-origin'

  return { target, isNative, authMode, baseUrlMode }
}

/** 各 target 的静态宿主能力矩阵（Object.freeze 防止意外就地修改）。 */
export const HOST_CAPABILITIES_BY_TARGET = Object.freeze({
  electron: Object.freeze({
    localDb: true,
    fileUploadRpc: true,
    imageProxyCrossOrigin: true,
    backgroundSync: true,
    nativeNotifications: true,
    nativeTools: true,
    desktopWindow: true,
    autoUpdate: true,
    webstoreExport: false,
    fullCrawl: true,
    autoRelogin: true,
    hasExternalBrowser: true,
    hasBackButton: false,
    hasFileShare: false,
    hasNativeUpdateCheck: true,
    hasEncryptedCredentials: true,
  }),
  android: Object.freeze({
    localDb: true,
    fileUploadRpc: true,
    imageProxyCrossOrigin: true,
    backgroundSync: true,
    nativeNotifications: true,
    nativeTools: false,
    desktopWindow: false,
    autoUpdate: false,
    webstoreExport: false,
    fullCrawl: true,
    autoRelogin: true,
    hasExternalBrowser: true,
    hasBackButton: true,
    hasFileShare: true,
    hasNativeUpdateCheck: false,
    hasEncryptedCredentials: false,
  }),
  web: Object.freeze({
    localDb: false,
    fileUploadRpc: true,
    imageProxyCrossOrigin: false,
    backgroundSync: false,
    nativeNotifications: false,
    nativeTools: false,
    desktopWindow: false,
    autoUpdate: false,
    webstoreExport: true,
    fullCrawl: false,
    autoRelogin: false,
    hasExternalBrowser: false,
    hasBackButton: false,
    hasFileShare: false,
    hasNativeUpdateCheck: false,
    hasEncryptedCredentials: false,
  }),
  'self-hosted-web': Object.freeze({
    localDb: false,
    fileUploadRpc: true,
    imageProxyCrossOrigin: false,
    backgroundSync: false,
    nativeNotifications: false,
    nativeTools: false,
    desktopWindow: false,
    autoUpdate: false,
    webstoreExport: true,
    fullCrawl: false,
    autoRelogin: false,
    hasExternalBrowser: false,
    hasBackButton: false,
    hasFileShare: false,
    hasNativeUpdateCheck: false,
    hasEncryptedCredentials: false,
  }),
})

/**
 * 获取当前（或指定 target/profile/ctx 的）静态宿主能力表。
 * @param {string | { target?: string, window?: any, location?: any, webBuild?: boolean }} [targetOrCtx]
 */
export function getHostCapabilities(targetOrCtx) {
  let target
  if (typeof targetOrCtx === 'string') {
    target = targetOrCtx
  } else if (targetOrCtx && typeof targetOrCtx.target === 'string') {
    target = targetOrCtx.target
  } else {
    target = getRuntimeProfile(targetOrCtx).target
  }
  return HOST_CAPABILITIES_BY_TARGET[target] || HOST_CAPABILITIES_BY_TARGET.web
}

/**
 * 合并宿主静态能力与服务端协商字段，产出最终生效能力（纯函数）。
 * @param {object} [input]
 * @param {object} [input.profile]
 * @param {object} [input.host]
 * @param {string[]} [input.serverCaps]
 * @param {number} [input.fileLimit]
 * @param {object|null} [input.tokenLimit]
 * @param {boolean} [input.isMobile]
 */
export function resolveEffectiveCapabilities({
  profile,
  host,
  serverCaps = [],
  fileLimit = 0,
  tokenLimit = null,
  isMobile,
} = {}) {
  const resolvedProfile = profile || getRuntimeProfile()
  const resolvedHost = host || getHostCapabilities(resolvedProfile)
  const caps = Array.isArray(serverCaps) ? serverCaps : []
  const mobile = typeof isMobile === 'boolean' ? isMobile : resolvedProfile.target === 'android'

  const rawMsgLimit = Number(
    tokenLimit && (tokenLimit.length_limit ?? tokenLimit.lengthLimit ?? tokenLimit.maxMsgBytes),
  )
  const maxMsgBytes =
    Number.isFinite(rawMsgLimit) && rawMsgLimit > 0 ? rawMsgLimit : DEFAULT_MAX_MSG_BYTES

  const rawFileLimit = Number(fileLimit)
  const maxFileBytes =
    Number.isFinite(rawFileLimit) && rawFileLimit > 0 ? rawFileLimit : 0

  return {
    ...resolvedProfile,
    ...resolvedHost,
    serverCaps: caps,
    canUploadFiles: caps.includes('files') && !!resolvedHost.fileUploadRpc,
    canFetchUsers: caps.includes('users'),
    canProxyCrossOriginImage: !!resolvedHost.imageProxyCrossOrigin,
    hasTools: !!resolvedHost.nativeTools && !mobile,
    hasDesktopChrome: !!resolvedHost.desktopWindow,
    hasAutoUpdate: !!resolvedHost.autoUpdate,
    maxMsgBytes,
    maxFileBytes,
  }
}

/**
 * 读取当前时刻的生效能力快照（合并全局 store）。
 * @param {object} [opts] 可选覆盖 { profile, host, serverCaps, fileLimit, tokenLimit, isMobile, ctx }
 */
export function getEffectiveCapabilities(opts = {}) {
  const profile = opts.profile || getRuntimeProfile(opts.ctx)
  const host = opts.host || getHostCapabilities(profile)
  return resolveEffectiveCapabilities({
    profile,
    host,
    serverCaps: opts.serverCaps !== undefined ? opts.serverCaps : store.serverCaps,
    fileLimit: opts.fileLimit !== undefined ? opts.fileLimit : store.fileLimit,
    tokenLimit: opts.tokenLimit !== undefined ? opts.tokenLimit : store.tokenLimit,
    isMobile: opts.isMobile,
  })
}

/** 判断某项能力当前是否可用（支持 HostCapabilities 与派生 EffectiveCapabilities 键）。 */
export function hasCap(key, opts) {
  const eff = getEffectiveCapabilities(opts)
  return Boolean(eff[key])
}

/**
 * Vue 响应式能力组合函数：当 store.serverCaps / store.fileLimit / store.tokenLimit 变化时自动重算。
 */
export function useCapabilities(opts = {}) {
  const profile = getRuntimeProfile(opts.ctx)
  const host = getHostCapabilities(profile)
  const caps = computed(() =>
    resolveEffectiveCapabilities({
      profile,
      host,
      serverCaps: store.serverCaps,
      fileLimit: store.fileLimit,
      tokenLimit: store.tokenLimit,
      isMobile: opts.isMobile,
    }),
  )
  return {
    profile,
    host,
    caps,
    canUploadFiles: computed(() => caps.value.canUploadFiles),
    canFetchUsers: computed(() => caps.value.canFetchUsers),
    canProxyCrossOriginImage: computed(() => caps.value.canProxyCrossOriginImage),
    hasTools: computed(() => caps.value.hasTools),
    hasDesktopChrome: computed(() => caps.value.hasDesktopChrome),
    hasAutoUpdate: computed(() => caps.value.hasAutoUpdate),
    maxMsgBytes: computed(() => caps.value.maxMsgBytes),
    maxFileBytes: computed(() => caps.value.maxFileBytes),
    hasCap: (key) => Boolean(caps.value[key]),
  }
}
