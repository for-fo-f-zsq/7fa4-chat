#!/usr/bin/env node
/**
 * scripts/release/verify-release.mjs —— 发布后只读收尾校验与 GitHub Actions Step Summary 输出。
 *
 * 校验项（只读告警，不破坏已完成发布）：
 *   1. 官网工具商店目录 /api/tools/catalog 与本地 tools/*\/tool.json 版本核对
 *      （工具包不再走 CI 发布，改由本地 build-tools + 官网 /api/tools/submit 提交）；
 *   2. 官网 /api/downloads（带 30s 缓存等待窗口）、/api/changelog、/api/status 在线检查；
 *   3. 写入 $GITHUB_STEP_SUMMARY（安装包大小汇总 + 校验状态）。
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { basename, join } from 'node:path';

const SITE_BASE = (process.env.SITE_BASE || 'https://jx.7fa4.cn:8888/7fa4-chat').replace(/\/+$/, '');
const TOOLS_CATALOG_URL = `${SITE_BASE}/api/tools/catalog`;
const GITLAB_API = (process.env.GITLAB_API || 'https://jx.7fa4.cn:9080/api/v4/projects/886').replace(/\/+$/, '');
const PKG_NAME = process.env.PACKAGE_NAME || '7FA4-Chat';
const VERSION = String(process.env.VERSION || '').replace(/^v/i, '');
const DIST_DIR = process.env.DIST_DIR || 'dist';
const SUMMARY_FILE = process.env.GITHUB_STEP_SUMMARY || '';
const LATEST_JSON = 'latest.json';
const TAR_GZ = '7fa4-chat-linux-x64.tar.gz';

const warn = (msg) => console.log(`::warning::[verify] ${String(msg).replace(/\r?\n/g, ' ')}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, timeoutMs = 20_000) {
  const res = await fetch(url, {
    headers: { 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { ok: res.ok, status: res.status, text, json };
}

async function checkToolsCatalog() {
  const local = {};
  if (existsSync('tools')) {
    for (const id of readdirSync('tools')) {
      const file = join('tools', id, 'tool.json');
      if (!existsSync(file)) continue;
      const meta = JSON.parse(readFileSync(file, 'utf8'));
      if (meta?.id) local[meta.id] = String(meta.version || '');
    }
  }
  const rows = [];
  try {
    const res = await fetchJson(TOOLS_CATALOG_URL);
    if (!res.ok || !res.json) {
      warn(`官网工具商店目录不可达（HTTP ${res.status}）`);
      return { status: `HTTP ${res.status}`, rows };
    }
    const remote = {};
    for (const item of Array.isArray(res.json?.items) ? res.json.items : []) {
      if (item?.id) remote[item.id] = String(item.version || '');
    }
    let mismatch = 0;
    for (const [id, ver] of Object.entries(local).sort((a, b) => a[0].localeCompare(b[0]))) {
      const ok = remote[id] === ver;
      if (!ok) {
        mismatch++;
        warn(`工具 ${id} 商店版本 ${remote[id] || '(缺失)'} != 本地 ${ver}（本地已构建但未提交/未审核？）`);
      }
      rows.push({ id, local: ver, remote: remote[id] || '(缺失)', ok });
    }
    return { status: mismatch ? `${mismatch} 项待提交/待审核` : '全部一致', rows };
  } catch (e) {
    warn(`检查官网工具商店目录异常：${e.message}`);
    return { status: `异常: ${e.message}`, rows };
  }
}

async function checkSiteDownloads() {
  if (!VERSION) return { downloads: '未指定 VERSION', changelog: '跳过', status: '跳过' };
  // 官网 /api/downloads 有 30s 内存缓存，若刚发完包最多等 36s 再复检一次
  let dlText = '不可达';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchJson(`${SITE_BASE}/api/downloads`);
      if (res.ok && res.json) {
        const remoteVer = String(res.json.version || '');
        const count = Array.isArray(res.json.items) ? res.json.items.length : 0;
        dlText = `version=${remoteVer || '?'}, items=${count}`;
        if (remoteVer === VERSION && count > 0) break;
        if (attempt === 1) {
          console.log(`[verify] 官网下载区缓存中（${dlText}），等待 35s 缓存过期后复检…`);
          await sleep(35_000);
          continue;
        }
        warn(`官网 /api/downloads 仍显示 ${dlText}（期望 ${VERSION}）`);
      } else {
        dlText = `HTTP ${res.status}`;
        warn(`官网 /api/downloads 返回 ${dlText}`);
        break;
      }
    } catch (e) {
      dlText = `异常: ${e.message}`;
      warn(`访问官网 /api/downloads 失败：${e.message}`);
      break;
    }
  }

  let clText = '不可达';
  try {
    const res = await fetchJson(`${SITE_BASE}/api/changelog`);
    if (res.ok) {
      const hasVer = res.text.includes(`## ${VERSION}`) || res.text.includes(`## v${VERSION}`);
      clText = hasVer ? `含 ## ${VERSION}` : `暂未包含 ## ${VERSION}（等待部署拉取）`;
      if (!hasVer) warn(`官网 /api/changelog ${clText}`);
    } else {
      clText = `HTTP ${res.status}`;
    }
  } catch (e) {
    clText = `异常: ${e.message}`;
  }

  let stText = '不可达';
  try {
    const res = await fetchJson(`${SITE_BASE}/api/status`);
    if (res.ok && res.json) {
      stText = `version=${res.json.version || '?'}, commit=${res.json.commit || '?'}, webReady=${res.json.webReady}`;
    } else {
      stText = `HTTP ${res.status}`;
    }
  } catch (e) {
    stText = `异常: ${e.message}`;
  }

  return { downloads: dlText, changelog: clText, status: stText };
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 读取 tar.gz 内的条目名（只解析 ustar 常规文件头，足够检查 launcher/webkit238）。 */
function readTarGzEntries(file) {
  const entries = [];
  let raw;
  try {
    raw = gunzipSync(readFileSync(file));
  } catch {
    return entries;
  }
  let offset = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    const sizeText = header.toString('utf8', 124, 136).replace(/\0.*$/s, '').trim();
    const typeflag = header.toString('utf8', 156, 157);
    if (!name) break;
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    entries.push({ name, typeflag, size });
    offset += 512 + Math.ceil((Number.isFinite(size) ? size : 0) / 512) * 512;
  }
  return entries;
}

