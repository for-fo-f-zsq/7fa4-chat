#!/bin/sh
# =============================================================================
# 7FA4 Chat AppImage 入口（安装为 AppDir/AppRun）
#
# 由 scripts/tauri/package-linux.sh 安装到 AppImage 根目录的 AppRun 位置。
# AppImage 内布局：
#   AppRun                              <- 本脚本
#   usr/bin/7fa4-chat                   <- launcher.sh（设置 env 后 exec 真实二进制）
#   usr/lib/7fa4-chat/7fa4-chat         <- 真实 ELF
#   usr/lib/7fa4-chat/webkit238/        <- 自带 WebKitGTK 2.38.6 运行库
#   usr/lib/7fa4-chat/launcher/         <- launcher.sh / install-update.sh 副本
#
# 注意：本 AppImage 不打包 GTK/GLib 运行库（linuxdeploy --plugin gtk 的产物在
# 后处理阶段被裁掉），依赖目标机 NOILinux 自带的 GTK3 + webkit2gtk-4.0 系统库；
# 只把 WebKitGTK 2.38.6 放在包内并通过 LD_LIBRARY_PATH 优先加载。
# =============================================================================
set -eu
export LC_ALL="${LC_ALL:-C.UTF-8}"

SELF=$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")
APPDIR=$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)

# 包内 WebKitGTK 2.38.6 必须优先于系统 2.28（目标机 NOILinux 20.04）
LD_LIBRARY_PATH="$APPDIR/usr/lib/7fa4-chat/webkit238${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export LD_LIBRARY_PATH
export CHAT7FA4_BUNDLE_ROOT="$APPDIR/usr/lib/7fa4-chat"
# NOILinux / 虚拟机上 WebKitGTK 2.38 的合成器与 DMABUF 渲染器会黑屏，禁用
WEBKIT_DISABLE_COMPOSITING_MODE=1
WEBKIT_DISABLE_DMABUF_RENDERER=1
export WEBKIT_DISABLE_COMPOSITING_MODE WEBKIT_DISABLE_DMABUF_RENDERER

exec "$APPDIR/usr/bin/7fa4-chat" "$@"
