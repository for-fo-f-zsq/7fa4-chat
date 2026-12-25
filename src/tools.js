// 工具包存储与 Tool Protocol v2 校验器（零外部依赖）：
// - 纯 Node ZIP 中央目录解析器（CRC32 校验、ZIP-slip 拒绝、符号链接拒绝、单文件/总量/压缩比 zip-bomb 防护）
// - manifest.json v2 原生校验（兼容 v1）+ SemVer 比较（支持 prerelease）+ 规范权限 + manifest.files SHA-256 校验
// - 可选 SemVer 单调递增校验（管理员可传 force: true 覆盖）
// - 使用 atomicWriteFile 原子写入 catalog.json 与包文件
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { atomicWriteFile, makeError, safeJoin } from './http-utils.js'

const TOOL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const SHA256_RE = /^[a-f0-9]{64}$/i
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
const PERMISSION_RE = /^[a-z][a-z0-9._-]{0,31}(?::[a-z][a-z0-9._-]{0,31})?$/

// 规范粒度权限集合（Tool Protocol v2）
export const CANONICAL_PERMISSIONS = new Set([
  'storage',
  'storage:read',
  'storage:write',
  'files',
  'files:read',
  'files:write',
  'chat:read',
  'chat:send',
  'users:read',
  'groups:read',
  'network',
  'clipboard',
  'clipboard:read',
  'clipboard:write',
  'notifications',
  'audio',
  'camera',
  'theme',
  'ui:modal',
  'ui:toast',
  'events',
])

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

const DEFAULT_MAX_ZIP_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_ENTRY_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 2000
const DEFAULT_MAX_RATIO = 200

// IEEE 802.3 CRC32 查表
const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  CRC_TABLE[i] = c >>> 0
}

