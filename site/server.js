'use strict';

/**
 * 7FA4 Chat 官网服务端
 *
 * 职责：
 *   1) 托管静态站点（public/）与网页版（/web/）
 *   2) 代理 GitLab（见 gitlab-client.js）：/api/downloads, /api/changelog, /dl/<filename>
 *   3) 站内赞助与赞赏码：/api/sponsors, /api/donate-qr
 *   4) 分流反馈系统、管理控制台 API、工具商店 API
 *
 * 依赖：仅 Node 内置模块（Node >= 18）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const feedback = require('./feedback');
const toolsStore = require('./tools-store');
const adminApi = require('./admin-api');
const sponsorsStore = require('./sponsors-store');
const { SEC_HEADERS, sendJson, sendText, rewriteAssetPrefix } = require('./lib/http');
const { compareSemver } = require('./lib/semver');
const { safeStaticPath } = require('./lib/path-guard');
const { createGitLabClient } = require('./gitlab-client');

const PORT = Number(process.env.PORT || 5300);
const HOST = process.env.HOST || '127.0.0.1';
const GITLAB = (process.env.GITLAB_BASE || 'http://127.0.0.1:9081').replace(/\/+$/, '');
const PROJECT = process.env.GITLAB_PROJECT || '886';
const PKG_NAME = process.env.PKG_NAME || '7FA4-Chat';
const PKG_VERSION = process.env.PKG_VERSION || 'latest';
const PUBLIC_DIR = path.join(__dirname, 'public');

// 只允许转发形如 7FA4-Chat-3.8.0-x64.exe 的包文件，杜绝任意路径/SSRF。
const DOWNLOAD_RE = /^7FA4-Chat-[0-9A-Za-z._-]+\.(?:exe|zip|dmg|deb|AppImage|apk)$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.7c': 'application/octet-stream'
};

function readLocalRepoFile(relParts) {
  const candidates = [
    path.join(__dirname, ...relParts),
    path.join(__dirname, '..', ...relParts)
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.readFileSync(p);
    } catch {
      /* ignore */
    }
  }
  return null;
}

const gitlab = createGitLabClient({
  gitlabBase: GITLAB,
  project: PROJECT,
  pkgName: PKG_NAME,
  pkgVersion: PKG_VERSION,
  readLocalRepoFile
});

/* -------------------------------------------------------------- 静态文件 */

// Caddy 使用 `handle_path /7fa4-chat/*`，到达此处已剥离前缀。
// 优先读 public/web/；若未同步，则兜底回仓库根目录 out/web/。
function getWebDir() {
  const p = path.join(PUBLIC_DIR, 'web');
  if (fs.existsSync(p)) return p;
  const outWeb = path.join(__dirname, '..', 'out', 'web');
  if (fs.existsSync(outWeb)) return outWeb;
  return p;
}

function serveWeb(req, res, pathname) {
  const webDir = getWebDir();
  const rest = pathname.slice('/web'.length) || '/';
  if (rest === '/') {
    serveStatic(req, res, path.join(webDir, 'index.html'));
    return;
  }
  const abs = safeStaticPath(rest, webDir);
  if (!abs) {
    sendText(res, 404, 'Not Found', 'text/plain; charset=utf-8');
    return;
  }
  fs.stat(abs, (err, st) => {
    if (!err && st.isFile()) {
      serveStatic(req, res, abs, pathname);
      return;
    }
    if (path.extname(rest)) {
      sendText(res, 404, 'Not Found', 'text/plain; charset=utf-8');
      return;
    }
    serveStatic(req, res, path.join(webDir, 'index.html'));
  });
}

function sendNotFound(req, res, pathname) {
  const ext = path.extname(pathname || '').toLowerCase();
  const wantsHtml = req.method === 'GET' && (!ext || ext === '.html');
  if (wantsHtml) {
    const page404 = path.join(PUBLIC_DIR, '404.html');
    fs.readFile(page404, 'utf8', (err, raw) => {
      if (err) {
        sendText(res, 404, 'Not Found', 'text/plain; charset=utf-8');
        return;
      }
      const buf = Buffer.from(rewriteAssetPrefix(raw, pathname), 'utf8');
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-cache',
        ...SEC_HEADERS
      });
      res.end(buf);
    });
    return;
  }
  sendText(res, 404, 'Not Found', 'text/plain; charset=utf-8');
}

