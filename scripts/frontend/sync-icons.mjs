#!/usr/bin/env node
/**
 * 品牌图标同步：单一来源 resources/app-icon.png → 各端派生文件。
 *
 * 派生目标：
 *   src-tauri/icons/*          Tauri 打包图标（PNG/ICO/ICNS），由 `tauri icon` 生成
 *   public/icon.png            Web / 桌面窗口 favicon（256px）
 *   src/assets/icon.ico        Vue 组件内联使用的多尺寸 ICO
 *
 * 用法：node scripts/frontend/sync-icons.mjs
 * 前置：npm install（需要 @tauri-apps/cli）；改图标后只需替换 resources/app-icon.png 再跑本脚本。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const MASTER = join(ROOT, 'resources', 'app-icon.png')
const TAURI_ICON_DIR = join(ROOT, 'src-tauri', 'icons')
const PUBLIC_ICON = join(ROOT, 'public', 'icon.png')
const SRC_ICO = join(ROOT, 'src', 'assets', 'icon.ico')

if (!existsSync(MASTER)) {
  console.error(`[icons] 缺少主图标：${MASTER}`)
  process.exit(1)
}

// 1) Tauri 各平台图标（PNG 32/128/256/512 + ICO + ICNS）
const tauriBin = process.platform === 'win32'
  ? join(ROOT, 'node_modules', '.bin', 'tauri.cmd')
  : join(ROOT, 'node_modules', '.bin', 'tauri')
if (!existsSync(tauriBin)) {
  console.error(`[icons] 找不到 tauri CLI：${tauriBin}（先 npm install）`)
  process.exit(1)
}
console.log('[icons] tauri icon', MASTER)
const r = spawnSync(tauriBin, ['icon', MASTER, '--output', TAURI_ICON_DIR], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
if (r.status !== 0) process.exit(r.status ?? 1)

// 2) Web favicon（256px，Tauri 生成的 128x128@2x 即 256px）
mkdirSync(dirname(PUBLIC_ICON), { recursive: true })
copyFileSync(join(TAURI_ICON_DIR, '128x128@2x.png'), PUBLIC_ICON)
console.log('[icons] public/icon.png')

// 3) Vue 组件用 ICO
if (existsSync(join(TAURI_ICON_DIR, 'icon.ico'))) {
  copyFileSync(join(TAURI_ICON_DIR, 'icon.ico'), SRC_ICO)
  console.log('[icons] src/assets/icon.ico')
}

console.log('[icons] 完成')
