/**
 * 网页版构建：vite build（config/vite.web.config.mjs）→ out/web/
 * 用法：
 *   node scripts/web/build-web-app.mjs                 # 构建到 out/web/
 *   node scripts/web/build-web-app.mjs --copy-to-site  # 构建并原子同步到 site/public/web/
 *
 * 直接 node 起 vite 的 bin（不走 npx/.cmd）：Windows/Linux 下更稳，也不依赖 PATH。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, statSync, rmSync, cpSync, renameSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const outDir = resolve(root, 'out/web')
const viteBin = resolve(root, 'node_modules/vite/bin/vite.js')

if (!existsSync(viteBin)) {
  console.error('[build-web] 找不到 vite：' + viteBin + '（先 npm install）')
  process.exit(1)
}

const r = spawnSync(process.execPath, [viteBin, 'build', '--config', 'config/vite.web.config.mjs'], {
  cwd: root,
  stdio: 'inherit'
})
if (r.error) {
  console.error('[build-web] 启动 vite 失败：' + r.error.message)
  process.exit(1)
}
if (r.status !== 0) process.exit(r.status ?? 1)

const index = join(outDir, 'index.html')
if (!existsSync(index)) {
  console.error('[build-web] 产物缺失：' + index)
  process.exit(1)
}

// 裁剪非 woff2 字体（与 scripts/desktop/prune-renderer-assets.mjs / scripts/android/build-android-assets.mjs 一致）
// 规则：同 base 字体若同时存在 .woff2，则删除 .woff / .ttf / .eot / .svg；
//       无 .woff2 同名的字体（如 KaTeX_Size3-Regular）予以保留。
function pruneNonWoff2Fonts(assetsDir) {
  if (!existsSync(assetsDir)) return
  const files = readdirSync(assetsDir)
  const HASHED = /^(?<base>.+)-[A-Za-z0-9_-]{8}\.(?<ext>[a-z0-9]+)$/
  const byBase = new Map()
  for (const f of files) {
    const m = HASHED.exec(f)
    if (!m) continue
    const { base, ext } = m.groups
    if (!/^(KaTeX_|fa-)/.test(base)) continue
    if (!byBase.has(base)) byBase.set(base, new Map())
    byBase.get(base).set(ext, f)
  }
  const DROP_EXTS = ['woff', 'ttf', 'eot', 'svg']
  let removed = 0
  let bytes = 0
  for (const [, exts] of byBase) {
    if (!exts.has('woff2')) continue
    for (const ext of DROP_EXTS) {
      const name = exts.get(ext)
      if (!name) continue
      const p = join(assetsDir, name)
      bytes += statSync(p).size
      rmSync(p, { force: true })
      removed++
    }
  }
  const basesWithWoff2 = [...byBase.keys()].filter((b) => byBase.get(b).has('woff2'))
  const suspected = files.filter((f) => {
    if (!/^(KaTeX_|fa-)/.test(f) || !/\.(woff|ttf|eot|svg)$/.test(f)) return false
    if (!existsSync(join(assetsDir, f))) return false
    const stem = f.replace(/\.[a-z0-9]+$/, '')
    return basesWithWoff2.some((b) => stem.startsWith(`${b}-`))
  })
  if (suspected.length) {
    console.warn(
      `[build-web] 漏删 ${suspected.length} 个本可删除的非 woff2 字体：${suspected.slice(0, 4).join(', ')}`
    )
  }
  console.log(
    `[build-web] 删除 ${removed} 个非 woff2 字体文件，释放 ${(bytes / 1048576).toFixed(2)}MB`
  )
}
pruneNonWoff2Fonts(join(outDir, 'assets'))

console.log('[build-web] 完成：' + outDir)
console.log('[build-web] index.html ' + statSync(index).size + ' B')

// PWA：把 web-pwa/（manifest + sw.js + icons）并进产物，并给 index.html 注入安装所需标签。
// 只影响网页版产物，桌面 Electron 与 Android WebView 的入口构建不受影响。
const webBase = (process.env.WEB_BASE || '/7fa4-chat/web/').replace(/\/?$/, '/')
const pwaDir = resolve(root, 'web-pwa')
if (existsSync(pwaDir)) {
  cpSync(pwaDir, outDir, { recursive: true })
  let html = readFileSync(index, 'utf8')
  if (!html.includes('manifest.webmanifest')) {
    const headTags = [
      '    <!-- PWA：可安装为独立窗口（iOS / Android 添加到主屏幕） -->',
      '    <link rel="manifest" href="' + webBase + 'manifest.webmanifest">',
      '    <link rel="apple-touch-icon" sizes="180x180" href="' + webBase + 'icons/apple-touch-icon-180.png">',
      '    <link rel="icon" type="image/png" sizes="192x192" href="' + webBase + 'icons/icon-192.png">',
      '    <meta name="theme-color" content="#F9FBFE">',
      '    <meta name="apple-mobile-web-app-capable" content="yes">',
      '    <meta name="mobile-web-app-capable" content="yes">',
      '    <meta name="apple-mobile-web-app-title" content="7FA4 Chat">',
      '    <meta name="apple-mobile-web-app-status-bar-style" content="default">',
      '    <meta name="application-name" content="7FA4 Chat">',
      '  </head>'
    ].join('\n')
    const swScript = [
      '    <script>',
      "      if ('serviceWorker' in navigator) {",
      '        window.addEventListener(\'load\', function () {',
      "          navigator.serviceWorker.register('" + webBase + "sw.js', { scope: '" + webBase + "' }).catch(function () {})",
      '        })',
      '      }',
      '    </script>',
      '  </body>'
    ].join('\n')
    html = html.replace('</head>', headTags).replace('</body>', swScript)
    writeFileSync(index, html)
    console.log('[build-web] 已注入 PWA manifest / 图标 / Service Worker 注册')
  }
  console.log('[build-web] 已并入 PWA 资源：' + pwaDir)
}

// 可选：同步产物进官网静态目录（使用 staging 目录切换，避免部署期间服务读到半成品）
if (process.argv.includes('--copy-to-site')) {
  const target = resolve(process.env.SITE_PUBLIC_WEB || resolve(root, 'site/public/web'))
  const parent = resolve(target, '..')
  if (!existsSync(parent)) {
    console.warn('[build-web] 跳过复制：目标父目录不存在 -> ' + target)
  } else {
    const staging = target + '.staging-' + process.pid
    const backup = target + '.bak-' + process.pid
    rmSync(staging, { recursive: true, force: true })
    rmSync(backup, { recursive: true, force: true })
    cpSync(outDir, staging, { recursive: true })
    if (existsSync(target)) renameSync(target, backup)
    try {
      renameSync(staging, target)
      rmSync(backup, { recursive: true, force: true })
    } catch (err) {
      if (!existsSync(target) && existsSync(backup)) renameSync(backup, target)
      rmSync(staging, { recursive: true, force: true })
      throw err
    }

    let files = 0
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) walk(p)
        else files++
      }
    }
    walk(target)
    console.log('[build-web] 已同步到 ' + target + '（' + files + ' 个文件）')
  }
}