export function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function timingSafeHexEqual(a, b) {
  if (!SHA256_RE.test(a) || !SHA256_RE.test(b)) return false
  const ba = Buffer.from(a.toLowerCase(), 'hex')
  const bb = Buffer.from(b.toLowerCase(), 'hex')
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

function sanitizeFilePart(name) {
  return path.basename(String(name || 'tool'))
    .replace(/[\r\n\0"\\/:*?<>|]/g, '_')
    .trim()
    .slice(0, 120) || 'tool'
}

// ===== SemVer 2.0.0 =====
export function parseSemver(version) {
  if (typeof version !== 'string') return null
  const trimmed = version.trim()
  const m = SEMVER_RE.exec(trimmed)
  if (!m) return null
  return {
    raw: trimmed,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
    build: m[5] ? m[5].split('.') : [],
  }
}

export function isValidSemver(version) {
  return parseSemver(version) !== null
}

/**
 * SemVer 2.0.0 比较：返回 -1（a < b）、0（a == b）、1（a > b）。
 * 无效版本抛出 400 错误。
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa) throw makeError(400, `非法 SemVer 版本号: ${a}`, 'INVALID_SEMVER')
  if (!pb) throw makeError(400, `非法 SemVer 版本号: ${b}`, 'INVALID_SEMVER')

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1

  const preA = pa.prerelease
  const preB = pb.prerelease
  if (!preA.length && !preB.length) return 0
  if (!preA.length) return 1
  if (!preB.length) return -1

  const len = Math.max(preA.length, preB.length)
  for (let i = 0; i < len; i++) {
    if (i >= preA.length) return -1
    if (i >= preB.length) return 1
    const idA = preA[i]
    const idB = preB[i]
    if (idA === idB) continue
    const numA = /^\d+$/.test(idA)
    const numB = /^\d+$/.test(idB)
    if (numA && numB) {
      const nA = Number(idA)
      const nB = Number(idB)
      return nA < nB ? -1 : 1
    }
    if (numA) return -1
    if (numB) return 1
    return idA < idB ? -1 : 1
  }
  return 0
}

// ===== 路径安全校验（ZIP-slip 防护） =====
function validateArchiveEntryPath(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw makeError(400, 'ZIP 条目路径为空', 'ZIP_INVALID_PATH')
  }
  if (rawName.includes('\0')) {
    throw makeError(400, 'ZIP 条目路径包含非法空字符', 'ZIP_INVALID_PATH')
  }
  const unified = rawName.replace(/\\/g, '/')
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified)) {
    throw makeError(400, `ZIP 条目不允许使用绝对路径: ${rawName}`, 'ZIP_SLIP')
  }
  const isDir = unified.endsWith('/')
  const parts = unified.split('/')
  const cleanParts = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      throw makeError(400, `检测到 ZIP-slip 路径穿越: ${rawName}`, 'ZIP_SLIP')
    }
    cleanParts.push(part)
  }
  const normalized = cleanParts.join('/')
  if (!normalized) {
    return { normalized: '', isDir: true }
  }
  const check = path.posix.normalize(normalized)
  if (check.startsWith('..') || check.startsWith('/')) {
    throw makeError(400, `检测到 ZIP-slip 路径穿越: ${rawName}`, 'ZIP_SLIP')
  }
  return { normalized: check, isDir }
}

/**
 * 纯 Node ZIP 中央目录解析器。
 * 校验项：EOCD、单盘、无加密、CRC32、ZIP-slip、符号链接、特殊文件、重复路径、单文件/总量/压缩比上限。
 */
export function parseZipBuffer(buffer, opts = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  const maxEntryBytes = Number(opts.maxEntryBytes) > 0 ? Number(opts.maxEntryBytes) : DEFAULT_MAX_ENTRY_BYTES
  const maxTotalBytes = Number(opts.maxTotalBytes) > 0 ? Number(opts.maxTotalBytes) : DEFAULT_MAX_TOTAL_BYTES
  const maxEntries = Number(opts.maxEntries) > 0 ? Number(opts.maxEntries) : DEFAULT_MAX_ENTRIES
  const maxRatio = Number(opts.maxRatio) > 0 ? Number(opts.maxRatio) : DEFAULT_MAX_RATIO

  if (buf.length < 22) {
    throw makeError(400, 'ZIP 文件过小或已损坏', 'ZIP_INVALID')
  }

  // 从末尾向前查找 EOCD 签名
  const minOffset = Math.max(0, buf.length - 22 - 65535)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) {
    throw makeError(400, '无效的 ZIP 文件：未找到中央目录结束记录', 'ZIP_INVALID')
  }

  const diskNo = buf.readUInt16LE(eocdOffset + 4)
  const cdDiskNo = buf.readUInt16LE(eocdOffset + 6)
  const diskEntries = buf.readUInt16LE(eocdOffset + 8)
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (diskNo !== 0 || cdDiskNo !== 0 || diskEntries !== totalEntries) {
    throw makeError(400, '不支持分卷 ZIP 文件', 'ZIP_UNSUPPORTED')
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw makeError(400, '不支持 ZIP64 格式', 'ZIP_UNSUPPORTED')
  }
  if (totalEntries > maxEntries) {
    throw makeError(400, `ZIP 文件条目过多（上限 ${maxEntries}）`, 'ZIP_TOO_MANY_ENTRIES')
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw makeError(400, 'ZIP 中央目录越界', 'ZIP_INVALID')
  }

  const entries = []
  const fileMap = new Map()
  const seenPaths = new Set()
  let offset = cdOffset
  let totalUncompressed = 0

  for (let idx = 0; idx < totalEntries; idx++) {
    if (offset + 46 > eocdOffset) {
      throw makeError(400, 'ZIP 中央目录记录截断', 'ZIP_INVALID')
    }
    if (buf.readUInt32LE(offset) !== CD_SIG) {
      throw makeError(400, 'ZIP 中央目录签名无效', 'ZIP_INVALID')
    }

    const versionMadeBy = buf.readUInt16LE(offset + 4)
    const flags = buf.readUInt16LE(offset + 8)
    const method = buf.readUInt16LE(offset + 10)
    const expectedCrc = buf.readUInt32LE(offset + 16)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const uncompressedSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const externalAttrs = buf.readUInt32LE(offset + 38)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)

    const cdRecordEnd = offset + 46 + nameLen + extraLen + commentLen
    if (cdRecordEnd > eocdOffset) {
      throw makeError(400, 'ZIP 中央目录条目越界', 'ZIP_INVALID')
    }

    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset = cdRecordEnd

    if (flags & 0x01) {
      throw makeError(400, `不支持加密的 ZIP 条目: ${rawName}`, 'ZIP_ENCRYPTED')
    }

    // 符号链接与特殊文件检测（Unix creator=3 或存在 S_IFMT 文件类型位）
    const creatorOs = versionMadeBy >> 8
    const unixMode = (externalAttrs >>> 16) & 0o170000
    if (creatorOs === 3 || unixMode !== 0) {
      if (unixMode === 0o120000) {
        throw makeError(400, `ZIP 不允许包含符号链接: ${rawName}`, 'ZIP_SYMLINK')
      }
      if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
        throw makeError(400, `ZIP 不允许包含特殊文件: ${rawName}`, 'ZIP_SPECIAL_FILE')
      }
    }

    const { normalized, isDir } = validateArchiveEntryPath(rawName)
    if (!normalized) continue

    const isDirEntry = isDir || unixMode === 0o040000
    if (seenPaths.has(normalized)) {
      throw makeError(400, `ZIP 包含重复条目路径: ${normalized}`, 'ZIP_DUPLICATE')
    }
    seenPaths.add(normalized)

    if (isDirEntry) {
      entries.push({ name: normalized, isDirectory: true, size: 0, crc32: 0, method, data: null, sha256: null })
      continue
    }

    if (method !== 0 && method !== 8) {
      throw makeError(400, `不支持的 ZIP 压缩方式 (${method}): ${normalized}`, 'ZIP_UNSUPPORTED_METHOD')
    }

    if (uncompressedSize > maxEntryBytes) {
      throw makeError(400, `ZIP 单文件超过解压上限（${maxEntryBytes} 字节）: ${normalized}`, 'ZIP_BOMB')
    }
    if (totalUncompressed + uncompressedSize > maxTotalBytes) {
      throw makeError(400, `ZIP 解压总大小超过上限（${maxTotalBytes} 字节）`, 'ZIP_BOMB')
    }

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw makeError(400, `ZIP 本地文件头无效: ${normalized}`, 'ZIP_INVALID')
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > cdOffset) {
      throw makeError(400, `ZIP 文件数据越界: ${normalized}`, 'ZIP_INVALID')
    }

    const compressed = buf.subarray(dataStart, dataEnd)
    let data
    if (method === 0) {
      if (compressed.length !== uncompressedSize) {
        throw makeError(400, `ZIP 存储条目长度不匹配: ${normalized}`, 'ZIP_INVALID')
      }
      data = Buffer.from(compressed)
    } else {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBytes })
      } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') {
          throw makeError(400, `ZIP 检测到炸弹风险（解压超过单文件上限）: ${normalized}`, 'ZIP_BOMB')
        }
        throw makeError(400, `ZIP 解压失败: ${normalized}`, 'ZIP_INVALID')
      }
    }

    if (data.length !== uncompressedSize) {
      throw makeError(400, `ZIP 解压大小与目录声明不一致: ${normalized}`, 'ZIP_SIZE_MISMATCH')
    }
    if (compressed.length > 0 && data.length > 100 * 1024 && (data.length / compressed.length) > maxRatio) {
      throw makeError(400, `ZIP 压缩比异常（疑似 zip bomb）: ${normalized}`, 'ZIP_BOMB')
    }

    totalUncompressed += data.length
    if (totalUncompressed > maxTotalBytes) {
      throw makeError(400, `ZIP 解压总大小超过上限（${maxTotalBytes} 字节）`, 'ZIP_BOMB')
    }

    const actualCrc = crc32(data)
    if (actualCrc !== expectedCrc) {
      throw makeError(400, `ZIP CRC32 校验失败: ${normalized}`, 'ZIP_CRC_MISMATCH')
    }

    const fileSha = sha256Hex(data)
    const entry = {
      name: normalized,
      isDirectory: false,
      size: data.length,
      crc32: actualCrc,
      method,
      data,
      sha256: fileSha,
    }
    entries.push(entry)
    fileMap.set(normalized, entry)
  }

  return { entries, fileMap, totalBytes: totalUncompressed }
}

