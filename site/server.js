'use strict';

/**
 * 7FA4 Chat 官网服务端
 *
 * 职责：
 *   1) 托管静态站点（public/）
 *   2) 服务端代理 GitLab（前端不再直连 :9080）
 *      - GET /api/downloads   聚合最新版本的平台/架构/体积/校验值
 *      - GET /api/changelog   代理仓库里的 CHANGELOG（Markdown 原文）
 *      - GET /api/sponsors    赞助名单（站内后台维护，未维护时回退 resources/brand/sponsors.json）
 *      - GET /api/donate-qr   赞赏码图片（站内后台上传，未上传时回退 resources/brand/donate-qr.jpg）
 *      - GET /dl/<filename>   流式转发 GitLab generic package（支持 Range）
 *      - GET /healthz         健康检查
 *
 * 依赖：仅 Node 内置模块（Node >= 18，线上为 v20.5.1）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const feedback = require('./feedback');
const toolsStore = require('./tools-store');
const adminApi = require('./admin-api');
const sponsorsStore = require('./sponsors-store');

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
  // PWA 安装清单（网页版 /web/manifest.webmanifest）
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  // 网页版（/7fa4-chat/web/）带的资料库：加密后的用户名表，浏览器自己解密
  '.7c': 'application/octet-stream'
};

/* ---------------------------------------------------------------- 缓存 */

const cache = new Map(); // key -> { t: number, v: any }
const inflight = new Map(); // key -> Promise<any>

async function cached(key, ttlMs, producer) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.t < ttlMs) return hit.v;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const value = await producer();
      cache.set(key, { t: Date.now(), v: value });
      return value;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

/* ------------------------------------------------------------ GitLab 访问 */

function genericUrl(file) {
  return (
    `${GITLAB}/api/v4/projects/${PROJECT}/packages/generic/` +
    `${encodeURIComponent(PKG_NAME)}/${encodeURIComponent(PKG_VERSION)}/${encodeURIComponent(file)}`
  );
}

function rawFileUrl(filePath) {
  return `${GITLAB}/api/v4/projects/${PROJECT}/repository/files/${encodeURIComponent(filePath)}/raw?ref=master`;
}

async function glFetch(url, options = {}) {
  const { timeoutMs, ...rest } = options;
  const signal = rest.signal || (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
  const res = await fetch(url, {
    ...rest,
    ...(signal ? { signal } : {}),
    headers: { 'User-Agent': '7fa4-chat-site/1.0', ...(rest.headers || {}) }
  });
  return res;
}

async function glJson(url) {
  const res = await glFetch(url, { timeoutMs: 15000 });
  if (!res.ok) throw new Error(`GitLab ${res.status} for ${url}`);
  return res.json();
}

async function glText(url) {
  const res = await glFetch(url, { timeoutMs: 15000 });
  if (!res.ok) throw new Error(`GitLab ${res.status} for ${url}`);
  return res.text();
}

/* --------------------------------------------------------- 下载清单聚合 */

const PLATFORM_LABELS = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android'
};

const ARCH_LABELS = {
  x64: 'x64',
  arm64: 'arm64',
  x86_64: 'x86_64',
  amd64: 'amd64',
  universal: '通用'
};

// 面向用户的推荐下载（顺序即展示顺序）。
// 每项给出候选文件名（按优先级排列）：同一平台产物可能因 electron-builder 的
// 平台级/目标级 artifactName 配置不同而出现别名。macOS 即为例：build.mac.artifactName
// 带 `-mac` 后缀（作用于 zip 等 mac 目标），而 build.dmg.artifactName 单独配置为不带
// `-mac` 的 dmg 名。这里按候选顺序取第一个在 GitLab 包中实际存在的文件，避免下载区缺平台。
const RECOMMENDED = [
  { files: (v) => [`7FA4-Chat-${v}-x64.exe`], platform: 'windows', arch: 'x64', kind: 'installer', primary: true },
  { files: (v) => [`7FA4-Chat-${v}-arm64.exe`], platform: 'windows', arch: 'arm64', kind: 'installer' },
  { files: (v) => [`7FA4-Chat-${v}-x64.zip`], platform: 'windows', arch: 'x64', kind: 'archive' },
  { files: (v) => [`7FA4-Chat-${v}-arm64.zip`], platform: 'windows', arch: 'arm64', kind: 'archive' },
  { files: (v) => [`7FA4-Chat-${v}-x64.dmg`, `7FA4-Chat-${v}-x64-mac.dmg`], platform: 'macos', arch: 'x64', kind: 'dmg', primary: true },
  { files: (v) => [`7FA4-Chat-${v}-arm64.dmg`, `7FA4-Chat-${v}-arm64-mac.dmg`], platform: 'macos', arch: 'arm64', kind: 'dmg' },
  { files: (v) => [`7FA4-Chat-${v}-x86_64.AppImage`], platform: 'linux', arch: 'x86_64', kind: 'appimage', primary: true },
  { files: (v) => [`7FA4-Chat-${v}-arm64.AppImage`], platform: 'linux', arch: 'arm64', kind: 'appimage' },
  { files: (v) => [`7FA4-Chat-${v}-amd64.deb`], platform: 'linux', arch: 'amd64', kind: 'deb' },
  { files: (v) => [`7FA4-Chat-${v}-arm64.deb`], platform: 'linux', arch: 'arm64', kind: 'deb' },
  { files: (v) => [`7FA4-Chat-${v}-android.apk`], platform: 'android', arch: 'universal', kind: 'apk', primary: true }
];

