#!/usr/bin/env bash
# 7FA4 Chat Linux 打包：deb + AppImage + 目录更新包（包内自带 WebKitGTK 2.38.6，免系统升级、免 sudo）
#
# 运行环境：构建 VM（NOILinux / Ubuntu 20.04.1，2C2G）或 GitHub Actions ubuntu 20.04：
#   bash scripts/tauri/package-linux.sh
# 等价入口（package.json）：npm run tauri:build:linux
#
# CI 推荐序列（release.yml，Linux job）：
#   npm ci
#   npm run build                                            # 生成 dist
#   bash scripts/tauri/prepare-webkit238.sh --download       # 下载 2.38.6 运行库到 src-tauri/webkit238
#   bash scripts/tauri/prepare-webkit238.sh --check-only     # 断言运行库就绪
#   bash scripts/tauri/package-linux.sh                      # 产物在 dist/
#   bash scripts/tauri/verify-linux-package.sh --skip-gui --no-install   # 静态验收（CI 无 GUI）
#
# 可用环境变量：TAURI_BIN / DIST_DIR / LOG_DIR / WEBKIT238_ROOT / JOBS / DEB_MAX_MB / APPIMAGE_MAX_MB
#
# 前置：
#   1. dist/ 已由 `npm run build` 生成（= tauri.conf.json 的 build.distDir）
#   2. Node + @tauri-apps/cli@1.6.3（Tauri v1 最后一个 CLI）；或用 TAURI_BIN 指定
#   3. WebKitGTK 2.38.6 解包目录（见 src-tauri/webkit238/README.md）：
#        WEBKIT238_ROOT=<.../root/usr/lib/x86_64-linux-gnu>，
#      默认 $ROOT/webkit238/root/usr/lib/x86_64-linux-gnu；也可预置 src-tauri/webkit238/
#   4. squashfs-tools / dpkg-deb / python3 可用（Ubuntu 自带；python3 只用于 AppImage 重组）
#
# 流程：
#   组装 src-tauri/webkit238 最小运行库 -> tauri build(--bundles deb,appimage, -j1)
#   -> deb 解包：主程序移入 /usr/lib/7fa4-chat，/usr/bin 换成启动器，装 install-update.sh
#   -> AppImage 解包：同样调整 + 替换 AppRun，mksquashfs 重组
#   -> 打目录更新包 7fa4-chat-linux-x64.tar.gz（AppImage + 启动器 + install-update.sh + webkit238/）
#   -> 体积/内容自检，产物写 ${DIST_DIR}（默认 <repo>/dist；VM 上即 ~/tauri-smoke/dist）
#
# 产物（<ver> = package.json version）：
#   7fa4-chat_<ver>_amd64.deb          目标 <= 40MB
#   7fa4-chat_<ver>_amd64.AppImage     目标 <= 60MB
#   7fa4-chat-linux-x64.tar.gz         目录包（自动更新用，与 scripts/release/make-latest-json.mjs 契约一致）
#   summary.json / logs/*.log
set -euo pipefail

# 统一 UTF-8 locale：POSIX locale 下 bash 可能把紧跟变量的多字节字符并入变量名
export LC_ALL="${LC_ALL:-C.UTF-8}"

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT"

# 把 scripts/tauri/bin 放到 PATH 首位：其中的 wget 垫片在 ~/.cache/tauri 已有 AppImage 工具时
# 直接短路 tauri-bundler 模板的 `wget -N`（直连 GitHub release 很慢且 -N 不会跳过已存在文件），
# 缓存缺失时仍退回真实 wget（CI 首次构建行为不变）。
export PATH="$ROOT/scripts/tauri/bin:$HOME/.cargo/bin:$HOME/node/bin:$PATH"
# Tauri CLI：CI（npm ci 后）用仓库内 devDependency；构建 VM 用 ~/tauri-cli 的全局安装
TAURI_BIN=${TAURI_BIN:-}
if [ -z "$TAURI_BIN" ]; then
  for candidate in "$ROOT/node_modules/.bin/tauri" "$HOME/tauri-cli/proj/node_modules/.bin/tauri"; do
    if [ -x "$candidate" ]; then
      TAURI_BIN=$candidate
      break
    fi
  done
