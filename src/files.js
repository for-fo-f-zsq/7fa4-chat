// 文件上传与下载处理器（零外部依赖）：
// - 上传：流式写入临时文件、严格字节上限（超限立即 413 并删除临时文件）、目标存在性与禁言校验、DB 失败回滚清理
// - 下载：支持 GET / HEAD、Accept-Ranges: bytes、完整 HTTP Range / 206 / 416（兼容 Safari/iOS/Android 音视频拖动）
// - 安全：仅对 audio/*、非 SVG image/*、video/* 允许 Content-Disposition: inline，其余一律 attachment + nosniff
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream'
import { safeJoin, sendJson } from './http-utils.js'

const FILE_ID_RE = /^[a-f0-9]{32}$/
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i

// 严格允许内联展示的安全媒体 MIME 集合（显式排除 SVG/XML/HTML/JS）
const SAFE_INLINE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/apng',
])

const SAFE_INLINE_AUDIO_TYPES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/flac',
  'audio/x-flac',
  'audio/3gpp',
  'audio/3gpp2',
  'audio/amr',
])

const SAFE_INLINE_VIDEO_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'video/x-matroska',
  'video/3gpp',
  'video/3gpp2',
  'video/x-msvideo',
])

// 可执行 / 主动内容扩展名：无论声明何种 MIME，一律强制 attachment
const DANGEROUS_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.shtml',
  '.svg', '.svgz', '.xml', '.xsl', '.xslt',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.wasm', '.php', '.phtml', '.jsp', '.asp', '.aspx',
])

function cleanFilename(name) {
  const base = path.basename(String(name || 'file'))
    .replace(/[\r\n\0"\\/:*?<>|]/g, '_')
    .trim()
  return base.slice(0, 120) || 'file'
}

export function normalizeMime(rawMime) {
  const m = String(rawMime || '').split(';')[0].trim().toLowerCase()
  if (!m || !MIME_RE.test(m)) return 'application/octet-stream'
  return m
}

export function isSafeInlineMime(mime, fileName = '') {
  const normalized = normalizeMime(mime)
  const ext = path.extname(String(fileName || '')).toLowerCase()
  if (DANGEROUS_EXTENSIONS.has(ext)) return false
  if (normalized.includes('svg') || normalized.includes('xml') || normalized.includes('html') || normalized.includes('script')) {
    return false
  }
  return (
    SAFE_INLINE_AUDIO_TYPES.has(normalized)
    || SAFE_INLINE_IMAGE_TYPES.has(normalized)
    || SAFE_INLINE_VIDEO_TYPES.has(normalized)
  )
}

export function resolveFileServingMeta(rawMime, fileName = '') {
  const mime = normalizeMime(rawMime)
  const inline = isSafeInlineMime(mime, fileName)
  return {
    mime: inline ? mime : (DANGEROUS_EXTENSIONS.has(path.extname(String(fileName || '')).toLowerCase()) ? 'application/octet-stream' : mime),
    disposition: inline ? 'inline' : 'attachment',
  }
}

function buildContentDisposition(disposition, fileName) {
  const safe = cleanFilename(fileName)
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const type = disposition === 'inline' ? 'inline' : 'attachment'
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}

function safeUnlink(filePath) {
  if (!filePath) return
  try {
    fs.unlinkSync(filePath)
  } catch {
    // 忽略不存在或已删除的文件
  }
}

/**
 * 解析 HTTP Range 请求头（RFC 9110 单区间 bytes=start-end / bytes=start- / bytes=-suffix）。
 * 返回：
 *   - { kind: 'none' }      无 Range 头或多区间（按规范回退 200）
 *   - { kind: 'range', start, end }
 *   - { kind: 'invalid' }   无法满足或格式错误 -> 应返回 416
 */
export function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return { kind: 'none' }
  const trimmed = rangeHeader.trim()
  if (!trimmed) return { kind: 'none' }
  const lower = trimmed.toLowerCase()
  if (!lower.startsWith('bytes=')) return { kind: 'none' }
  const spec = trimmed.slice(6).trim()
  // 多区间不拆分，按规范忽略并返回 200
  if (spec.includes(',')) return { kind: 'none' }
  const m = /^(\d*)-(\d*)$/.exec(spec)
  if (!m) return { kind: 'invalid' }
  const [, rawStart, rawEnd] = m
  if (!rawStart && !rawEnd) return { kind: 'invalid' }
  if (totalSize <= 0) return { kind: 'invalid' }

  if (!rawStart) {
    // bytes=-suffix
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' }
    const start = Math.max(0, totalSize - suffix)
    return { kind: 'range', start, end: totalSize - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { kind: 'invalid' }

  if (!rawEnd) {
    return { kind: 'range', start, end: totalSize - 1 }
  }

  const end = Number(rawEnd)
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'invalid' }
  return { kind: 'range', start, end: Math.min(end, totalSize - 1) }
}

function getUploadDir(config) {
  return path.resolve(config.uploadDir || config.uploadsDir)
}

function getRawDb(db) {
  return db && typeof db.prepare === 'function' ? db : (db?.raw || db?.db || db)
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function defaultCheckAcl(sqlite, fileRow, user) {
  if (!fileRow || !user) return false
  if (Number(fileRow.uploader_id) === Number(user.id)) return true
  if (fileRow.receiver_type === 'User') {
    return Number(fileRow.receiver_id) === Number(user.id)
  }
  if (fileRow.receiver_type === 'Group') {
    return !!sqlite.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?')
      .get(fileRow.receiver_id, user.id)
  }
  return false
}

function streamRequestToTempFile(req, tempPath, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0
    let settled = false
    const out = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o640 })

    const fail = (err) => {
      if (settled) return
      settled = true
      try { out.destroy() } catch {}
      safeUnlink(tempPath)
      reject(err)
    }

    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.length
      if (total > maxBytes) {
        const err = new Error(`文件超过上限（${maxBytes} 字节）`)
        err.code = 'PAYLOAD_TOO_LARGE'
        err.status = 413
        req.pause()
        fail(err)
        return
      }
      if (!out.write(chunk)) {
        req.pause()
        out.once('drain', () => {
          if (!settled) req.resume()
        })
      }
    })

    req.on('end', () => {
      if (settled) return
      out.end()
    })

    req.on('aborted', () => {
      if (settled) return
      const err = new Error('上传已中断')
      err.code = 'UPLOAD_ABORTED'
      err.status = 400
      fail(err)
    })

    req.on('error', (err) => {
      fail(err)
    })

    out.on('error', (err) => {
      fail(err)
    })

    out.on('finish', () => {
      if (settled) return
      settled = true
      resolve(total)
    })
  })
}

