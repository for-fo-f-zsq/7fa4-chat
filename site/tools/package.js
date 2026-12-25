'use strict';

/**
 * 工具包提取（raw binary / multipart / base64 JSON）、校验、清单补全与公开摘要映射。
 */

const crypto = require('crypto');
const { readBodyBuffer } = require('../lib/http');
const { parseSemver } = require('../lib/semver');
const { parseZip, buildZip } = require('../lib/zip');

const OFFICIAL_AUTHOR_ID = 991;
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/;

const ICON_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
});

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseMultipartZip(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = m[1] || m[2];
  const sep = Buffer.from(`--${boundary}`);
  let pos = buf.indexOf(sep);
  while (pos >= 0) {
    const headerStart = pos + sep.length + 2; // skip \r\n
    if (headerStart >= buf.length) break;
    const headerEnd = buf.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd < 0) break;
    const headerStr = buf.subarray(headerStart, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const nextSep = buf.indexOf(sep, bodyStart);
    if (nextSep < 0) break;
    const bodyEnd = nextSep - 2; // strip trailing \r\n
    if (/filename=/i.test(headerStr) || /name="(?:file|package|zip)"/i.test(headerStr)) {
      return buf.subarray(bodyStart, Math.max(bodyStart, bodyEnd));
    }
    pos = nextSep;
  }
  return null;
}

async function extractZipFromRequest(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const raw = await readBodyBuffer(req, MAX_ZIP_BYTES);
  if (!raw || raw.length === 0) {
    throw Object.assign(new Error('上传内容为空'), { code: 400 });
  }
  if (ct.includes('multipart/form-data')) {
    const part = parseMultipartZip(raw, req.headers['content-type']);
    if (!part) throw Object.assign(new Error('未在表单中找到工具包文件'), { code: 400 });
    return part;
  }
  if (ct.includes('application/json')) {
    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw Object.assign(new Error('JSON 格式错误'), { code: 400 });
    }
    const b64 = parsed.data || parsed.packageBase64 || parsed.zipBase64;
    if (typeof b64 !== 'string' || !b64.trim()) {
      throw Object.assign(new Error('缺少 Base64 工具包数据'), { code: 400 });
    }
    const clean = b64.replace(/^data:[^;]+;base64,/, '');
    return Buffer.from(clean, 'base64');
  }
  return raw;
}

function pickLocalizedText(val, fallback = '') {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object') {
    return String(val.zh || val['zh-CN'] || val.en || Object.values(val)[0] || fallback).trim();
  }
  return fallback;
}

function normalizeFilesList(manifestFiles, entries) {
  if (Array.isArray(manifestFiles) && manifestFiles.length > 0) {
    const valid = manifestFiles.every(
      (f) => f && typeof f.path === 'string' && typeof f.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(f.sha256)
    );
    if (valid) {
      return {
        files: manifestFiles.map((f) => ({
          path: f.path,
          size: Number(f.size ?? (entries.get(f.path)?.length || 0)),
          sha256: f.sha256.toLowerCase()
        })),
        wasComputed: false
      };
    }
  } else if (manifestFiles && typeof manifestFiles === 'object' && !Array.isArray(manifestFiles)) {
    const keys = Object.keys(manifestFiles);
    if (keys.length > 0 && keys.every((k) => /^[a-f0-9]{64}$/i.test(String(manifestFiles[k])))) {
      return {
        files: keys.sort().map((k) => ({
          path: k,
          size: entries.get(k)?.length || 0,
          sha256: String(manifestFiles[k]).toLowerCase()
        })),
        wasComputed: false
      };
    }
  }

  const computed = [];
  for (const [relPath, content] of entries.entries()) {
    if (relPath === 'manifest.json') continue;
    computed.push({
      path: relPath,
      size: content.length,
      sha256: sha256Hex(content)
    });
  }
  computed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: computed, wasComputed: true };
}