fi
TAURI_BIN=${TAURI_BIN:-$ROOT/node_modules/.bin/tauri}
JOBS=${JOBS:-1}
export CARGO_BUILD_JOBS=$JOBS
# CI 的 ubuntu:20.04 容器没有 FUSE，tauri 调用 linuxdeploy/AppRun 这类 AppImage 工具会失败
# （"error failed to bundle project: error running appimage.sh"）。让 AppImage 工具自解包运行。
export APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}"
DIST_DIR=${DIST_DIR:-$ROOT/dist}
LOG_DIR=${LOG_DIR:-$ROOT/tmp/tauri-package/logs}
BUNDLE_DIR=src-tauri/target/release/bundle
LAUNCHER_DIR=src-tauri/launcher
WEBKIT238_STAGE=$ROOT/src-tauri/webkit238
# webkit238 源：1) 已由 prepare-webkit238.sh 组装好的 src-tauri/webkit238；2) 本地/VM 解包目录
WEBKIT238_ROOT=${WEBKIT238_ROOT:-}
if [ -z "$WEBKIT238_ROOT" ]; then
  if [ -s "$WEBKIT238_STAGE/libwebkit2gtk-4.0.so.37" ]; then
    WEBKIT238_ROOT=$WEBKIT238_STAGE
  else
    WEBKIT238_ROOT=$ROOT/webkit238/root/usr/lib/x86_64-linux-gnu
  fi
fi
CLI_LOG=$LOG_DIR/tauri-build.log
POST_LOG=$LOG_DIR/postprocess.log
SUMMARY=$DIST_DIR/summary.json
DEB_MAX_MB=${DEB_MAX_MB:-55}
APPIMAGE_MAX_MB=${APPIMAGE_MAX_MB:-60}
DIRPKG_NAME=7fa4-chat-linux-x64.tar.gz
mkdir -p "$DIST_DIR" "$LOG_DIR"

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
log2() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*" >>"$POST_LOG"; }
die() { printf '[%s] 错误: %s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }
bytes() { stat -c%s "$1"; }
mb() { awk -v b="$(bytes "$1")" 'BEGIN { printf "%.2f", b / 1048576 }'; }
have() { command -v "$1" >/dev/null 2>&1; }

VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -1)
[ -n "$VERSION" ] || die "无法从 package.json 读取 version"

# ---------------------------------------------------------------- 0) 前置检查
log "版本: $VERSION  仓库: $ROOT  产物目录: $DIST_DIR"
[ -x "$TAURI_BIN" ] || die "缺少 tauri CLI: ${TAURI_BIN}（npm i @tauri-apps/cli@1.6.3 或导出 TAURI_BIN）"
[ -f dist/index.html ] || die "缺少 dist/index.html，先 npm run build"
have dpkg-deb || die "缺少 dpkg-deb"
have mksquashfs || die "缺少 mksquashfs（apt install squashfs-tools）"
have python3 || die "缺少 python3（AppImage 重组脚本用）"
df -h "$ROOT" | tail -1
log "webkit238 源: ${WEBKIT238_ROOT}（或已预置的 ${WEBKIT238_STAGE}）"

# ------------------------------------------------- 1) 组装 webkit238 最小运行库
# 只随包 2 个 WebKit 引擎库（webkit2gtk / javascriptcore）+ 3 个 helper 存根：
#   2.38.6 的 libwebkit2gtk 写死了 helper/injected-bundle 系统路径（WEBKIT_EXEC_PATH 无效），
#   目标机 NOILinux 已装 2.28.3 → 系统 helper 存在，会按 LD_LIBRARY_PATH 加载包内 2.38 引擎。
prepare_webkit238() {
  # CI 里会先跑 `prepare-webkit238.sh --download` 把 .so 放进 src-tauri/webkit238/，
  # 此时直接复用；否则从解包目录组装。
  if [ -s "$WEBKIT238_STAGE/libwebkit2gtk-4.0.so.37" ]; then
    log "webkit238 已就绪（复用 ${WEBKIT238_STAGE}，$(du -sh "$WEBKIT238_STAGE" | cut -f1)）"
    return 0
  fi
  if bash scripts/tauri/prepare-webkit238.sh --out "$WEBKIT238_STAGE" --root "$WEBKIT238_ROOT"; then
    return 0
  fi
  die "webkit238 运行库组装失败（源: ${WEBKIT238_ROOT}；CI 请先跑 scripts/tauri/prepare-webkit238.sh --download）"
}

