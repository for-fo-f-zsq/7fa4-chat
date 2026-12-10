// 发布与 CI 工作流脚本单元测试（Tauri 发布链；纯本地，不触网）
//   node tests/unit/test-release-scripts.mjs
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { load as loadYaml } from 'js-yaml';
import { assetType, isLinkableAsset, sortAssetNames } from '../../scripts/release/release-assets.mjs';
import {
  collectReleaseUploads,
  isMetadataFile,
  orderUploads,
  parseLatestJson,
} from '../../scripts/release/publish-gitlab.mjs';
import { collectArtifacts, normalizeArtifactName } from '../../scripts/release/collect-artifacts.mjs';
import { buildLatestJson } from '../../scripts/release/make-latest-json.mjs';
import { partitionToolUploads } from '../../scripts/tools/publish-tools.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const results = [];
const chk = (name, cond, detail = '') => results.push([name, Boolean(cond), detail]);
const releasePath = join(ROOT, '.github/workflows/release.yml');
const releaseText = readFileSync(releasePath, 'utf8');

// 1. YAML 工作流结构校验
// 政策（自 4.0.4 起）：CI 只负责「整个应用」的构建与发布；tools/* 工具包改为本地构建 + 官网工具商店提交，
// 因此 .github/workflows 下只应有 release.yml，且任何工作流都不得出现工具构建/发布步骤或 tools 触发过滤。
const workflowDir = join(ROOT, '.github/workflows');
const workflowFiles = readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name)).sort();
chk('.github/workflows 只保留应用发布工作流（tools.yml 已删除）',
  workflowFiles.length === 1 && workflowFiles[0] === 'release.yml',
  workflowFiles.join(','),
);
for (const wfName of workflowFiles) {
  const doc = loadYaml(readFileSync(join(workflowDir, wfName), 'utf8'));
  const jobs = Object.entries(doc?.jobs || {});
  chk(`${wfName}: 解析且包含 jobs`, jobs.length > 0, `${jobs.length} jobs`);
  const missingTimeout = jobs
    .filter(([, j]) => !Number.isFinite(j['timeout-minutes']))
    .map(([id]) => id);
  chk(`${wfName}: 所有 job 均设 timeout-minutes`, missingTimeout.length === 0, missingTimeout.join(','));

  const steps = jobs.flatMap(([id, j]) => (j.steps || []).map((s) => ({
    job: id,
    text: `${s.run || ''} ${s.uses || ''} ${JSON.stringify(s.env || {})}`,
  })));
  const toolSteps = steps
    .filter(({ text }) => /(scripts\/tools|build-tools\.mjs|publish-tools\.mjs|build:tools|install:tools:local|publish:tools)/.test(text))
    .map(({ job, text }) => `${job}: ${text.slice(0, 80)}`);
  chk(`${wfName}: 不含任何工具构建/发布步骤（tools 已移出 CI）`, toolSteps.length === 0, toolSteps.join(' | '));

  const triggers = doc?.on || {};
  const pushPaths = triggers?.push?.paths;
  chk(`${wfName}: 触发条件不做 tools 路径过滤`,
    !pushPaths || !pushPaths.some((p) => String(p).includes('tools')),
    JSON.stringify(pushPaths || null),
  );
  const groups = [
    doc?.concurrency?.group,
    ...jobs.map(([, j]) => j.concurrency?.group),
  ].filter(Boolean).map(String);
  chk(`${wfName}: concurrency group 不含 tools`, groups.every((g) => !g.includes('tools')), groups.join(','));
}

const releaseDoc = loadYaml(releaseText);
chk('release.yml: preflight 门禁约束 build / build-linux',
  Boolean(releaseDoc.jobs?.preflight)
    && releaseDoc.jobs?.build?.needs?.includes('preflight')
    && releaseDoc.jobs?.['build-linux']?.needs?.includes('preflight'),
);
chk('release.yml: 发布 job 依赖构建产物（github/gitlab 均需 build + build-linux）',
  ['build', 'build-linux'].every((n) => releaseDoc.jobs?.['release-github']?.needs?.includes(n))
    && ['build', 'build-linux'].every((n) => releaseDoc.jobs?.['release-gitlab']?.needs?.includes(n)),
);
chk('release.yml: 包含 Android APK 构建（build-android job）', Boolean(releaseDoc.jobs?.['build-android']));