function serveStatic(req, res, absPath, pathname) {
  fs.stat(absPath, (err, st) => {
    if (!err && st.isDirectory()) {
      const idx = path.join(absPath, 'index.html');
      fs.stat(idx, (idxErr, idxSt) => {
        if (idxErr || !idxSt.isFile()) {
          sendNotFound(req, res, pathname);
          return;
        }
        if (pathname && !pathname.endsWith('/')) {
          const base = path.posix.basename(pathname);
          const qIdx = (req.url || '').indexOf('?');
          const qs = qIdx >= 0 ? req.url.slice(qIdx) : '';
          res.writeHead(308, { Location: `${base}/${qs}` });
          res.end();
          return;
        }
        serveFile(req, res, idx, idxSt);
      });
      return;
    }
    if (err || !st.isFile()) {
      sendNotFound(req, res, pathname);
      return;
    }
    serveFile(req, res, absPath, st);
  });
}

function serveFile(req, res, absPath, st) {
  const ext = path.extname(absPath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const isHtml = ext === '.html';
  const isPwaEntry = absPath.endsWith(path.sep + 'sw.js') || ext === '.webmanifest';
  const isUnversionedBundle = path.dirname(absPath) === PUBLIC_DIR && (ext === '.js' || ext === '.css');
  const headers = {
    'Content-Type': type,
    'Content-Length': st.size,
    'Cache-Control': isHtml || isUnversionedBundle || isPwaEntry ? 'no-cache' : 'public, max-age=86400',
    ...SEC_HEADERS
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  const stream = fs.createReadStream(absPath);
  stream.on('open', () => {
    if (!res.headersSent) res.writeHead(200, headers);
    stream.pipe(res);
  });
  stream.on('error', (err) => {
    console.error('[site] serveFile failed:', absPath, err.message);
    if (!res.headersSent) {
      sendText(res, 500, 'Internal Server Error', 'text/plain; charset=utf-8');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
}

/* ---------------------------------------------------------- 状态与路由分发 */

function extractTopChangelogVersion(md) {
  const m = /^#{1,6}\s+v?(\d+\.\d+\.\d+)/m.exec(String(md || ''));
  return m ? m[1] : null;
}

function readDeployStatus() {
  let version = null;
  try {
    const pkgBuf = readLocalRepoFile(['package.json']);
    if (pkgBuf) version = JSON.parse(pkgBuf.toString('utf8')).version || null;
  } catch {
    /* ignore */
  }
  let commit = null;
  let deployedAt = null;
  try {
    const metaBuf = readLocalRepoFile(['.deploy-meta.json']);
    if (metaBuf) {
      const meta = JSON.parse(metaBuf.toString('utf8'));
      commit = meta.commit || null;
      deployedAt = meta.deployedAt || null;
    }
  } catch {
    /* ignore */
  }
  return {
    ok: true,
    version,
    commit,
    deployedAt,
    webReady: fs.existsSync(path.join(getWebDir(), 'index.html')),
    uptimeSec: Math.floor(process.uptime())
  };
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/status') {
    sendJson(res, 200, readDeployStatus());
    return;
  }
  if (pathname === '/api/downloads') {
    try {
      const data = await gitlab.cached('downloads', 30_000, gitlab.buildDownloads);
      sendJson(res, 200, data, { 'Cache-Control': 'public, max-age=30' });
    } catch (e) {
      const fallback = gitlab.buildLocalFallbackDownloads();
      if (fallback) {
        sendJson(res, 200, fallback, { 'Cache-Control': 'no-store' });
        return;
      }
      sendJson(res, 502, { error: 'gitlab_unavailable', message: String(e.message || e) });
    }
    return;
  }
  if (pathname === '/api/changelog') {
    try {
      const text = await gitlab.cached('changelog', 30_000, async () => {
        const localBuf = readLocalRepoFile(['CHANGELOG']);
        const localText = localBuf ? localBuf.toString('utf8') : null;
        try {
          const remoteText = await gitlab.glText(gitlab.genericUrl('CHANGELOG'));
          if (localText) {
            const localVer = extractTopChangelogVersion(localText);
            const remoteVer = extractTopChangelogVersion(remoteText);
            if (compareSemver(localVer, remoteVer) >= 0) return localText;
          }
          return remoteText;
        } catch (glErr) {
          if (localText) return localText;
          throw glErr;
        }
      });
      sendText(res, 200, text, 'text/markdown; charset=utf-8', { 'Cache-Control': 'public, max-age=30' });
    } catch {
      sendJson(res, 502, { error: 'gitlab_unavailable' });
    }
    return;
  }
  if (pathname === '/api/sponsors') {
    const data = sponsorsStore.publicSponsors();
    sendJson(res, 200, { success: true, list: data.list, updatedAt: data.updatedAt }, {
      'Cache-Control': 'no-cache'
    });
    return;
  }
  if (pathname === '/api/donate-qr') {
    const qr = sponsorsStore.readDonateQr();
    if (!qr) {
      sendJson(res, 404, { success: false, error: { code: 'NOT_FOUND', message: '赞赏码暂未上传' } }, {
        'Cache-Control': 'no-cache, no-store, must-revalidate'
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': qr.mime,
      'Content-Length': qr.buf.length,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : qr.buf);
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

const server = http.createServer(async (req, res) => {
  let reqUrl;
  try {
    reqUrl = new URL(req.url, 'http://localhost');
  } catch {
    sendText(res, 400, 'Bad Request', 'text/plain; charset=utf-8');
    return;
  }
  const pathname = reqUrl.pathname;

  // 反馈系统、工具商店与管理控制台自带 POST / DELETE / CORS，须在只读方法白名单之前分流。
  try {
    if (await feedback.handle(req, res, pathname)) return;
    if (await adminApi.handle(req, res, pathname, reqUrl)) return;
    if (await toolsStore.handle(req, res, pathname)) return;
  } catch (e) {
    console.error('[api]', req.method, req.url, e && e.stack ? e.stack : e);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
    else res.destroy();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method Not Allowed', 'text/plain; charset=utf-8');
    return;
  }

  try {
    if (pathname === '/healthz') {
      sendText(res, 200, 'ok', 'text/plain; charset=utf-8');
      return;
    }
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }
    if (pathname.startsWith('/dl/')) {
      const name = decodeURIComponent(pathname.slice('/dl/'.length));
      if (!DOWNLOAD_RE.test(name)) {
        sendJson(res, 400, { error: 'invalid_filename' });
        return;
      }
      await gitlab.proxyDownload(req, res, name);
      return;
    }
    if (pathname === '/tools' || pathname === '/tools/') {
      res.writeHead(302, { Location: pathname === '/tools/' ? '../?page=tools' : '?page=tools' });
      res.end();
      return;
    }
    if (pathname === '/web') {
      const qIdx = (req.url || '').indexOf('?');
      const qs = qIdx >= 0 ? req.url.slice(qIdx) : '';
      res.writeHead(308, { Location: 'web/' + qs });
      res.end();
      return;
    }
    if (pathname.startsWith('/web/')) {
      serveWeb(req, res, pathname);
      return;
    }
    // 本地直接访问（不经 Caddy）时，将 /7fa4-chat/web/ 映射回 /web/。
    if (pathname.startsWith('/7fa4-chat/web/')) {
      serveWeb(req, res, pathname.slice('/7fa4-chat'.length));
      return;
    }

    const abs = safeStaticPath(pathname, PUBLIC_DIR);
    if (!abs) {
      sendText(res, 404, 'Not Found', 'text/plain; charset=utf-8');
      return;
    }
    serveStatic(req, res, abs, pathname);
  } catch (e) {
    console.error('[error]', req.method, req.url, e && e.stack ? e.stack : e);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[7fa4-chat-site] listening on http://${HOST}:${PORT} (gitlab=${GITLAB}, project=${PROJECT})`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