# ------------------------------------------------------------- 2) 运行时文件权限
chmod 0755 "$LAUNCHER_DIR/launcher.sh" "$LAUNCHER_DIR/install-update.sh" "$LAUNCHER_DIR/appimage-AppRun.sh"

prepare_webkit238
rm -f "$POST_LOG"
: >"$POST_LOG"

# ------------------------------------------------------------------ 3) 正式打包
log "开始 tauri build（bundles=deb,appimage, jobs=${JOBS}，config=src-tauri/tauri.linux.conf.json）..."
SECONDS=0
if ! "$TAURI_BIN" build --config src-tauri/tauri.linux.conf.json --bundles deb,appimage >"$CLI_LOG" 2>&1; then
  tail -40 "$CLI_LOG" >&2 || true
  die "tauri build 失败（完整日志 ${CLI_LOG}）"
fi
BUILD_SECONDS=$SECONDS
log "tauri build 完成，用时 ${BUILD_SECONDS}s"

deb_src=$(ls -1 "$BUNDLE_DIR"/deb/*.deb 2>/dev/null | head -1 || true)
appimage_src=$(ls -1 "$BUNDLE_DIR"/appimage/*.AppImage 2>/dev/null | head -1 || true)
[ -n "$deb_src" ] || die "未找到 deb 产物（$BUNDLE_DIR/deb）"
[ -n "$appimage_src" ] || die "未找到 AppImage 产物（$BUNDLE_DIR/appimage）"
log "原始产物: $deb_src ($(mb "$deb_src")MB), $appimage_src ($(mb "$appimage_src")MB)"

# 把资源目录清单一并留给验收脚本
assert_bundle_layout() {
  local app=$1 label=$2
  [ -d "$app/usr/lib/7fa4-chat/webkit238" ] || die "$label 内缺少 webkit238 资源（resources 未打进包？）"
  [ -f "$app/usr/lib/7fa4-chat/launcher/launcher.sh" ] || die "$label 内缺少 launcher 资源"
  [ -f "$app/usr/lib/7fa4-chat/launcher/install-update.sh" ] || die "$label 内缺少 install-update.sh 资源"
}

# 统一把「ELF 主程序藏进 lib + 用户入口换成启动器」
install_launcher_layout() {
  local app=$1 label=$2
  [ -f "$app/usr/bin/7fa4-chat" ] || die "$label 内缺少 usr/bin/7fa4-chat"
  mv "$app/usr/bin/7fa4-chat" "$app/usr/lib/7fa4-chat/7fa4-chat"
  install -m 0755 "$LAUNCHER_DIR/launcher.sh" "$app/usr/bin/7fa4-chat"
  # 主程序 current_exe 同级要能找到 install-update.sh（updater.rs install_script 的候选路径）
  install -m 0755 "$LAUNCHER_DIR/install-update.sh" "$app/usr/lib/7fa4-chat/install-update.sh"
  # WebKitGTK 2.38 在自定义前缀下用「相对 cwd 的 lib/x86_64-linux-gnu/webkit2gtk-4.0/」
  # 去找 WebKitWebProcess / WebKitNetworkProcess；启动器会 cd 到 usr/lib/7fa4-chat，
  # 所以这里预先放好同名目录树（符号链接到包内 webkit238），避免 helper 执行 ENOENT。
  mkdir -p "$app/usr/lib/7fa4-chat/lib/x86_64-linux-gnu"
  ln -sfn "../../webkit238/webkit2gtk-4.0" \
    "$app/usr/lib/7fa4-chat/lib/x86_64-linux-gnu/webkit2gtk-4.0"
  [ -x "$app/usr/lib/7fa4-chat/lib/x86_64-linux-gnu/webkit2gtk-4.0/WebKitWebProcess" ] \
    || die "$label: webkit helper 相对路径树不可用（符号链接失效）"
  chmod 0755 "$app/usr/lib/7fa4-chat/launcher/"*.sh 2>/dev/null || true
  log2 "$label 启动器布局完成: usr/bin/7fa4-chat -> usr/lib/7fa4-chat/7fa4-chat"
}

# ------------------------------------------------------- 4) deb 后处理（启动器化）
postprocess_deb() {
  local src=$1
  local work=$DIST_DIR/work/deb
  local out=$DIST_DIR/$(basename "$src")
  local app desktop
  rm -rf "$work"
  mkdir -p "$work"
  dpkg-deb -R "$src" "$work/app"
  app=$work/app

  assert_bundle_layout "$app" deb
  install_launcher_layout "$app" deb

  desktop=$(ls -1 "$app"/usr/share/applications/*.desktop | head -1)
  sed -i 's|^Exec=.*|Exec=/usr/bin/7fa4-chat|' "$desktop"
  grep -q '^Exec=/usr/bin/7fa4-chat$' "$desktop" || die "desktop Exec 未改写成功: $desktop"

  dpkg-deb --root-owner-group -Zgzip -b "$app" "$out" >/dev/null
  if [ "$(bytes "$out")" -gt $((DEB_MAX_MB * 1024 * 1024)) ]; then
    log "deb $(mb "$out")MB 超过 ${DEB_MAX_MB}MB 预算，改用 xz 重压缩" >&2
    dpkg-deb --root-owner-group -Zxz -b "$app" "$out" >/dev/null
  fi
  log2 "deb 后处理完成: $out ($(mb "$out")MB, $(bytes "$out")B)"
  dpkg-deb -I "$out" | sed -n '1,14p' >>"$POST_LOG"
  printf '%s' "$out"
}

# --------------------------------------------------- 5) AppImage 后处理（AppRun）
postprocess_appimage() {
  local src=$1
  local src_abs work out app desktop
  src_abs=$(readlink -f "$src")
  work=$DIST_DIR/work/appimage
  out=$DIST_DIR/$(basename "$src")
  rm -rf "$work"
  mkdir -p "$work"
  ( cd "$work" && "$src_abs" --appimage-extract >/dev/null 2>&1 ) || die "AppImage 解包失败: $src_abs"
  app=$work/squashfs-root

  assert_bundle_layout "$app" AppImage
  install_launcher_layout "$app" AppImage

  desktop=$(ls -1 "$app"/usr/share/applications/*.desktop | head -1)
  sed -i 's|^Exec=.*|Exec=7fa4-chat|' "$desktop"

  # linuxdeploy --plugin gtk 会把整套 GTK/GLib/GDK-Pixbuf/GIRepository 运行库
  # 塞进 AppImage（解包后 usr/lib 约 310MB）。目标机 NOILinux 20.04 自带 GTK3
  # 与 webkit2gtk-4.0 系统库，只有 WebKitGTK 2.38.6 需要包内携带，所以这里
  # 裁掉整套 GTK 运行库，只保留 usr/lib/7fa4-chat（真实二进制 +
  # webkit238 + launcher）。这样 AppImage 体积从 ~117MB 降到与 deb 同量级。
  rm -rf "$app/apprun-hooks"
  find "$app/usr/lib" -mindepth 1 -maxdepth 1 ! -name 7fa4-chat -exec rm -rf {} + 2>/dev/null || true
  rm -rf "$app/usr/libexec" "$app/usr/share/glib-2.0" "$app/usr/share/mime" \
    "$app/usr/share/themes" "$app/usr/share/fontconfig" 2>/dev/null || true
  rm -f "$app/usr/bin/xdg-open"
  log2 "AppImage 裁剪后 usr/lib: $(du -sh "$app/usr/lib" | cut -f1)"

  install -m 0755 "$LAUNCHER_DIR/appimage-AppRun.sh" "$app/AppRun"
  # 注意：这里必须只写日志文件，不能走 stdout —— 本函数用 `$(...)` 取返回值，
  # 任何 stdout（如 mksquashfs 的进度输出）都会被当成路径拼进 appimage_out。
  python3 "$ROOT/scripts/tauri/appimage-repack.py" "$src_abs" "$app" "$out" xz >>"$POST_LOG" 2>&1
  [ -x "$out" ] || die "AppImage 重组后不可执行: $out"
  log2 "AppImage 后处理完成: $out ($(mb "$out")MB, $(bytes "$out")B)"
  printf '%s' "$out"
}

deb_out=$(postprocess_deb "$deb_src")
appimage_out=$(postprocess_appimage "$appimage_src")

# --------------------------------------- 6) 目录更新包（updater.rs + CI 契约）
# 结构与 scripts/release/make-latest-json.mjs 生成的完全一致：
#   <AppImage> + launcher.sh + install-update.sh + webkit238/**
# install-update.sh 解包到 ~/.local/share/7fa4-chat/versions/<ver>/ 后 exec current/launcher.sh。
build_directory_package() {
  local stage=$DIST_DIR/work/dirpkg
  local out=$DIST_DIR/$DIRPKG_NAME
  rm -rf "$stage"
  mkdir -p "$stage/webkit238"
  cp -a "$appimage_out" "$stage/"
  cp -a "$LAUNCHER_DIR/launcher.sh" "$LAUNCHER_DIR/install-update.sh" "$stage/"
  cp -a "$WEBKIT238_STAGE"/. "$stage/webkit238/"
  # 不把资源目录里的说明/清单打进运行包，保持干净
  rm -f "$stage/webkit238/README.md" "$stage/webkit238/MANIFEST.json" \
    "$stage/webkit238/.gitignore" "$stage/webkit238/RUNTIME-INFO.txt"
  chmod 0755 "$stage"/*.AppImage "$stage/launcher.sh" "$stage/install-update.sh"
  tar -czf "$out" -C "$stage" .
  log2 "目录包完成: $out ($(mb "$out")MB, $(bytes "$out")B)"
  tar -tzf "$out" | head -20 >>"$POST_LOG"
  printf '%s' "$out"
}

dirpkg_out=$(build_directory_package)

# ----------------------------------------------------------------- 7) 自检+汇总
deb_mb=$(mb "$deb_out")
appimage_mb=$(mb "$appimage_out")
dirpkg_mb=$(mb "$dirpkg_out")
webkit_mb=$(du -sm "$WEBKIT238_STAGE" | cut -f1)
dist_bytes=$(find dist -type f -printf '%s\n' | awk '{s+=$1} END {print s+0}')

log "deb:      $deb_out  ${deb_mb}MB"
log "AppImage: $appimage_out  ${appimage_mb}MB"
log "目录包:   $dirpkg_out  ${dirpkg_mb}MB"
log "webkit238 解包: ${webkit_mb}MB, embedded distDir (dist): ${dist_bytes}B"

oversize=0
awk -v v="$deb_mb" -v m="$DEB_MAX_MB" 'BEGIN { exit (v > m) ? 1 : 0 }' \
  || { oversize=1; log "警告: deb 体积超标（${deb_mb}MB > ${DEB_MAX_MB}MB）"; }
awk -v v="$appimage_mb" -v m="$APPIMAGE_MAX_MB" 'BEGIN { exit (v > m) ? 1 : 0 }' \
  || { oversize=1; log "警告: AppImage 体积超标（${appimage_mb}MB > ${APPIMAGE_MAX_MB}MB）"; }

sha() { sha256sum "$1" | cut -d' ' -f1; }
cat >"$SUMMARY" <<EOF
{
  "version": "$VERSION",
  "built_at": "$(date -Is)",
  "host": "$(uname -srm)",
  "build_seconds": $BUILD_SECONDS,
  "deb": { "file": "$(basename "$deb_out")", "bytes": $(bytes "$deb_out"), "mb": $deb_mb, "sha256": "$(sha "$deb_out")" },
  "appimage": { "file": "$(basename "$appimage_out")", "bytes": $(bytes "$appimage_out"), "mb": $appimage_mb, "sha256": "$(sha "$appimage_out")" },
  "directory_package": { "file": "$(basename "$dirpkg_out")", "bytes": $(bytes "$dirpkg_out"), "mb": $dirpkg_mb, "sha256": "$(sha "$dirpkg_out")" },
  "webkit238_staged_mb": $webkit_mb,
  "tauri_dist_bytes": $dist_bytes,
  "budget_exceeded": $oversize
}
EOF
log "汇总: $SUMMARY"
cat "$SUMMARY"
log "完成。产物目录: $DIST_DIR"
[ "$oversize" -eq 0 ] || exit 3
