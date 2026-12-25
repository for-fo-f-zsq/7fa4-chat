/**
 * scripts/tools/validate-tool.mjs —— 工具清单/权限/文件列表校验与通用文件辅助。
 *
 * 被 build-tools.mjs 与 install-tools-local.mjs 复用，只依赖 Node 标准库。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { join } from 'node:path'

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SHA256_RE = /^[0-9a-f]{64}$/i
const TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]*$/
const CANONICAL_PERMISSIONS = Object.freeze(new Set([
  'files.read', 'files.write', 'clipboard.read', 'clipboard.write',
  'notify', 'shell.open', 'timer.float',
  'chat.share', 'chat.insert', 'chat.action', 'chat.context',
  'users.read', 'tools.invoke', 'window.overlay',
  'autostart', 'audio', 'display', 'theme', 'storage', 'logs', 'window'
]))
const LEGACY_UMBRELLA_PERMISSIONS = Object.freeze(new Set(['files', 'clipboard', 'users', 'notifications', 'links']))

function fail(msg) {
  throw new Error(msg)
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/** 读取 JSON 文件（容忍 Windows 编辑器常见 UTF-8 BOM）。 */
function readJsonFile(filePath) {
  let text = readFileSync(filePath, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return JSON.parse(text)
}

/** 原子写入文件（先写同目录临时文件再 rename）。 */
async function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}`
  await fs.writeFile(tmp, content)
  await fs.rename(tmp, filePath)
}

/** 校验权限列表：v2 manifest 必须使用去重后的规范细粒度权限，禁止 legacy 泛化别名 */
function validatePermissions(permissions, dirName, { strict = true } = {}) {
  if (permissions === undefined) return []
  if (!Array.isArray(permissions)) {
    fail(`tools/${dirName}/manifest.json 的 permissions 必须是字符串数组`)
  }
  const seen = new Set()
  const out = []
  for (const raw of permissions) {
    if (typeof raw !== 'string' || !raw.trim()) {
      fail(`tools/${dirName}/manifest.json 的 permissions 含非法项：${JSON.stringify(raw)}`)
    }
    const perm = raw.trim()
    if (strict && LEGACY_UMBRELLA_PERMISSIONS.has(perm)) {
      fail(`tools/${dirName}/manifest.json 的权限 "${perm}" 是已废弃的泛化别名，请改为细粒度规范权限（如 files.read/files.write、clipboard.read/clipboard.write）`)
    }
    if (strict && !CANONICAL_PERMISSIONS.has(perm)) {
      fail(`tools/${dirName}/manifest.json 包含未知权限 "${perm}"`)
    }
    if (strict && seen.has(perm)) {
      fail(`tools/${dirName}/manifest.json 的 permissions 存在重复项："${perm}"`)
    }
    if (!seen.has(perm)) {
      seen.add(perm)
      out.push(perm)
    }
  }
  return out
}

/** 校验 files 完整性清单（path 唯一、size 非负整数、sha256 为 64 位十六进制） */
function validateFilesMap(files, label = 'manifest') {
  if (!Array.isArray(files) || files.length === 0) {
    fail(`[${label}] files 清单为空或不是数组`)
  }
  const seen = new Set()
  for (const file of files) {
    if (!file || typeof file !== 'object') {
      fail(`[${label}] files 项非法：${JSON.stringify(file)}`)
    }
    if (typeof file.path !== 'string' || !file.path || file.path.startsWith('/') || file.path.includes('..')) {
      fail(`[${label}] files.path 非法：${JSON.stringify(file.path)}`)
    }
    if (seen.has(file.path)) {
      fail(`[${label}] files.path 重复：${file.path}`)
    }
    seen.add(file.path)
    if (!Number.isInteger(file.size) || file.size < 0) {
      fail(`[${label}] files.size 非法（${file.path}）：${JSON.stringify(file.size)}`)
    }
    if (typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256)) {
      fail(`[${label}] files.sha256 非法（${file.path}）：${JSON.stringify(file.sha256)}`)
    }
  }
  return files
}

/** 校验遗留 tool.json 与 manifest.json 一致（若仍并存） */
function assertLegacyToolJsonConsistent(toolRoot, dirName, tool) {
  const legacyPath = join(toolRoot, 'tool.json')
  if (!existsSync(legacyPath)) return
  let legacy
  try {
    legacy = readJsonFile(legacyPath)
  } catch (e) {
    fail(`tools/${dirName}/tool.json 不是合法 JSON：${e.message}`)
  }
  const mismatches = []
  if (legacy.id !== undefined && legacy.id !== tool.id) mismatches.push(`id=${legacy.id}（manifest.json ${tool.id}）`)
  if (legacy.version !== undefined && legacy.version !== tool.version) {
    mismatches.push(`version=${legacy.version}（manifest.json ${tool.version}）`)
  }
  if (legacy.entry !== undefined && legacy.entry !== tool.entry) {
    mismatches.push(`entry=${legacy.entry}（manifest.json ${tool.entry}）`)
  }
  if (mismatches.length > 0) {
    fail(`tools/${dirName}/tool.json 与 manifest.json 不一致：${mismatches.join('，')}。请以 manifest.json 为准并移除重复的 tool.json。`)
  }
}

/** 读取并校验单个工具目录；缺 manifest.json 且缺 tool.json 时返回 null。 */
function loadAndValidateTool(toolsDir, dirName, { warn = console.log } = {}) {
  const toolRoot = join(toolsDir, dirName)
  const manifestSrc = join(toolRoot, 'manifest.json')
  const legacyPath = join(toolRoot, 'tool.json')
  const hasManifest = existsSync(manifestSrc)
  const hasLegacy = existsSync(legacyPath)

  if (!hasManifest && !hasLegacy) {
    warn(`[warn] 跳过 tools/${dirName}：缺少 manifest.json`)
    return null
  }
  const metaPath = hasManifest ? manifestSrc : legacyPath
  const metaFile = hasManifest ? 'manifest.json' : 'tool.json'
  if (!hasManifest) {
    warn(`[warn] tools/${dirName} 仅存在遗留 tool.json，建议迁移为单文件 manifest.json v2`)
  }
  let meta
  try {
    meta = readJsonFile(metaPath)
  } catch (e) {
    fail(`tools/${dirName}/${metaFile} 不是合法 JSON：${e.message}`)
  }

  const manifestVersion = Number(meta.manifestVersion || 1)
  const isV2 = hasManifest && manifestVersion >= 2
  if (typeof meta.id !== 'string' || !TOOL_ID_RE.test(meta.id)) {
    fail(`tools/${dirName}/${metaFile} 的 id 非法：${JSON.stringify(meta.id)}（期望小写字母/数字/-/_）`)
  }
  if (meta.id !== dirName) fail(`tools/${dirName}/${metaFile} 的 id（${meta.id}）必须与目录名一致`)
  if (typeof meta.name !== 'string' || !meta.name.trim()) fail(`tools/${dirName}/${metaFile} 缺少 name`)
  if (typeof meta.version !== 'string' || !SEMVER_RE.test(meta.version)) {
    fail(`tools/${dirName}/${metaFile} 的 version 非法：${JSON.stringify(meta.version)}（期望 SemVer x.y.z）`)
  }
  if (typeof meta.minAppVersion !== 'string' || !SEMVER_RE.test(meta.minAppVersion)) {
    fail(`tools/${dirName}/${metaFile} 的 minAppVersion 非法：${JSON.stringify(meta.minAppVersion)}（期望 SemVer x.y.z）`)
  }

  const permissions = hasManifest ? validatePermissions(meta.permissions, dirName, { strict: isV2 }) : []
  const entry = typeof meta.entry === 'string' && meta.entry ? meta.entry : 'index.html'
  if (!existsSync(join(toolRoot, entry))) {
    fail(`tools/${dirName}/${entry} 不存在（${metaFile} 的 entry 指向了不存在的文件）`)
  }
  if (!existsSync(join(toolRoot, 'index.html'))) {
    fail(`tools/${dirName}/index.html 不存在（Vite 构建入口）`)
  }
  if (hasManifest && hasLegacy) {
    assertLegacyToolJsonConsistent(toolRoot, dirName, { id: meta.id, version: meta.version, entry })
  }

  const desc = [meta.desc, meta.summary, meta.description].find((v) => typeof v === 'string' && v.trim())?.trim() || ''
  return {
    id: meta.id,
    name: meta.name.trim(),
    desc,
    icon: typeof meta.icon === 'string' && meta.icon.trim() ? meta.icon.trim() : 'fas fa-puzzle-piece',
    version: meta.version,
    minAppVersion: meta.minAppVersion,
    manifestVersion: isV2 ? manifestVersion : 1,
    protocol: typeof meta.protocol === 'string' ? meta.protocol : isV2 ? '^2.0' : '^1.0',
    permissions,
    entry,
    root: toolRoot
  }
}

export {
  CANONICAL_PERMISSIONS, LEGACY_UMBRELLA_PERMISSIONS, SEMVER_RE, SHA256_RE, TOOL_ID_RE,
  assertLegacyToolJsonConsistent, loadAndValidateTool, readJsonFile,
  sha256File, validateFilesMap, validatePermissions, writeFileAtomic
}