// ===== 权限规范化与 manifest.json v2/v1 校验 =====
function normalizePermissions(rawPermissions, { manifestVersion = 2, strict = false } = {}) {
  if (rawPermissions === undefined || rawPermissions === null) return []
  const arr = Array.isArray(rawPermissions)
    ? rawPermissions
    : String(rawPermissions).split(/[,，\s]+/)
  const out = []
  const seen = new Set()
  for (const item of arr) {
    const p = String(item || '').trim()
    if (!p) continue
    if (!PERMISSION_RE.test(p)) {
      throw makeError(400, `非法权限声明: ${p}`, 'INVALID_PERMISSION')
    }
    if (manifestVersion === 2 && strict && !CANONICAL_PERMISSIONS.has(p)) {
      throw makeError(400, `未知的 Tool Protocol v2 权限: ${p}`, 'UNKNOWN_PERMISSION')
    }
    if (!seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  return out
}

function normalizeManifestFiles(rawFiles) {
  const list = []
  if (Array.isArray(rawFiles)) {
    for (const item of rawFiles) {
      if (!item || typeof item !== 'object') {
        throw makeError(400, 'manifest.files 条目必须是对象', 'INVALID_MANIFEST')
      }
      const p = String(item.path || item.file || '').trim()
      const { normalized, isDir } = validateArchiveEntryPath(p)
      if (!normalized || isDir) {
        throw makeError(400, `manifest.files 包含无效文件路径: ${p}`, 'INVALID_MANIFEST')
      }
      const sha256 = item.sha256 ? String(item.sha256).trim().toLowerCase() : ''
      if (sha256 && !SHA256_RE.test(sha256)) {
        throw makeError(400, `manifest.files 中 ${normalized} 的 sha256 格式非法`, 'INVALID_MANIFEST')
      }
      const size = item.size !== undefined ? Number(item.size) : undefined
      if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) {
        throw makeError(400, `manifest.files 中 ${normalized} 的 size 非法`, 'INVALID_MANIFEST')
      }
      list.push({ path: normalized, sha256, size })
    }
    return list
  }

  if (rawFiles && typeof rawFiles === 'object') {
    for (const [rawPath, spec] of Object.entries(rawFiles)) {
      const { normalized, isDir } = validateArchiveEntryPath(rawPath)
      if (!normalized || isDir) {
        throw makeError(400, `manifest.files 包含无效文件路径: ${rawPath}`, 'INVALID_MANIFEST')
      }
      if (typeof spec === 'string') {
        const sha256 = spec.trim().toLowerCase()
        if (!SHA256_RE.test(sha256)) {
          throw makeError(400, `manifest.files 中 ${normalized} 的 sha256 格式非法`, 'INVALID_MANIFEST')
        }
        list.push({ path: normalized, sha256, size: undefined })
      } else if (spec && typeof spec === 'object') {
        const sha256 = spec.sha256 ? String(spec.sha256).trim().toLowerCase() : ''
        if (sha256 && !SHA256_RE.test(sha256)) {
          throw makeError(400, `manifest.files 中 ${normalized} 的 sha256 格式非法`, 'INVALID_MANIFEST')
        }
        const size = spec.size !== undefined ? Number(spec.size) : undefined
        if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) {
          throw makeError(400, `manifest.files 中 ${normalized} 的 size 非法`, 'INVALID_MANIFEST')
        }
        list.push({ path: normalized, sha256, size })
      } else {
        throw makeError(400, `manifest.files 中 ${normalized} 的声明格式非法`, 'INVALID_MANIFEST')
      }
    }
    return list
  }

  throw makeError(400, 'manifest.files 必须为对象或数组', 'INVALID_MANIFEST')
}