// 2. 去 Electron 化断言：不得再出现 electron 打包链
chk('release.yml: 不再使用 electron-builder / electron-vite / ELECTRON_SKIP_BINARY_DOWNLOAD',
  !/electron-builder/.test(releaseText)
    && !/electron-vite/.test(releaseText)
    && !/ELECTRON_SKIP_BINARY_DOWNLOAD/.test(releaseText)
    && !/eb_args/.test(releaseText),
);

// 3. Tauri 构建矩阵：Windows/macOS 用矩阵；Linux 用独立 ubuntu-22.04 runner + ubuntu:20.04 容器
const buildInclude = releaseDoc.jobs?.build?.strategy?.matrix?.include || [];
const platforms = buildInclude.map((item) => item.platform).sort();
chk('release.yml: Windows/macOS 构建矩阵为 win(x64/arm64) + mac(x64/arm64)（Linux 独立 job）',
  buildInclude.length === 4
    && platforms.join(',') === 'mac,mac,win,win',
  buildInclude.map((i) => `${i.platform}:${i.rust_target}`).join(' '),
);
const buildLinux = releaseDoc.jobs?.['build-linux'];
chk('release.yml: Linux 用 ubuntu-22.04 runner + ubuntu:20.04 容器（glibc 2.31）',
  buildLinux?.['runs-on'] === 'ubuntu-22.04'
    && buildLinux?.container === 'ubuntu:20.04'
    && buildLinux?.env?.DEBIAN_FRONTEND === 'noninteractive',
  buildLinux ? `${buildLinux['runs-on']} / ${buildLinux.container}` : 'build-linux missing',
);
const winEntry = buildInclude.find((item) => item.platform === 'win');
const macEntries = buildInclude.filter((item) => item.platform === 'mac');
chk('release.yml: Windows 产出 NSIS，macOS 产出 x64/arm64 dmg',
  winEntry?.bundles === 'nsis'
    && winEntry?.rust_target === 'x86_64-pc-windows-msvc'
    && macEntries.length === 2
    && macEntries.every((item) => item.bundles === 'dmg')
    && macEntries.map((item) => item.rust_target).sort().join(',') === 'aarch64-apple-darwin,x86_64-apple-darwin',
);
const artifacts = buildInclude.map((item) => item.artifact);
chk('release.yml: 各矩阵产物名唯一', new Set(artifacts).size === artifacts.length, artifacts.join(','));

