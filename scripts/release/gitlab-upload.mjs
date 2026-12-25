/**
 * scripts/release/gitlab-upload.mjs —— GitLab Generic Package 上传、SHA-512 校验与匿名下载抽检。
 *
 * 被 scripts/release/publish-gitlab.mjs 复用。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWinManifest } from './merge-win-yml.mjs';

const UPLOAD_MAX_TIME_SEC = 1800;
const UPLOAD_ATTEMPTS = 4;

const defaultLog = (msg) => console.log(`[gitlab] ${msg}`);
const defaultDie = (msg) => { throw new Error(msg); };
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha512FileSync(filePath) {
  const hash = createHash('sha512');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('base64');
}

function verifyManifestChecksums(distDir, metadata, installers, { die = defaultDie } = {}) {
  const installerByName = new Map(installers.map((it) => [it.name, it]));
  const hashCache = new Map();
  const getSha512 = (fileName, fullPath) => {
    if (!hashCache.has(fileName)) hashCache.set(fileName, sha512FileSync(fullPath));
    return hashCache.get(fileName);
  };

  for (const meta of metadata) {
    if (!meta.name.toLowerCase().endsWith('.yml')) continue;
    const raw = readFileSync(meta.path, 'utf8');
    let parsed;
    try {
      parsed = parseWinManifest(raw, meta.name);
    } catch {
      continue;
    }
    const targets = [...(parsed.files || [])];
    if (parsed.path && parsed.sha512) targets.push({ url: parsed.path, sha512: parsed.sha512 });

    for (const entry of targets) {
      const targetName = entry?.url;
      if (!targetName) continue;
      const diskItem = installerByName.get(targetName);
      const fullPath = diskItem ? diskItem.path : join(distDir, targetName);
      if (!existsSync(fullPath)) die(`${meta.name} 引用的安装包 ${targetName} 在 ${distDir} 中缺失`);
      const actualSize = statSync(fullPath).size;
      if (typeof entry.size === 'number' && entry.size !== actualSize) {
        die(`${meta.name} 记录的 ${targetName} 大小 (${entry.size}) 与磁盘文件 (${actualSize}) 不一致，拒绝发布`);
      }
      if (entry.sha512 && getSha512(targetName, fullPath) !== entry.sha512) {
        die(`${meta.name} 记录的 ${targetName} sha512 与磁盘文件不一致，拒绝发布`);
      }
    }
  }
}

function runCurlPut(args) {
  return new Promise((resolvePromise) => {
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk; });
    child.on('error', (error) => resolvePromise({ error, stdout, stderr }));
    child.on('close', (status) => resolvePromise({ error: null, status, stdout, stderr }));
  });
}

async function uploadWithCurl(targetUrl, token, item, { log = defaultLog, die = defaultDie, sleep = defaultSleep } = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gl-put-'));
  const respFile = join(tmpDir, 'resp.txt');
  const sizeMb = (item.size / 1024 / 1024).toFixed(1);
  try {
    let lastErr = '';
    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
      log(`  开始上传 ${item.name}（${sizeMb} MB，尝试 ${attempt}/${UPLOAD_ATTEMPTS}）…`);
      const startedAt = Date.now();
      const heartbeat = setInterval(() => {
        log(`  …仍在上传 ${item.name}（已耗时 ${Math.round((Date.now() - startedAt) / 1000)}s）`);
      }, 60_000);
      heartbeat.unref?.();

      let res;
      try {
        res = await runCurlPut([
          '-sS', '-L', '--http1.1', '-X', 'PUT', targetUrl,
          '-H', `PRIVATE-TOKEN: ${token}`,
          '-H', 'content-type: application/octet-stream',
          '-H', 'Expect:',
          '-T', item.path,
          '--connect-timeout', '30',
          '--speed-limit', '10240',
          '--speed-time', '120',
          '--max-time', String(UPLOAD_MAX_TIME_SEC),
          '-o', respFile,
          '-w', '%{http_code} %{speed_upload} %{time_total}',
        ]);
      } finally {
        clearInterval(heartbeat);
      }

      const [codeStr = '0', speedStr = '0', timeStr = '0'] = String(res.stdout || '').trim().split(/\s+/);
      const code = Number(codeStr || 0);
      if (!res.error && code >= 200 && code < 300) {
        const mbps = (Number(speedStr) / 1024 / 1024).toFixed(2);
        return { code, detail: `${mbps} MB/s, ${Number(timeStr).toFixed(1)}s` };
      }
      const bodySnippet = existsSync(respFile) ? readFileSync(respFile, 'utf8').trim().slice(0, 200) : '';
      lastErr = res.error
        ? res.error.message
        : `HTTP ${code || '?'} ${bodySnippet} ${String(res.stderr || '').trim().slice(0, 200)}`.trim();
      log(`  上传 ${item.name} 第 ${attempt}/${UPLOAD_ATTEMPTS} 次失败：${lastErr}`);
      if (attempt < UPLOAD_ATTEMPTS) await sleep(5 * (2 ** (attempt - 1)) * 1000);
    }
    die(`上传 ${item.name} 失败（${lastErr}）——线上旧包未被删除，仍可正常下载`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await fn(items[idx]);
      }
    }),
  );
}

async function verifyAnonymousDownloads(latestUrl, version, installers, metadata, {
  request,
  parseManifestVersion,
  log = defaultLog,
  die = defaultDie,
  sleep = defaultSleep,
}) {
  const check = async (name, headers, validate, { skipBody = false } = {}) => {
    const url = `${latestUrl}/${encodeURIComponent(name)}`;
    let lastErr = '';
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await request('', '', 'GET', url, { headers, auth: false, skipBody });
      if (res.status === 200 || res.status === 206) {
        const err = validate(res);
        if (!err) return;
        lastErr = err;
      } else {
        lastErr = `HTTP ${res.status}`;
      }
      if (attempt < 5) await sleep(1500);
    }
    die(`匿名校验 ${name} 失败：${lastErr}`);
  };

  if (metadata.some((m) => m.name === 'latest.yml')) {
    await check('latest.yml', { 'Cache-Control': 'no-cache' }, (res) => {
      const remoteVer = parseManifestVersion(res.text);
      return remoteVer === version ? '' : `版本不符（线上 ${remoteVer || '?'}，期望 ${version}）`;
    });
    log(`  匿名校验 latest.yml OK（version=${version}）`);
  }
  if (metadata.some((m) => m.name === 'CHANGELOG')) {
    await check('CHANGELOG', { 'Cache-Control': 'no-cache' }, (res) => (
      res.text.includes(`## ${version}`) || res.text.includes(`## v${version}`) ? '' : `未包含 ## ${version} 段落`
    ));
    log(`  匿名校验 CHANGELOG OK（含 ## ${version}）`);
  }
  const sample = installers[0];
  await check(sample.name, { Range: 'bytes=0-1023' }, () => '', { skipBody: true });
  log(`  匿名校验 Range GET ${sample.name} OK`);
}

export {
  UPLOAD_ATTEMPTS,
  UPLOAD_MAX_TIME_SEC,
  runCurlPut,
  runWithConcurrency,
  sha512FileSync,
  uploadWithCurl,
  verifyAnonymousDownloads,
  verifyManifestChecksums,
};