export function createFileHandlers({ config, db, getUser, checkAcl } = {}) {
  const sqlite = getRawDb(db)
  const fileLimit = Number(config?.fileLimit) > 0 ? Number(config.fileLimit) : 10 * 1024 * 1024

  function ensureUploadDir() {
    const dir = getUploadDir(config)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  function decodeFileNameHeader(req, url) {
    const rawHeader = req.headers['x-file-name']
    if (rawHeader) {
      try {
        return decodeURIComponent(String(rawHeader))
      } catch {
        return String(rawHeader)
      }
    }
    return url?.searchParams?.get('name') || 'file'
  }

  async function handleUpload(req, res, url) {
    const user = typeof getUser === 'function' ? getUser(req) : null
    if (!user) {
      return sendJson(res, 401, { success: false, error: '未登录', err: { message: '未登录' } })
    }

    const ts = nowSec()
    if (user.ban_chat_time && ts <= Number(user.ban_chat_time)) {
      return sendJson(res, 403, { success: false, error: '你当前被禁止发言', err: { message: '你当前被禁止发言' } })
    }

    const targetTypeRaw = String(req.headers['x-target-type'] || url?.searchParams?.get('type') || '').trim().toLowerCase()
    const targetId = Number(req.headers['x-target-id'] || url?.searchParams?.get('target_id') || 0)
    const receiverType = targetTypeRaw === 'group'
      ? 'Group'
      : (targetTypeRaw === 'user' || targetTypeRaw === 'send_user' ? 'User' : '')

    if (!receiverType || !Number.isSafeInteger(targetId) || targetId <= 0) {
      return sendJson(res, 400, { success: false, error: '缺少有效的目标会话', err: { message: '缺少有效的目标会话' } })
    }

    if (receiverType === 'Group') {
      const group = sqlite.prepare('SELECT id, mute FROM groups WHERE id = ?').get(targetId)
      if (!group) {
        return sendJson(res, 404, { success: false, error: '目标群组不存在', err: { message: '目标群组不存在' } })
      }
      const member = sqlite.prepare('SELECT type, mute FROM group_members WHERE group_id = ? AND user_id = ?').get(targetId, user.id)
      if (!member) {
        return sendJson(res, 403, { success: false, error: '你不是该群成员', err: { message: '你不是该群成员' } })
      }
      if (Number(member.mute)) {
        return sendJson(res, 403, { success: false, error: '你在此群被禁言', err: { message: '你在此群被禁言' } })
      }
      if (Number(group.mute) && Number(member.type) === 0) {
        return sendJson(res, 403, { success: false, error: '当前群已开启全员禁言', err: { message: '当前群已开启全员禁言' } })
      }
    } else {
      const targetUser = sqlite.prepare('SELECT id FROM users WHERE id = ?').get(targetId)
      if (!targetUser) {
        return sendJson(res, 404, { success: false, error: '目标用户不存在', err: { message: '目标用户不存在' } })
      }
    }

    const declaredLen = Number(req.headers['content-length'])
    if (Number.isFinite(declaredLen) && declaredLen > fileLimit) {
      res.once('finish', () => {
        if (!req.destroyed) req.destroy()
      })
      return sendJson(res, 413, {
        success: false,
        error: `文件超过上限（${Math.round(fileLimit / 1048576)}MB）`,
        err: { message: `文件超过上限（${Math.round(fileLimit / 1048576)}MB）` },
      }, { Connection: 'close' })
    }

    const rawName = decodeFileNameHeader(req, url)
    const safeName = cleanFilename(rawName)
    const serving = resolveFileServingMeta(req.headers['content-type'], safeName)

    const uploadDir = ensureUploadDir()
    const id = crypto.randomBytes(16).toString('hex')
    const storageName = `${id}.bin`
    const tempName = `.upload-${id}-${crypto.randomBytes(4).toString('hex')}.tmp`
    const tempPath = safeJoin(uploadDir, tempName)
    const finalPath = safeJoin(uploadDir, storageName)

    if (!tempPath || !finalPath) {
      return sendJson(res, 500, { success: false, error: '存储路径异常', err: { message: '存储路径异常' } })
    }

    let size = 0
    try {
      size = await streamRequestToTempFile(req, tempPath, fileLimit)
    } catch (err) {
      safeUnlink(tempPath)
      if (err && (err.code === 'PAYLOAD_TOO_LARGE' || err.status === 413)) {
        res.once('finish', () => {
          if (!req.destroyed) req.destroy()
        })
        return sendJson(res, 413, {
          success: false,
          error: `文件超过上限（${Math.round(fileLimit / 1048576)}MB）`,
          err: { message: `文件超过上限（${Math.round(fileLimit / 1048576)}MB）` },
        }, { Connection: 'close' })
      }
      return sendJson(res, 400, {
        success: false,
        error: '读取上传文件失败',
        err: { message: '读取上传文件失败' },
      })
    }

    if (size <= 0) {
      safeUnlink(tempPath)
      return sendJson(res, 400, { success: false, error: '不能上传空文件', err: { message: '不能上传空文件' } })
    }

    try {
      fs.renameSync(tempPath, finalPath)
    } catch {
      safeUnlink(tempPath)
      return sendJson(res, 500, { success: false, error: '保存文件失败', err: { message: '保存文件失败' } })
    }

    try {
      sqlite.prepare(`
        INSERT INTO files (id, uploader_id, receiver_type, receiver_id, name, mime, size, storage_name, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, user.id, receiverType, targetId, safeName, serving.mime, size, storageName, ts)
    } catch (err) {
      // DB 写入失败时立即清理落盘文件，防止孤儿文件
      safeUnlink(finalPath)
      throw err
    }

    const fileMeta = {
      id,
      url: `/api/files/${id}`,
      name: safeName,
      size,
      mime: serving.mime,
      disposition: serving.disposition,
      receiver_type: receiverType,
      receiver_id: targetId,
      created_at: ts,
    }

    return sendJson(res, 200, {
      success: true,
      id,
      url: fileMeta.url,
      name: safeName,
      mime: serving.mime,
      size,
      disposition: serving.disposition,
      file: fileMeta,
    })
  }

  function handleDownload(req, res, fileId) {
    const method = (req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD')
      return sendJson(res, 405, { success: false, error: 'Method Not Allowed', err: { message: 'Method Not Allowed' } })
    }

    const user = typeof getUser === 'function' ? getUser(req) : null
    if (!user) {
      return sendJson(res, 401, { success: false, error: '未登录', err: { message: '未登录' } })
    }

    const id = String(fileId || '').trim().toLowerCase()
    if (!FILE_ID_RE.test(id)) {
      return sendJson(res, 404, { success: false, error: '文件不存在', err: { message: '文件不存在' } })
    }

    const row = sqlite.prepare('SELECT * FROM files WHERE id = ?').get(id)
    if (!row) {
      return sendJson(res, 404, { success: false, error: '文件不存在', err: { message: '文件不存在' } })
    }

    const allowed = typeof checkAcl === 'function'
      ? checkAcl(row, user)
      : defaultCheckAcl(sqlite, row, user)
    if (!allowed) {
      return sendJson(res, 403, { success: false, error: '无权访问该文件', err: { message: '无权访问该文件' } })
    }

    const uploadDir = getUploadDir(config)
    const filePath = safeJoin(uploadDir, row.storage_name)
    if (!filePath) {
      return sendJson(res, 404, { success: false, error: '文件已丢失', err: { message: '文件已丢失' } })
    }

    let stat
    try {
      stat = fs.statSync(filePath)
      if (!stat.isFile()) {
        return sendJson(res, 404, { success: false, error: '文件已丢失', err: { message: '文件已丢失' } })
      }
    } catch {
      return sendJson(res, 404, { success: false, error: '文件已丢失', err: { message: '文件已丢失' } })
    }

    const totalSize = stat.size
    const serving = resolveFileServingMeta(row.mime, row.name)
    const etag = `"${totalSize}-${Math.floor(stat.mtimeMs)}"`

    const baseHeaders = {
      'Content-Type': serving.mime,
      'Content-Disposition': buildContentDisposition(serving.disposition, row.name),
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
      'ETag': etag,
    }

    const rangeResult = parseRangeHeader(req.headers.range, totalSize)
    if (rangeResult.kind === 'invalid') {
      res.writeHead(416, {
        ...baseHeaders,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': 0,
      })
      return res.end()
    }

    if (rangeResult.kind === 'range') {
      const { start, end } = rangeResult
      const chunkSize = end - start + 1
      const headers = {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': chunkSize,
      }
      if (method === 'HEAD') {
        res.writeHead(206, headers)
        return res.end()
      }
      const stream = fs.createReadStream(filePath, { start, end })
      const onClose = () => {
        if (!stream.destroyed) stream.destroy()
      }
      res.once('close', onClose)
      stream.once('open', () => {
        if (res.destroyed) {
          stream.destroy()
          return
        }
        res.writeHead(206, headers)
        pipeline(stream, res, () => {
          res.removeListener('close', onClose)
        })
      })
      stream.once('error', () => {
        res.removeListener('close', onClose)
        if (!res.headersSent) {
          sendJson(res, 500, { success: false, error: '读取文件失败', err: { message: '读取文件失败' } })
        } else if (!res.destroyed) {
          res.destroy()
        }
      })
      return
    }

    const headers = {
      ...baseHeaders,
      'Content-Length': totalSize,
    }
    if (method === 'HEAD') {
      res.writeHead(200, headers)
      return res.end()
    }
    const stream = fs.createReadStream(filePath)
    const onClose = () => {
      if (!stream.destroyed) stream.destroy()
    }
    res.once('close', onClose)
    stream.once('open', () => {
      if (res.destroyed) {
        stream.destroy()
        return
      }
      res.writeHead(200, headers)
      pipeline(stream, res, () => {
        res.removeListener('close', onClose)
      })
    })
    stream.once('error', () => {
      res.removeListener('close', onClose)
      if (!res.headersSent) {
        sendJson(res, 500, { success: false, error: '读取文件失败', err: { message: '读取文件失败' } })
      } else if (!res.destroyed) {
        res.destroy()
      }
    })
  }

  return {
    handleUpload,
    handleDownload,
    isSafeInlineMime,
    parseRangeHeader,
    resolveFileServingMeta,
  }
}
