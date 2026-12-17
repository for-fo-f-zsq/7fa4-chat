#!/usr/bin/env node
/**
 * 7FA4 Chat（Electron 5.0.0 mainline）统一测试入口
 *
 * 用法：
 *   node tests/run-all.mjs        # 引擎冒烟 → 纯函数/组件单测 → 工具测试 → 网页引擎测试
 *   node tests/run-all.mjs --list # 仅列出将执行的测试
 *
 * 行为：顺序执行，任一文件非 0 退出即整体失败；末尾输出 通过/失败/耗时 汇总。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const listOnly = args.has('--list')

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

console.log('7FA4 Chat — 测试总览')
console.log('='.repeat(72))

for (const g of groups) {
  console.log(`\n▶ ${g.name}`)
  for (const f of g.files) {
    const t0 = Date.now()
    const r = spawnSync(process.execPath, [path.join(ROOT, f)], { cwd: ROOT, encoding: 'utf8', timeout: 15 * 60 * 1000 })
    const ms = Date.now() - t0
    const ok = r.status === 0
    results.push({ group: g.name, file: f, ok, ms })
    if (ok) {
      console.log(`  ✓ ${f}  (${(ms / 1000).toFixed(1)}s)`)
    } else {
      failed++
      console.log(`  ✗ ${f}  (${(ms / 1000).toFixed(1)}s)  exit=${r.status}`)
      const tail = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split(/\r?\n/).slice(-25).join('\n')
      if (tail) console.log(tail.split('\n').map((l) => '      ' + l).join('\n'))
    }
  }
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
