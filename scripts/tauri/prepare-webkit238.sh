#!/usr/bin/env bash
# 组装「包内自带的 WebKitGTK 2.38.6 最小运行库」——目标目录 src-tauri/webkit238/。
#
# 目标机 NOILinux（Ubuntu 20.04.1）系统 WebKitGTK 只有 2.28.3，且无 sudo、无外网，
# 所以 Linux 包必须带一份 2.38.6 的 webkit2gtk-4.0 ABI 运行库（解包 ~89MB），
# 由 src-tauri/launcher/launcher.sh 通过 LD_LIBRARY_PATH 加载。
#
# 用法：
#   scripts/tauri/prepare-webkit238.sh [--root <解包目录>] [--out <目标目录>] [--download] [--check|--check-only] [--force]
#
# CI 用法（GitHub Actions ubuntu-20.04，免 sudo）：
#   bash scripts/tauri/prepare-webkit238.sh --download      # apt-get download，失败回退 Launchpad +files
#   bash scripts/tauri/prepare-webkit238.sh --check-only    # 断言运行库就绪（缺失则退出码 1）
#
#   --root   <dir>  apt 解包后的 usr/lib/x86_64-linux-gnu 目录
#                   默认 $WEBKIT238_ROOT 或 <repo>/webkit238/root/usr/lib/x86_64-linux-gnu
#   --out    <dir>  输出目录，默认 <repo>/src-tauri/webkit238
#   --download      用 apt-get download 拉取 pinned 版本 deb 并就地解包（需 apt/外网，CI 用）
#   --check         只检查输出目录是否已包含所需文件（不写入）
#   --force         目标已存在时也重新生成
#
# 产物（相对 --out）：
#   libwebkit2gtk-4.0.so.37                        ~63MiB
#   libjavascriptcoregtk-4.0.so.18                 ~24.5MiB
#   webkit2gtk-4.0/WebKitWebProcess                helper 存根
#   webkit2gtk-4.0/WebKitNetworkProcess
#   webkit2gtk-4.0/injected-bundle/libwebkit2gtkinjectedbundle.so
#   RUNTIME-INFO.txt                               本次生成的版本/大小/时间（供排障）
set -euo pipefail

# 统一 UTF-8 locale：POSIX locale 下 bash 可能把紧跟变量的多字节字符并入变量名
export LC_ALL="${LC_ALL:-C.UTF-8}"

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
OUT=${WEBKIT238_LIB_OUT:-$ROOT/src-tauri/webkit238}
SRC=${WEBKIT238_ROOT:-$ROOT/webkit238/root/usr/lib/x86_64-linux-gnu}
WEBKIT_VERSION=${WEBKIT238_VERSION:-2.38.6-0ubuntu0.20.04.1}
MODE=build
FORCE=0

while [ $# -gt 0 ]; do
  case $1 in
    --root) SRC=$2; shift 2 ;;
    --out) OUT=$2; shift 2 ;;
    --download) MODE=download; shift ;;
    --check|--check-only) MODE=check; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $1（见 --help）" >&2; exit 2 ;;
  esac
done

log() { printf '[prepare-webkit238] %s\n' "$*"; }
die() { printf '[prepare-webkit238] 错误: %s\n' "$*" >&2; exit 1; }
size_of() { stat -c%s "$1" 2>/dev/null || echo 0; }

REQUIRED_MAJOR=(
  "libwebkit2gtk-4.0.so.37"
  "libjavascriptcoregtk-4.0.so.18"
)
OPTIONAL=(
  "webkit2gtk-4.0/WebKitWebProcess"
  "webkit2gtk-4.0/WebKitNetworkProcess"
  "webkit2gtk-4.0/injected-bundle/libwebkit2gtkinjectedbundle.so"
)

# ---------------------------------------------------------------- --check
if [ "$MODE" = check ]; then
  missing=0
  for f in "${REQUIRED_MAJOR[@]}"; do
    if [ ! -s "$OUT/$f" ]; then
      echo "缺少: $OUT/$f"
      missing=1
    fi
  done
  if [ "$missing" -ne 0 ]; then
    echo "webkit238 未就绪（先跑 prepare-webkit238.sh，或让 package-linux.sh 自动生成）"
    exit 1
  fi
  total=$(du -sb "$OUT" | cut -f1)
  log "已就绪: ${OUT}（${total}B，约 $((total / 1048576))MB）"
  exit 0
fi

# ---------------------------------------------------------------- --download
TMP=
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP"; }
trap cleanup EXIT

