// HTTP 请求/响应与简单文件工具（零依赖）
import fs from 'node:fs'
import path from 'node:path'

export function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' })
  res.end(text)
}

export function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        const err = new Error(`文件或请求体超过上限（${maxBytes} 字节）`)
        err.code = 'PAYLOAD_TOO_LARGE'
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const buf = await readBodyBuffer(req, maxBytes)
  const raw = buf.toString('utf8').replace(/^﻿/, '').trim()
  if (!raw) return {}
  const ct = String(req.headers['content-type'] || '').toLowerCase()
  if (ct.includes('application/x-www-form-urlencoded') || (!raw.startsWith('{') && !raw.startsWith('[') && raw.includes('='))) {
    return Object.fromEntries(new URLSearchParams(raw))
  }
  return JSON.parse(raw)
}

export function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file'))
    .replace(/[\r\n\0"\\/:*?<>|]/g, '_')
    .trim()
  return base.slice(0, 120) || 'file'
}

export function contentDispositionAttachment(name) {
  const safe = sanitizeFilename(name)
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}

export function safeJoin(baseDir, fileName) {
  const resolvedBase = path.resolve(baseDir)
  const target = path.resolve(resolvedBase, path.basename(String(fileName || '')))
  if (!target.startsWith(resolvedBase + path.sep)) return null
  return target
}

export function listToolPackages(packagesDir, { includeDisabled = false } = {}) {
  const indexPath = path.join(packagesDir, 'catalog.json')
  if (fs.existsSync(indexPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
      const raw = Array.isArray(data)
        ? data
        : (Array.isArray(data.items) ? data.items : (Array.isArray(data.tools) ? data.tools : []))
      return includeDisabled ? raw : raw.filter((t) => t && t.enabled !== false)
    } catch {}
  }
  return []
}
