// Static /web/ (PWA) route handler with safeJoin + realpathSync containment (zero dependencies)
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream'
import { safeJoin, sendText } from '../http-utils.js'

const WEB_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.7c': 'application/octet-stream',
}

function webCacheControl(rel) {
  const base = path.posix.basename(rel)
  if (rel === 'index.html' || base === 'sw.js' || base.endsWith('.webmanifest')) {
    return 'no-cache'
  }
  if (rel.startsWith('assets/')) {
    return 'public, max-age=31536000, immutable'
  }
  return 'public, max-age=86400'
}

function sendWebFile(req, res, absPath, rel) {
  fs.stat(absPath, (err, st) => {
    if (err || !st.isFile()) {
      if (!res.headersSent && !res.writableEnded) sendText(res, 404, 'Not Found')
      return
    }
    const ext = path.extname(absPath).toLowerCase()
    const headers = {
      'Content-Type': WEB_MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': webCacheControl(rel),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, headers)
      return res.end()
    }
    const stream = fs.createReadStream(absPath)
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
      if (!res.headersSent && !res.writableEnded) sendText(res, 500, 'Internal Server Error')
      else if (!res.destroyed) res.destroy()
    })
  })
}

export function createWebHandler(cfg) {
  const webRoot = path.resolve(cfg.webDir || path.join(cfg.root, 'web'))

  function sendIndex(req, res) {
    const indexPath = safeJoin(webRoot, 'index.html')
    if (!indexPath) return sendText(res, 404, 'Not Found')
    return sendWebFile(req, res, indexPath, 'index.html')
  }

  return function serveWeb(req, res, pathname, search = '') {
    if (!cfg.enableWeb) {
      return sendText(res, 404, 'Not Found')
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD')
      return sendText(res, 405, 'Method Not Allowed')
    }
    if (pathname === '/web') {
      res.writeHead(308, { Location: `/web/${search}`, 'Cache-Control': 'no-store' })
      return res.end()
    }

    const rest = pathname.slice('/web'.length)
    if (rest === '/' || rest === '') {
      return sendIndex(req, res)
    }

    let decoded
    try {
      decoded = decodeURIComponent(rest)
    } catch {
      return sendText(res, 400, 'Bad Request')
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      return sendText(res, 404, 'Not Found')
    }

    const relInput = decoded.replace(/^\/+/, '')
    if (!relInput) {
      return sendIndex(req, res)
    }

    const abs = safeJoin(webRoot, relInput)
    if (!abs) {
      return sendText(res, 404, 'Not Found')
    }

    const rel = path.relative(webRoot, abs).split(path.sep).join('/')
    fs.stat(abs, (err, st) => {
      if (!err && st.isDirectory()) {
        if (!decoded.endsWith('/')) {
          res.writeHead(308, { Location: `${pathname}/${search}`, 'Cache-Control': 'no-store' })
          return res.end()
        }
        const dirIndex = safeJoin(webRoot, `${rel}/index.html`)
        if (!dirIndex) return sendText(res, 404, 'Not Found')
        return sendWebFile(req, res, dirIndex, `${rel}/index.html`)
      }
      if (!err && st.isFile()) {
        return sendWebFile(req, res, abs, rel)
      }
      // Missing asset with extension must 404; extensionless routes fall back to SPA entry
      if (path.posix.extname(rel)) {
        return sendText(res, 404, 'Not Found')
      }
      return sendIndex(req, res)
    })
  }
}