const KIND_LABELS = {
  installer: '安装包',
  archive: '压缩包',
  dmg: '磁盘映像',
  appimage: 'AppImage',
  deb: 'deb 包',
  apk: 'APK'
};

function parseManifestVersion(text) {
  const m = /^version:\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(text || '');
  return m ? m[1].trim() : null;
}

function parseManifestDate(text) {
  const m = /^releaseDate:\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(text || '');
  return m ? m[1].trim() : null;
}

async function resolvePackage() {
  const url =
    `${GITLAB}/api/v4/projects/${PROJECT}/packages?package_name=${encodeURIComponent(PKG_NAME)}` +
    `&per_page=100&order_by=created_at&sort=desc`;
  const list = await glJson(url);
  if (!Array.isArray(list) || list.length === 0) throw new Error('未找到 generic package');
  const pkg = list.find((p) => p.version === PKG_VERSION) || list[0];
  const files = await glJson(
    `${GITLAB}/api/v4/projects/${PROJECT}/packages/${pkg.id}/package_files?per_page=100`
  );
  return { pkg, files };
}

async function buildDownloads() {
  const { pkg, files } = await resolvePackage();
  const byName = new Map(files.map((f) => [f.file_name, f]));

  // 版本号以 GitLab generic 包的 latest.json 为准（与客户端自动更新的产物清单保持一致）；
  // 旧包可能只有 electron-updater 时代的 latest.yml，保留回退分支。
  let version = null;
  let releaseDate = null;
  try {
    const manifest = JSON.parse(await glText(genericUrl('latest.json')));
    version = typeof manifest.version === 'string' ? manifest.version.trim() : null;
    releaseDate = typeof manifest.releaseDate === 'string' ? manifest.releaseDate.trim() : null;
  } catch (e) {
    /* 回退到 latest.yml */
  }
  if (!version) {
    try {
      const yml = await glText(genericUrl('latest.yml'));
      version = parseManifestVersion(yml);
      releaseDate = parseManifestDate(yml);
    } catch (e) {
      /* 回退：从文件名推断 */
    }
  }
  if (!version) {
    const anyExe = files.map((f) => f.file_name).find((n) => /^7FA4-Chat-.+-x64\.exe$/.test(n));
    version = anyExe ? anyExe.replace(/^7FA4-Chat-/, '').replace(/-x64\.exe$/, '') : PKG_VERSION;
  }

  const items = [];
  for (const rule of RECOMMENDED) {
    const name = rule.files(version).find((candidate) => byName.has(candidate));
    if (!name) continue;
    const meta = byName.get(name);
    items.push({
      file: name,
      platform: rule.platform,
      platformLabel: PLATFORM_LABELS[rule.platform] || rule.platform,
      arch: rule.arch,
      archLabel: ARCH_LABELS[rule.arch] || rule.arch,
      kind: rule.kind,
      kindLabel: KIND_LABELS[rule.kind] || rule.kind,
      primary: !!rule.primary,
      size: meta.size,
      sha256: meta.file_sha256 || null,
      url: `dl/${encodeURIComponent(name)}`
    });
  }

  return {
    name: PKG_NAME,
    version,
    releaseDate,
    packageId: pkg.id,
    generatedAt: new Date().toISOString(),
    items
  };
}