export function validateManifest(manifest, opts = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw makeError(400, 'manifest.json 必须是 JSON 对象', 'INVALID_MANIFEST')
  }

  const rawVer = manifest.manifestVersion ?? manifest.manifest_version
  let manifestVersion
  if (rawVer === undefined || rawVer === null) {
    manifestVersion = 1
  } else if (Number(rawVer) === 1) {
    manifestVersion = 1
  } else if (Number(rawVer) === 2) {
    manifestVersion = 2
  } else {
    throw makeError(400, `不支持的 manifestVersion: ${rawVer}（仅支持 1 或 2）`, 'UNSUPPORTED_MANIFEST_VERSION')
  }

  const id = String(manifest.id || opts.fallbackId || '').trim()
  if (!TOOL_ID_RE.test(id)) {
    throw makeError(400, 'manifest.id 不合法（需为 1-64 位字母、数字、_ 或 -）', 'INVALID_MANIFEST')
  }
  if (opts.expectedId && id !== opts.expectedId) {
    throw makeError(400, `工具包 manifest.id (${id}) 与目标 ID (${opts.expectedId}) 不一致`, 'ID_MISMATCH')
  }

  const name = String(manifest.name || (manifestVersion === 1 ? id : '')).trim()
  if (!name || name.length > 80) {
    throw makeError(400, 'manifest.name 不能为空且不超过 80 字符', 'INVALID_MANIFEST')
  }

  const version = String(manifest.version || opts.fallbackVersion || '').trim()
  if (!isValidSemver(version)) {
    throw makeError(400, `manifest.version 不是合法的 SemVer 版本号: ${version}`, 'INVALID_SEMVER')
  }
  if (opts.expectedVersion && version !== opts.expectedVersion) {
    throw makeError(400, `工具包 manifest.version (${version}) 与目标版本 (${opts.expectedVersion}) 不一致`, 'VERSION_MISMATCH')
  }

  const description = String(manifest.description || '').trim().slice(0, 1000)
  const category = String(manifest.category || '通用').trim().slice(0, 40) || '通用'

  let entry = ''
  if (manifest.entry !== undefined && manifest.entry !== null && manifest.entry !== '') {
    const res = validateArchiveEntryPath(String(manifest.entry))
    if (!res.normalized || res.isDir) {
      throw makeError(400, `manifest.entry 路径非法: ${manifest.entry}`, 'INVALID_MANIFEST')
    }
    entry = res.normalized
  }

  const permissions = normalizePermissions(manifest.permissions, {
    manifestVersion,
    strict: opts.strictPermissions === true,
  })

  const minClientVersion = manifest.minClientVersion || manifest.engines?.client || ''
  if (minClientVersion && !isValidSemver(String(minClientVersion))) {
    throw makeError(400, `minClientVersion 不是合法 SemVer: ${minClientVersion}`, 'INVALID_MANIFEST')
  }

  const files = manifest.files !== undefined ? normalizeManifestFiles(manifest.files) : null

  return {
    manifestVersion,
    id,
    name,
    version,
    description,
    category,
    entry,
    permissions,
    minClientVersion: minClientVersion ? String(minClientVersion).trim() : '',
    files,
  }
}

