'use strict';

/**
 * GitLab API 访问、TTL 内存缓存、下载清单聚合与流式包转发客户端。
 * 依赖：仅 Node 内置模块（stream）+ ./lib/http。
 */

const { Readable } = require('stream');
const { sendJson } = require('./lib/http');

const PLATFORM_LABELS = Object.freeze({
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android'
});

const ARCH_LABELS = Object.freeze({
  x64: 'x64',
  arm64: 'arm64',
  x86_64: 'x86_64',
  amd64: 'amd64',
  universal: '通用'
});

// 面向用户的推荐下载（顺序即展示顺序）。
// 每项给出候选文件名（按优先级排列）：同一平台产物可能因 electron-builder 的
// 平台级/目标级 artifactName 配置不同而出现别名（例如 macOS dmg 带/不带 -mac 后缀）。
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

const KIND_LABELS = Object.freeze({
  installer: '安装包',
  archive: '压缩包',
  dmg: '磁盘映像',
  appimage: 'AppImage',
  deb: 'deb 包',
  apk: 'APK'
});

function parseManifestVersion(text) {
  const m = /^version:\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(text || '');
  return m ? m[1].trim() : null;
}

function parseManifestDate(text) {
  const m = /^releaseDate:\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(text || '');
  return m ? m[1].trim() : null;
}

function createGitLabClient({ gitlabBase, project, pkgName, pkgVersion, readLocalRepoFile }) {
  const base = String(gitlabBase || 'http://127.0.0.1:9081').replace(/\/+$/, '');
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

  function genericUrl(file) {
    return (
      `${base}/api/v4/projects/${project}/packages/generic/` +
      `${encodeURIComponent(pkgName)}/${encodeURIComponent(pkgVersion)}/${encodeURIComponent(file)}`
    );
  }

  function rawFileUrl(filePath) {
    return `${base}/api/v4/projects/${project}/repository/files/${encodeURIComponent(filePath)}/raw?ref=master`;
  }

  async function glFetch(url, options = {}) {
    const { timeoutMs, ...rest } = options;
    const signal = rest.signal || (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
    return fetch(url, {
      ...rest,
      ...(signal ? { signal } : {}),
      headers: { 'User-Agent': '7fa4-chat-site/1.0', ...(rest.headers || {}) }
    });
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

  async function resolvePackage() {
    const url =
      `${base}/api/v4/projects/${project}/packages?package_name=${encodeURIComponent(pkgName)}` +
      `&per_page=100&order_by=created_at&sort=desc`;
    const list = await glJson(url);
    if (!Array.isArray(list) || list.length === 0) throw new Error('未找到 generic package');
    const pkg = list.find((p) => p.version === pkgVersion) || list[0];
    const files = await glJson(
      `${base}/api/v4/projects/${project}/packages/${pkg.id}/package_files?per_page=100`
    );
    return { pkg, files };
  }

  async function buildDownloads() {
    const { pkg, files } = await resolvePackage();
    const byName = new Map(files.map((f) => [f.file_name, f]));

    // 版本号以 GitLab generic 包的 latest.json 为准；旧包可能只有 latest.yml，保留回退分支。
    let version = null;
    let releaseDate = null;
    try {
      const manifest = JSON.parse(await glText(genericUrl('latest.json')));
      version = typeof manifest.version === 'string' ? manifest.version.trim() : null;
      releaseDate = typeof manifest.releaseDate === 'string' ? manifest.releaseDate.trim() : null;
    } catch {
      /* 回退到 latest.yml */
    }
    if (!version) {
      try {
        const yml = await glText(genericUrl('latest.yml'));
        version = parseManifestVersion(yml);
        releaseDate = parseManifestDate(yml);
      } catch {
        /* 回退：从文件名推断 */
      }
    }
    if (!version) {
      const anyExe = files.map((f) => f.file_name).find((n) => /^7FA4-Chat-.+-x64\.exe$/.test(n));
      version = anyExe ? anyExe.replace(/^7FA4-Chat-/, '').replace(/-x64\.exe$/, '') : pkgVersion;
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
      name: pkgName,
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
      const pkgBuf = readLocalRepoFile && readLocalRepoFile(['package.json']);
      if (pkgBuf) {
        const parsed = JSON.parse(pkgBuf.toString('utf8'));
        if (parsed && parsed.version) version = parsed.version;
      }
    } catch {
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
      name: pkgName,
      version,
      releaseDate,
      fallback: true,
      generatedAt: releaseDate,
      items
    };
  }

  async function proxyDownload(req, res, fileName) {
    const headers = {};
    if (req.headers.range) headers.range = req.headers.range;

    let upstream;
    try {
      upstream = await glFetch(genericUrl(fileName), {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers
      });
    } catch {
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

  return {
    cached,
    genericUrl,
    rawFileUrl,
    glFetch,
    glJson,
    glText,
    resolvePackage,
    buildDownloads,
    buildLocalFallbackDownloads,
    proxyDownload
  };
}

module.exports = { createGitLabClient };