if [ "$MODE" = download ]; then
  command -v dpkg-deb >/dev/null 2>&1 || die "--download 需要 dpkg-deb"
  TMP=$(mktemp -d)
  # 1) apt-get download（无需 sudo；CI runner 与 Ubuntu 机器都可用）
  dl_apt() {
    ( cd "$TMP" && apt-get download \
        "libwebkit2gtk-4.0-37=$WEBKIT_VERSION" \
        "libjavascriptcoregtk-4.0-18=$WEBKIT_VERSION" )
  }
  # 2) 回退 Launchpad +files（archive 只保留最新版时老版本仍可从 Launchpad 取，无需登录）
  dl_launchpad() {
    local base="https://launchpad.net/ubuntu/+archive/primary/+files" pkg deb
    for pkg in libwebkit2gtk-4.0-37 libjavascriptcoregtk-4.0-18; do
      deb="${pkg}_${WEBKIT_VERSION}_amd64.deb"
      if command -v curl >/dev/null 2>&1; then
        curl -fL --retry 3 --connect-timeout 20 --max-time 300 -o "$TMP/$deb" "$base/$deb" || return 1
      elif command -v wget >/dev/null 2>&1; then
        wget -q -T 60 -O "$TMP/$deb" "$base/$deb" || return 1
      else
        die "--download 回退需要 curl 或 wget"
      fi
      [ -s "$TMP/$deb" ] || return 1
    done
  }
  log "下载 webkit2gtk 4.0 = $WEBKIT_VERSION 到 $TMP"
  if ! dl_apt; then
    log "apt-get download 固定版本失败（archive 通常只保留最新版），回退 Launchpad +files"
    rm -f "$TMP"/*.deb
    dl_launchpad || die "下载失败：apt 与 Launchpad 都不可用（可用 --root 指定本地解包目录）"
  fi
  for deb in "$TMP"/*.deb; do
    log "解包 $(basename "$deb")（$(stat -c%s "$deb" 2>/dev/null || echo 0)B）"
    dpkg-deb -x "$deb" "$TMP/root"
  done
  SRC=$TMP/root/usr/lib/x86_64-linux-gnu
fi

# ---------------------------------------------------------------- 幂等检查
if [ "$FORCE" -eq 0 ] && [ -s "$OUT/libwebkit2gtk-4.0.so.37" ] \
  && [ -s "$OUT/libjavascriptcoregtk-4.0.so.18" ]; then
  total=$(du -sb "$OUT" | cut -f1)
  if [ "$total" -ge 83886080 ]; then
    log "已存在且体积正常（$((total / 1048576))MB），跳过（--force 强制重建）: $OUT"
    exit 0
  fi
  log "已存在但体积偏小（$((total / 1048576))MB），重新生成"
fi

[ -d "$SRC" ] || die "解包目录不存在: ${SRC}（用 --root 指定，或 --download）"

# ---------------------------------------------------------------- 找真实文件
find_real() {
  local pattern=$1
  ls -1 "$SRC"/$pattern 2>/dev/null | head -1 || true
}
WV=$(find_real "libwebkit2gtk-4.0.so.37.*")
JS=$(find_real "libjavascriptcoregtk-4.0.so.18.*")
[ -n "$WV" ] || die "$SRC 下没有 libwebkit2gtk-4.0.so.37.*"
[ -n "$JS" ] || die "$SRC 下没有 libjavascriptcoregtk-4.0.so.18.*"

# ---------------------------------------------------------------- 组装
rm -rf "$OUT"
mkdir -p "$OUT/webkit2gtk-4.0/injected-bundle"
# 用真实文件名按 soname 复制（不带 deb 的软链，避免 bundler 把软链+目标复制成两份 89MB）
cp -p "$WV" "$OUT/libwebkit2gtk-4.0.so.37"
cp -p "$JS" "$OUT/libjavascriptcoregtk-4.0.so.18"
for rel in "${OPTIONAL[@]}"; do
  if [ -f "$SRC/$rel" ]; then
    mkdir -p "$OUT/$(dirname "$rel")"
    cp -p "$SRC/$rel" "$OUT/$rel"
  else
    log "警告: 缺少可选文件 ${rel}（不影响引擎加载，但会多一条 stderr 告警）"
  fi
done

# 体积断言：两个 .so 合计必须 ≈ 87.5MB，否则多半复制错了软链/空文件
WEBKIT_BYTES=$(size_of "$OUT/libwebkit2gtk-4.0.so.37")
JS_BYTES=$(size_of "$OUT/libjavascriptcoregtk-4.0.so.18")
[ "$WEBKIT_BYTES" -ge 60000000 ] || die "libwebkit2gtk-4.0.so.37 体积异常: ${WEBKIT_BYTES}B"
[ "$JS_BYTES" -ge 20000000 ] || die "libjavascriptcoregtk-4.0.so.18 体积异常: ${JS_BYTES}B"

TOTAL=$(du -sb "$OUT" | cut -f1)
{
  echo "generated_at=$(date -Is)"
  echo "webkit_version=$WEBKIT_VERSION"
  echo "source=$SRC"
  echo "unpacked_bytes=$TOTAL"
  for f in "${REQUIRED_MAJOR[@]}" "${OPTIONAL[@]}"; do
    [ -f "$OUT/$f" ] && echo "file $f $(size_of "$OUT/$f")B $(sha256sum "$OUT/$f" | cut -d' ' -f1)"
  done
} >"$OUT/RUNTIME-INFO.txt"

log "完成: ${OUT}（$((TOTAL / 1048576))MB，约 89MB）"
log "清单: $OUT/RUNTIME-INFO.txt"
