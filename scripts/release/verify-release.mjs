#!/usr/bin/env node
/**
 * scripts/release/verify-release.mjs —— 发布后只读收尾校验与 GitHub Actions Step Summary 输出。
 *
 * 校验项（只读告警，不破坏已完成发布）：
 *   1. 站点工具商店目录 /api/tools/catalog 与本地 tools/*\/manifest.json 版本核对；
 *   2. 官网 /api/downloads（带 30s 缓存等待窗口，并断言 windows/macos/linux/android
 *      各平台至少一条下载项）、/api/changelog、/api/status 在线检查；
 *   3. 写入 $GITHUB_STEP_SUMMARY（安装包大小汇总 + 校验状态）。
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SITE_BASE = (process.env.SITE_BASE || 'https://jx.7fa4.cn:8888/7fa4-chat').replace(/\/+$/, '');
const TOOLS_CATALOG_URL = process.env.SITE_TOOLS_CATALOG || `${SITE_BASE}/api/tools/catalog`;
// 下载区必须覆盖的平台：任一平台缺失都说明站点映射或发布产物有问题
const REQUIRED_PLATFORMS = ['windows', 'macos', 'linux', 'android'];
const VERSION = String(process.env.VERSION || '').replace(/^v/i, '');
const DIST_DIR = process.env.DIST_DIR || 'dist';
const SUMMARY_FILE = process.env.GITHUB_STEP_SUMMARY || '';
const CACHE_WAIT_MS = (() => {
  const raw = process.env.VERIFY_CACHE_WAIT_SEC;
  if (raw === undefined || raw === '') return 35_000;
  const sec = Number(raw);
  return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : 35_000;
})();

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
      const file = join('tools', id, 'manifest.json');
      if (!existsSync(file)) continue;
      const meta = JSON.parse(readFileSync(file, 'utf8'));
      if (meta?.id) local[meta.id] = String(meta.version || '');
    }
  }
  const rows = [];
  try {
    const res = await fetchJson(TOOLS_CATALOG_URL);
    if (!res.ok || !res.json) {
      warn(`线上工具目录（/api/tools/catalog）不可达（HTTP ${res.status}）`);
      return { status: `HTTP ${res.status}`, rows };
    }
    const remote = {};
    for (const item of Array.isArray(res.json) ? res.json : res.json.items || []) {
      if (item?.id) remote[item.id] = String(item.version || '');
    }
    let mismatch = 0;
    for (const [id, ver] of Object.entries(local).sort((a, b) => a[0].localeCompare(b[0]))) {
      const ok = remote[id] === ver;
      if (!ok) {
        mismatch++;
        warn(`工具 ${id} 线上版本 ${remote[id] || '(缺失)'} != 本地 ${ver}`);
      }
      rows.push({ id, local: ver, remote: remote[id] || '(缺失)', ok });
    }
    return { status: mismatch ? `${mismatch} 项待同步` : '全部一致', rows };
  } catch (e) {
    warn(`检查线上工具目录异常：${e.message}`);
    return { status: `异常: ${e.message}`, rows };
  }
}

async function checkSiteDownloads() {
  if (!VERSION) return { downloads: '未指定 VERSION', changelog: '跳过', status: '跳过' };
  // 官网 /api/downloads 有 30s 内存缓存，若刚发完包最多等 36s 再复检一次
  let dlText = '不可达';
  let missingPlatforms = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetchJson(`${SITE_BASE}/api/downloads`);
      if (res.ok && res.json) {
        const remoteVer = String(res.json.version || '');
        const items = Array.isArray(res.json.items) ? res.json.items : [];
        const covered = new Set(items.map((item) => (item && item.platform) || '').filter(Boolean));
        missingPlatforms = REQUIRED_PLATFORMS.filter((platform) => !covered.has(platform));
        const coverage = missingPlatforms.length
          ? `缺平台 ${missingPlatforms.join('/')}`
          : '平台覆盖完整';
        dlText = `version=${remoteVer || '?'}, items=${items.length}, ${coverage}`;
        if (remoteVer === VERSION && items.length > 0) break;
        if (attempt === 1) {
          if (CACHE_WAIT_MS <= 0) {
            warn(`官网 /api/downloads 暂显示 ${dlText}（期望 ${VERSION}，已跳过缓存等待）`);
            break;
          }
          console.log(`[verify] 官网下载区缓存中（${dlText}），等待 ${Math.round(CACHE_WAIT_MS / 1000)}s 缓存过期后复检…`);
          await sleep(CACHE_WAIT_MS);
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
  // 平台覆盖断言：任一平台缺失即明确告警，避免 P1-12 这类产物名映射不一致被静默漏掉
  if (missingPlatforms.length > 0) {
    warn(`官网 /api/downloads 缺少平台条目：${missingPlatforms.join(', ')}（期望 ${REQUIRED_PLATFORMS.join('/')} 各至少一条）`);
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
  const [tools, site] = await Promise.all([checkToolsCatalog(), checkSiteDownloads()]);
  const files = collectDistList();

  console.log(`[verify] 工具目录（/api/tools/catalog）：${tools.status}`);
  for (const r of tools.rows) {
    console.log(`[verify]   ${r.ok ? 'ok' : '!!'} ${r.id} local=${r.local} remote=${r.remote}`);
  }
  console.log(`[verify] 官网 /api/downloads: ${site.downloads}`);
  console.log(`[verify] 官网 /api/changelog: ${site.changelog}`);
  console.log(`[verify] 官网 /api/status: ${site.status}`);

  if (SUMMARY_FILE) {
    const lines = [
      `## 7FA4 Chat ${VERSION ? `v${VERSION}` : ''} 发布摘要`,
      '',
      `- **GitHub Release**: 已创建（${files.length} 个构建文件）`,
      `- **GitLab Generic Package (latest)** & **GitLab Release**: 已发布并通过匿名下载抽检`,
      `- **工具商店目录 (\`/api/tools/catalog\`)**: ${tools.status}`,
      `- **官网 \`/api/downloads\`**: ${site.downloads}`,
      `- **官网 \`/api/changelog\`**: ${site.changelog}`,
      `- **官网 \`/api/status\`**: ${site.status}`,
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