/**
 * 校验 Linux 产物：AppImage 可执行位、Linux 更新包存在且 sha256/size 与 latest.json 一致、
 * tar.gz 内含 launcher 与 webkit238 运行库目录。
 */
function checkLinuxArtifacts() {
  const result = { latest: '跳过', archive: '跳过', webkit: '跳过', appimage: '跳过' };
  if (!existsSync(DIST_DIR)) return result;
  const files = readdirSync(DIST_DIR, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.startsWith('.'))
    .map((d) => d.name);

  const appImages = files.filter((name) => name.toLowerCase().endsWith('.appimage'));
  if (appImages.length === 0) {
    result.appimage = '未找到 .AppImage（若本次未构建 Linux 可忽略）';
  } else {
    const bad = appImages.filter((name) => {
      const mode = statSync(join(DIST_DIR, name)).mode;
      return (mode & 0o111) === 0;
    });
    result.appimage = bad.length ? `缺少可执行位: ${bad.join(', ')}` : `${appImages.length} 个可执行`;
    if (bad.length) warn(`Linux AppImage 缺少可执行位：${bad.join(', ')}`);
  }

  const archiveName = files.find((name) => name.toLowerCase().endsWith('.tar.gz')) || TAR_GZ;
  const archivePath = join(DIST_DIR, archiveName);
  const latestPath = join(DIST_DIR, LATEST_JSON);

  if (!existsSync(latestPath)) {
    result.latest = `缺少 ${LATEST_JSON}`;
    warn(`dist 缺少 ${LATEST_JSON}（自动更新 feed）`);
  } else {
    let latest = null;
    try {
      latest = JSON.parse(readFileSync(latestPath, 'utf8'));
    } catch {
      result.latest = `${LATEST_JSON} 不是合法 JSON`;
      warn(result.latest);
    }
    if (latest) {
      const problems = [];
      if (!VERSION || latest.version !== VERSION) problems.push(`version=${latest.version || '?'}（期望 ${VERSION || '?'}）`);
      if (!/^[0-9a-f]{64}$/.test(String(latest.sha256 || ''))) problems.push('sha256 非法');
      if (!Number.isInteger(latest.size) || latest.size <= 0) problems.push('size 非法');
      if (typeof latest.url !== 'string' || !latest.url) problems.push('url 缺失');
      if (basename(String(latest.url || '')) !== archiveName) problems.push(`url=${latest.url} 未指向 ${archiveName}`);
      if (existsSync(archivePath)) {
        const actualSize = statSync(archivePath).size;
        if (Number.isInteger(latest.size) && latest.size !== actualSize) problems.push(`size ${latest.size} != 磁盘 ${actualSize}`);
        const actualSha = sha256File(archivePath);
        if (latest.sha256 && latest.sha256 !== actualSha) problems.push('sha256 与磁盘不一致');
      }
      result.latest = problems.length ? problems.join('；') : 'sha256/size/url 一致';
      if (problems.length) warn(`${LATEST_JSON} 校验失败：${result.latest}`);
    }
  }

  if (!existsSync(archivePath)) {
    result.archive = `缺少 ${archiveName}`;
    if (files.some((name) => name.toLowerCase().endsWith('.appimage'))) warn(result.archive);
  } else {
    const entries = readTarGzEntries(archivePath);
    const names = entries.map((e) => e.name);
    const hasLauncher = names.some((name) => /(^|\/)(install-update\.sh|launcher\.sh|7FA4-Chat)$/.test(name));
    const hasWebkit = names.some((name) => /^webkit238\//.test(name) || /\/webkit238\//.test(name));
    result.archive = `tar.gz ${entries.length} 个条目，launcher ${hasLauncher ? '有' : '缺失'}`;
    result.webkit = hasWebkit ? '含 webkit238 运行库' : '缺少 webkit238 目录（需自带 WebKitGTK 2.38）';
    if (!hasLauncher) warn(`${archiveName} 缺少 launcher/install-update.sh`);
    if (!hasWebkit) warn(`${archiveName} 缺少 webkit238 运行库目录（学生机无系统 WebKit 2.38）`);
  }
  return result;
}

async function checkLatestJson() {
  if (!VERSION) return '未指定 VERSION';
  const url = `${GITLAB_API}/packages/generic/${PKG_NAME}/${VERSION}/${LATEST_JSON}`;
  try {
    const res = await fetchJson(url);
    if (!res.ok || !res.json) return `HTTP ${res.status}`;
    const remote = res.json;
    const problems = [];
    if (remote.version !== VERSION) problems.push(`version=${remote.version || '?'}`);
    if (!/^[0-9a-f]{64}$/.test(String(remote.sha256 || ''))) problems.push('sha256 非法');
    if (!Number.isInteger(remote.size) || remote.size <= 0) problems.push('size 非法');
    if (!remote.url) problems.push('url 缺失');
    if (problems.length) {
      warn(`线上 ${LATEST_JSON} 校验失败：${problems.join('；')}`);
      return problems.join('；');
    }
    return `version=${remote.version}, size=${remote.size}`;
  } catch (e) {
    warn(`线上 ${LATEST_JSON} 不可达：${e.message}`);
    return `异常: ${e.message}`;
  }
}
function collectDistList() {
  if (!existsSync(DIST_DIR)) return [];
  return readdirSync(DIST_DIR, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.startsWith('.'))
    .map((d) => ({
      name: d.name,
      sizeMb: (statSync(join(DIST_DIR, d.name)).size / 1024 / 1024).toFixed(2),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

async function main() {
  const [tools, site, latest] = await Promise.all([
    checkToolsCatalog(),
    checkSiteDownloads(),
    checkLatestJson(),
  ]);
  const linux = checkLinuxArtifacts();
  const files = collectDistList();

  console.log(`[verify] 官网工具商店：${tools.status}`);
  for (const r of tools.rows) {
    console.log(`[verify]   ${r.ok ? 'ok' : '!!'} ${r.id} local=${r.local} remote=${r.remote}`);
  }
  console.log(`[verify] 官网 /api/downloads: ${site.downloads}`);
  console.log(`[verify] 官网 /api/changelog: ${site.changelog}`);
  console.log(`[verify] 官网 /api/status: ${site.status}`);
  console.log(`[verify] 线上 latest.json: ${latest}`);
  console.log(`[verify] Linux 产物: appimage=${linux.appimage} | latest=${linux.latest} | ${linux.archive} | ${linux.webkit}`);

  if (SUMMARY_FILE) {
    const lines = [
      `## 7FA4 Chat ${VERSION ? `v${VERSION}` : ''} 发布摘要`,
      '',
      `- **GitHub Release**: 已创建（${files.length} 个构建文件）`,
      `- **GitLab Generic Package (latest)** & **GitLab Release**: 已发布并通过匿名下载抽检`,
      `- **官网工具商店（\`/api/tools/catalog\`，本地构建后手动提交）**: ${tools.status}`,
      `- **官网 \`/api/downloads\`**: ${site.downloads}`,
      `- **官网 \`/api/changelog\`**: ${site.changelog}`,
      `- **官网 \`/api/status\`**: ${site.status}`,
      `- **线上 \`latest.json\`**: ${latest}`,
      `- **Linux 产物**: AppImage ${linux.appimage}；latest.json ${linux.latest}；${linux.archive}；${linux.webkit}`,
      '',
      '<details><summary>构建产物列表</summary>',
      '',
      '| 文件名 | 大小 (MB) |',
      '|---|---:|',
      ...files.map((f) => `| \`${f.name}\` | ${f.sizeMb} |`),
      '',
      '</details>',
      '',
    ];
    appendFileSync(SUMMARY_FILE, `${lines.join('\n')}\n`, 'utf8');
  }
}

main().catch((e) => {
  warn(`收尾校验脚本异常：${e.message}`);
});
