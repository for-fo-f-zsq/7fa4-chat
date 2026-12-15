// 7fa4-chat-server 运行配置（环境变量可覆盖默认值）
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function envInt(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function loadConfig() {
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data')
  return {
    root: ROOT,
    host: process.env.HOST || '127.0.0.1',
    port: envInt('PORT', 8090),
    serverId: (process.env.SERVER_ID || 'forfof-chat').trim(),
    serverName: (process.env.SERVER_NAME || 'Forfof Chat').trim(),
    publicOrigin: (process.env.PUBLIC_ORIGIN || '').replace(/\/+$/, ''),
    dataDir,
    dbPath: process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(dataDir, 'chat.db'),
    uploadsDir: process.env.UPLOADS_DIR ? path.resolve(process.env.UPLOADS_DIR) : path.join(dataDir, 'uploads'),
    packagesDir: process.env.PACKAGES_DIR ? path.resolve(process.env.PACKAGES_DIR) : path.join(dataDir, 'packages'),
    // 网页版（PWA）构建产物目录：由本服务在 /web/ 下静态托管
    webDir: process.env.WEB_DIR ? path.resolve(process.env.WEB_DIR) : path.join(ROOT, 'web'),
    // 对齐 oj_web 滑动窗口口径：60s 内最多 100 token
    tokenCount: envInt('TOKEN_COUNT', 100),
    timeLimit: envInt('TIME_LIMIT', 60),
    lengthLimit: envInt('LENGTH_LIMIT', 102400),
    fileLimit: envInt('FILE_LIMIT', 10 * 1024 * 1024),
    sessionTtlSec: envInt('SESSION_TTL_SEC', 30 * 24 * 3600),
    cookieName: process.env.COOKIE_NAME || 'login',
    secureCookie: process.env.SECURE_COOKIE === '1',
    // 注意 /7fa4-chat/ 必须带尾斜杠：官网对 /7fa4-chat（无斜杠）的 308 归一化会丢掉查询串，
    // 导致 weburl 参数在浏览器里丢失；直接指向带斜杠的 URL 可避免多一跳。
    rootRedirect: (process.env.ROOT_REDIRECT || 'https://jx.7fa4.cn:8888/7fa4-chat/?weburl=https://chat.forfof.cloud/web').trim(),
    caps: ['files', 'users'],
  }
}
