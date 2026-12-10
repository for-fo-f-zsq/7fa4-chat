/**
 * scripts/release/collect-artifacts.mjs —— 汇集多 job 构建产物，并统一成发布命名。
 *
 * Tauri 各平台默认产物名与项目发版习惯不同，例如：
 *   Linux   : 7FA4 Chat_4.0.3_amd64.deb         -> 7FA4-Chat-4.0.3-amd64.deb
 *   Linux   : 7FA4 Chat_4.0.3_amd64.AppImage    -> 7FA4-Chat-4.0.3-x86_64.AppImage
 *   Windows : 7FA4 Chat_4.0.3_x64-setup.exe     -> 7FA4-Chat-4.0.3-x64.exe
 *   macOS   : 7FA4 Chat_4.0.3_x64.dmg           -> 7FA4-Chat-4.0.3-x64.dmg
 * 本脚本负责：递归收集 actions/download-artifact 的 dist-parts/* -> dist/，
 * 按目标名重命名（无法识别的文件原样保留），并在跨 job 同名冲突时直接失败，
 * 取代旧 Electron 时代的 merge-win-yml.mjs（electron-updater latest*.yml 已废弃）。
 *
 * 用法：
 *   node scripts/release/collect-artifacts.mjs --collect-from dist-parts --dir dist --version 4.0.3
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * Tauri 默认产物名 -> 项目发布命名。
 * 非 Tauri 风格（如 Android 已在 workflow 内重命名）原样返回。
 */
function normalizeArtifactName(name, version = '') {
  const base = basename(name);
  if (!version) return base;
  if (base.startsWith('7FA4-Chat-')) return base;
  if (base === 'latest.json' || base === 'CHANGELOG') return base;

  const lower = base.toLowerCase();
  const prefix = `7FA4-Chat-${version}`;

  // Android APK：app-release.apk（CI 侧通常会直接产出 7FA4-Chat-<v>-android.apk）
  if (lower.endsWith('.apk')) return `${prefix}-android.apk`;
  // Windows 便携版：7FA4 Chat_<v>_x64_portable.zip / _arm64_portable.zip
  if (lower.endsWith('.zip')) {
    if (lower.includes('_x64_portable.zip')) return `${prefix}-x64.zip`;
    if (lower.includes('_arm64_portable.zip')) return `${prefix}-arm64.zip`;
    return base;
  }
  // Linux .deb：_amd64.deb / _arm64.deb
  if (lower.endsWith('.deb')) {
    if (lower.includes('_amd64.deb')) return `${prefix}-amd64.deb`;
    if (lower.includes('_arm64.deb')) return `${prefix}-arm64.deb`;
    return base;
  }
  // Linux AppImage：_amd64.AppImage / _aarch64.AppImage / _arm64.AppImage
  if (lower.endsWith('.appimage')) {
    if (lower.includes('_amd64.appimage')) return `${prefix}-x86_64.AppImage`;
    if (lower.includes('_aarch64.appimage') || lower.includes('_arm64.appimage')) return `${prefix}-arm64.AppImage`;
    return base;
  }
  // Windows NSIS：_x64-setup.exe / _arm64-setup.exe
  if (lower.endsWith('.exe')) {
    if (lower.includes('_x64-setup.exe') || lower.includes('_x64_en-us.msi')) return `${prefix}-x64.exe`;
    if (lower.includes('_arm64-setup.exe') || lower.includes('_arm64_en-us.msi')) return `${prefix}-arm64.exe`;
    return base;
  }
  // macOS dmg：_x64.dmg / _aarch64.dmg / _universal.dmg
  if (lower.endsWith('.dmg')) {
    if (lower.includes('_x64.dmg')) return `${prefix}-x64.dmg`;
    if (lower.includes('_aarch64.dmg')) return `${prefix}-arm64.dmg`;
    if (lower.includes('_universal.dmg')) return `${prefix}-universal.dmg`;
    return base;
  }
  return base;
}

function listFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * 收集产物到 dir（先清空），返回 { collected, files }。
 * 同名目标来自不同源文件 -> 抛错（`发现跨构建作业产物文件名冲突: ...`）。
 */
function collectArtifacts({ collectFrom, dir = 'dist', version = '' } = {}) {
  if (!collectFrom) throw new Error('collectArtifacts 需要 collect-from 目录');
  const sourceRoot = resolve(collectFrom);
  if (!existsSync(sourceRoot)) throw new Error(`收集目录不存在：${sourceRoot}`);

  const targetDir = resolve(dir);
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  const sources = listFiles(sourceRoot);
  const byTarget = new Map();
  for (const source of sources) {
    const target = normalizeArtifactName(basename(source), version);
    const seen = byTarget.get(target);
    if (seen) {
      if (seen === source) continue;
      throw new Error(`发现跨构建作业产物文件名冲突: ${target}（${seen} 与 ${source}）`);
    }
    byTarget.set(target, source);
  }
  for (const [target, source] of byTarget) copyFileSync(source, join(targetDir, target));
  return { collected: byTarget.size, files: [...byTarget.keys()].sort() };
}

function parseArgs(argv) {
  const opts = { collectFrom: 'dist-parts', dir: 'dist', version: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--collect-from') { opts.collectFrom = value; i += 1; }
    else if (key === '--dir') { opts.dir = value; i += 1; }
    else if (key === '--version') { opts.version = value; i += 1; }
    else if (key === '--help' || key === '-h') {
      console.log('用法: node scripts/release/collect-artifacts.mjs --collect-from dist-parts --dir dist --version 4.0.3');
      process.exit(0);
    }
  }
  if (opts.version && !VERSION_RE.test(opts.version)) {
    throw new Error(`版本号非法：${opts.version}`);
  }
  return opts;
}

const isEntry = process.argv[1]
  && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();

if (isEntry) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = collectArtifacts(opts);
    console.log(`[collect-artifacts] 已收集 ${result.collected} 个产物至 ${opts.dir}（零文件名冲突）`);
    for (const name of result.files) console.log(`  - ${name}`);
  } catch (error) {
    console.error(`[collect-artifacts] ${error.message}`);
    process.exit(1);
  }
}

export { collectArtifacts, normalizeArtifactName };