function buildLocalFallbackDownloads() {
  if (process.env.GITLAB_BASE && !process.env.GITLAB_BASE.includes('127.0.0.1:9081')) {
    return null;
  }
  let version = '5.0.0';
  try {
    const pkgBuf = readLocalRepoFile(['package.json']);
    if (pkgBuf) {
      const parsed = JSON.parse(pkgBuf.toString('utf8'));
      if (parsed && parsed.version) version = parsed.version;
    }
  } catch (e) {
    /* ignore */
  }
  const releaseDate = new Date().toISOString();
  const sizes = {
    installer: 118 * 1024 * 1024,
    archive: 124 * 1024 * 1024,
    dmg: 112 * 1024 * 1024,
    appimage: 136 * 1024 * 1024,
    deb: 96 * 1024 * 1024,
    apk: 28 * 1024 * 1024
  };
  const items = RECOMMENDED.map((rule) => {
    const name = rule.files(version)[0];
    return {
      file: name,
      platform: rule.platform,
      platformLabel: PLATFORM_LABELS[rule.platform] || rule.platform,
      arch: rule.arch,
      archLabel: ARCH_LABELS[rule.arch] || rule.arch,
      kind: rule.kind,
      kindLabel: KIND_LABELS[rule.kind] || rule.kind,
      primary: !!rule.primary,
      size: sizes[rule.kind] || 100 * 1024 * 1024,
      sha256: null,
      url: `https://github.com/for-fo-f-zsq/7fa4-chat/releases/download/v${encodeURIComponent(version)}/${encodeURIComponent(name)}`
    };
  });
  return {
    name: PKG_NAME,
    version,
    releaseDate,
    fallback: true,
    generatedAt: releaseDate,
    items
  };
}

/* -------------------------------------------------------------- 静态文件 */

function safeStaticPath(urlPath, baseDir = PUBLIC_DIR) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch (e) {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded === '/' ? '/index.html' : decoded;
  const abs = path.normalize(path.join(baseDir, rel));
  if (!abs.startsWith(baseDir + path.sep) && abs !== baseDir) return null;
  return abs;
}

// 网页版（7fa4-chat 的 renderer 单独构建产物）：
// Caddy 那层是 `handle_path /7fa4-chat/*`，到这里的请求路径已经**去掉** /7fa4-chat 前缀，
// 所以对外 /7fa4-chat/web/xxx == 这里 /web/xxx。没有 history 路由，但保留 SPA 兜底：
// 静态文件不存在时回 index.html（避免以后加了路由就 404）。
// 优先读 public/web/；若未同步，则自动兜底回仓库根目录 out/web/。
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
    // 带扩展名的当成资源，找不到就 404（不能回 index.html，否则浏览器会把 HTML 当 JS/CSS 解析）
    if (path.extname(rest)) {
      sendText(res, 404, 'Not Found', 'text/plain; charset=utf-8');
      return;
    }
    // 其余当 SPA 路由，回 index.html（未部署 history 路由也安全）
    serveStatic(req, res, path.join(webDir, 'index.html'));
  });
}

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN'
};

function sendJson(res, status, payload, extraHeaders) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...(extraHeaders || {})
  });
  res.end(body);
}

function sendText(res, status, text, contentType, extraHeaders) {
  const body = Buffer.from(text);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    ...SEC_HEADERS,
    ...(extraHeaders || {})
  });
  res.end(body);
}