function parseToolPackage(zipBuf, dev) {
  const entries = parseZip(zipBuf);
  const manifestBuf = entries.get('manifest.json') || entries.get('tool.json');
  if (!manifestBuf) {
    throw Object.assign(new Error('工具包缺少 manifest.json'), { code: 400 });
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('manifest.json 不是有效的 JSON'), { code: 400 });
  }

  const id = String(manifest.id || '').trim();
  if (!TOOL_ID_RE.test(id)) {
    throw Object.assign(
      new Error('工具 id 不合法（需 2-49 位小写字母、数字、下划线或连字符，且以字母或数字开头）'),
      { code: 400 }
    );
  }

  const name = pickLocalizedText(manifest.name);
  if (!name) {
    throw Object.assign(new Error('manifest.json 缺少有效的 name'), { code: 400 });
  }

  const version = String(manifest.version || '').trim();
  if (!parseSemver(version)) {
    throw Object.assign(new Error('manifest.json 的 version 必须是合法语义化版本（如 1.0.0）'), { code: 400 });
  }

  const entry = String(manifest.entry || 'index.html').trim().replace(/^\.\//, '');
  if (!entries.has(entry)) {
    throw Object.assign(new Error(`工具包中找不到入口文件: ${entry}`), { code: 400 });
  }

  const declaredAuthor = manifest.author !== undefined && manifest.author !== null ? Number(manifest.author) : dev.uid;
  if (!Number.isInteger(declaredAuthor) || declaredAuthor <= 0) {
    throw Object.assign(new Error('manifest.json 中的 author 必须是正整数 OJ UID'), { code: 400 });
  }
  if (declaredAuthor !== dev.uid) {
    throw Object.assign(
      new Error(`manifest.json 中的 author (${declaredAuthor}) 与当前登录账号 (${dev.uid}) 不一致`),
      { code: 403, errorCode: 'author_mismatch' }
    );
  }

  const { files, wasComputed } = normalizeFilesList(manifest.files, entries);

  const readmeBuf = entries.get('README.md') || entries.get('readme.md');
  const changelogBuf = entries.get('CHANGELOG.md') || entries.get('changelog.md');

  const summary = pickLocalizedText(manifest.summary, pickLocalizedText(manifest.desc, ''));
  const description = pickLocalizedText(manifest.description, summary || pickLocalizedText(manifest.desc, ''));
  const readme = typeof manifest.readme === 'string' ? manifest.readme : readmeBuf ? readmeBuf.toString('utf8') : '';
  const changelog =
    typeof manifest.changelog === 'string' ? manifest.changelog : changelogBuf ? changelogBuf.toString('utf8') : '';

  const iconCandidate = typeof manifest.icon === 'string' ? manifest.icon.replace(/^\.\//, '') : '';
  const iconEntryPath =
    (iconCandidate && entries.has(iconCandidate) ? iconCandidate : null) ||
    ['icon.png', 'icon.svg', 'icon.webp', 'icon.jpg'].find((p) => entries.has(p)) ||
    null;

  let finalZipBuf = zipBuf;
  if (wasComputed || !entries.has('manifest.json')) {
    const enrichedManifest = {
      ...manifest,
      id,
      name: manifest.name || name,
      version,
      author: declaredAuthor,
      entry,
      files
    };
    entries.set('manifest.json', Buffer.from(JSON.stringify(enrichedManifest, null, 2) + '\n', 'utf8'));
    finalZipBuf = buildZip(entries);
  }

  const authorName =
    declaredAuthor === OFFICIAL_AUTHOR_ID
      ? '7FA4 官方'
      : String(manifest.authorName || dev.name || `UID ${declaredAuthor}`).trim();

  const meta = {
    id,
    name,
    summary,
    description,
    version,
    author: declaredAuthor,
    authorName,
    isOfficial: declaredAuthor === OFFICIAL_AUTHOR_ID,
    category: String(manifest.category || 'utility').trim() || 'utility',
    icon: typeof manifest.icon === 'string' ? manifest.icon : null,
    iconEntryPath,
    iconUrl: iconEntryPath ? `api/tools/${encodeURIComponent(id)}/icon` : manifest.iconUrl || null,
    permissions: Array.isArray(manifest.permissions) ? manifest.permissions.map(String) : [],
    network: manifest.network ?? { allowed: false, domains: [] },
    csp: manifest.csp ?? null,
    window: manifest.window ?? null,
    actions: Array.isArray(manifest.actions) ? manifest.actions : [],
    changelog,
    readme,
    files,
    size: finalZipBuf.length,
    sha256: sha256Hex(finalZipBuf)
  };

  return { meta, zipBuf: finalZipBuf, iconBuf: iconEntryPath ? entries.get(iconEntryPath) : null };
}

function toPublicSummary(t) {
  return {
    id: t.id,
    name: t.name,
    summary: t.summary || '',
    description: t.description || '',
    version: t.version,
    author: t.author,
    authorName: t.authorName || (Number(t.author) === OFFICIAL_AUTHOR_ID ? '7FA4 官方' : `UID ${t.author}`),
    isOfficial: Number(t.author) === OFFICIAL_AUTHOR_ID,
    category: t.category || 'utility',
    icon: t.icon || null,
    iconUrl: t.iconUrl || null,
    downloads: Number(t.downloads || 0),
    size: Number(t.size || 0),
    sha256: t.sha256 || null,
    updatedAt: t.updatedAt,
    createdAt: t.createdAt || t.updatedAt,
    permissions: Array.isArray(t.permissions) ? t.permissions : [],
    network: t.network ?? { allowed: false, domains: [] },
    csp: t.csp ?? null,
    changelog: t.changelog || '',
    files: Array.isArray(t.files) ? t.files : []
  };
}

module.exports = {
  OFFICIAL_AUTHOR_ID,
  MAX_ZIP_BYTES,
  TOOL_ID_RE,
  ICON_MIME,
  sha256Hex,
  parseMultipartZip,
  extractZipFromRequest,
  pickLocalizedText,
  normalizeFilesList,
  parseToolPackage,
  toPublicSummary
};
