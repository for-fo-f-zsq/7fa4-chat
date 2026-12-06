/**
 * 官网构建入口（服务器自动部署固定调用 npm run site:build）。
 *
 * 网页端 SPA 已随桌面端统一迁移到 Rust 后端，旧的纯浏览器版本暂时下线，
 * 这里只负责构建官网主页；以后新增网页子应用时在此追加步骤即可。
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const res = spawnSync(process.execPath, [resolve(root, 'scripts/web/build-site-home.mjs')], {
  cwd: root,
  stdio: 'inherit'
})
if (res.error) {
  console.error(`[site:build] 启动构建失败: ${res.error.message}`)
  process.exit(1)
}
process.exit(res.status ?? 1)