function rewriteAssetPrefix(html, pathname) {
  const slashes = (String(pathname || '/').slice(1).match(/\//g) || []).length;
  const targetPrefix = slashes > 0 ? '../'.repeat(slashes) : './';
  return html.replace(
    /((?:href|src)=["'])(?:\.\.\/|\.\/)+(?=(?:assets\/|style\.css|app\.js|favicon\.ico))/g,
    `$1${targetPrefix}`
  );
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
        // 新增的任何子页面目录（如 /docs -> docs/），缺末尾斜杠时做相对 308 重定向，兼容反代子路径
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
  // service worker 与安装清单必须及时更新：装到主屏的用户要能尽快拿到新版本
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

/* --------------------------------------------------------- 下载流式转发 */

async function proxyDownload(req, res, fileName) {
  const headers = {};
  if (req.headers.range) headers.range = req.headers.range;

  let upstream;
  try {
    upstream = await glFetch(genericUrl(fileName), {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers
    });
  } catch (e) {
    sendJson(res, 502, { error: 'upstream_unreachable' });
    return;
  }

  if (!upstream.ok || !upstream.body) {
    sendJson(res, upstream.status === 404 ? 404 : 502, { error: 'upstream_error' });
    return;
  }

  const outHeaders = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${fileName}"`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600'
  };
  const len = upstream.headers.get('content-length');
  const range = upstream.headers.get('content-range');
  if (len) outHeaders['Content-Length'] = len;
  if (range) outHeaders['Content-Range'] = range;

  res.writeHead(upstream.status === 206 ? 206 : 200, outHeaders);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => res.destroy());
  stream.pipe(res);

  res.on('close', () => {
    if (!res.writableEnded) stream.destroy();
  });
}

/* ---------------------------------------------------------- 版本比较与本地兜底 */

function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(v || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function extractTopChangelogVersion(md) {
  const m = /^#{1,6}\s+v?(\d+\.\d+\.\d+)/m.exec(String(md || ''));
  return m ? m[1] : null;
}

function readLocalRepoFile(relParts) {
  const candidates = [
    path.join(__dirname, ...relParts),
    path.join(__dirname, '..', ...relParts)
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return fs.readFileSync(p);
    } catch (e) {
      /* ignore */
    }
  }
  return null;
}

function readDeployStatus() {
  let version = null;
  try {
    const pkgBuf = readLocalRepoFile(['package.json']);
    if (pkgBuf) version = JSON.parse(pkgBuf.toString('utf8')).version || null;
  } catch (e) {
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
  } catch (e) {
    /* ignore */
  }
  const webReady = fs.existsSync(path.join(getWebDir(), 'index.html'));
  return {
    ok: true,
    version,
    commit,
    deployedAt,
    webReady,
    uptimeSec: Math.floor(process.uptime())
  };
}

/* -------------------------------------------------------------- 路由分发 */

async function handleApi(req, res, pathname) {
  if (pathname === '/api/status') {
    sendJson(res, 200, readDeployStatus());
    return;
  }
  if (pathname === '/api/downloads') {
    try {
      const data = await cached('downloads', 30_000, buildDownloads);
      sendJson(res, 200, data, { 'Cache-Control': 'public, max-age=30' });
    } catch (e) {
      const fallback = buildLocalFallbackDownloads();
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
      const text = await cached('changelog', 30_000, async () => {
        const localBuf = readLocalRepoFile(['CHANGELOG']);
        const localText = localBuf ? localBuf.toString('utf8') : null;
        try {
          const remoteText = await glText(genericUrl('CHANGELOG'));
          if (localText) {
            const localVer = extractTopChangelogVersion(localText);
            const remoteVer = extractTopChangelogVersion(remoteText);
            // 本地仓库随 GitHub 自动拉取更新：本地版本号 >= 远端时直接用本地，避免 Actions 尚未发完版时显示旧日志
            if (compareSemver(localVer, remoteVer) >= 0) return localText;
          }
          return remoteText;
        } catch (glErr) {
          if (localText) return localText;
          throw glErr;
        }
      });
      sendText(res, 200, text, 'text/markdown; charset=utf-8', { 'Cache-Control': 'public, max-age=30' });
    } catch (e) {
      sendJson(res, 502, { error: 'gitlab_unavailable' });
    }
    return;
  }

  if (pathname === '/api/sponsors') {
    // 数据由管理后台维护（site/data/sponsors.json）；未维护时回退仓库内置副本。
    const data = sponsorsStore.publicSponsors();
    sendJson(res, 200, { success: true, list: data.list, updatedAt: data.updatedAt }, {
      'Cache-Control': 'no-cache'
    });
    return;
  }

  if (pathname === '/api/donate-qr') {
    // 数据由管理后台维护（site/data/donate-qr.png|jpg）；删除后不再回退内置旧图。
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
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch (e) {
    sendText(res, 400, 'Bad Request', 'text/plain; charset=utf-8');
    return;
  }

  // 反馈系统、工具商店与管理控制台自带 POST / DELETE / CORS，须在只读方法白名单之前分流。
  try {
    if (await feedback.handle(req, res, pathname)) return;
    if (await adminApi.handle(req, res, pathname, new URL(req.url, 'http://localhost'))) return;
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
      await proxyDownload(req, res, name);
      return;
    }

    if (pathname === '/tools' || pathname === '/tools/') {
      res.writeHead(302, { Location: pathname === '/tools/' ? '../?page=tools' : '?page=tools' });
      res.end();
      return;
    }

    // 网页版聊天：/7fa4-chat/web/（Caddy handle_path 已剥掉 /7fa4-chat 前缀；
    // 用相对重定向 web/ 保证反代子路径下变成 /7fa4-chat/web/ 而非跳回根 /web/）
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
    // 本地直接访问（不经 Caddy）时，网页版产物按 /7fa4-chat/web/ 的绝对路径引用资源；
    // 把该前缀映射回 /web/，让 `node site/server.js` 打开 http://127.0.0.1:5300/web/ 也能加载完整页面。
    // 线上 Caddy 已剥离 /7fa4-chat 前缀，不会走到这里，行为不变。
    if (pathname.startsWith('/7fa4-chat/web/')) {
      serveWeb(req, res, pathname.slice('/7fa4-chat'.length));
      return;
    }

    const abs = safeStaticPath(pathname);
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