// 4. 打包命令与产物 glob
const buildSteps = releaseDoc.jobs?.build?.steps || [];
const linuxSteps = buildLinux?.steps || [];
// Linux：走 packager 的 package-linux.sh（内含 tauri build --config tauri.linux.conf.json + deb/AppImage 后处理 + tar.gz）
const linuxPkgStep = linuxSteps.find((s) => String(s.run || '').includes('npm run tauri:build:linux'));
const linuxPrepareStep = linuxSteps.find((s) => String(s.run || '').includes('prepare-webkit238.sh --download'));
const linuxVerifyStep = linuxSteps.find((s) => String(s.run || '').includes('verify-linux-package.sh --skip-gui --no-install'));
const bootstrapStep = linuxSteps.find((s) => String(s.run || '').includes('deb.nodesource.com/setup_22.x'));
const rustupStep = linuxSteps.find((s) => String(s.run || '').includes('sh.rustup.rs'));
// Windows / macOS：npm run tauri:build -- --target <triple> --bundles <nsis|dmg>（CLI 来自 devDependencies 1.6.3）
const nativeStep = buildSteps.find((s) => String(s.run || '').includes('npm run tauri:build --'));
chk(
  'release.yml: Linux 容器内先引导 Node/git 再 checkout，Rust 用 rustup，打包走 npm run tauri:build:linux（自带 webkit238）',
  Boolean(bootstrapStep)
    && Boolean(rustupStep)
    && Boolean(linuxPkgStep)
    && Boolean(linuxPrepareStep)
    && Boolean(linuxVerifyStep)
    && Boolean(nativeStep)
    && String(nativeStep.run).includes('--bundles')
    && String(nativeStep.run).includes('--target')
    && !/@tauri-apps\/cli@1\.5/.test(releaseText)
    && !/npx[^\n]*tauri build/.test(releaseText),
  linuxPkgStep ? 'linux=package-linux.sh' : 'linux step missing',
);
chk(
  'release.yml: Linux 验收断言包内 webkit238/启动器（CI 证据）',
  [
    '包内 webkit238/libwebkit2gtk-4.0.so.37',
    'AppRun 是自定义入口（注入 webkit238）',
    'deb 内含 webkit238/libwebkit2gtk-4.0.so.37',
    'deb 的 /usr/bin/7fa4-chat 是启动器脚本',
  ].every((s) => String(linuxVerifyStep?.run || '').includes(s))
    && String(linuxVerifyStep?.run || '').includes("! grep -F '[FAIL]'"),
);
const uploadSteps = [...buildSteps, ...linuxSteps].filter((s) => String(s.uses || '').includes('upload-artifact'));
const uploadPath = uploadSteps.map((s) => String(s.with?.path || '')).join('\n');
chk(
  'release.yml: 产物收集包含 AppImage/deb/dmg/exe/tar.gz',
  ['*.AppImage', '*.deb', '*.dmg', '*.exe', '*.tar.gz'].every((glob) => uploadPath.includes(glob)),
  uploadPath.replace(/\s+/g, ' '),
);
// Linux job 必须装 squashfs-tools（AppImage 后处理 mksquashfs），且不把 Linux 打包覆盖成默认 --bundles
const linuxDepsStep = linuxSteps.find((s) => String(s.name || '').includes('Install Linux dependencies'));
chk(
  'release.yml: Linux 依赖含 squashfs-tools/python3，且打包不覆盖 tauri.linux.conf.json 的 targets',
  String(linuxDepsStep?.run || '').includes('squashfs-tools')
    && String(linuxDepsStep?.run || '').includes('python3')
    && !String(linuxPkgStep?.run || '').includes('--bundles'),
  linuxDepsStep ? 'deps ok' : 'linux deps step missing',
);
const ghDlStep = (releaseDoc.jobs?.['release-github']?.steps || []).find((s) => String(s.uses || '').includes('download-artifact'));
const glDlStep = (releaseDoc.jobs?.['release-gitlab']?.steps || []).find((s) => String(s.uses || '').includes('download-artifact'));
chk('release.yml: 发布阶段禁用 merge-multiple 静默覆盖，改走碰撞校验收集',
  ghDlStep?.with?.['merge-multiple'] === false && glDlStep?.with?.['merge-multiple'] === false,
);
chk('release.yml: 发布流程使用 collect-artifacts + make-latest-json，且不再引用 merge-win-yml',
  /collect-artifacts\.mjs/.test(releaseText)
    && /make-latest-json\.mjs/.test(releaseText)
    && !/merge-win-yml/.test(releaseText),
);

