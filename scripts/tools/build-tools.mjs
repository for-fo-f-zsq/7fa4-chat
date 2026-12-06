#!/usr/bin/env node
/**
 * scripts/tools/build-tools.mjs —— 逐个构建 tools/<id>、生成 manifest.json（含 SHA-256）、
 * 打包独立 .zip 插件包，并生成 dist-tools/tools.json（可选 --seed 写入 site/data/tools/）。
 *
 * 用法：
 *   node scripts/tools/build-tools.mjs                       # 构建全部工具 + 生成 zip
 *   node scripts/tools/build-tools.mjs --only calculator     # 只构建指定工具
 *   node scripts/tools/build-tools.mjs --clean               # 先清空 dist-tools/ 再构建
 *   node scripts/tools/build-tools.mjs --seed                # 构建并把官方包写入 site/data/tools/
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createZipBuffer } from './zip-util.mjs'

const MANIFEST_SCHEMA = 1
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]*$/

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const toolsDir = resolve(rootDir, 'tools')
const distDir = resolve(rootDir, 'dist-tools')
const packagesDir = join(distDir, 'packages')
const manifestPath = join(distDir, 'tools.json')
const viteBin = join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js')
const viteConfig = join(rootDir, 'scripts', 'tools', 'tools.vite.config.mjs')
const geogebraSrcDir = resolve(rootDir, 'tools', 'math', 'geogebra')
const siteToolsDataDir = resolve(rootDir, 'site', 'data', 'tools')

function log(msg = '') {
  console.log(msg)
}

function fail(msg) {
  throw new Error(msg)
}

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

function toPosix(p) {
  return p.split(sep).join('/')
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath))
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, base, out)
    } else if (entry.isFile()) {
      out.push({ full, rel: toPosix(relative(base, full)) })
    }
  }
  return out
}

function readViteVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(rootDir, 'node_modules', 'vite', 'package.json'), 'utf8'))
    return pkg.version || 'unknown'
  } catch {
    return 'unknown'
  }
}

function printUsage() {
  log(`用法：node scripts/tools/build-tools.mjs [--only <id[,id...]>] [--clean] [--seed]
  --only <ids>  只构建指定工具（逗号分隔；不传则构建 tools/ 下全部）
  --clean       构建前清空 dist-tools/
  --seed        构建后把 .zip 与 catalog.json 写入 site/data/tools/
  -h, --help    显示本帮助`)
}

function parseArgs(argv) {
  const opts = { only: null, clean: false, seed: false, help: false }
  const raw = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--clean') {
      opts.clean = true
    } else if (arg === '--seed') {
      opts.seed = true
    } else if (arg === '--only') {
      const value = argv[++i]
      if (!value) fail('--only 后需要跟工具 id（逗号分隔），例如 --only calculator')
      raw.push(value)
    } else if (arg.startsWith('--only=')) {
      raw.push(arg.slice('--only='.length))
    } else if (arg.startsWith('-')) {
      fail(`未知参数：${arg}（用 --help 查看用法）`)
    } else {
      raw.push(arg)
    }
  }
  const ids = raw
    .flatMap((item) => String(item).split(','))
    .map((item) => item.trim())
    .filter(Boolean)
  if (ids.length > 0) opts.only = [...new Set(ids)]
  return opts
}

function listTools() {
  if (!existsSync(toolsDir)) fail(`工具源码目录不存在：${toolsDir}`)

  const dirs = readdirSync(toolsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'shared')
    .map((entry) => entry.name)
    .sort()

  const tools = []
  for (const dirName of dirs) {
    const toolRoot = join(toolsDir, dirName)
    const manifestJsonPath = join(toolRoot, 'manifest.json')
    const legacyToolJsonPath = join(toolRoot, 'tool.json')
    const metaPath = existsSync(manifestJsonPath) ? manifestJsonPath : legacyToolJsonPath
    if (!existsSync(metaPath)) {
      log(`[warn] 跳过 tools/${dirName}：缺少 manifest.json / tool.json`)
      continue
    }

    let meta
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch (e) {
      fail(`tools/${dirName} 清单不是合法 JSON：${e.message}`)
    }

    if (typeof meta.id !== 'string' || !TOOL_ID_RE.test(meta.id)) {
      fail(`tools/${dirName} 清单的 id 非法：${JSON.stringify(meta.id)}`)
    }
    if (meta.id !== dirName) {
      fail(`tools/${dirName} 清单的 id（${meta.id}）必须与目录名一致`)
    }
    if (typeof meta.name !== 'string' || !meta.name.trim()) {
      fail(`tools/${dirName} 清单缺少 name`)
    }
    if (typeof meta.version !== 'string' || !SEMVER_RE.test(meta.version)) {
      fail(`tools/${dirName} 清单的 version 非法：${JSON.stringify(meta.version)}`)
    }
    const minAppVersion = typeof meta.minAppVersion === 'string' && SEMVER_RE.test(meta.minAppVersion)
      ? meta.minAppVersion
      : '4.0.0'

    const entry = typeof meta.entry === 'string' && meta.entry ? meta.entry : 'index.html'
    if (!existsSync(join(toolRoot, entry))) {
      fail(`tools/${dirName}/${entry} 不存在`)
    }

    tools.push({
      ...meta,
      id: meta.id,
      name: meta.name.trim(),
      summary: typeof meta.summary === 'string' ? meta.summary.trim() : (typeof meta.desc === 'string' ? meta.desc.trim() : ''),
      description: typeof meta.description === 'string' ? meta.description.trim() : (typeof meta.desc === 'string' ? meta.desc.trim() : ''),
      desc: typeof meta.desc === 'string' ? meta.desc.trim() : (typeof meta.summary === 'string' ? meta.summary.trim() : ''),
      icon: typeof meta.icon === 'string' && meta.icon.trim() ? meta.icon.trim() : 'fas fa-puzzle-piece',
      author: Number.isFinite(Number(meta.author)) ? Number(meta.author) : 991,
      authorName: typeof meta.authorName === 'string' && meta.authorName.trim() ? meta.authorName.trim() : '7FA4 官方',
      category: typeof meta.category === 'string' && meta.category.trim() ? meta.category.trim() : 'utility',
      version: meta.version,
      minAppVersion,
      protocolVersion: Number(meta.protocolVersion) || 1,
      permissions: Array.isArray(meta.permissions) ? meta.permissions : [],
      network: meta.network && typeof meta.network === 'object' ? meta.network : { enabled: false, domains: [] },
      csp: meta.csp && typeof meta.csp === 'object' ? meta.csp : { inlineScript: false, wasm: false, iframe: [], dataFont: false },
      window: meta.window && typeof meta.window === 'object' ? meta.window : { width: 960, height: 680, minWidth: 480, minHeight: 360 },
      actions: Array.isArray(meta.actions) ? meta.actions : [],
      changelog: typeof meta.changelog === 'string' ? meta.changelog : '',
      entry,
      root: toolRoot
    })
  }

  if (tools.length === 0) fail(`tools/ 下没有找到任何工具（需要 tools/<id>/manifest.json）`)
  return tools
}

function copyGeogebra(outDir) {
  if (!existsSync(geogebraSrcDir)) {
    fail(`[math] GeoGebra 资源目录不存在：${geogebraSrcDir}`)
  }
  const dest = join(outDir, 'geogebra')
  rmSync(dest, { recursive: true, force: true })
  cpSync(geogebraSrcDir, dest, { recursive: true })
  const files = walkFiles(dest)
  const size = files.reduce((sum, file) => sum + statSync(file.full).size, 0)
  log(`[math] 已复制 GeoGebra 运行时：${files.length} 个文件，${formatBytes(size)}`)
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
    env: {
      ...process.env,
      TOOL_ID: tool.id,
      TOOL_VERSION: tool.version
    }
  })

  if (result.error) fail(`[${tool.id}] 无法启动 vite：${result.error.message}`)
  if (result.status !== 0) fail(`[${tool.id}] vite build 失败（退出码 ${result.status}）`)
  if (!existsSync(join(outDir, 'index.html'))) {
    fail(`[${tool.id}] 构建完成但产物缺少 index.html：${outDir}`)
  }

  let copied = null
  if (tool.id === 'math') {
    copied = copyGeogebra(outDir)
  }

  // 计算静态产物文件哈希并写入包内 manifest.json
  const rawFiles = walkFiles(outDir)
    .filter((f) => f.rel !== 'manifest.json')
    .map((file) => ({
      path: file.rel,
      size: statSync(file.full).size,
      sha256: sha256File(file.full)
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const { root: _root, ...manifestFields } = tool
  const pkgManifest = {
    ...manifestFields,
    files: rawFiles
  }
  const outManifestPath = join(outDir, 'manifest.json')
  writeFileSync(outManifestPath, `${JSON.stringify(pkgManifest, null, 2)}\n`, 'utf8')

  // 打包成独立 .zip（含 manifest.json 与全部静态资源）
  const zipEntries = walkFiles(outDir).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const zipBuf = createZipBuffer(zipEntries)
  const zipOutDir = join(packagesDir, tool.id)
  mkdirSync(zipOutDir, { recursive: true })
  const zipPath = join(zipOutDir, `${tool.version}.zip`)
  writeFileSync(zipPath, zipBuf)

  log(`[zip]   ${toPosix(relative(rootDir, zipPath))} (${formatBytes(zipBuf.length)}, ${zipEntries.length} 个文件)`)

  return {
    durationMs: Date.now() - startedAt,
    geogebra: copied,
    zipPath,
    zipSize: zipBuf.length,
    zipSha256: sha256Buffer(zipBuf)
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
      .filter((f) => f.rel !== 'manifest.json')
      .map((file) => ({
        path: file.rel,
        size: statSync(file.full).size,
        sha256: sha256File(file.full)
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    if (files.length === 0) fail(`[${tool.id}] 产物目录为空：${versionDir}`)
    if (!files.some((file) => file.path === tool.entry)) {
      fail(`[${tool.id}] 产物中找不到 entry（${tool.entry}）`)
    }

    const zipPath = join(packagesDir, tool.id, `${tool.version}.zip`)
    const zipExists = existsSync(zipPath)
    const zipSize = zipExists ? statSync(zipPath).size : 0
    const zipSha256 = zipExists ? sha256File(zipPath) : ''

    const size = files.reduce((sum, file) => sum + file.size, 0)
    entries.push({
      id: tool.id,
      name: tool.name,
      summary: tool.summary,
      description: tool.description,
      desc: tool.desc,
      icon: tool.icon,
      author: tool.author,
      authorName: tool.authorName,
      isOfficial: tool.author === 991,
      category: tool.category,
      version: tool.version,
      dir: `${tool.id}/${tool.version}`,
      entry: tool.entry,
      size,
      zipFile: zipExists ? `packages/${tool.id}/${tool.version}.zip` : '',
      zipSize,
      zipSha256,
      minAppVersion: tool.minAppVersion,
      protocolVersion: tool.protocolVersion,
      permissions: tool.permissions,
      network: tool.network,
      csp: tool.csp,
      window: tool.window,
      actions: tool.actions,
      changelog: tool.changelog,
      files
    })
  }

  if (missing.length > 0) {
    log('')
    log(`[warn] 以下工具尚未构建，未写入 tools.json：${missing.join(', ')}`)
  }

  const manifest = {
    schema: MANIFEST_SCHEMA,
    updatedAt: new Date().toISOString(),
    tools: entries
  }
  mkdirSync(distDir, { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { manifest, missing }
}

function seedSiteTools(manifest) {
  const sitePkgDir = join(siteToolsDataDir, 'packages')
  const catalogPath = join(siteToolsDataDir, 'catalog.json')
  mkdirSync(sitePkgDir, { recursive: true })

  let existing = { items: [] }
  if (existsSync(catalogPath)) {
    try {
      const parsed = JSON.parse(readFileSync(catalogPath, 'utf8'))
      if (parsed && Array.isArray(parsed.items)) existing = parsed
    } catch { /* ignore */ }
  }

  const now = new Date().toISOString()
  const byId = new Map(existing.items.map((item) => [item.id, item]))

  for (const item of manifest.tools) {
    if (!item.zipFile) continue
    const srcZip = join(distDir, item.zipFile)
    const relPkg = `packages/${item.id}/${item.version}.zip`
    const destZip = join(siteToolsDataDir, relPkg)
    mkdirSync(dirname(destZip), { recursive: true })
    cpSync(srcZip, destZip)

    const prev = byId.get(item.id)
    byId.set(item.id, {
      id: item.id,
      name: item.name,
      summary: item.summary,
      description: item.description,
      version: item.version,
      author: item.author,
      authorName: item.authorName,
      isOfficial: item.author === 991,
      category: item.category,
      icon: item.icon,
      iconUrl: '',
      downloads: prev?.downloads || 0,
      size: item.zipSize || item.size,
      sha256: item.zipSha256,
      updatedAt: now,
      createdAt: prev?.createdAt || now,
      permissions: item.permissions,
      network: item.network,
      csp: item.csp,
      window: item.window,
      actions: item.actions,
      changelog: item.changelog,
      readme: '',
      files: item.files,
      status: 'published',
      packageFile: relPkg
    })
  }

  writeFileSync(catalogPath, `${JSON.stringify({ items: [...byId.values()] }, null, 2)}\n`, 'utf8')
  log(`[seed] 已同步 ${manifest.tools.length} 个官方工具包到 ${toPosix(relative(rootDir, siteToolsDataDir))}/`)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printUsage()
    return
  }

  if (!existsSync(viteBin)) fail(`找不到本地 vite：${viteBin}`)
  if (!existsSync(viteConfig)) fail(`找不到构建配置：${viteConfig}`)

  const allTools = listTools()
  const selected = opts.only ? allTools.filter((tool) => opts.only.includes(tool.id)) : allTools

  if (opts.only) {
    const unknown = opts.only.filter((id) => !allTools.some((tool) => tool.id === id))
    if (unknown.length > 0) {
      fail(`--only 指定了不存在的工具：${unknown.join(', ')}`)
    }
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
  for (const tool of selected) {
    buildTool(tool)
  }

  const { manifest, missing } = buildManifest(allTools)
  if (opts.seed) {
    seedSiteTools(manifest)
  }

  log('')
  log('==============================================================')
  log('产物汇总')
  log('==============================================================')
  const idWidth = Math.max(12, ...manifest.tools.map((item) => item.id.length))
  log(`${'工具'.padEnd(idWidth)}  ${'版本'.padEnd(8)} ${'文件数'.padStart(6)}  ${'静态体积'.padStart(10)}  ${'ZIP 体积'.padStart(10)}`)
  for (const item of manifest.tools) {
    log(
      `${item.id.padEnd(idWidth)}  ${item.version.padEnd(8)} ${String(item.files.length).padStart(6)}  ${formatBytes(item.size).padStart(10)}  ${formatBytes(item.zipSize).padStart(10)}`
    )
  }
  const totalFiles = manifest.tools.reduce((sum, item) => sum + item.files.length, 0)
  const totalSize = manifest.tools.reduce((sum, item) => sum + item.size, 0)
  const totalZip = manifest.tools.reduce((sum, item) => sum + item.zipSize, 0)
  log('--------------------------------------------------------------')
  log(`${'合计'.padEnd(idWidth)}  ${''.padEnd(8)} ${String(totalFiles).padStart(6)}  ${formatBytes(totalSize).padStart(10)}  ${formatBytes(totalZip).padStart(10)}`)
  if (missing.length > 0) log(`未构建：${missing.join(', ')}（tools.json 未包含）`)
  log('')
  log(`清单：${toPosix(relative(rootDir, manifestPath))}（schema ${manifest.schema}，${manifest.tools.length} 个工具）`)
  log(`总耗时：${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
}

try {
  main()
} catch (error) {
  console.error('')
  console.error(`[tools] 构建失败：${error && error.message ? error.message : error}`)
  process.exitCode = 1
}
