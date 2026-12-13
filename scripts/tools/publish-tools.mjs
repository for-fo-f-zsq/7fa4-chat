#!/usr/bin/env node
/**
 * scripts/tools/publish-tools.mjs —— 工具包双端发布脚本。
 *
 * 读取 dist-tools/packages/*.zip 与 dist-tools/tools.json，同时上传到：
 *   1) 官方站点（SITE_BASE_URL，默认 https://jx.7fa4.cn:8888/7fa4-chat）：全量工具
 *   2) chat.forfof.cloud（SELF_BASE_URL，默认 https://chat.forfof.cloud）：默认排除 graph_editor（可用 SELF_EXCLUDE_TOOLS 覆盖）
 *
 * 环境变量（不硬编码任何密钥）：
 *   SITE_BASE_URL      官方站点地址，默认 https://jx.7fa4.cn:8888/7fa4-chat
 *   OFFICIAL_TOKEN     可选：官方站点 Bearer token；未设置时尝试 POST /api/tools/dev/token 获取
 *   SELF_BASE_URL      chat.forfof.cloud 地址，默认 https://chat.forfof.cloud
 *   SELF_ADMIN_USER    chat.forfof.cloud 管理员用户名（上传时必填）
 *   SELF_ADMIN_PASS    chat.forfof.cloud 管理员密码（上传时必填）
 *   SELF_EXCLUDE_TOOLS chat.forfof.cloud 排除的工具 ID，逗号分隔，默认 graph_editor
 *
 * 用法：
 *   node scripts/tools/publish-tools.mjs [--dry-run] [--only-official] [--only-self] [--tool <id>]
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const distDir = join(rootDir, 'dist-tools')
const packagesDir = join(distDir, 'packages')
const manifestPath = join(distDir, 'tools.json')

const SITE_BASE = (process.env.SITE_BASE_URL || 'https://jx.7fa4.cn:8888/7fa4-chat').replace(/\/+$/, '')
const SELF_BASE = (process.env.SELF_BASE_URL || 'https://chat.forfof.cloud').replace(/\/+$/, '')
const SELF_EXCLUDE = new Set(
  String(process.env.SELF_EXCLUDE_TOOLS ?? 'graph_editor')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
)

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    official: true,
    self: true,
    onlyTool: null,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') opts.help = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--only-official') { opts.official = true; opts.self = false }
    else if (a === '--only-self') { opts.official = false; opts.self = true }
    else if (a === '--tool' && argv[i + 1]) { opts.onlyTool = argv[++i].trim() }
  }
  return opts
}

function loadManifestMap() {
  const map = new Map()
  if (!existsSync(manifestPath)) return map
  try {
    const data = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const tools = Array.isArray(data.tools) ? data.tools : []
    for (const t of tools) {
      if (t && t.id) map.set(t.id, t)
    }
  } catch (err) {
    console.warn(`[warn] 无法解析 tools.json: ${err.message}`)
  }
  return map
}

function parseZipMeta(fileName, manifestMap) {
  const m = fileName.match(/^(.+)-(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)?)\.zip$/)
  const id = m ? m[1] : fileName.replace(/\.zip$/i, '')
  const version = m ? m[2] : '1.0.0'
  const meta = manifestMap.get(id) || {}
  return {
    id,
    version: meta.version || version,
    name: meta.name || id,
    category: meta.category || '通用',
    description: meta.description || meta.summary || '',
  }
}

function listLocalPackages(manifestMap, onlyTool) {
  if (!existsSync(packagesDir)) return []
  return readdirSync(packagesDir)
    .filter((name) => name.endsWith('.zip'))
    .sort()
    .map((name) => {
      const full = join(packagesDir, name)
      const meta = parseZipMeta(name, manifestMap)
      return { name, full, size: statSync(full).size, ...meta }
    })
    .filter((p) => !onlyTool || p.id === onlyTool)
}

async function getOfficialToken() {
  if (process.env.OFFICIAL_TOKEN) return process.env.OFFICIAL_TOKEN.trim()
  const res = await fetch(`${SITE_BASE}/api/tools/dev/token`, { method: 'POST' })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.token) {
    throw new Error(`获取官方开发者令牌失败（HTTP ${res.status}）: ${data?.error || '请设置 OFFICIAL_TOKEN 环境变量'}`)
  }
  return String(data.token)
}

async function uploadOfficial(pkg, token) {
  const buf = readFileSync(pkg.full)
  const res = await fetch(`${SITE_BASE}/api/tools/submit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/zip',
    },
    body: buf,
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || data?.success === false) {
    throw new Error(`HTTP ${res.status}: ${data?.error || '提交失败'}`)
  }
  return data
}

async function loginSelfAdmin() {
  const username = (process.env.SELF_ADMIN_USER || '').trim()
  const password = process.env.SELF_ADMIN_PASS || ''
  if (!username || !password) {
    throw new Error('缺少 SELF_ADMIN_USER / SELF_ADMIN_PASS 环境变量，无法上传到 chat.forfof.cloud')
  }
  const res = await fetch(`${SELF_BASE}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.success) {
    throw new Error(`chat.forfof.cloud 登录失败（HTTP ${res.status}）: ${data?.error || '未知错误'}`)
  }
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean)
  const cookieHeader = setCookie.map((c) => c.split(';')[0]).join('; ')
  if (!cookieHeader) throw new Error('chat.forfof.cloud 登录成功但未返回 Cookie')
  return cookieHeader
}

async function uploadSelf(pkg, cookieHeader) {
  const buf = readFileSync(pkg.full)
  const qs = new URLSearchParams({
    id: pkg.id,
    version: pkg.version,
    name: pkg.name,
    category: pkg.category,
    description: pkg.description,
  })
  const res = await fetch(`${SELF_BASE}/api/admin/tools/upload?${qs.toString()}`, {
    method: 'POST',
    headers: {
      Cookie: cookieHeader,
      'Content-Type': 'application/zip',
    },
    body: buf,
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.success) {
    throw new Error(`HTTP ${res.status}: ${data?.error || '上传失败'}`)
  }
  return data
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('用法：node scripts/tools/publish-tools.mjs [--dry-run] [--only-official] [--only-self] [--tool <id>]')
    console.log(`默认双端上传：\n  官方站点：${SITE_BASE}\n  chat.forfof.cloud：${SELF_BASE}（排除：${[...SELF_EXCLUDE].join(', ') || '无'}）`)
    return
  }

  const manifestMap = loadManifestMap()
  const packages = listLocalPackages(manifestMap, opts.onlyTool)
  if (!packages.length) {
    console.log(`[提示] 未找到待上传的商店包：${packagesDir}`)
    console.log('       请先执行 `npm run build:tools`。')
    return
  }

  console.log(`待发布工具包（${packages.length} 个）：`)
  for (const p of packages) {
    const kb = (p.size / 1024).toFixed(1)
    const skipSelf = SELF_EXCLUDE.has(p.id)
    console.log(`  - ${p.id}@${p.version}  (${kb} KB)  [官方:${opts.official ? '传' : '跳过'} / chat.forfof.cloud:${opts.self ? (skipSelf ? '排除' : '传') : '跳过'}]`)
  }
  if (opts.dryRun) {
    console.log('\n[dry-run] 仅预览计划，未执行网络上传。')
    return
  }

  let hasErr = false

  if (opts.official) {
    console.log(`\n▶ 上传至官方站点 ${SITE_BASE}`)
    try {
      const token = await getOfficialToken()
      for (const pkg of packages) {
        try {
          await uploadOfficial(pkg, token)
          console.log(`  ✓ ${pkg.id}@${pkg.version}`)
        } catch (err) {
          hasErr = true
          console.error(`  ✗ ${pkg.id}@${pkg.version}: ${err.message}`)
        }
      }
    } catch (err) {
      hasErr = true
      console.error(`  ✗ 官方站点鉴权失败: ${err.message}`)
    }
  }

  if (opts.self) {
    const selfPkgs = packages.filter((p) => !SELF_EXCLUDE.has(p.id))
    console.log(`\n▶ 上传至 chat.forfof.cloud ${SELF_BASE}（排除：${[...SELF_EXCLUDE].join(', ') || '无'}）`)
    if (!selfPkgs.length) {
      console.log('  （无需要上传到 chat.forfof.cloud 的工具包）')
    } else {
      try {
        const cookie = await loginSelfAdmin()
        for (const pkg of selfPkgs) {
          try {
            await uploadSelf(pkg, cookie)
            console.log(`  ✓ ${pkg.id}@${pkg.version}`)
          } catch (err) {
            hasErr = true
            console.error(`  ✗ ${pkg.id}@${pkg.version}: ${err.message}`)
          }
        }
      } catch (err) {
        hasErr = true
        console.error(`  ✗ chat.forfof.cloud 登录失败: ${err.message}`)
      }
    }
  }

  if (hasErr) process.exitCode = 1
}

main().catch((err) => {
  console.error(`[tools] 发布失败：${err && err.message ? err.message : err}`)
  process.exitCode = 1
})
