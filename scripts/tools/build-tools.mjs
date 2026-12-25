#!/usr/bin/env node
/**
 * scripts/tools/build-tools.mjs —— 逐个构建 tools/<id>，产出商店 zip 并生成 dist-tools/tools.json。
 *
 * 用法：
 *   node scripts/tools/build-tools.mjs [--only <id[,id...]>] [--clean]
 *
 * 流程：校验 manifest/tool.json（见 validate-tool.mjs）→ 调用本地 vite 构建 →
 *       math 工具额外复制 GeoGebra 静态资源 → 打包 dist-tools/packages/<id>-<version>.zip →
 *       生成 dist-tools/tools.json 并打印体积汇总。
 * 依赖约束：只用 Node 标准库 + 本地 node_modules 里已有的 vite。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CANONICAL_PERMISSIONS,
  SEMVER_RE,
  SHA256_RE,
  loadAndValidateTool,
  readJsonFile,
  sha256File,
  validateFilesMap,
  validatePermissions
} from './validate-tool.mjs'
import { createZipBuffer } from './zip-util.mjs'

const MANIFEST_SCHEMA = 2
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const toolsDir = resolve(rootDir, 'tools')
const distDir = resolve(rootDir, 'dist-tools')
const packagesDir = join(distDir, 'packages')
const manifestPath = join(distDir, 'tools.json')
const viteBin = join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js')
const viteConfig = join(rootDir, 'config', 'tools.vite.config.mjs')
const geogebraSrcDir = resolve(rootDir, 'tools', 'math', 'geogebra')

const log = (msg = '') => console.log(msg)
const fail = (msg) => { throw new Error(msg) }
const toPosix = (p) => p.split(sep).join('/')

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[i]}`
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, base, out)
    else if (entry.isFile()) out.push({ full, rel: toPosix(relative(base, full)) })
  }
  return out
}

function readViteVersion() {
  try {
    return JSON.parse(readFileSync(join(rootDir, 'node_modules', 'vite', 'package.json'), 'utf8')).version || 'unknown'
  } catch {
    return 'unknown'
  }
}

function printUsage() {
  log(`用法：node scripts/tools/build-tools.mjs [--only <id[,id...]>] [--clean]
  --only <ids>  只构建指定工具（逗号分隔；不传则构建 tools/ 下全部）
  --clean       构建前清空 dist-tools/
  -h, --help    显示本帮助`)
}

function parseArgs(argv) {
  const opts = { only: null, clean: false, help: false }
  const raw = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--clean') opts.clean = true
    else if (arg === '--only') {
      const value = argv[++i]
      if (!value) fail('--only 后需要跟工具 id（逗号分隔），例如 --only calculator')
      raw.push(value)
    } else if (arg.startsWith('--only=')) raw.push(arg.slice('--only='.length))
    else if (arg.startsWith('-')) fail(`未知参数：${arg}（用 --help 查看用法）`)
    else raw.push(arg)
  }
  const ids = raw.flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter(Boolean)
  if (ids.length > 0) opts.only = [...new Set(ids)]
  return opts
}

function listTools() {
  if (!existsSync(toolsDir)) fail(`工具源码目录不存在：${toolsDir}`)
  const dirs = readdirSync(toolsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const tools = []
  for (const dirName of dirs) {
    const tool = loadAndValidateTool(toolsDir, dirName, { warn: log })
    if (tool) tools.push(tool)
  }
  if (tools.length === 0) fail(`tools/ 下没有找到任何工具（需要 tools/<id>/manifest.json）`)
  return tools
}

function copyGeogebra(outDir) {
  if (!existsSync(geogebraSrcDir)) fail(`[math] GeoGebra 资源目录不存在：${geogebraSrcDir}`)
  const dest = join(outDir, 'geogebra')
  rmSync(dest, { recursive: true, force: true })
  cpSync(geogebraSrcDir, dest, { recursive: true })
  const files = walkFiles(dest)
  const size = files.reduce((sum, file) => sum + statSync(file.full).size, 0)
  log(`[math] 已复制 GeoGebra 运行时：${files.length} 个文件，${formatBytes(size)} → ${toPosix(relative(rootDir, dest))}/`)
  return { files: files.length, size }
}

function buildTool(tool) {
  const outDir = resolve(distDir, tool.id, tool.version)
  log('')
  log('──────────────────────────────────────────────────────────────')
  log(`[build] ${tool.id}@${tool.version} → ${toPosix(relative(rootDir, outDir))}`)
  log('──────────────────────────────────────────────────────────────')

  const startedAt = Date.now()
  const result = spawnSync(process.execPath, [viteBin, 'build', '--config', viteConfig], {
    cwd: rootDir,
    stdio: 'inherit',
    env: { ...process.env, TOOL_ID: tool.id, TOOL_VERSION: tool.version }
  })
  if (result.error) fail(`[${tool.id}] 无法启动 vite：${result.error.message}`)
  if (result.status !== 0) fail(`[${tool.id}] vite build 失败（退出码 ${result.status}）`)
  if (!existsSync(join(outDir, 'index.html'))) fail(`[${tool.id}] 构建完成但产物缺少 index.html：${outDir}`)

  const copied = tool.id === 'math' ? copyGeogebra(outDir) : null
  const manifestSrc = join(toolsDir, tool.id, 'manifest.json')
  if (existsSync(manifestSrc)) cpSync(manifestSrc, join(outDir, 'manifest.json'))
  return { durationMs: Date.now() - startedAt, geogebra: copied }
}

/** 把 dist-tools/<id>/<version>/ 打成可上架商店包 dist-tools/packages/<id>-<version>.zip。 */
function buildToolPackage(tool, files, {
  versionDir = resolve(distDir, tool.id, tool.version),
  outDir = packagesDir
} = {}) {
  const versionManifestPath = join(versionDir, 'manifest.json')
  let manifest = { id: tool.id, name: tool.name, version: tool.version, entry: tool.entry }
  if (existsSync(versionManifestPath)) {
    try {
      manifest = readJsonFile(versionManifestPath)
    } catch (e) {
      fail(`[${tool.id}] 产物中的 manifest.json 不是合法 JSON：${e.message}`)
    }
  } else {
    log(`[warn] [${tool.id}] 产物缺少 manifest.json，商店包使用 tool.json 生成的最小 manifest`)
  }

  const payloadFiles = files.filter((file) => file.path !== 'manifest.json')
  if (payloadFiles.length === 0) fail(`[${tool.id}] 除 manifest.json 外没有可打包的产物文件`)
  const manifestFiles = payloadFiles.map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 }))
  validateFilesMap(manifestFiles, tool.id)

  const zipManifest = { ...manifest, id: tool.id, name: manifest.name || tool.name, version: tool.version, entry: tool.entry, files: manifestFiles }
  const entries = [
    { rel: 'manifest.json', data: Buffer.from(`${JSON.stringify(zipManifest, null, 2)}\n`, 'utf8') },
    ...payloadFiles.map((file) => ({ rel: file.path, full: join(versionDir, file.path) }))
  ]
  const zipBuf = createZipBuffer(entries)

  mkdirSync(outDir, { recursive: true })
  for (const name of readdirSync(outDir)) {
    if (name.startsWith(`${tool.id}-`) && name.endsWith('.zip')) rmSync(join(outDir, name), { force: true })
  }
  const fileName = `${tool.id}-${tool.version}.zip`
  writeFileSync(join(outDir, fileName), zipBuf)
  return {
    path: `packages/${fileName}`,
    size: zipBuf.length,
    sha256: createHash('sha256').update(zipBuf).digest('hex')
  }
}

