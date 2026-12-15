// 运行环境、站点 URL、版本比较、字体大小与非桌面壳更新检查
import { store } from '../store.js'

const DEFAULT_API_URL = 'https://jx.7fa4.cn'
const GITLAB_PROJECT_PATH = 'student-archive/7fa4-chat'
const OFFICIAL_SITE_PATH = '/7fa4-chat/'

/**
 * 网页版构建标记：由 vite.web.config.mjs 的 define 注入 true，桌面配置注入 false。
 * 用 typeof 兜底，保证桌面 bundle（以及直接用 node 跑单测）里不会因为未定义变量而报错。
 */
export function isWebBuild() {
  return typeof __7FA4_WEB_BUILD__ !== 'undefined' && __7FA4_WEB_BUILD__ === true
}

/**
 * 是否运行在「网页版」运行时（与 Electron 桌面壳、Android 容器区分）。
 *
 * 三重标记缺一不可：网页壳标记必须存在，且不是 Electron 桌面壳，也不是 Android 容器 ——
 * 旧 Android 壳同样带 __7FA4_WEB__，但它有原生文件/通知能力，不能按纯浏览器降级。
 * 构建期常量优先：web 产物里即使脚本尚未执行到 web-bootstrap，也能立即按 web 语义渲染。
 */
export function isWebBrowser() {
  // 安卓壳虽然也是「WebView 加载本地 HTTP 源」，但它有原生壳能力（窗口/文件/通知/后台服务），
  // 不能按纯浏览器降级：工具中心、桌面更新等入口必须保留。RPC 引导脚本先于应用 bundle 执行，
  // 因此这里能立刻拿到 __7FA4_RPC__.platform。
  if (
    typeof window !== 'undefined' &&
    window.__7FA4_RPC__ &&
    window.__7FA4_RPC__.platform === 'android'
  ) {
    return false
  }
  if (isWebBuild()) return true
  if (typeof window === 'undefined') return false
  return (
    window.__7FA4_WEB__ === true &&
    window.__7FA4_NATIVE__ !== true &&
    window.__7FA4_PLATFORM__ !== 'android'
  )
}

/**
 * 自建后端网页版：网页版不在官方 OJ 域名（jx/in.7fa4.cn）下。
 *
 * 官方 OJ 的网页版没有应用内登录，登录/退出由 OJ 的 /login 页面管理（同域 cookie）；
 * 自建后端（如 https://chat.forfof.cloud/web/）没有 OJ 的 /login 页面，
 * 必须在应用内用自建账号走 /api/login，因此登录/退出流程按这个函数分流。
 */
export function isSelfHostedWeb() {
  if (!isWebBrowser() || typeof location === 'undefined') return false
  return !/^(jx|in)\.7fa4\.cn$/i.test(location.hostname)
}

/**
 * 安卓壳：WebView 加载本地 HTTP 源，由 Android 壳在页面引导脚本里注入
 * window.__7FA4_RPC__ = { platform: 'android', base, version }。
 * 桌面 Electron 主窗有 window.api 与 __7FA4_ELECTRON__，网页版两者都没有。
 */
export function isAndroidShell() {
  if (typeof window === 'undefined') return false
  const rpc = window.__7FA4_RPC__
  return (!!rpc && rpc.platform === 'android') || window.__7FA4_PLATFORM__ === 'android'
}

/** Electron 桌面壳（5.x 基座）：preload 通过 contextBridge 暴露 window.api 与 __7FA4_ELECTRON__。 */
export function isElectronShell() {
  return typeof window !== 'undefined' && window.__7FA4_ELECTRON__ === true
}

/** 桌面壳：Electron 5.x；安卓/网页返回 false。 */
export function isDesktopShell() {
  if (typeof window === 'undefined') return false
  if (isAndroidShell()) return false
  return window.__7FA4_ELECTRON__ === true
}

/** 当前选择的 API 源站（含协议，去掉末尾斜杠） */
function currentApiOrigin() {
  // 网页版与 OJ 站点同源部署（/7fa4-chat/web/）：所有 /chat、/api 请求必须走 location.origin，
  // 否则用户设置里残留的桌面端 apiUrl 会把请求打到别的域名，跨域会丢掉登录 Cookie。
  if (isWebBrowser() && typeof location !== 'undefined') {
    // 只取「协议 + 主机名」，不带端口：GitLab API / 更新包下载固定走 `:9080`（见 gitlabWebBase），
    // 公开站点 URL 由 officialSiteUrl() 用带端口的 location.origin 单独拼。
    return `${location.protocol}//${location.hostname}`
  }
  const raw = String(store.setting?.apiUrl || DEFAULT_API_URL).trim().replace(/\/+$/, '')
  // 官方站点 / GitLab / 反馈 / 赞助等入口只认官方 OJ 镜像（jx / in），切到自建后端时不能被带偏
  if (/^https?:\/\/(jx|in)\.7fa4\.cn$/i.test(raw)) {
    return raw.replace(/^http:\/\//i, 'https://')
  }
  return DEFAULT_API_URL
}

export function gitlabWebBase() {
  return `${currentApiOrigin()}:9080`
}

export function gitlabProjectUrl() {
  return `${gitlabWebBase()}/projects/886`
}

export function gitlabIssuesUrl() {
  return `${gitlabWebBase()}/${GITLAB_PROJECT_PATH}/-/issues`
}

export function gitlabPackagesUrl() {
  return `${gitlabWebBase()}/${GITLAB_PROJECT_PATH}/-/packages`
}

export function gitlabRawUrl(path) {
  return `${gitlabWebBase()}/${GITLAB_PROJECT_PATH}/-/raw/master/${String(path).replace(/^\/+/, '')}`
}

export function officialSiteUrl() {
  // 网页版就部署在官网站点的 /7fa4-chat/ 子路径下，直接跟随当前 origin；桌面端才拼 :8888。
  if (isWebBrowser() && typeof location !== 'undefined' && location.origin) {
    return `${location.origin}${OFFICIAL_SITE_PATH}`
  }
  return `${currentApiOrigin()}:8888${OFFICIAL_SITE_PATH}`
}

export function officialDownloadUrl() {
  return `${officialSiteUrl()}#downloads`
}

export function feedbackApiUrl() {
  return `${officialSiteUrl()}api/feedback`
}

export function feedbackPageUrl(platform, version) {
  const base = `${officialSiteUrl()}feedback/`
  const qs = new URLSearchParams()
  if (platform) qs.set('platform', platform)
  if (version) qs.set('version', version)
  const q = qs.toString()
  return q ? `${base}?${q}` : base
}

/** 版本号比较：返回 1（a>b）/ 0 / -1 */
export function compareVersion(a, b) {
  const pa = String(a || '').split('.').map(Number)
  const pb = String(b || '').split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

export function applyFontSize(size) {
  const root = document.documentElement
  root.style.setProperty('--font-size-base', size + 'px')
  root.style.setProperty('--font-size-small', size - 2 + 'px')
  root.style.setProperty('--font-size-large', size + 2 + 'px')
}
