#!/usr/bin/env node
/**
 * 7FA4 Chat（Electron 5.0.0 mainline）统一测试入口
 *
 * 用法：
 *   node tests/run-all.mjs                  # 引擎冒烟 → 并行纯函数/组件单测 → 工具测试 → 网页引擎测试
 *   node tests/run-all.mjs --list           # 仅列出将执行的测试
 *   node tests/run-all.mjs --concurrency 4  # 指定 unit 组并发数（也可用 TEST_CONCURRENCY，默认 4）
 *
 * 行为：组间顺序执行，unit 组内有界并发；任一文件非 0 退出即整体失败；末尾按清单顺序输出确定性汇总。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const listOnly = argv.includes('--list')
const parseConcurrency = () => {
  const idx = argv.indexOf('--concurrency')
  const raw = idx >= 0 && argv[idx + 1] ? argv[idx + 1] : process.env.TEST_CONCURRENCY
  if (raw === undefined || raw === '') return 4
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 4
}
const concurrency = parseConcurrency()

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')

// ---------- 测试清单（按组、按依赖顺序） ----------
const groups = []

groups.push({
  name: 'engine（主进程消息引擎冒烟）',
  files: ['tests/engine/smoke.mjs'],
})

// 纯函数 / 组件单测：全部为当前 Electron 实现下已适配为绿的测试
groups.push({
  name: 'unit（纯函数与组件单测）',
  parallel: true,
  files: [
    'tests/unit/check-css-selectors.mjs',
    'tests/unit/check-sfc-bindings.mjs',
    'tests/unit/test-store.mjs',
    'tests/unit/test-data-sync.mjs',
    'tests/unit/test-qqface.mjs',
    'tests/unit/test-markdown.mjs',
    'tests/unit/test-markdown-tool.mjs',
  'tests/unit/test-message-scroll.mjs',
  'tests/unit/test-msg-fmt.mjs',
  'tests/unit/test-reaction.mjs',
  'tests/unit/test-notices.mjs',
    'tests/unit/test-notify-policy.mjs',
    'tests/unit/test-input-footer.mjs',
    'tests/unit/test-main-desktop.mjs',
    'tests/unit/test-release-scripts.mjs',
    'tests/unit/test-shell-modals.mjs',
    'tests/unit/test-site-weburl.mjs',
    'tests/unit/test-conversation-sort.mjs',
    'tests/unit/test-media-voice.mjs',
  ],
})

// 工具测试：tools/ 由独立子工程维护，存在即跑（tools 迁移期间不视为阻塞）
const toolTests = []
const toolsDir = path.join(ROOT, 'tools')
for (const dir of fs.existsSync(toolsDir) ? fs.readdirSync(toolsDir, { withFileTypes: true }) : []) {
  if (!dir.isDirectory()) continue
  const tdir = path.join(toolsDir, dir.name, 'src', '__tests__')
  if (!fs.existsSync(tdir)) continue
  for (const f of fs.readdirSync(tdir)) {
    if (f.endsWith('.test.mjs') || f.endsWith('.test.js')) toolTests.push(rel(path.join(tdir, f)))
  }
}
if (toolTests.length) groups.push({ name: 'tools（独立工具子工程单测）', files: toolTests })

// 网页引擎：esbuild 打包 src/renderer/src/engine/web-engine.js + mock fetch（Node 内可跑）
groups.push({ name: 'web（网页引擎，esbuild 打包 + mock fetch）', files: ['tests/web/web-engine.test.mjs'] })

// ---------- 执行 ----------
const pending = groups.flatMap((g) => g.files).filter((f) => !fs.existsSync(path.join(ROOT, f)))
if (pending.length) {
  console.error('以下测试文件不存在，请修正 run-all.mjs 清单：')
  for (const f of pending) console.error('  - ' + f)
  process.exit(1)
}

if (listOnly) {
  for (const g of groups) {
    console.log(`[${g.name}]`)
    for (const f of g.files) console.log('  ' + f)
  }
  process.exit(0)
}

const results = []
let failed = 0
const startedAt = Date.now()

function runTestFile(file) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn(process.execPath, [path.join(ROOT, file)], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch {}
      resolve({ ok: false, status: 'TIMEOUT', ms: Date.now() - t0, stdout, stderr: `${stderr}\nTimed out after 15m` })
    }, 15 * 60 * 1000)
    timer.unref?.()
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, status: 'ERROR', ms: Date.now() - t0, stdout, stderr: `${stderr}\n${err.message}` })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, status: code, ms: Date.now() - t0, stdout, stderr })
    })
  })
}

async function runGroup(g) {
  const workerCount = g.parallel ? Math.min(concurrency, g.files.length) : 1
  const label = workerCount > 1 ? `${g.name} [concurrency=${workerCount}]` : g.name
  console.log(`\n▶ ${label}`)

  const groupResults = new Array(g.files.length)
  let cursor = 0

  const worker = async () => {
    while (cursor < g.files.length) {
      const idx = cursor++
      const f = g.files[idx]
      const r = await runTestFile(f)
      groupResults[idx] = { group: g.name, file: f, ok: r.ok, ms: r.ms, status: r.status, stdout: r.stdout, stderr: r.stderr }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, worker))

  for (const item of groupResults) {
    results.push({ group: item.group, file: item.file, ok: item.ok, ms: item.ms })
    if (item.ok) {
      console.log(`  ✓ ${item.file}  (${(item.ms / 1000).toFixed(1)}s)`)
    } else {
      failed++
      console.log(`  ✗ ${item.file}  (${(item.ms / 1000).toFixed(1)}s)  exit=${item.status}`)
      const tail = `${item.stdout || ''}\n${item.stderr || ''}`.trim().split(/\r?\n/).slice(-25).join('\n')
      if (tail) console.log(tail.split('\n').map((l) => '      ' + l).join('\n'))
    }
  }
}

console.log('7FA4 Chat — 测试总览')
console.log('='.repeat(72))

for (const g of groups) {
  await runGroup(g)
}

const totalMs = Date.now() - startedAt
const passed = results.length - failed
console.log('\n' + '='.repeat(72))
console.log(`汇总：${passed}/${results.length} 个测试文件通过，失败 ${failed}，总耗时 ${(totalMs / 1000).toFixed(1)}s`)
if (failed) {
  console.log('失败清单：')
  for (const r of results.filter((x) => !x.ok)) console.log('  - ' + r.file)
  process.exit(1)
}
console.log('全部通过 ✓')