function findManifestInArchive(fileMap) {
  if (fileMap.has('manifest.json')) {
    return { prefix: '', entry: fileMap.get('manifest.json') }
  }
  // 支持单层包裹目录（如 my-tool-1.0.0/manifest.json）
  const topDirs = new Set()
  for (const name of fileMap.keys()) {
    const slash = name.indexOf('/')
    if (slash <= 0) return null
    topDirs.add(name.slice(0, slash))
    if (topDirs.size > 1) return null
  }
  if (topDirs.size === 1) {
    const only = [...topDirs][0]
    const wrapped = `${only}/manifest.json`
    if (fileMap.has(wrapped)) {
      return { prefix: `${only}/`, entry: fileMap.get(wrapped) }
    }
  }
  return null
}

function verifyManifestFiles(manifestInfo, fileMap, prefix) {
  if (!manifestInfo.files || !manifestInfo.files.length) return
  for (const spec of manifestInfo.files) {
    const archivePath = prefix ? `${prefix}${spec.path}` : spec.path
    const actual = fileMap.get(archivePath)
    if (!actual) {
      throw makeError(400, `manifest.files 声明的文件在包内缺失: ${spec.path}`, 'MANIFEST_FILE_MISSING')
    }
    if (spec.size !== undefined && actual.size !== spec.size) {
      throw makeError(400, `文件大小校验失败: ${spec.path}`, 'MANIFEST_SIZE_MISMATCH')
    }
    if (spec.sha256 && !timingSafeHexEqual(spec.sha256, actual.sha256)) {
      throw makeError(400, `文件 SHA-256 校验失败: ${spec.path}`, 'MANIFEST_HASH_MISMATCH')
    }
  }
}

