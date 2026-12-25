#!/usr/bin/env node
/**
 * scripts/release/publish-gitlab.mjs —— 把 dist/ 构建产物与 CHANGELOG 发布到 GitLab Generic Package（latest/）并创建 Release。
 *
 * 流程：前置校验（VERSION / release-body.md / CHANGELOG / latest.yml 版本与 SHA-512）→
 *       先并发上传安装包、再传元数据切换开关 → 分页校验 → 清理旧文件与旧包 →
 *       匿名下载抽检 → 清理旧 Release 链接并幂等重建当前 tag Release。
 * 用法：node scripts/release/publish-gitlab.mjs [--apply | --dry-run]
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLinkableAsset, sortAssetNames } from './release-assets.mjs';
import {
  runWithConcurrency,
  uploadWithCurl,
  verifyAnonymousDownloads,
  verifyManifestChecksums,
} from './gitlab-upload.mjs';

const DEFAULT_API = 'https://jx.7fa4.cn:9080/api/v4/projects/886';
const DEFAULT_REF = 'master';
const DEFAULT_PACKAGE = '7FA4-Chat';
const FILE_EXTS = ['.exe', '.zip', '.appimage', '.deb', '.dmg', '.yml', '.apk'];
const REQUEST_TIMEOUT_MS = 60_000;
const REQUEST_ATTEMPTS = 4;
const UPLOAD_CONCURRENCY = Math.max(1, Number(process.env.GITLAB_UPLOAD_CONCURRENCY || 3) || 3);

const log = (msg) => console.log(`[gitlab] ${msg}`);
const warn = (msg) => console.log(`::warning::[gitlab] ${String(msg).replace(/\r?\n/g, ' ')}`);
const die = (msg) => { throw new Error(msg); };
const isOk = (status) => status >= 200 && status < 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function brief(data) {
  if (data === null || data === undefined) return '';
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function parseManifestVersion(text) {
  const m = /^version:\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(text || '');
  return m ? m[1].trim() : '';
}

function isMetadataFile(name) {
  const lower = String(name).toLowerCase();
  return lower === 'changelog' || lower === 'changelog.md' || lower.endsWith('.yml') || lower.endsWith('.yaml');
}

function orderUploads(items) {
  const rank = (n) => {
    const l = n.toLowerCase();
    return l === 'changelog' || l === 'changelog.md' ? 3 : l === 'latest.yml' ? 2 : 1;
  };
  const installers = items.filter((item) => !isMetadataFile(item.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const metadata = items.filter((item) => isMetadataFile(item.name))
    .sort((a, b) => (rank(a.name) !== rank(b.name) ? rank(a.name) - rank(b.name) : a.name.localeCompare(b.name, 'en')));
  return { installers, metadata, ordered: [...installers, ...metadata] };
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    api: String(process.env.GITLAB_API || DEFAULT_API),
    ref: String(process.env.GITLAB_REF || DEFAULT_REF),
    packageName: String(process.env.PACKAGE_NAME || DEFAULT_PACKAGE),
    version: String(process.env.VERSION || ''),
    distDir: String(process.env.DIST_DIR || 'dist'),
    changelogFile: String(process.env.CHANGELOG_FILE || 'CHANGELOG'),
    releaseBodyFile: String(process.env.RELEASE_BODY_FILE || 'release-body.md'),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (!v) die(`${arg} 后缺少参数值`);
      return v;
    };
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '--api') opts.api = next();
    else if (arg === '--ref') opts.ref = next();
    else if (arg === '--package') opts.packageName = next();
    else if (arg === '--version') opts.version = next();
    else if (arg === '--dist') opts.distDir = next();
    else if (arg === '--changelog') opts.changelogFile = next();
    else if (arg === '--body') opts.releaseBodyFile = next();
    else if (arg === '-h' || arg === '--help') {
      console.log('用法: node scripts/release/publish-gitlab.mjs [--apply] [--dry-run] [--version <ver>] [--dist <dir>] [--changelog <file>] [--body <file>]');
      process.exit(0);
    } else die(`未知参数: ${arg}`);
  }
  opts.api = opts.api.trim().replace(/\/+$/, '');
  opts.version = opts.version.trim().replace(/^v/i, '');
  return opts;
}

function collectReleaseUploads({ version, distDir, changelogFile, releaseBodyFile }) {
  if (!version) die('缺少 VERSION（应由 tag 去掉 v 或 --version 传入）');
  if (!existsSync(releaseBodyFile)) die(`Release 正文文件不存在: ${releaseBodyFile}`);
  const releaseBody = readFileSync(releaseBodyFile, 'utf8').trim();
  if (!releaseBody) die(`Release 正文为空: ${releaseBodyFile}`);
  if (!existsSync(changelogFile)) die(`更新日志文件不存在: ${changelogFile}（客户端「更新日志」依赖 latest/CHANGELOG）`);
  if (!existsSync(distDir)) die(`构建产物目录不存在: ${distDir}`);

  const artifactFiles = readdirSync(distDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((name) => name !== 'builder-debug.yml' && FILE_EXTS.some((ext) => name.toLowerCase().endsWith(ext)));

  const items = artifactFiles.map((name) => {
    const filePath = join(distDir, name);
    return { name, path: filePath, size: statSync(filePath).size };
  });
  const changelogName = basename(changelogFile);
  if (!items.some((item) => item.name === changelogName)) {
    items.push({ name: changelogName, path: changelogFile, size: statSync(changelogFile).size });
  }

  const { installers, metadata, ordered } = orderUploads(items);
  if (installers.length === 0) die(`${distDir} 下没有可上传的安装包文件`);

  for (const meta of metadata) {
    if (!meta.name.toLowerCase().endsWith('.yml')) continue;
    const ymlVersion = parseManifestVersion(readFileSync(meta.path, 'utf8'));
    if (ymlVersion && ymlVersion !== version) {
      die(`${meta.name} 版本 (${ymlVersion}) 与发布版本 (${version}) 不一致，拒绝上传`);
    }
  }
  verifyManifestChecksums(distDir, metadata, installers, { die });
  return { releaseBody, installers, metadata, ordered };
}

async function request(apiBase, token, method, path, { body, headers, auth = true, skipBody = false } = {}) {
  const url = path.startsWith('http') ? path : `${apiBase}${path}`;
  const reqHeaders = { ...(headers || {}) };
  if (auth && token) reqHeaders['PRIVATE-TOKEN'] = token;

  for (let attempt = 1; attempt <= REQUEST_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { method, body, headers: reqHeaders, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < REQUEST_ATTEMPTS) {
        await res.body?.cancel().catch(() => {});
        await sleep(1500 * (2 ** (attempt - 1)));
        continue;
      }
      if (skipBody) {
        await res.body?.cancel().catch(() => {});
        return { status: res.status, headers: res.headers, text: '', data: null };
      }
      const text = await res.text();
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch { data = text; }
      }
      return { status: res.status, headers: res.headers, text, data };
    } catch (e) {
      const code = e.cause?.code || e.code || e.name || e.message;
      if (attempt < REQUEST_ATTEMPTS) {
        warn(`${method} ${url} 第 ${attempt}/${REQUEST_ATTEMPTS} 次异常 (${code})，重试中…`);
        await sleep(1500 * (2 ** (attempt - 1)));
        continue;
      }
      throw new Error(`${method} ${url} 请求异常: ${code}`);
    }
  }
}

async function paginate(apiBase, token, pathPrefix) {
  const results = [];
  const sep = pathPrefix.includes('?') ? '&' : '?';
  let page = 1;
  for (let guard = 0; guard < 1000; guard++) {
    const res = await request(apiBase, token, 'GET', `${pathPrefix}${sep}per_page=100&page=${page}`);
    if (res.status !== 200) throw new Error(`GET ${pathPrefix} 第 ${page} 页失败: HTTP ${res.status} ${brief(res.data)}`);
    if (!Array.isArray(res.data)) throw new Error(`GET ${pathPrefix} 响应不是数组: ${brief(res.data)}`);
    results.push(...res.data);
    const next = Number(res.headers.get('x-next-page') || 0);
    if (!next || next <= page) break;
    page = next;
  }
  return results;
}

async function cleanupOldPackages(api, token, pkgs, latestPkg, onlineFiles, ordered) {
  const keepNames = new Set(ordered.map((x) => x.name));
  const seen = new Set();
  for (const file of [...onlineFiles].sort((a, b) => (b.id || 0) - (a.id || 0))) {
    const isStale = !keepNames.has(file.file_name);
    const isDup = keepNames.has(file.file_name) && seen.has(file.file_name);
    if (keepNames.has(file.file_name)) seen.add(file.file_name);
    if (!isStale && !isDup) continue;
    const removed = await request(api, token, 'DELETE', `/packages/${latestPkg.id}/package_files/${file.id}`);
    if (isOk(removed.status) || removed.status === 404) {
      log(`  已清理${isStale ? '旧文件' : '重复条目'} ${file.file_name}（id=${file.id}）`);
    } else warn(`清理 ${file.file_name}（id=${file.id}）失败 HTTP ${removed.status}`);
  }
  for (const pkg of pkgs) {
    if (pkg.version === 'latest' || pkg.id === latestPkg.id) continue;
    const removed = await request(api, token, 'DELETE', `/packages/${pkg.id}`);
    if (isOk(removed.status) || removed.status === 404) log(`  已删除旧版本包 id=${pkg.id} version=${pkg.version}`);
    else warn(`删除旧版本包 id=${pkg.id} 失败 HTTP ${removed.status}`);
  }
}

async function rebuildRelease(opts, token, tag, latestUrl, releaseBody, linkableNames) {
  const releases = await paginate(opts.api, token, '/releases');
  let deletedLinks = 0;
  for (const release of releases) {
    for (const link of release.assets?.links || []) {
      const deleted = await request(opts.api, token, 'DELETE', `/releases/${encodeURIComponent(release.tag_name)}/assets/links/${link.id}`);
      if (isOk(deleted.status) || deleted.status === 404) deletedLinks++;
      else warn(`删除 ${release.tag_name} 资源链接 id=${link.id} 失败 HTTP ${deleted.status}`);
    }
  }
  log(`旧 Release 资源链接清理完成：扫描 ${releases.length} 个 Release，清理 ${deletedLinks} 个链接`);

  const encodedTag = encodeURIComponent(tag);
  const existing = await request(opts.api, token, 'GET', `/releases/${encodedTag}`);
  if (existing.status === 200) {
    const deleted = await request(opts.api, token, 'DELETE', `/releases/${encodedTag}`);
    if (!isOk(deleted.status) && deleted.status !== 404) die(`删除已有 Release ${tag} 失败: HTTP ${deleted.status} ${brief(deleted.data)}`);
    log(`已删除已有 Release ${tag}，将重新创建`);
  } else if (existing.status !== 404) {
    die(`查询 Release ${tag} 失败: HTTP ${existing.status} ${brief(existing.data)}`);
  }

  const links = linkableNames.map((name) => ({ name, url: `${latestUrl}/${encodeURIComponent(name)}`, link_type: 'package' }));
  const created = await request(opts.api, token, 'POST', '/releases', {
    body: JSON.stringify({
      tag_name: tag,
      name: `${opts.packageName} v${opts.version}`,
      description: releaseBody,
      ref: opts.ref,
      // GitLab 按创建时间倒序展示链接，逆序提交让页面显示为正序
      assets: { links: [...links].reverse() },
    }),
    headers: { 'content-type': 'application/json' },
  });
  if (created.status !== 201) die(`创建 Release ${tag} 失败: HTTP ${created.status} ${brief(created.data)}`);
  log(`GitLab 发布完成：${created.data?.web_url || tag}（资源链接 ${created.data?.assets?.links?.length || 0} 个）`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const TOKEN = process.env.GITLAB_TOKEN || '';
  const TAG = `v${opts.version}`;
  const LATEST_URL = `${opts.api}/packages/generic/${encodeURIComponent(opts.packageName)}/latest`;

  const { releaseBody, installers, metadata, ordered } = collectReleaseUploads(opts);
  const linkableNames = sortAssetNames(ordered.map((x) => x.name).filter(isLinkableAsset));

  log(`版本 ${opts.version}（${opts.apply ? 'APPLY' : 'DRY-RUN'}）→ ${LATEST_URL}/`);
  log(`计划上传 ${ordered.length} 个文件（安装包 ${installers.length} 个优先，元数据 ${metadata.length} 个压轴）：`);
  for (const item of ordered) {
    log(`  [${isMetadataFile(item.name) ? 'meta' : 'inst'}] ${(item.size / 1024 / 1024).toFixed(2).padStart(6)} MB  ${item.name}`);
  }
  log(`Release 资源链接顺序（${linkableNames.length} 个）：${linkableNames.join(' | ')}`);

  if (!opts.apply) return log('DRY-RUN 完成，未改动 GitLab');
  if (!TOKEN) die('缺少 GITLAB_TOKEN');

  const who = await request(opts.api.replace(/\/projects\/.*$/, ''), TOKEN, 'GET', '/user');
  if (who.status !== 200) die(`GITLAB_TOKEN 校验失败: HTTP ${who.status} ${brief(who.data)}`);
  log(`Token 有效（用户：${who.data?.username || 'unknown'}）`);

  const uploadOne = async (item) => {
    const { code, detail } = await uploadWithCurl(`${LATEST_URL}/${encodeURIComponent(item.name)}`, TOKEN, item, { log, die, sleep });
    log(`  上传 ${item.name}（${(item.size / 1024 / 1024).toFixed(1)} MB）-> HTTP ${code}（${detail}）`);
  };
  await runWithConcurrency(installers, UPLOAD_CONCURRENCY, uploadOne);
  for (const item of metadata) await uploadOne(item);

  const pkgs = await paginate(opts.api, TOKEN, `/packages?package_name=${encodeURIComponent(opts.packageName)}&package_type=generic`);
  const latestPkg = pkgs.find((p) => p.version === 'latest');
  if (!latestPkg) die('上传后仍未找到 version=latest 的包，中止清理');

  const onlineFiles = await paginate(opts.api, TOKEN, `/packages/${latestPkg.id}/package_files`);
  const newestByName = new Map();
  for (const file of onlineFiles) {
    const prev = newestByName.get(file.file_name);
    if (!prev || (file.id || 0) > (prev.id || 0)) newestByName.set(file.file_name, file);
  }
  const missing = [];
  const sizeMismatch = [];
  for (const item of ordered) {
    const remote = newestByName.get(item.name);
    if (!remote) missing.push(item.name);
    else if (typeof remote.size === 'number' && remote.size !== item.size) {
      sizeMismatch.push(`${item.name}(远端${remote.size}/本地${item.size})`);
    }
  }
  if (missing.length) die(`上传校验失败，缺少文件：${missing.join(', ')}（旧文件未清理）`);
  if (sizeMismatch.length) die(`上传校验失败，文件大小不一致：${sizeMismatch.join(', ')}（旧文件未清理）`);
  log(`上传校验通过：latest 包（id=${latestPkg.id}）内 ${ordered.length} 个文件全部可见且大小一致`);

  await cleanupOldPackages(opts.api, TOKEN, pkgs, latestPkg, onlineFiles, ordered);
  await verifyAnonymousDownloads(LATEST_URL, opts.version, installers, metadata, { request, parseManifestVersion, log, die, sleep });
  await rebuildRelease(opts, TOKEN, TAG, LATEST_URL, releaseBody, linkableNames);
}

export { isMetadataFile, orderUploads, parseManifestVersion, collectReleaseUploads, verifyManifestChecksums };

const isEntry = process.argv[1]
  && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (isEntry) {
  main().catch((error) => {
    console.log(`::error::[gitlab] 发布失败：${String(error?.message || error).replace(/\r?\n/g, ' ')}`);
    process.exit(1);
  });
}
