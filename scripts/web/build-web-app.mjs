// 构建网页版（out/web），可选 --copy-to-site 原子同步到站点的 site/public/web。
//
// 为什么要单独一个脚本而不是直接 `vite build --config`：
// - 构建前校验产物（缺 index.html 直接失败，避免把空目录同步上线）；
// - --copy-to-site 用 staging + rename，保证站点运行中不会读到写了一半的资源
//   （旧网页版站点曾因覆盖到一半产生白屏，沿用旧仓已验证的做法）。
//
// 用法：
//   node scripts/web/build-web-app.mjs                # 只构建到 out/web
//   node scripts/web/build-web-app.mjs --copy-to-site # 构建并同步到 site/public/web
//   SITE_PUBLIC_WEB=/some/path node ... --copy-to-site # 自定义同步目标
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = resolve(ROOT, 'out/web');
const SITE_WEB = process.env.SITE_PUBLIC_WEB ? resolve(process.env.SITE_PUBLIC_WEB) : resolve(ROOT, 'site/public/web');
const COPY_TO_SITE = process.argv.includes('--copy-to-site');
const VITE_BIN = resolve(ROOT, 'node_modules/vite/bin/vite.js');

/** 递归统计文件数与总字节数（用于日志和同步校验）。 */
function statTree(dir) {
  let files = 0;
  let bytes = 0;
  if (!existsSync(dir)) return { files, bytes };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = statTree(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(full).size;
    }
  }
  return { files, bytes };
}

function fail(message) {
  console.error(`[build:web] ${message}`);
  process.exit(1);
}

// Windows 上刚复制出来的大量文件常被 Defender/索引器短暂持有句柄，目录 rename 会偶发 EPERM；
// 用同步小睡重试几次比直接失败更稳（脚本是同步流程，不能用 await）。
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from, to, attempts = 20, waitMs = 250) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      lastError = e;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e && e.code)) throw e;
      sleepSync(waitMs);
    }
  }
  throw lastError;
}

// 极端情况下目录 rename 始终被占用：退化为「先建目录再复制」——写文件不需要目录句柄，
// 只是丢了原子性，但旧目录已先备份，失败仍可回滚。
function copyIntoPlace(from, to) {
  rmSync(to, { recursive: true, force: true });
  for (let i = 0; i < 10; i += 1) {
    try {
      cpSync(from, to, { recursive: true });
      return;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e && e.code) || i === 9) throw e;
      sleepSync(250);
    }
  }
}

if (!existsSync(VITE_BIN)) {
  fail(`找不到 Vite：${VITE_BIN}（不要在网页版里新增依赖，先确认仓库已安装 devDependencies）`);
}

console.log('[build:web] vite build --config config/vite.web.config.mjs');
const result = spawnSync(process.execPath, [VITE_BIN, 'build', '--config', 'config/vite.web.config.mjs'], {
  cwd: ROOT,
  stdio: 'inherit'
});
if (result.status !== 0) {
  fail(`vite build 失败（exit ${result.status == null ? 'unknown' : result.status}）`);
}

const indexFile = resolve(OUT_DIR, 'index.html');
if (!existsSync(indexFile)) fail(`构建结束但没有找到 ${indexFile}`);

const built = statTree(OUT_DIR);
console.log(`[build:web] 产物目录：${OUT_DIR}（${built.files} 个文件，${(built.bytes / 1024 / 1024).toFixed(2)} MiB）`);

if (!COPY_TO_SITE) process.exit(0);

// ===== 原子同步到站点静态目录 =====
mkdirSync(dirname(SITE_WEB), { recursive: true });
const stamp = `${process.pid}-${Date.now()}`;
const staging = `${SITE_WEB}.staging-${stamp}`;
const backup = `${SITE_WEB}.bak-${stamp}`;
let backedUp = false;

try {
  rmSync(staging, { recursive: true, force: true });
  // 复制到同目录的 staging：同一文件系统，后续 rename 才是原子的。
  cpSync(OUT_DIR, staging, { recursive: true });
  if (!existsSync(join(staging, 'index.html'))) fail('staging 目录缺少 index.html，放弃同步');

  if (existsSync(SITE_WEB)) {
    try {
      renameWithRetry(SITE_WEB, backup);
      backedUp = true;
    } catch (e) {
      // Windows 上若有进程（本地站点服务、文件监听器）占着目录句柄，对目录 rename 会 EPERM；
      // 此时退化为「复制备份 → 删除旧目录 → 换入 staging」，仍然先备份保证可回滚。
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e && e.code)) throw e;
      console.warn(`[build:web] 目录被占用（${e.code}），退化为复制备份后替换：${SITE_WEB}`);
      cpSync(SITE_WEB, backup, { recursive: true });
      backedUp = true;
      rmSync(SITE_WEB, { recursive: true, force: true });
    }
  }
  try {
    renameWithRetry(staging, SITE_WEB);
  } catch (e) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(e && e.code)) throw e;
    // 目录句柄始终被占用时退化为复制（非原子，但 staging 内容已完整，站点短暂读到旧目录而已）。
    console.warn(`[build:web] 换入目录失败（${e.code}），退化为复制：${SITE_WEB}`);
    copyIntoPlace(staging, SITE_WEB);
    rmSync(staging, { recursive: true, force: true });
  }
  console.log(`[build:web] 已同步到 ${SITE_WEB}`);
} catch (e) {
  // 失败时把旧目录换回去，站点保持可用。
  try {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
    if (backedUp && existsSync(backup)) {
      if (existsSync(SITE_WEB)) rmSync(SITE_WEB, { recursive: true, force: true });
      renameWithRetry(backup, SITE_WEB);
      backedUp = false;
    }
  } catch (rollbackError) {
    console.error('[build:web] 回滚失败，请手动检查：', rollbackError);
  }
  fail(`同步到站点失败：${(e && e.message) || e}`);
} finally {
  if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
}

const synced = statTree(SITE_WEB);
console.log(`[build:web] 站点目录：${SITE_WEB}（${synced.files} 个文件）`);
