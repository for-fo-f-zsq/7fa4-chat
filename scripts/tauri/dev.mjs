#!/usr/bin/env node
// 只启动 Tauri dev（配合已在另一终端运行的 Vite）。
//
// 一条命令同时起 Vite + Tauri：用 `npm run dev`（scripts/tauri/dev-all.mjs）。
//
// 用法：
//   终端 1：npm run dev -- --web-only（Vite 渲染层，127.0.0.1:5173）
//   终端 2：npm run tauri:dev        （本脚本：tauri dev + CHAT7FA4_DEV_URL）
//
// 不设 CHAT7FA4_DEV_URL 时 Rust 壳走自己的本地 HTTP 服务（dist，无 HMR）。
// 自定义端口：npm run tauri:dev -- http://127.0.0.1:5174
import { spawn } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const devUrl = process.env.CHAT7FA4_DEV_URL || process.argv[2] || 'http://127.0.0.1:5173'

const isWindows = process.platform === 'win32'
const command = isWindows ? 'tauri.cmd' : 'tauri'

console.log(`[tauri:dev] 主窗 URL = ${devUrl}`)
console.log('[tauri:dev] 若渲染层没起，另开终端先跑 `npm run dev`（Vite 需要 127.0.0.1:5173）')

const child = spawn(command, ['dev'], {
  cwd: root,
  stdio: 'inherit',
  shell: isWindows,
  env: { ...process.env, CHAT7FA4_DEV_URL: devUrl },
})

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
