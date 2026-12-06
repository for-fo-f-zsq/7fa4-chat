#!/bin/sh
# 7FA4 Chat Linux 启动器（deb 安装包与 AppImage / 目录包共用同一份脚本）
#
# 职责：在 exec 主程序之前注入「包内自带」的 WebKitGTK 2.38.6 运行库，
#       绝不修改系统目录（学生机 NOILinux 无 sudo、无外网，系统 WebKit 只有 2.28.3）。
#
# 支持三种安装形态：
#   1. deb      : /usr/bin/7fa4-chat        -> /usr/lib/7fa4-chat/7fa4-chat
#   2. AppImage : <AppDir>/usr/bin/7fa4-chat -> <AppDir>/usr/lib/7fa4-chat/7fa4-chat
#                  （打包后处理把 linuxdeploy 的 AppRun 换成 launcher/appimage-AppRun.sh，
#                    AppRun 再调用本脚本；两个入口注入同样的环境，双保险）
#   3. 目录包   : $CHAT7FA4_HOME/versions/<ver>/{*.AppImage, launcher.sh, install-update.sh, webkit238/}
#                  （= 7fa4-chat-linux-x64.tar.gz 的内容；自动更新切版本后 exec current/launcher.sh）
#
# 环境变量（调用方已设置的优先，便于排障时覆盖）：
#   WEBKIT_DISABLE_COMPOSITING_MODE / WEBKIT_DISABLE_DMABUF_RENDERER  默认 1（无 GPU / 虚拟显卡必需）
#   CHAT7FA4_INSTALL_SCRIPT        目录包形态下把随包 install-update.sh 告诉主程序
set -eu

# 统一 UTF-8 locale：POSIX locale 下 bash 可能把紧跟变量的多字节字符并入变量名
export LC_ALL="${LC_ALL:-C.UTF-8}"

SELF=$0
case $SELF in
  */*) ;;
  *)
    SELF=$(command -v -- "$SELF" 2>/dev/null || printf '%s' "$SELF")
    ;;
esac
SELF=$(readlink -f -- "$SELF" 2>/dev/null || printf '%s' "$SELF")
SELFDIR=$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd -P)

# NOILinux 学生机为无 GPU / 虚拟显卡环境：关闭 WebKit 合成与 dmabuf，避免白屏、花屏。
export WEBKIT_DISABLE_COMPOSITING_MODE="${WEBKIT_DISABLE_COMPOSITING_MODE:-1}"
export WEBKIT_DISABLE_DMABUF_RENDERER="${WEBKIT_DISABLE_DMABUF_RENDERER:-1}"

# ---------------------------------------------------------------- 形态 1/2：包内 ELF 主程序
# 定位包内资源目录 <...>/lib/7fa4-chat（兼容 bin/ 入口与 launcher/ 入口两种调用路径）
LIBDIR=
if [ -x "$SELFDIR/../lib/7fa4-chat/7fa4-chat" ]; then
  LIBDIR=$(CDPATH= cd -- "$SELFDIR/../lib/7fa4-chat" && pwd -P)
elif [ -x "$SELFDIR/../7fa4-chat" ]; then
  LIBDIR=$(CDPATH= cd -- "$SELFDIR/.." && pwd -P)
elif [ -x "$SELFDIR/7fa4-chat" ]; then
  LIBDIR=$SELFDIR
fi

if [ -n "$LIBDIR" ]; then
  WEBKIT238="$LIBDIR/webkit238"
  # 包内 WebKitGTK 2.38.6 运行库优先；系统 20.04 的其余依赖（gtk3/libsoup 等）继续用系统的。
  if [ -d "$WEBKIT238" ]; then
    export LD_LIBRARY_PATH="$WEBKIT238${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
  export CHAT7FA4_BUNDLE_ROOT="$LIBDIR"
  # WebKitGTK 2.38 在自定义前缀下用相对 cwd 的 lib/x86_64-linux-gnu/webkit2gtk-4.0/
# 定位 helper 进程；cd 到 LIBDIR（包内已放好该目录树）后再 exec 主程序。
cd "$LIBDIR" 2>/dev/null || cd / || true
exec "$LIBDIR/7fa4-chat" "$@"
fi

# ------------------------------------------------------------ 形态 3：目录包（直接 exec 包内 AppImage）
APPIMAGE_BIN=
for candidate in "$SELFDIR"/*.AppImage "$SELFDIR"/*.appimage; do
  [ -f "$candidate" ] || continue
  APPIMAGE_BIN=$candidate
  break
done

if [ -n "$APPIMAGE_BIN" ]; then
  if [ -d "$SELFDIR/webkit238" ]; then
    export LD_LIBRARY_PATH="$SELFDIR/webkit238${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
  if [ -f "$SELFDIR/install-update.sh" ]; then
    export CHAT7FA4_INSTALL_SCRIPT="$SELFDIR/install-update.sh"
  fi
  export CHAT7FA4_BUNDLE_ROOT="$SELFDIR"
  chmod 0755 -- "$APPIMAGE_BIN" 2>/dev/null || true
  exec "$APPIMAGE_BIN" "$@"
fi

echo "[7fa4-chat] 找不到主程序（已在 $SELFDIR 附近查找 7fa4-chat / *.AppImage），安装包可能不完整。" >&2
exit 127
