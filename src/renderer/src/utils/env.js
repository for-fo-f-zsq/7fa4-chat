// 运行环境、站点 URL、版本比较、字体大小与非桌面壳更新检查
// 平台判定函数统一委托给 ../platform/capabilities.js，本文件保留向后兼容的薄封装导出。
import { store } from '../store.js'
import {
  isWebBuild,
  isWebBrowser,
  isSelfHostedWeb,
  isAndroidShell,
  isElectronShell,
  isDesktopShell,
} from '../platform/capabilities.js'

export {
  isWebBuild,
  isWebBrowser,
  isSelfHostedWeb,
  isAndroidShell,
  isElectronShell,
  isDesktopShell,
}

const DEFAULT_API_URL = 'https://jx.7fa4.cn'
const GITLAB_PROJECT_PATH = 'student-archive/7fa4-chat'
const OFFICIAL_SITE_PATH = '/7fa4-chat/'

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