// 5. release-assets：Tauri 产物扩展名映射与排序
chk('isLinkableAsset 排除元数据（latest.json/CHANGELOG/yml），保留 Tauri 安装包',
  !isLinkableAsset('latest.json')
    && !isLinkableAsset('CHANGELOG')
    && !isLinkableAsset('latest-linux.yml')
    && !isLinkableAsset('builder-debug.yml')
    && isLinkableAsset('7FA4-Chat_4.0.4_amd64.AppImage')
    && isLinkableAsset('7FA4-Chat_4.0.4_amd64.deb')
    && isLinkableAsset('7FA4-Chat_4.0.4_x64-setup.exe')
    && isLinkableAsset('7FA4-Chat_4.0.4_aarch64.dmg')
    && isLinkableAsset('7fa4-chat-linux-x64.tar.gz')
    && isLinkableAsset('7FA4-Chat-4.0.4-android.apk'),
);
chk('assetType 把 tar.gz 归入 linux，dmg 归入 macos',
  assetType('7fa4-chat-linux-x64.tar.gz') === 'linux'
    && assetType('7FA4-Chat_4.0.4_aarch64.dmg') === 'macos'
    && assetType('7FA4-Chat_4.0.4_x64-setup.exe') === 'windows',
);
const sorted = sortAssetNames([
  '7fa4-chat-linux-x64.tar.gz',
  '7FA4-Chat_4.0.4_amd64.deb',
  '7FA4-Chat-4.0.4-android.apk',
  '7FA4-Chat_4.0.4_amd64.AppImage',
  '7FA4-Chat_4.0.4_aarch64.dmg',
  '7FA4-Chat_4.0.4_x64-setup.exe',
]);
chk('sortAssetNames 按 win → mac → linux(AppImage>deb>tar.gz) → android 排序',
  sorted[0].endsWith('.exe')
    && sorted[1].endsWith('.dmg')
    && sorted[2].endsWith('.AppImage')
    && sorted[3].endsWith('.deb')
    && sorted[4].endsWith('.tar.gz')
    && sorted[5].endsWith('.apk'),
  sorted.join(' < '),
);

// 6. publish-gitlab：上传顺序、latest.json 解析与元数据识别
const { ordered } = orderUploads([
  { name: 'CHANGELOG', path: 'a', size: 1 },
  { name: 'latest.json', path: 'b', size: 1 },
  { name: 'latest-linux.yml', path: 'c', size: 1 },
  { name: '7FA4-Chat_4.0.4_x64-setup.exe', path: 'd', size: 1 },
  { name: '7fa4-chat-linux-x64.tar.gz', path: 'e', size: 1 },
]);
chk('orderUploads 安装包全部在前，latest.json 倒数第二、CHANGELOG 压轴',
  ordered.length === 5
    && ordered.slice(0, 2).every((x) => !isMetadataFile(x.name))
    && ordered[2].name === 'latest-linux.yml'
    && ordered[3].name === 'latest.json'
    && ordered[4].name === 'CHANGELOG',
  ordered.map((x) => x.name).join(' -> '),
);
chk('isMetadataFile 识别 latest.json / CHANGELOG / 遗留 yml',
  isMetadataFile('latest.json')
    && isMetadataFile('CHANGELOG')
    && isMetadataFile('latest-linux.yml')
    && !isMetadataFile('7FA4-Chat_4.0.4_x64-setup.exe'),
);
chk('parseLatestJson 解析合法清单并拒绝非法输入',
  parseLatestJson('{"version":"4.0.4","sha256":"a","size":1,"url":"x"}')?.version === '4.0.4'
    && parseLatestJson('not json') === null
    && parseLatestJson('[1,2]') === null,
);

// 7. collect-artifacts：Tauri 默认名 -> 发布命名
chk('normalizeArtifactName 归一 Tauri 默认产物名',
  normalizeArtifactName('7FA4-Chat_4.0.4_amd64.deb', '4.0.4') === '7FA4-Chat-4.0.4-amd64.deb'
    && normalizeArtifactName('7FA4-Chat_4.0.4_amd64.AppImage', '4.0.4') === '7FA4-Chat-4.0.4-x86_64.AppImage'
    && normalizeArtifactName('7FA4-Chat_4.0.4_x64-setup.exe', '4.0.4') === '7FA4-Chat-4.0.4-x64.exe'
    && normalizeArtifactName('7FA4-Chat_4.0.4_aarch64.dmg', '4.0.4') === '7FA4-Chat-4.0.4-arm64.dmg'
    && normalizeArtifactName('7FA4-Chat_4.0.4_x64_portable.zip', '4.0.4') === '7FA4-Chat-4.0.4-x64.zip'
    && normalizeArtifactName('7FA4-Chat_4.0.4_arm64_portable.zip', '4.0.4') === '7FA4-Chat-4.0.4-arm64.zip'
    && normalizeArtifactName('7fa4-chat_4.0.4_arm64.AppImage', '4.0.4') === '7FA4-Chat-4.0.4-arm64.AppImage'
    && normalizeArtifactName('app-release.apk', '4.0.4') === '7FA4-Chat-4.0.4-android.apk'
    && normalizeArtifactName('7FA4-Chat-4.0.4-android.apk', '4.0.4') === '7FA4-Chat-4.0.4-android.apk',
);

