#!/bin/sh
# 7FA4 Chat Linux 目录包安装/更新脚本（随包分发；由 src-tauri/src/updater.rs 调用）
#
# 调用方式：
#   1) 应用内自动更新（updater.rs install_update -> spawn_install_script）：
#        install-update.sh <pending 目录>
#      pending 目录 = $XDG_CACHE_HOME/7fa4-chat-updater/pending，
#      里面有 latest.json（{version, sha256, size, file}）与下载好的 tar.gz。
#   2) 手工首次安装 / 离线升级：
#        install-update.sh <7fa4-chat-linux-x64.tar.gz> [版本号]
#
# 布局（与 launcher.sh 约定一致，$CHAT7FA4_HOME 默认 ~/.local/share/7fa4-chat）：
#   $CHAT7FA4_HOME/versions/<ver>/{*.AppImage, launcher.sh, install-update.sh, webkit238/**}
#   $CHAT7FA4_HOME/current -> versions/<ver>        （原子切换；launcher.sh 从 current 启动）
#
# 设计要点：
#   - 旧进程退出后由 updater 里的 sh 等待循环负责（本脚本只管装）；
#   - 先解到 <ver>.partial 再 rename，避免半装状态被 current 指向；
#   - 用相对软链 + mv 做原子切换，安装目录整体可搬迁；
#   - 保留最近 KEEP_VERSIONS 个版本（默认 2）以便回滚。
set -eu

# 统一 UTF-8 locale：POSIX locale 下 bash 可能把紧跟变量的多字节字符并入变量名
export LC_ALL="${LC_ALL:-C.UTF-8}"

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
die() { log "错误: $*" >&2; exit 1; }

[ $# -ge 1 ] || die "用法: $0 <pending 目录 | 安装包.tar.gz> [版本号]"
INPUT=$1
KEEP_VERSIONS=${KEEP_VERSIONS:-2}
CHAT7FA4_HOME=${CHAT7FA4_HOME:-$HOME/.local/share/7fa4-chat}

read_manifest_version() {
  grep -o '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -1 \
    | sed 's/.*"\([^"]*\)"$/\1/'
}

# ------------------------------------------------------------------ 1) 解析输入
PKG=
VERSION=${2:-}
if [ -d "$INPUT" ]; then
  # 应用内更新：pending 目录
  MANIFEST=$INPUT/latest.json
  PKG=$(ls -1t "$INPUT"/*.tar.gz 2>/dev/null | head -1 || true)
  [ -n "$PKG" ] || die "pending 目录里没有 tar.gz 更新包：$INPUT"
  [ -f "$PKG" ] || die "找不到更新包：$PKG"
  if [ -z "$VERSION" ] && [ -f "$MANIFEST" ]; then
    VERSION=$(read_manifest_version "$MANIFEST")
  fi
elif [ -f "$INPUT" ]; then
  # 手工安装：直接给安装包
  PKG=$INPUT
else
  die "输入既不是目录也不是文件：$INPUT"
fi
[ -f "$PKG" ] || die "找不到安装包：$PKG"

# ------------------------------------------------------------- 2) 定位安装根目录
APPIMAGE_PATH=${APPIMAGE:-}
if [ -n "$APPIMAGE_PATH" ]; then
  # 从正在运行的 AppImage 路径推断：.../7fa4-chat/versions/<ver>/xxx.AppImage
  APP_DIR=$(CDPATH= cd -- "$(dirname -- "$APPIMAGE_PATH")" && pwd -P) \
    || die "无法定位当前 AppImage 目录：$APPIMAGE_PATH"
  if [ "$(basename -- "$(dirname -- "$APP_DIR")")" = "versions" ]; then
    CHAT7FA4_HOME=$(dirname -- "$(dirname -- "$APP_DIR")")
  fi
fi

# ------------------------------------------------------------------ 3) 解析版本号
if [ -z "$VERSION" ]; then
  # 包内 AppImage 文件名形如 7fa4-chat_4.0.3_amd64.AppImage
  VERSION=$(tar -tzf "$PKG" 2>/dev/null \
    | sed -n 's#^.*_\([0-9][0-9A-Za-z.+~-]*\)_amd64\.AppImage$#\1#p' \
    | head -1)
fi
[ -n "$VERSION" ] || VERSION=unknown-$(date '+%Y%m%d%H%M%S')
case $VERSION in
  *[!0-9A-Za-z.+~-]*) die "版本号含非法字符：$VERSION" ;;
esac

VERSIONS_DIR=$CHAT7FA4_HOME/versions
TARGET=$VERSIONS_DIR/$VERSION
STAGE=$TARGET.partial
log "安装包: $PKG"
log "目标版本: $VERSION  安装根目录: $CHAT7FA4_HOME"

# ------------------------------------------------------------------ 4) 解包到暂存目录
mkdir -p "$VERSIONS_DIR"
rm -rf -- "$STAGE"
mkdir -p "$STAGE"
tar -xzf "$PKG" -C "$STAGE" || die "解包失败：$PKG"

# 兼容包内多一层顶层目录的打包方式
if [ ! -f "$STAGE/launcher.sh" ]; then
  sub=$(ls -1d -- "$STAGE"/*/ 2>/dev/null | head -1 || true)
  if [ -n "$sub" ] && [ -f "${sub}launcher.sh" ]; then
    log "检测到顶层目录 ${sub}，提升一层"
    tmp="$STAGE.hoist"
    rm -rf -- "$tmp"
    mv -- "$sub" "$tmp"
    rm -rf -- "$STAGE"
    mv -- "$tmp" "$STAGE"
  fi
fi
[ -f "$STAGE/launcher.sh" ] || die "安装包缺少 launcher.sh：$PKG"
[ -f "$STAGE/install-update.sh" ] || log "警告: 安装包缺少 install-update.sh（后续自动更新会降级为手动）"

chmod 0755 -- "$STAGE/launcher.sh" "$STAGE/install-update.sh" 2>/dev/null || true
for f in "$STAGE"/*.AppImage "$STAGE"/*.appimage; do
  [ -f "$f" ] && chmod 0755 -- "$f"
done

# ------------------------------------------------------------ 5) 原子切换 current 软链
rm -rf -- "$TARGET"
mv -- "$STAGE" "$TARGET"
ln -sfn -- "versions/$VERSION" "$CHAT7FA4_HOME/current.tmp"
mv -f -- "$CHAT7FA4_HOME/current.tmp" "$CHAT7FA4_HOME/current"
log "已切换 $CHAT7FA4_HOME/current -> versions/$VERSION"

# ------------------------------------------------------------ 6) 清理旧版本（保留 N 个）
count=0
for dir in $(ls -1dt -- "$VERSIONS_DIR"/*/ 2>/dev/null || true); do
  count=$((count + 1))
  [ "$count" -le "$KEEP_VERSIONS" ] && continue
  rm -rf -- "$dir"
  log "已清理旧版本 $(basename -- "$dir")"
done

# ------------------------------------------------------------ 7) 启动新版本
LAUNCHER=$CHAT7FA4_HOME/current/launcher.sh
chmod 0755 -- "$LAUNCHER" 2>/dev/null || true
setsid "$LAUNCHER" </dev/null >/dev/null 2>&1 &
log "已启动新版本 $VERSION"
