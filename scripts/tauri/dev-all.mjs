#!/usr/bin/env node
// 一条命令进入完整开发环境：先起 Vite 渲染层（HMR），就绪后再起 Tauri 桌面壳。
//
// 用法：
//   npm run dev                 # Vite(127.0.0.1:5173) + tauri dev，Ctrl+C 一起退出
//   npm run dev -- --port 5174  # 换端口（Vite 与 CHAT7FA4_DEV_URL 同步）
//   npm run dev -- --web-only   # 只起 Vite（纯前端调试，不开 Tauri 窗口）
//
// 说明：
// - Vite 用 --strictPort：端口被占用时直接报错退出，避免 Vite 悄悄换成 5174 而 Tauri 仍连 5173。
// - Tauri 壳通过 CHAT7FA4_DEV_URL 加载 Vite 页面，因此 Rust 侧改动仍然要重启本命令才生效。
// - dev 用独立身份：--config src-tauri/tauri.dev.conf.json 换 bundle identifier，并把数据目录放到
//   tmp/dev-data，这样「已安装的正式版还开着」时也能同时跑 dev（否则两者争 WebView2 用户数据目录
//   与单实例锁，会报 WebView2 0x80070057 或直接退出）。
// - 需要两个终端分别调试时，用 `npm run dev -- --web-only` 起桌面前端，再在另一终端跑
//   `npm run tauri:dev`（`npm run dev:web` 是网页版浏览器开发服务器，与桌面壳无关）。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import http from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const isWindows = process.platform === 'win32'

function parseArgs(argv) {
  const opts = { port: Number(process.env.CHAT7FA4_DEV_PORT) || 5173, webOnly: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--web-only') opts.webOnly = true
    else if (arg === '--port') opts.port = Number(argv[++i])
    else if (arg.startsWith('--port=')) opts.port = Number(arg.slice('--port='.length))
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0 || opts.port > 65535) {
    throw new Error(`端口不合法：${opts.port}`)
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const devUrl = `http://127.0.0.1:${opts.port}`
const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js')

if (!existsSync(viteBin)) {
  console.error(`[dev] 找不到 Vite：${viteBin}，先执行 npm install`)
  process.exit(1)
}

let viteChild = null
let tauriChild = null
let shuttingDown = false

function log(message) {
  console.log(`[dev] ${message}`)
}

function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return
  if (isWindows) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    child.kill('SIGTERM')
  }
}

function shutdown(code) {
  if (shuttingDown) return
  shuttingDown = true
  killTree(tauriChild)
  killTree(viteChild)
  setTimeout(() => process.exit(code), 150)
}

function waitForVite(timeoutMs = 60000) {
  const startedAt = Date.now()
  return new Promise((resolvePromise, rejectPromise) => {
    const tick = () => {
      if (shuttingDown) return
      if (viteChild && viteChild.exitCode !== null) {
        rejectPromise(new Error(`Vite 已退出（code=${viteChild.exitCode}），请查看上方日志`))
        return
      }
      if (Date.now() - startedAt > timeoutMs) {
        rejectPromise(new Error(`等待 Vite 就绪超时（${timeoutMs}ms）：${devUrl}`))
        return
      }
      const request = http.get(`${devUrl}/`, (response) => {
        response.resume()
        if (response.statusCode && response.statusCode < 500) resolvePromise()
        else setTimeout(tick, 300)
      })
      request.setTimeout(1500, () => request.destroy())
      request.on('error', () => setTimeout(tick, 300))
    }
    tick()
  })
}

function startVite() {
  log(`启动 Vite（${devUrl}，strictPort）`)
  viteChild = spawn(
    process.execPath,
    [viteBin, '--host', '127.0.0.1', '--port', String(opts.port), '--strictPort'],
    { cwd: root, stdio: 'inherit' },
  )
  viteChild.on('exit', (code, signal) => {
    if (shuttingDown) return
    log(`Vite 退出（code=${code}${signal ? `, signal=${signal}` : ''}）`)
    shutdown(code ?? 1)
  })
}

function startTauri() {
  log(`启动 Tauri dev（主窗 URL = ${devUrl}）`)
  // dev 用独立身份与独立数据目录：正式版开着时也不会争 WebView2 用户数据目录/单实例锁。
  const devConfig = join(root, 'src-tauri', 'tauri.dev.conf.json')
  const dataDir = process.env.CHAT7FA4_DATA_DIR || join(root, 'tmp', 'dev-data')
  mkdirSync(dataDir, { recursive: true })
  log(`dev 身份配置 = ${devConfig}`)
  log(`dev 数据目录 = ${dataDir}`)
  // 直接用 node_modules/.bin 下的 tauri CLI，避免依赖 PATH（npm run 之外的调用也能工作）。
  const tauriBin = join(root, 'node_modules', '.bin', isWindows ? 'tauri.cmd' : 'tauri')
  const runnable = existsSync(tauriBin) ? tauriBin : isWindows ? 'tauri.cmd' : 'tauri'
  // cmd /s /c 会在有 /s 时剥掉首尾各一个引号，所以整条命令必须再包一层引号，
  // 否则第二个带引号的参数会破坏命令解析（报「文件名、目录名或卷标语法不正确」）。
  const tauriCommand = `"${runnable}" dev --config "${devConfig}"`
  const [command, args] = isWindows
    ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${tauriCommand}"`]]
    : [runnable, ['dev', '--config', devConfig]]
  tauriChild = spawn(command, args, {
    cwd: root,
    stdio: 'inherit',
    windowsVerbatimArguments: isWindows,
    env: { ...process.env, CHAT7FA4_DEV_URL: devUrl, CHAT7FA4_DATA_DIR: dataDir },
  })
  tauriChild.on('exit', (code, signal) => {
    if (shuttingDown) return
    log(`Tauri 退出（code=${code}${signal ? `, signal=${signal}` : ''}），同时关闭 Vite`)
    shutdown(code ?? 0)
  })
  tauriChild.on('error', (error) => {
    console.error(`[dev] 无法启动 Tauri：${error.message}（先在根目录执行 npm install）`)
    shutdown(1)
  })
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(signal, () => {
    log('收到退出信号，关闭子进程…')
    shutdown(0)
  })
}

startVite()
waitForVite()
  .then(() => {
    log(`Vite 已就绪：${devUrl}`)
    if (opts.webOnly) {
      log('--web-only：不启动 Tauri，Ctrl+C 退出')
      return
    }
    startTauri()
  })
  .catch((error) => {
    console.error(`[dev] ${error.message}`)
    shutdown(1)
  })