function getToolsDir(config) {
  return path.resolve(config.toolsDir || config.packagesDir)
}

export function createToolStore({ config } = {}) {
  const maxZipBytes = Number(config?.toolMaxZipBytes) > 0 ? Number(config.toolMaxZipBytes) : DEFAULT_MAX_ZIP_BYTES
  let writeQueue = Promise.resolve()

  function toolsDir() {
    return getToolsDir(config)
  }

  function catalogPath() {
    return path.join(toolsDir(), 'catalog.json')
  }

  function readCatalogRaw() {
    const p = catalogPath()
    if (!fs.existsSync(p)) return { items: [], updatedAt: 0 }
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'))
      const items = Array.isArray(data)
        ? data
        : (Array.isArray(data?.items) ? data.items : (Array.isArray(data?.tools) ? data.tools : []))
      return { items: items.filter((t) => t && typeof t === 'object' && t.id), updatedAt: Number(data?.updatedAt) || 0 }
    } catch {
      return { items: [], updatedAt: 0 }
    }
  }

  function enrichTool(t) {
    const dir = toolsDir()
    const fileName = sanitizeFilePart(t.packageFile || `${t.id}-${t.version || '1.0.0'}.zip`)
    const pkgPath = safeJoin(dir, fileName)
    let fileExists = false
    let diskSize = 0
    if (pkgPath) {
      try {
        const st = fs.statSync(pkgPath)
        if (st.isFile()) {
          fileExists = true
          diskSize = st.size
        }
      } catch {}
    }
    return {
      ...t,
      enabled: t.enabled !== false,
      manifestVersion: Number(t.manifestVersion) === 2 ? 2 : 1,
      permissions: Array.isArray(t.permissions) ? t.permissions : [],
      packageFile: fileName,
      fileExists,
      diskSize,
    }
  }

  function readCatalog() {
    return readCatalogRaw().items.map(enrichTool)
  }

  function getPublicCatalog() {
    return readCatalogRaw().items
      .filter((t) => t && t.enabled !== false)
      .map(enrichTool)
  }

  function withWriteLock(fn) {
    const run = writeQueue.then(fn, fn)
    writeQueue = run.catch(() => {})
    return run
  }

  async function writeCatalogAtomic(items) {
    const dir = toolsDir()
    fs.mkdirSync(dir, { recursive: true })
    const payload = JSON.stringify({ items, updatedAt: Math.floor(Date.now() / 1000) }, null, 2)
    await atomicWriteFile(catalogPath(), Buffer.from(payload, 'utf8'))
  }

  /**
   * 校验并持久化上传的 .zip 工具包。
   * opts: { id, version, name, description, category, force, requireManifest, strictPermissions }
   */
  async function uploadPackage(buffer, opts = {}) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
    if (!buf.length) throw makeError(400, '上传文件为空', 'EMPTY_UPLOAD')
    if (buf.length > maxZipBytes) {
      throw makeError(413, `工具包超过大小上限（${Math.round(maxZipBytes / 1048576)}MB）`, 'PAYLOAD_TOO_LARGE')
    }
    if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
      throw makeError(400, '仅支持上传 .zip 工具包', 'INVALID_ZIP')
    }

    const parsed = parseZipBuffer(buf, {
      maxEntryBytes: opts.maxEntryBytes,
      maxTotalBytes: opts.maxTotalBytes || maxZipBytes,
      maxEntries: opts.maxEntries,
    })

    const foundManifest = findManifestInArchive(parsed.fileMap)
    let manifestInfo

    if (foundManifest) {
      let rawManifest
      try {
        rawManifest = JSON.parse(foundManifest.entry.data.toString('utf8').replace(/^\uFEFF/, ''))
      } catch {
        throw makeError(400, 'manifest.json 不是合法 JSON', 'INVALID_MANIFEST')
      }
      manifestInfo = validateManifest(rawManifest, {
        fallbackId: opts.id,
        fallbackVersion: opts.version,
        expectedId: opts.id || undefined,
        expectedVersion: opts.version || undefined,
        strictPermissions: opts.strictPermissions === true,
      })
      if (manifestInfo.entry) {
        const entryPath = foundManifest.prefix ? `${foundManifest.prefix}${manifestInfo.entry}` : manifestInfo.entry
        if (!parsed.fileMap.has(entryPath)) {
          throw makeError(400, `manifest.entry 指向的文件不存在: ${manifestInfo.entry}`, 'MANIFEST_ENTRY_MISSING')
        }
      }
      verifyManifestFiles(manifestInfo, parsed.fileMap, foundManifest.prefix)
    } else {
      if (opts.requireManifest !== false) {
        throw makeError(400, '工具包缺少 manifest.json', 'MANIFEST_MISSING')
      }
      const id = String(opts.id || '').trim()
      const version = String(opts.version || '1.0.0').trim()
      manifestInfo = validateManifest({
        manifestVersion: 1,
        id,
        name: String(opts.name || id).trim(),
        version,
        description: String(opts.description || '').trim(),
        category: String(opts.category || '通用').trim(),
      })
    }

    const packageSha256 = sha256Hex(buf)
    const now = Math.floor(Date.now() / 1000)

    return withWriteLock(async () => {
      const { items } = readCatalogRaw()
      const idx = items.findIndex((t) => t && t.id === manifestInfo.id)
      const prev = idx >= 0 ? items[idx] : null

      if (prev && prev.version && isValidSemver(prev.version)) {
        const cmp = compareSemver(manifestInfo.version, prev.version)
        if (cmp <= 0 && !opts.force) {
          throw makeError(
            409,
            `版本号必须高于当前已发布版本（当前 ${prev.version}，上传 ${manifestInfo.version}）；如需覆盖请勾选强制替换`,
            'VERSION_NOT_MONOTONIC',
          )
        }
      }

      const fileName = sanitizeFilePart(`${manifestInfo.id}-${manifestInfo.version}.zip`)
      const dir = toolsDir()
      fs.mkdirSync(dir, { recursive: true })
      const targetPath = safeJoin(dir, fileName)
      if (!targetPath) throw makeError(400, '文件名非法', 'INVALID_FILENAME')

      await atomicWriteFile(targetPath, buf)

      const entry = {
        ...(prev || {}),
        id: manifestInfo.id,
        name: String(opts.name || manifestInfo.name || prev?.name || manifestInfo.id).trim(),
        version: manifestInfo.version,
        description: String(opts.description || manifestInfo.description || prev?.description || '').trim(),
        category: String(opts.category || manifestInfo.category || prev?.category || '通用').trim(),
        manifestVersion: manifestInfo.manifestVersion,
        entry: manifestInfo.entry || prev?.entry || '',
        permissions: manifestInfo.permissions,
        minClientVersion: manifestInfo.minClientVersion || '',
        packageFile: fileName,
        size: buf.length,
        sha256: packageSha256,
        enabled: opts.enabled !== undefined ? !!opts.enabled : (prev ? prev.enabled !== false : true),
        updatedAt: now,
      }

      if (idx >= 0) items[idx] = entry
      else items.push(entry)
      await writeCatalogAtomic(items)
      return enrichTool(entry)
    })
  }

  async function saveMetadata(meta = {}) {
    const id = String(meta.id || '').trim()
    if (!TOOL_ID_RE.test(id)) {
      throw makeError(400, '工具 ID 仅允许字母、数字、下划线和连字符（1~64 位）', 'INVALID_ID')
    }
    const version = String(meta.version || '1.0.0').trim()
    if (!isValidSemver(version)) {
      throw makeError(400, `版本号不是合法 SemVer: ${version}`, 'INVALID_SEMVER')
    }
    const name = String(meta.name || id).trim()
    const description = String(meta.description || '').trim()
    const category = String(meta.category || '通用').trim() || '通用'
    const packageFile = sanitizeFilePart(meta.packageFile || `${id}-${version}.zip`)
    const enabled = meta.enabled !== false
    const permissions = normalizePermissions(meta.permissions, { manifestVersion: Number(meta.manifestVersion) === 2 ? 2 : 1 })

    return withWriteLock(async () => {
      const { items } = readCatalogRaw()
      const idx = items.findIndex((t) => t && t.id === id)
      const prev = idx >= 0 ? items[idx] : {}
      const entry = {
        ...prev,
        id,
        name,
        version,
        description,
        category,
        packageFile,
        enabled,
        permissions,
        manifestVersion: Number(meta.manifestVersion || prev.manifestVersion) === 2 ? 2 : 1,
        updatedAt: Math.floor(Date.now() / 1000),
      }
      if (idx >= 0) items[idx] = entry
      else items.push(entry)
      await writeCatalogAtomic(items)
      return enrichTool(entry)
    })
  }

  async function toggleTool(id, enabled) {
    return withWriteLock(async () => {
      const { items } = readCatalogRaw()
      const idx = items.findIndex((t) => t && t.id === id)
      if (idx < 0) throw makeError(404, '工具不存在', 'NOT_FOUND')
      items[idx].enabled = enabled === undefined ? (items[idx].enabled === false) : !!enabled
      items[idx].updatedAt = Math.floor(Date.now() / 1000)
      await writeCatalogAtomic(items)
      return enrichTool(items[idx])
    })
  }

  async function deleteTool(id, { removeFile = false } = {}) {
    return withWriteLock(async () => {
      const { items } = readCatalogRaw()
      const idx = items.findIndex((t) => t && t.id === id)
      if (idx < 0) throw makeError(404, '工具不存在', 'NOT_FOUND')
      const [removed] = items.splice(idx, 1)
      await writeCatalogAtomic(items)
      if (removeFile && removed.packageFile) {
        const pkgPath = safeJoin(toolsDir(), sanitizeFilePart(removed.packageFile))
        try { if (pkgPath) fs.unlinkSync(pkgPath) } catch {}
      }
      return removed
    })
  }

  function getPackagePath(id, version) {
    const items = readCatalogRaw().items
    const found = items.find((t) => t && t.id === id && (!version || t.version === version))
    if (!found) return null
    const fileName = sanitizeFilePart(found.packageFile || `${id}-${found.version || 'latest'}.zip`)
    const pkgPath = safeJoin(toolsDir(), fileName)
    if (!pkgPath) return null
    try {
      const st = fs.statSync(pkgPath)
      if (!st.isFile()) return null
      return pkgPath
    } catch {
      return null
    }
  }

  function getStats() {
    const tools = readCatalog()
    let totalSize = 0
    let enabled = 0
    for (const t of tools) {
      if (t.enabled) enabled += 1
      totalSize += Number(t.diskSize || t.size || 0)
    }
    return {
      total: tools.length,
      enabled,
      disabled: tools.length - enabled,
      totalSize,
    }
  }

  return {
    readCatalog,
    getPublicCatalog,
    uploadPackage,
    saveMetadata,
    toggleTool,
    deleteTool,
    getPackagePath,
    getStats,
  }
}
