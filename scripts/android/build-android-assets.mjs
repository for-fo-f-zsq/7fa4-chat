// ========== Android (Capacitor) 渲染层构建 ==========
// 流程：vite build --config config/vite.android.config.mjs（产物 → out/android）→ 裁剪非 woff2 字体
// 注意：纯浏览器网页端请走 npm run build:web（config/vite.web.config.mjs → out/web/）。
// 用法：node scripts/android/build-android-assets.mjs  （或 npm run build:android:assets）
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outAndroid = resolve(root, 'out/android');
const viteBin = resolve(root, 'node_modules/vite/bin/vite.js');

function runNode(args, label) {
  const res = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (res.error) {
    console.error(`[build-android-assets] ${label} 启动失败: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function pruneNonWoff2Fonts(assetsDir) {
  if (!existsSync(assetsDir)) return;
  const files = readdirSync(assetsDir);
  const HASHED = /^(?<base>.+)-[A-Za-z0-9_-]{8}\.(?<ext>[a-z0-9]+)$/;
  const byBase = new Map();
  for (const f of files) {
    const m = HASHED.exec(f);
    if (!m) continue;
    const { base, ext } = m.groups;
    if (!/^(KaTeX_|fa-)/.test(base)) continue;
    if (!byBase.has(base)) byBase.set(base, new Map());
    byBase.get(base).set(ext, f);
  }
  const DROP_EXTS = ['woff', 'ttf', 'eot', 'svg'];
  let removed = 0;
  let bytes = 0;
  for (const [, exts] of byBase) {
    if (!exts.has('woff2')) continue;
    for (const ext of DROP_EXTS) {
      const name = exts.get(ext);
      if (!name) continue;
      const p = join(assetsDir, name);
      bytes += statSync(p).size;
      rmSync(p, { force: true });
      removed++;
    }
  }
  console.log(
    `[build-android-assets] 删除 ${removed} 个非 woff2 字体文件，释放 ${(bytes / 1048576).toFixed(2)}MB`
  );
}

console.log('[build-android-assets] vite build (android) ...');
runNode([viteBin, 'build', '--config', 'config/vite.android.config.mjs'], 'vite-android');

if (!existsSync(outAndroid)) {
  console.error('[build-android-assets] 构建产物缺失: out/android');
  process.exit(1);
}

pruneNonWoff2Fonts(resolve(outAndroid, 'assets'));
console.log('[build-android-assets] 完成。下一步: npm run sync:android');