function buildManifest(tools) {
  const entries = []
  const missing = []
  for (const tool of tools) {
    const versionDir = resolve(distDir, tool.id, tool.version)
    if (!existsSync(versionDir)) {
      missing.push(tool.id)
      continue
    }
    const files = walkFiles(versionDir)
      .map((file) => ({ path: file.rel, size: statSync(file.full).size, sha256: sha256File(file.full) }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    if (files.length === 0) fail(`[${tool.id}] 产物目录为空：${versionDir}`)
    if (!files.some((file) => file.path === tool.entry)) fail(`[${tool.id}] 产物中找不到 entry（${tool.entry}）`)
    validateFilesMap(files, tool.id)

    entries.push({
      id: tool.id,
      name: tool.name,
      desc: tool.desc,
      icon: tool.icon,
      version: tool.version,
      dir: `${tool.id}/${tool.version}`,
      entry: tool.entry,
      size: files.reduce((sum, file) => sum + file.size, 0),
      minAppVersion: tool.minAppVersion,
      files,
      package: buildToolPackage(tool, files)
    })
  }
  if (missing.length > 0) {
    log('')
    log(`[warn] 以下工具尚未构建，未写入 tools.json：${missing.join(', ')}`)
    log('[warn] 如果这是 --only 局部构建可以忽略；要提交到站点前请执行一次全量构建（会重新打包 zip）。')
  }
  const manifest = { schema: MANIFEST_SCHEMA, updatedAt: new Date().toISOString(), tools: entries }
  mkdirSync(distDir, { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { manifest, missing }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) return printUsage()
  if (!existsSync(viteBin)) fail(`找不到本地 vite：${viteBin}。请先在项目根目录执行 npm ci / npm install。`)
  if (!existsSync(viteConfig)) fail(`找不到构建配置：${viteConfig}`)

  const allTools = listTools()
  const selected = opts.only ? allTools.filter((tool) => opts.only.includes(tool.id)) : allTools
  if (opts.only) {
    const unknown = opts.only.filter((id) => !allTools.some((tool) => tool.id === id))
    if (unknown.length > 0) fail(`--only 指定了不存在的工具：${unknown.join(', ')}（可用：${allTools.map((t) => t.id).join(', ')}）`)
  }
  if (selected.length === 0) fail('没有选中任何工具')

  if (opts.clean && existsSync(distDir)) {
    log(`[clean] 删除 ${toPosix(relative(rootDir, distDir))}/`)
    rmSync(distDir, { recursive: true, force: true })
  }
  mkdirSync(distDir, { recursive: true })

  log('==============================================================')
  log(`7FA4-Chat 工具包构建：${selected.length} 个工具  (node ${process.version}, vite ${readViteVersion()})`)
  log(`源码目录：tools/  产物目录：${toPosix(relative(rootDir, distDir))}/`)
  log('==============================================================')

  const startedAt = Date.now()
  for (const tool of selected) buildTool(tool)
  const { manifest, missing } = buildManifest(allTools)

  log('')
  log('==============================================================')
  log('产物汇总')
  log('==============================================================')
  const idWidth = Math.max(10, ...manifest.tools.map((item) => item.id.length))
  log(`${'工具'.padEnd(idWidth)}  ${'版本'.padEnd(8)} ${'文件数'.padStart(6)}  ${'体积'.padStart(10)}  ${'商店包'.padStart(10)}`)
  for (const item of manifest.tools) {
    log(`${item.id.padEnd(idWidth)}  ${item.version.padEnd(8)} ${String(item.files.length).padStart(6)}  ${formatBytes(item.size).padStart(10)}  ${formatBytes(item.package.size).padStart(10)}`)
  }
  const totalFiles = manifest.tools.reduce((sum, item) => sum + item.files.length, 0)
  const totalSize = manifest.tools.reduce((sum, item) => sum + item.size, 0)
  const totalPackageSize = manifest.tools.reduce((sum, item) => sum + item.package.size, 0)
  log('--------------------------------------------------------------')
  log(`${'合计'.padEnd(idWidth)}  ${''.padEnd(8)} ${String(totalFiles).padStart(6)}  ${formatBytes(totalSize).padStart(10)}  ${formatBytes(totalPackageSize).padStart(10)}`)
  if (missing.length > 0) log(`未构建：${missing.join(', ')}（tools.json 未包含）`)
  log('')
  log(`清单：${toPosix(relative(rootDir, manifestPath))}（schema ${manifest.schema}，${manifest.tools.length} 个工具）`)
  log(`商店包：${toPosix(relative(rootDir, packagesDir))}/（${manifest.tools.length} 个 zip，可直接提交站点 /api/tools/submit）`)
  log(`总耗时：${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
}

export {
  buildManifest,
  buildToolPackage,
  listTools,
  validatePermissions,
  validateFilesMap,
  CANONICAL_PERMISSIONS,
  SEMVER_RE,
  SHA256_RE
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath && invokedPath === resolve(fileURLToPath(import.meta.url))) {
  try {
    main()
  } catch (error) {
    console.error('')
    console.error(`[tools] 构建失败：${error && error.message ? error.message : error}`)
    process.exitCode = 1
  }
}
