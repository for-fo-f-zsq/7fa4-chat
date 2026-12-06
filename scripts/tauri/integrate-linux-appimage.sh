#!/usr/bin/env bash
# 把 AppImage 注册进 Linux 桌面（应用菜单 / Dock / 任务栏）。
#
# 为什么需要它：AppImage 是单文件，运行时不安装 .desktop 与图标，桌面环境就匹配不到
# 应用身份（WM_CLASS 无对应启动器），于是窗口不会出现在 Dock/任务栏里、图标也是空白。
# 这个脚本从构建产物（deb 的 data 目录）里取 .desktop 和 512px 图标，装到用户级
# XDG 目录，并把 Exec 指向 AppImage 本体。
#
# 用法：bash scripts/tauri/integrate-linux-appimage.sh [AppImage 路径]
#   默认扫描 dist/*.AppImage 与 src-tauri/target/release/bundle/appimage/*.AppImage
set -euo pipefail

APPIMAGE="${1:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [ -z "$APPIMAGE" ]; then
  APPIMAGE="$(ls -1 "$ROOT"/dist/*.AppImage 2>/dev/null | head -1 || true)"
fi
if [ -z "$APPIMAGE" ] || [ ! -f "$APPIMAGE" ]; then
  APPIMAGE="$(ls -1 "$ROOT"/src-tauri/target/release/bundle/appimage/*.AppImage 2>/dev/null | head -1 || true)"
fi
if [ -z "$APPIMAGE" ] || [ ! -f "$APPIMAGE" ]; then
  echo "错误: 没找到 AppImage，请显式传路径" >&2
  exit 1
fi
chmod +x "$APPIMAGE"
APPIMAGE="$(cd "$(dirname "$APPIMAGE")" && pwd)/$(basename "$APPIMAGE")"

# 从 deb 数据目录取桌面文件与图标（tauri 打包时已生成，与 AppImage 同源同版本）。
DEB_DATA="$(ls -d "$ROOT"/src-tauri/target/release/bundle/deb/*/data 2>/dev/null | head -1 || true)"
DESKTOP_SRC="$DEB_DATA/usr/share/applications/7fa4-chat.desktop"
ICON_SRC="$DEB_DATA/usr/share/icons/hicolor/512x512/apps/7fa4-chat.png"
if [ ! -f "$DESKTOP_SRC" ]; then
  DESKTOP_SRC="$(find "$ROOT/src-tauri/target/release/bundle" -name '7fa4-chat.desktop' 2>/dev/null | head -1 || true)"
fi
if [ ! -f "$ICON_SRC" ]; then
  ICON_SRC="$(find "$ROOT/src-tauri/target/release/bundle" -path '*512x512*' -name '7fa4-chat.png' 2>/dev/null | head -1 || true)"
fi
if [ ! -f "$DESKTOP_SRC" ] || [ ! -f "$ICON_SRC" ]; then
  echo "错误: 找不到 .desktop 或 512px 图标（先在 Linux 上跑一次 npm run tauri:build:linux）" >&2
  exit 1
fi

APPS_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons/hicolor/512x512/apps"
mkdir -p "$APPS_DIR" "$ICON_DIR"
cp -f "$ICON_SRC" "$ICON_DIR/7fa4-chat.png"

DESKTOP_DST="$APPS_DIR/7fa4-chat.desktop"
cp -f "$DESKTOP_SRC" "$DESKTOP_DST"
# 指向 AppImage 本体；保留 %U 以支持文件参数。
sed -i "s|^Exec=.*|Exec=\"$APPIMAGE\" %U|; s|^Icon=.*|Icon=$ICON_DIR/7fa4-chat.png|" "$DESKTOP_DST"
if ! grep -q '^StartupWMClass=' "$DESKTOP_DST"; then
  printf 'StartupWMClass=7fa4-chat\n' >> "$DESKTOP_DST"
fi
chmod +x "$DESKTOP_DST"

update-desktop-database "$APPS_DIR" 2>/dev/null || true
gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" 2>/dev/null || true

echo "已注册: $DESKTOP_DST"
echo "AppImage: $APPIMAGE"
echo "可用 'gtk-launch 7fa4-chat' 或应用菜单启动"
