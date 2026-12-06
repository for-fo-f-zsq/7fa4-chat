/**
 * scripts/release/make-latest-json.mjs —— 生成 Tauri 自动更新 feed（latest.json + Linux 更新包）。
 *
 * 客户端 `src-tauri/src/updater.rs` 的契约：
 *   GET  <gitlab-generic>/latest.json
 *        { "version": "4.0.3", "sha256": "<64hex>", "size": <bytes>, "url": "7fa4-chat-linux-x64.tar.gz", "notesUrl": "CHANGELOG" }
 *   GET  <gitlab-generic>/<url>                -> 更新包（Linux 目录包形态，交给随包 install-update.sh 解包）
 *   GET  <gitlab-generic>/CHANGELOG            -> 更新说明（notesUrl 也指向它）
 * 本脚本：
 *   1. 若 dist/ 中已有打包器产出的 `7fa4-chat-linux-x64.tar.gz`，直接使用；
 *   2. 否则用 dist/ 中的 Linux AppImage（以及 install-update.sh / webkit238 / 启动器，若存在）
 *      生成一个 tar.gz（纯 Node 实现，跨平台可跑，便于单测）；
 *   3. 计算 sha256/size，写出 latest.json。
 *
 * 用法：
 *   node scripts/release/make-latest-json.mjs --version 4.0.3 --dist dist
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ARCHIVE = '7fa4-chat-linux-x64.tar.gz';
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(readFileSync(file));
  return hash.digest('hex');
}

function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

// ---------------------------------------------------------------- tar.gz 写入

function octal(value, width) {
  // tar 数字字段：width-1 位八进制 + NUL
  const text = value.toString(8);
  if (text.length > width - 1) throw new Error(`tar 字段溢出：${value}`);
  return `${'0'.repeat(width - 1 - text.length)}${text}\0`;
}

function writeString(buf, offset, width, text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > width) throw new Error(`tar 字段过长：${text}`);
  bytes.copy(buf, offset, 0, bytes.length);
}

function tarHeader({ name, size, mode = 0o644, mtime = 0 }) {
  const header = Buffer.alloc(512, 0);
  writeString(header, 0, 100, name);
  writeString(header, 100, 8, octal(mode, 8));
  writeString(header, 108, 8, octal(0, 8)); // uid
  writeString(header, 116, 8, octal(0, 8)); // gid
  writeString(header, 124, 12, octal(size, 12));
  writeString(header, 136, 12, octal(mtime, 12));
  writeString(header, 148, 8, '        '); // checksum 占位（8 空格）
  writeString(header, 156, 1, '0'); // typeflag: regular file
  writeString(header, 257, 6, 'ustar\0');
  writeString(header, 263, 2, '00');
  writeString(header, 265, 32, 'root');
  writeString(header, 297, 32, 'root');
  let sum = 0;
  for (const byte of header) sum += byte;
  writeString(header, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

/** 把 files: [{ path, name }] 打成 tar.gz Buffer（不依赖系统 tar，Windows 单测可跑）。 */
function createTarGzBuffer(files, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const chunks = [];
  for (const file of files) {
    const stat = statSync(file.path);
    if (!stat.isFile()) continue;
    const data = readFileSync(file.path);
    const name = file.name || basename(file.path);
    chunks.push(tarHeader({ name, size: data.length, mode: 0o644, mtime }));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // 两个全零块表示归档结束
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

// ---------------------------------------------------------------- 更新包与 latest.json

function listFilesRecursive(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, name));
    else if (entry.isFile()) out.push({ path: full, name });
  }
  return out;
}

function findLinuxAppImage(distDir) {
  const files = readdirSync(distDir).filter((name) => name.toLowerCase().endsWith('.appimage'));
  if (files.length === 0) return null;
  return files.find((name) => /x86_64|amd64/i.test(name)) || files[0];
}

/**
 * 确保 Linux 更新包存在并返回路径。
 * 优先复用打包器产出的 tar.gz；否则把 AppImage + install-update.sh + webkit238 打进去。
 */
function ensureLinuxArchive({ distDir, archiveName = DEFAULT_ARCHIVE } = {}) {
  const archivePath = join(distDir, archiveName);
  if (existsSync(archivePath)) return { archivePath, created: false };

  const appImage = findLinuxAppImage(distDir);
  if (!appImage) {
    throw new Error(`dist 中缺少 Linux AppImage，无法生成 ${archiveName}`);
  }
  const files = [{ path: join(distDir, appImage), name: appImage }];
  // 目录包形态的安装脚本与自带 WebKit 运行库（若打包器已放进 dist）
  for (const name of ['install-update.sh', '7FA4-Chat', 'launcher.sh']) {
    const full = join(distDir, name);
    if (existsSync(full)) files.push({ path: full, name });
  }
  const webkitDir = join(distDir, 'webkit238');
  if (existsSync(webkitDir)) files.push(...listFilesRecursive(webkitDir, 'webkit238'));

  const buffer = createTarGzBuffer(files);
  writeFileSync(archivePath, buffer);
  return { archivePath, created: true };
}

/**
 * 生成 latest.json，返回清单对象（并写入 dist/latest.json）。
 */
function buildLatestJson({ version, distDir = 'dist', archiveName = DEFAULT_ARCHIVE, notesUrl = 'CHANGELOG' } = {}) {
  if (!VERSION_RE.test(String(version || ''))) throw new Error(`版本号非法：${version}`);
  const dir = resolve(distDir);
  if (!existsSync(dir)) throw new Error(`dist 目录不存在：${dir}`);

  const { archivePath, created } = ensureLinuxArchive({ distDir: dir, archiveName });
  const sha256 = sha256File(archivePath);
  const size = statSync(archivePath).size;
  const manifest = { version, sha256, size, url: archiveName, notesUrl };
  writeFileSync(join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...manifest, archivePath, created };
}

function parseArgs(argv) {
  const opts = { version: '', dist: 'dist', archive: DEFAULT_ARCHIVE, notesUrl: 'CHANGELOG' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--version') { opts.version = value; i += 1; }
    else if (key === '--dist') { opts.dist = value; i += 1; }
    else if (key === '--archive') { opts.archive = value; i += 1; }
    else if (key === '--notes-url') { opts.notesUrl = value; i += 1; }
    else if (key === '--help' || key === '-h') {
      console.log('用法: node scripts/release/make-latest-json.mjs --version 4.0.3 --dist dist');
      process.exit(0);
    }
  }
  if (!opts.version) throw new Error('缺少 --version');
  return opts;
}

const isEntry = process.argv[1]
  && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();

if (isEntry) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = buildLatestJson(opts);
    console.log(
      `[make-latest-json] latest.json -> version=${result.version} sha256=${result.sha256} size=${result.size} url=${result.url}`
      + `${result.created ? '（已生成 Linux 更新包）' : '（复用已有 Linux 更新包）'}`,
    );
  } catch (error) {
    console.error(`[make-latest-json] ${error.message}`);
    process.exit(1);
  }
}

export { DEFAULT_ARCHIVE, buildLatestJson, createTarGzBuffer, isSha256, sha256File };
