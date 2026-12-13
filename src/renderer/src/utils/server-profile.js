// 多后端（Server Profile）官方判定（渲染层副本）。
// 逻辑与 src/main/server-profile.js 保持一致：jx.7fa4.cn / in.7fa4.cn 同属官方 '7fa4-oj'。
// 注意：这里是纯函数，不依赖 Node；主进程那份仍是唯一权威，两边改动要同步。

export const DEFAULT_OJ_URL = 'https://jx.7fa4.cn'
export const DEFAULT_OJ_BASE_URL = 'https://jx.7fa4.cn:8888'
export const OFFICIAL_SERVER_ID = '7fa4-oj'
export const OFFICIAL_HOSTS = new Set(['jx.7fa4.cn', 'in.7fa4.cn'])

function parseUrlSafe(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  try {
    return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`)
  } catch {
    return null
  }
}

/** 是否官方 7FA4 OJ 后端（users.7c 只对官方后端有效） */
export function isOfficialOjUrl(raw) {
  const u = parseUrlSafe(raw)
  return !!(u && OFFICIAL_HOSTS.has(u.hostname.toLowerCase()))
}

/** 规范化用户填入的后端 URL：官方 OJ 自动升级 https；自定义保留显式协议与端口 */
export function normalizeServerUrl(raw) {
  const u = parseUrlSafe(raw)
  if (!u) return DEFAULT_OJ_URL
  const host = u.hostname.toLowerCase()
  if (OFFICIAL_HOSTS.has(host)) return `https://${host}`
  const proto = u.protocol === 'http:' ? 'http:' : 'https:'
  return `${proto}//${u.host}`.replace(/\/+$/, '')
}

/** 由 URL 推导 serverId（与主进程 deriveServerIdFromUrl 同名同义） */
export function deriveServerIdFromUrl(raw) {
  if (isOfficialOjUrl(raw)) return OFFICIAL_SERVER_ID
  const u = parseUrlSafe(raw)
  if (!u) return OFFICIAL_SERVER_ID
  const hostWithPort = u.port ? `${u.hostname}_${u.port}` : u.hostname
  return hostWithPort.toLowerCase().replace(/[^a-z0-9._-]/g, '_').slice(0, 64) || OFFICIAL_SERVER_ID
}