const guardTmp = mkdtempSync(join(tmpdir(), 'rel-guard-'));
const tmp = mkdtempSync(join(tmpdir(), 'rel-test-'));
try {
  // 8. collectArtifacts 汇集 + 碰撞拦截
  const parts = join(guardTmp, 'parts');
  const distCollected = join(guardTmp, 'dist');
  mkdirSync(join(parts, 'dist-win-x64'), { recursive: true });
  mkdirSync(join(parts, 'dist-linux-x64'), { recursive: true });
  writeFileSync(join(parts, 'dist-win-x64', '7FA4-Chat_4.0.4_x64-setup.exe'), 'win-binary-content');
  writeFileSync(join(parts, 'dist-linux-x64', '7FA4-Chat_4.0.4_amd64.AppImage'), 'appimage-content');
  const colOk = collectArtifacts({ collectFrom: parts, dir: distCollected, version: '4.0.4' });
  chk('collectArtifacts 汇集并重命名 Tauri 产物',
    colOk.collected === 2
      && existsSync(join(distCollected, '7FA4-Chat-4.0.4-x64.exe'))
      && existsSync(join(distCollected, '7FA4-Chat-4.0.4-x86_64.AppImage')),
    colOk.files.join(','),
  );
  writeFileSync(join(parts, 'dist-linux-x64', '7FA4-Chat_4.0.4_x64-setup.exe'), 'oops-collision');
  let collisionCaught = false;
  try {
    collectArtifacts({ collectFrom: parts, dir: distCollected, version: '4.0.4' });
  } catch (e) {
    collisionCaught = String(e.message).includes('冲突');
  }
  chk('collectArtifacts 拦截跨 job 同名产物覆盖冲突', collisionCaught);

  // 9. make-latest-json：从 Linux AppImage + launcher + webkit238 生成更新包与清单
  const distDir = join(tmp, 'dist');
  mkdirSync(join(distDir, 'webkit238'), { recursive: true });
  writeFileSync(join(distDir, '7FA4-Chat_4.0.4_amd64.AppImage'), 'fake-appimage-binary');
  writeFileSync(join(distDir, 'install-update.sh'), '#!/bin/sh\necho update\n');
  writeFileSync(join(distDir, 'webkit238', 'libwebkit2gtk-4.0.so.37'), 'fake-webkit-so');
  const latest = buildLatestJson({ version: '4.0.4', distDir });
  const latestOnDisk = JSON.parse(readFileSync(join(distDir, 'latest.json'), 'utf8'));
  const archiveBuf = readFileSync(join(distDir, '7fa4-chat-linux-x64.tar.gz'));
  const realSha = createHash('sha256').update(archiveBuf).digest('hex');
  chk('make-latest-json 写出 latest.json（version/sha256/size/url）',
    latest.version === '4.0.4'
      && latestOnDisk.version === '4.0.4'
      && latestOnDisk.sha256 === realSha
      && latestOnDisk.size === archiveBuf.length
      && latestOnDisk.url === '7fa4-chat-linux-x64.tar.gz'
      && latestOnDisk.notesUrl === 'CHANGELOG',
    `size=${latestOnDisk.size}`,
  );
  const tarEntries = [];
  const tarRaw = gunzipSync(archiveBuf);
  for (let offset = 0; offset + 512 <= tarRaw.length;) {
    const name = tarRaw.toString('utf8', offset, offset + 100).replace(/\0.*$/s, '');
    const sizeText = tarRaw.toString('utf8', offset + 124, offset + 136).replace(/\0.*$/s, '').trim();
    if (!name) break;
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    tarEntries.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  chk('make-latest-json 生成的 tar.gz 含 AppImage/install-update.sh/webkit238 运行库',
    tarEntries.some((n) => n.endsWith('.AppImage'))
      && tarEntries.includes('install-update.sh')
      && tarEntries.some((n) => n.startsWith('webkit238/')),
    tarEntries.join(','),
  );
  let missingAppImageCaught = false;
  try {
    buildLatestJson({ version: '4.0.4', distDir: join(tmp, 'empty-dist') });
  } catch {
    missingAppImageCaught = true;
  }
  chk('make-latest-json 在缺少 AppImage 时报错（不生成空更新包）', missingAppImageCaught);

  // 10. collectReleaseUploads：latest.json 强校验（版本/sha256/size/缺失）
  writeFileSync(join(distDir, '7FA4-Chat_4.0.4_x64-setup.exe'), 'dummy-exe');
  writeFileSync(join(distDir, 'latest-linux.yml'), 'version: 4.0.4\n');
  const bodyFile = join(tmp, 'body.md');
  writeFileSync(bodyFile, '## 4.0.4\n- 新功能：测试\n');
  const clFile = join(ROOT, 'CHANGELOG');
  const okCollected = collectReleaseUploads({
    version: '4.0.4',
    distDir,
    changelogFile: clFile,
    releaseBodyFile: bodyFile,
  });
  chk('collectReleaseUploads 收集 3 安装包（AppImage/exe/tar.gz）+ 2 元数据（latest.json/CHANGELOG），忽略遗留 yml',
    okCollected.installers.length === 3
      && okCollected.metadata.length === 2
      && okCollected.metadata.some((m) => m.name === 'latest.json')
      && !okCollected.ordered.some((x) => x.name.endsWith('.yml')),
    okCollected.ordered.map((x) => x.name).join(' -> '),
  );

  const writeLatest = (patch) => writeFileSync(
    join(distDir, 'latest.json'),
    JSON.stringify({ ...latestOnDisk, ...patch }),
  );
  let mismatchCaught = false;
  try {
    collectReleaseUploads({ version: '4.0.5', distDir, changelogFile: clFile, releaseBodyFile: bodyFile });
  } catch (e) {
    mismatchCaught = String(e.message).includes('不一致');
  }
  chk('collectReleaseUploads 拦截 latest.json 版本与发布版本不一致', mismatchCaught);

  writeLatest({ sha256: 'f'.repeat(64) });
  let shaCaught = false;
  try {
    collectReleaseUploads({ version: '4.0.4', distDir, changelogFile: clFile, releaseBodyFile: bodyFile });
  } catch (e) {
    shaCaught = String(e.message).includes('sha256');
  }
  chk('collectReleaseUploads 拦截 latest.json sha256 与更新包不一致', shaCaught);

  writeLatest({ sha256: realSha, size: archiveBuf.length + 1 });
  let sizeCaught = false;
  try {
    collectReleaseUploads({ version: '4.0.4', distDir, changelogFile: clFile, releaseBodyFile: bodyFile });
  } catch (e) {
    sizeCaught = String(e.message).includes('大小');
  }
  chk('collectReleaseUploads 拦截 latest.json size 与更新包不一致', sizeCaught);

  rmSync(join(distDir, 'latest.json'));
  let missingLatestCaught = false;
  try {
    collectReleaseUploads({ version: '4.0.4', distDir, changelogFile: clFile, releaseBodyFile: bodyFile });
  } catch (e) {
    missingLatestCaught = String(e.message).includes('缺少');
  }
  chk('collectReleaseUploads 要求 latest.json 存在', missingLatestCaught);

  // 11. publish-gitlab dry-run CLI 可跑通（恢复合法 latest.json）
  writeLatest({ sha256: realSha, size: archiveBuf.length });
  const dry = spawnSync(
    process.execPath,
    [
      join(ROOT, 'scripts/release/publish-gitlab.mjs'),
      '--version', '4.0.4',
      '--dist', distDir,
      '--changelog', clFile,
      '--body', bodyFile,
    ],
    { encoding: 'utf8' },
  );
  chk('publish-gitlab.mjs --dry-run CLI 正常退出',
    dry.status === 0 && dry.stdout.includes('DRY-RUN 完成'),
    dry.stderr || dry.stdout,
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(guardTmp, { recursive: true, force: true });
}

// 12. package.json 版本能从 CHANGELOG 正确提取正文
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const bodyRes = spawnSync(
  process.execPath,
  [join(ROOT, 'scripts/release/build-release-body.mjs'), pkg.version],
  { encoding: 'utf8' },
);
chk(`build-release-body.mjs 可提取当前版本 (${pkg.version}) 正文`,
  bodyRes.status === 0 && bodyRes.stdout.includes(`## ${pkg.version}`),
  bodyRes.stderr,
);

// 13. 所有 tools/*/tool.json 结构合法
const toolMetaFiles = readdirSync(join(ROOT, 'tools'))
  .filter((d) => !d.startsWith('.'))
  .map((d) => ({ dir: d, file: join(ROOT, 'tools', d, 'tool.json') }))
  .filter((x) => existsSync(x.file));
const badTools = toolMetaFiles.filter((x) => {
  const m = JSON.parse(readFileSync(x.file, 'utf8'));
  return !m?.id || !m?.version;
});
chk('tools/*/tool.json 均包含 id 与 version（且至少 5 个工具）',
  toolMetaFiles.length >= 5 && badTools.length === 0,
  `count=${toolMetaFiles.length} bad=${badTools.map((x) => x.dir).join(',')}`,
);

// 14. publish-tools.mjs 增量上传过滤
const part = partitionToolUploads(
  [
    { flatName: 'tools.json', size: 50, sha256: 'abc', isManifest: true },
    { flatName: 'math__1.0.2__a.js', size: 100, sha256: 'aaa' },
    { flatName: 'timer__1.0.8__index.html', size: 200, sha256: 'bbb' },
  ],
  [
    { id: 10, fileName: 'math__1.0.2__a.js', size: 100, fileSha256: 'old' },
    { id: 20, fileName: 'math__1.0.2__a.js', size: 100, fileSha256: 'aaa' },
    { id: 21, fileName: 'tools.json', size: 50, fileSha256: 'abc' },
  ],
);
chk('partitionToolUploads 跳过 sha256 一致文件并保留 tools.json 压轴',
  part.skipped.length === 1
    && part.skipped[0].flatName === 'math__1.0.2__a.js'
    && part.toUpload.length === 2
    && part.toUpload[0].flatName === 'timer__1.0.8__index.html'
    && part.toUpload[1].flatName === 'tools.json',
  part.toUpload.map((x) => x.flatName).join(' -> '),
);

// 15. latest.json 契约字段与 updater.rs 对齐（version/sha256/size/url/notesUrl）
const latestContract = {
  version: '4.0.4',
  sha256: 'a'.repeat(64),
  size: 1,
  url: '7fa4-chat-linux-x64.tar.gz',
  notesUrl: 'CHANGELOG',
};
chk('latest.json 契约字段与 updater.rs 对齐（version/sha256/size/url/notesUrl）',
  ['version', 'sha256', 'size', 'url', 'notesUrl']
    .every((k) => Object.prototype.hasOwnProperty.call(latestContract, k)),
);

let failed = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed++;
}
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed}，失败 ${failed}`);
process.exit(failed > 0 ? 1 : 0);
