#!/usr/bin/env bash
# 7FA4 Chat Linux 包验收：AppImage 解包运行 + deb 安装运行 + 包内 WebKitGTK 2.38.6 生效证据。
#
# 在构建 VM（NOILinux / Ubuntu 20.04，GNOME 已登录 :0）上执行：
#   bash scripts/tauri/verify-linux-package.sh [--dist <目录>] [--skip-gui]
#
# 默认从 <repo>/dist 找最新的 7fa4-chat_*.AppImage 与 7fa4-chat_*.deb。
# 产物：<repo>/dist/logs/verify-*.log、verify-report.txt、screenshot-*.png
#
# 检查项：
#   1. AppImage：AppRun 是自定义入口（注入 webkit238）、包内含 webkit238/ 与 tauri-dist/、
#      usr/bin/7fa4-chat 是启动器、desktop Exec 指向启动器；解包后真实运行，截图 + /proc/<pid>/maps
#      证明 libwebkit2gtk-4.0.so.37 来自包内 webkit238 目录。
#   2. deb：dpkg -i 安装，dpkg -L 列出包内 webkit238/tauri-dist，从 /usr/bin/7fa4-chat 启动，
#      截图 + maps 证据，最后 dpkg -r 卸载。
set -euo pipefail

# 统一 UTF-8 locale：POSIX locale 下 bash 可能把紧跟变量的多字节字符并入变量名
export LC_ALL="${LC_ALL:-C.UTF-8}"

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)
HOST=$(hostname)
DIST_DIR="$ROOT/dist"
SKIP_GUI=0
NO_INSTALL=0
WORK=""
KEEP_WORK=0

BUNDLE_LIB_REL="usr/lib/7fa4-chat"
RESULTS=()
FAILED=0

log() { printf '\033[1;34m[verify]\033[0m %s\n' "$*"; }
ok()  { printf '\033[1;32m  [ok]\033[0m %s\n' "$*"; RESULTS+=("ok   $*"); }
bad() { printf '\033[1;31m  [FAIL]\033[0m %s\n' "$*"; RESULTS+=("FAIL $*"); FAILED=$((FAILED + 1)); }
die() { printf '\033[1;31m[fatal]\033[0m %s\n' "$*" >&2; exit 2; }

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dist) DIST_DIR=$2; shift 2 ;;
    --appimage) APPIMAGE_OVERRIDE=$2; shift 2 ;;
    --deb) DEB_OVERRIDE=$2; shift 2 ;;
    --skip-gui) SKIP_GUI=1; shift ;;
    --no-install) NO_INSTALL=1; shift ;;
    --keep) KEEP_WORK=1; shift ;;
    -h|--help) usage ;;
    *) die "未知参数: $1" ;;
  esac
done

[ -d "$DIST_DIR" ] || die "目录不存在: ${DIST_DIR}"
APPIMAGE_OVERRIDE=${APPIMAGE_OVERRIDE:-}
DEB_OVERRIDE=${DEB_OVERRIDE:-}

mkdir -p "$DIST_DIR/logs"
REPORT="$DIST_DIR/logs/verify-report.txt"
: >"$REPORT"
report() { printf '%s\n' "$*" | tee -a "$REPORT"; }

log "host=$(printf '%s' "$HOST") dist=$(printf '%s' "$DIST_DIR") uid=$(id -u)"

# ---------- 基础环境 ----------
if [ -z "${DISPLAY:-}" ]; then
  export DISPLAY=:0
fi
if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
fi
[ "${SKIP_GUI}" -eq 1 ] || export WEBKIT_DISABLE_COMPOSITING_MODE=1

if [ "${SKIP_GUI}" -eq 0 ]; then
  command -v gnome-screenshot >/dev/null 2>&1 || die "缺少 gnome-screenshot（GUI 验收需要）"
  sudo -n true 2>/dev/null || die "需要免密 sudo（GNOME 会话截图可能需要，dpkg -i 必需）"
  # 虚拟机桌面 5 分钟锁屏，截图前先解锁（失败不致命）
  sudo -n loginctl unlock-sessions 2>/dev/null || true
  screen_state=$(sudo -n loginctl show-session "$(loginctl | awk '/seat0/{print $1; exit}')" -p LockedHint 2>/dev/null || true)
  log "DISPLAY=$(printf '%s' "$DISPLAY") session=$(printf '%s' "${screen_state:-unknown}")"
fi

# ---------- 定位产物 ----------
find_newest() {
  # $1=glob，输出最新一个（按 mtime）
  # shellcheck disable=SC2012
  ls -1t "$@" 2>/dev/null | head -1 || true
}

APPIMAGE=${APPIMAGE_OVERRIDE:-$(find_newest "$DIST_DIR"/7fa4-chat_*_amd64.AppImage "$DIST_DIR"/*.AppImage "$DIST_DIR"/*.appimage)}
DEB=${DEB_OVERRIDE:-$(find_newest "$DIST_DIR"/7fa4-chat_*_amd64.deb "$DIST_DIR"/*.deb)}
[ -n "${APPIMAGE}" ] && [ -f "${APPIMAGE}" ] || die "未找到 AppImage（${DIST_DIR}）"
[ -n "${DEB}" ] && [ -f "${DEB}" ] || die "未找到 deb（${DIST_DIR}）"
log "appimage=$(printf '%s' "$APPIMAGE") ($(stat -c %s "$APPIMAGE")B)"
log "deb=     $(printf '%s' "$DEB") ($(stat -c %s "$DEB")B)"
report "appimage ${APPIMAGE} $(stat -c %s "$APPIMAGE")B"
report "deb ${DEB} $(stat -c %s "$DEB")B"
report "host ${HOST} $(date -Is)"

# ---------- 工具函数 ----------
take_screenshot() {
  # $1=文件名（不含目录）。桌面里有敏感内容，必须优先只截应用窗口（gnome-screenshot -w），
  # 窗口模式失败才退回整屏（fallback 会在报告中标注）。
  local out="$DIST_DIR/logs/$1"
  rm -f "$out"
  if gnome-screenshot -w -f "$out" >/dev/null 2>&1 && [ -s "$out" ]; then
    ok "窗口截图 ${out}（$(stat -c %s "$out")B）"
    report "screenshot window $out $(stat -c %s "$out")B"
  elif gnome-screenshot -f "$out" >/dev/null 2>&1 && [ -s "$out" ]; then
    ok "截图（整屏 fallback）${out}（$(stat -c %s "$out")B）"
    report "screenshot fullscreen-fallback $out $(stat -c %s "$out")B"
  else
    bad "截图失败 ${out}"
  fi
  printf '%s' "$out"
}

window_titles() {
  if command -v wmctrl >/dev/null 2>&1; then
    wmctrl -l 2>/dev/null | sed 's/^[^ ]* *[^ ]* *[^ ]* //' || true
  elif command -v xdotool >/dev/null 2>&1; then
    xdotool search --onlyvisible --name '.*' getwindowname %@ 2>/dev/null || true
  elif command -v xwininfo >/dev/null 2>&1; then
    xwininfo -root -tree 2>/dev/null | grep -v 'has no name' | sed -n 's/^ *0x[0-9a-f]* "\([^"]*\)".*/\1/p' || true
  else
    true
  fi
}

window_geometry() {
  # $1=标签。用 xwininfo -root -tree 找标题含 7FA4 的顶层窗口，记录尺寸/位置。
  local label=${1:-verify}
  local out="$DIST_DIR/logs/windows-${label}.txt"
  : >"$out"
  if command -v xwininfo >/dev/null 2>&1; then
    xwininfo -root -tree 2>/dev/null | grep -i '7FA4' >>"$out" || true
  fi
  if [ -s "$out" ]; then
    local line
    line=$(head -1 "$out")
    ok "${label}: 窗口 -> ${line}"
    report "window ${label} ${line}"
  else
    log "${label}: xwininfo 未发现 7FA4 顶层窗口（可能窗口标题不同/工具不可用）"
    report "window ${label} not-found"
  fi
}

rss_report() {
  # $1=标签。统计 7FA4 主进程 + WebKitWebProcess/WebKitNetworkProcess 的 RSS 合计。
  local label=${1:-verify}
  local out="$DIST_DIR/logs/rss-${label}.txt"
  : >"$out"
  local total=0 pid comm rss name
  while read -r pid comm; do
    [ -r "/proc/$pid/status" ] || continue
    grep -q '7fa4-chat\|webkit238\|WebKit' "/proc/$pid/cmdline" 2>/dev/null || true
    rss=$(awk '/^VmRSS:/{print $2}' "/proc/$pid/status" 2>/dev/null || echo 0)
    name=$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | cut -c1-90)
    if [ -n "${rss:-}" ] && [ "${rss:-0}" -gt 0 ] 2>/dev/null; then
      printf 'pid=%s rss_kb=%s cmd=%s\n' "$pid" "$rss" "$name" >>"$out"
      total=$((total + rss))
    fi
  done < <(pgrep -af '7fa4-chat|WebKitWebProcess|WebKitNetworkProcess' 2>/dev/null | awk '{print $1, $2}')
  report "rss ${label} total_kb=${total} (${out})"
  if [ "$total" -gt 0 ]; then
    ok "${label}: RSS 合计 ${total} KB（约 $((total / 1024)) MB，明细 ${out}）"
  else
    bad "${label}: RSS 采集为空"
  fi
}

proc_maps_proof() {
  # $1=pid $2=label；检查 maps 中的 webkit238 命中
  local pid=$1
  local label=${2:-verify}
  local mapfile_="$DIST_DIR/logs/maps-${label}.txt"
  sleep 1
  if [ -r "/proc/$pid/maps" ]; then
    cat "/proc/$pid/maps" >"$mapfile_" 2>/dev/null || true
    local n_webkit n_jsc n_system
    n_webkit=$(grep -c '/webkit238/libwebkit2gtk-4.0.so.37' "$mapfile_" || true)
    n_jsc=$(grep -c '/webkit238/libjavascriptcoregtk-4.0.so.18' "$mapfile_" || true)
    n_system=$(grep -c '^.* /usr/lib/x86_64-linux-gnu/libwebkit2gtk-4.0.so.37' "$mapfile_" || true)
    if [ "${n_webkit:-0}" -gt 0 ] && [ "${n_jsc:-0}" -gt 0 ]; then
      ok "${label}: maps 命中包内 webkit238 ${n_webkit} 行 / jsc ${n_jsc} 行（系统库 ${n_system} 行）"
      grep '/webkit238/libwebkit2gtk-4.0.so.37' "$mapfile_" | head -3 | sed 's/^/      /' | tee -a "$REPORT"
    else
      bad "${label}: maps 未命中包内 webkit238（webkit=${n_webkit:-0} jsc=${n_jsc:-0}，见 ${mapfile_}）"
    fi
    report "maps ${label}: webkit238_webkit=${n_webkit:-0} webkit238_jsc=${n_jsc:-0} system_webkit=${n_system:-0} file=${mapfile_}"
  else
    bad "${label}: 进程 $pid 已退出，无法取证 maps"
  fi
}

wait_window_and_pid() {
  # $1=进程名匹配 $2=标签 $3=超时秒
  local match=$1 label=${2:-verify} timeout=${3:-40} i=0 titles=""
  while [ "$i" -lt "$timeout" ]; do
    titles=$(window_titles)
    if printf '%s' "$titles" | grep -qi '7FA4'; then
      ok "${label}: 检测到窗口标题 -> $(printf '%s' "$titles" | grep -i '7FA4' | head -2 | tr '\n' '|')"
      printf '%s' "$titles" >"$DIST_DIR/logs/windows-${label}.txt"
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  # 没检测到窗口标题不算致命（没有 wmctrl/xdotool 时），看一下进程还在不在
  if pgrep -f "$match" >/dev/null 2>&1; then
    ok "${label}: 进程存活（窗口工具不可用/标题未匹配）"
    return 0
  fi
  bad "${label}: ${timeout}s 内没有窗口且进程已退出"
  return 1
}

# ---------- 1. AppImage ----------
log "=== 1) AppImage ==="
WORK=$(mktemp -d "/tmp/verify-appimage.XXXXXX")
APP_DIR="$WORK/squashfs-root"
(
  cd "$WORK"
  if "$APPIMAGE" --appimage-extract >extract.log 2>&1; then
    echo "extract ok"
  else
    echo "extract failed"
    tail -20 extract.log
    exit 1
  fi
) || bad "AppImage --appimage-extract 失败"
[ -d "$APP_DIR" ] || die "解包目录不存在: ${APP_DIR}"
cp "$WORK/extract.log" "$DIST_DIR/logs/appimage-extract.log" 2>/dev/null || true

[ -x "$APP_DIR/AppRun" ] && ok "AppRun 存在且可执行" || bad "AppRun 缺失或不可执行"
if head -40 "$APP_DIR/AppRun" | grep -q 'webkit238'; then
  ok "AppRun 是自定义入口（注入 webkit238）"
else
  bad "AppRun 未注入包内运行库（可能仍是 linuxdeploy 默认入口）"
fi
head -20 "$APP_DIR/AppRun" >"$DIST_DIR/logs/appimage-AppRun-head.txt"
[ -f "$APP_DIR/$BUNDLE_LIB_REL/webkit238/libwebkit2gtk-4.0.so.37" ] \
  && ok "包内 webkit238/libwebkit2gtk-4.0.so.37 ($(stat -c %s "$APP_DIR/$BUNDLE_LIB_REL/webkit238/libwebkit2gtk-4.0.so.37")B)" \
  || bad "包内缺少 webkit238/libwebkit2gtk-4.0.so.37"
[ -f "$APP_DIR/$BUNDLE_LIB_REL/webkit238/libjavascriptcoregtk-4.0.so.18" ] \
  && ok "包内 webkit238/libjavascriptcoregtk-4.0.so.18" \
  || bad "包内缺少 webkit238/libjavascriptcoregtk-4.0.so.18"
[ -f "$APP_DIR/$BUNDLE_LIB_REL/7fa4-chat" ] \
  && ok "主程序位于 usr/lib/7fa4-chat/7fa4-chat（$(stat -c %s "$APP_DIR/$BUNDLE_LIB_REL/7fa4-chat")B）" \
  || bad "主程序不在 usr/lib/7fa4-chat/"
APP_BIN_BYTES=$(stat -c %s "$APP_DIR/$BUNDLE_LIB_REL/7fa4-chat" 2>/dev/null || echo 0)
report "appimage_binary_bytes ${APP_BIN_BYTES}B"
# linuxdeploy --plugin gtk 打进来的整套 GTK 运行库应已被裁掉
if [ -e "$APP_DIR/usr/lib/libgtk-3.so.0" ] || [ -d "$APP_DIR/usr/lib/x86_64-linux-gnu" ]; then
  bad "AppImage 仍打包了整套 GTK 运行库（usr/lib 未裁剪，体积会超预算）"
else
  ok "AppImage 已裁掉 linuxdeploy 附带的 GTK 运行库（usr/lib 仅剩 7fa4-chat）"
fi
report "appimage_usr_lib_du $(du -sh "$APP_DIR/usr/lib" 2>/dev/null | cut -f1)"
# WebKitGTK 2.38 相对 cwd 的 helper 目录树（launcher cd usr/lib/7fa4-chat 后生效）
if [ -x "$APP_DIR/usr/lib/7fa4-chat/lib/x86_64-linux-gnu/webkit2gtk-4.0/WebKitWebProcess" ]; then
  ok "AppImage 内含 webkit helper 相对路径树（lib/x86_64-linux-gnu/webkit2gtk-4.0）"
else
  bad "AppImage 缺少 webkit helper 相对路径树（helper 会 ENOENT）"
fi
if grep -q '7FA4 Chat Linux 启动器' "$APP_DIR/usr/bin/7fa4-chat" 2>/dev/null; then
  ok "usr/bin/7fa4-chat 是启动器脚本"
else
  bad "usr/bin/7fa4-chat 不是启动器（后处理未生效）"
fi
if grep -q '^Exec=7fa4-chat' "$APP_DIR"/*.desktop 2>/dev/null; then
  ok "desktop Exec=7fa4-chat"
else
  bad "desktop Exec 未指向启动器（$(grep -h '^Exec=' "$APP_DIR"/*.desktop 2>/dev/null | head -1)）"
fi
du -sh "$APP_DIR" >"$DIST_DIR/logs/appimage-unpacked-size.txt" 2>/dev/null || true
report "appimage_unpacked $(du -sb "$APP_DIR" 2>/dev/null | cut -f1)B"
# 包内 webkit 运行库体积 / ldd 未解析依赖数（证明包内库自洽，可配合系统 focal 依赖使用）
APP_WK="$APP_DIR/$BUNDLE_LIB_REL/webkit238/libwebkit2gtk-4.0.so.37"
if [ -f "$APP_WK" ]; then
  report "appimage_webkit238_du $(du -sh "$APP_WK" 2>/dev/null | cut -f1)"
  report "appimage_webkit238_bytes $(stat -c %s "$APP_WK")B"
  notfound=$(ldd "$APP_WK" 2>&1 | grep -c 'not found' || true)
  report "appimage_webkit238_ldd_notfound ${notfound:-0}"
  ok "包内 libwebkit2gtk-4.0.so.37 ldd not-found=${notfound:-0}"
  report "appimage_webkit238_ldd ---"
  ldd "$APP_WK" 2>&1 | sed 's/^/  /' >>"$REPORT" || true
fi

if [ "${SKIP_GUI}" -eq 0 ]; then
  # 真实运行：直接执行 AppImage（等价用户双击，依赖 FUSE）；FUSE 不可用时退回解包目录的 AppRun。
  # 两条路径都验证 AppRun 注入与包内 webkit238 加载，取证方式一致。
  APP_LOG="$DIST_DIR/logs/appimage-run.log"
  : >"$APP_LOG"
  RUN_MODE="appimage"
  ( cd "$WORK" && WEBKIT_DISABLE_COMPOSITING_MODE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
      setsid "$APPIMAGE" >>"$APP_LOG" 2>&1 & echo $! >"$WORK/app.pid" )
  sleep 3
  REAL_PID=$(pgrep -f "$BUNDLE_LIB_REL/7fa4-chat" | head -1 || true)
  if [ -z "$REAL_PID" ]; then
    log "AppImage 直接执行未起来（可能缺 libfuse2），改用解包目录 AppRun（结果等价）"
    RUN_MODE="extracted-AppRun"
    : >"$APP_LOG"
    ( cd "$APP_DIR" && WEBKIT_DISABLE_COMPOSITING_MODE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
        setsid ./AppRun >>"$APP_LOG" 2>&1 & echo $! >"$WORK/app.pid" )
    sleep 2
    REAL_PID=$(pgrep -f "$BUNDLE_LIB_REL/7fa4-chat" | head -1 || true)
  fi
  report "appimage_run_mode ${RUN_MODE}"
  if [ -n "$REAL_PID" ]; then
    ok "AppImage 已启动（mode=${RUN_MODE}, pid=${REAL_PID}）"
    proc_maps_proof "$REAL_PID" "appimage"
    wait_window_and_pid "$BUNDLE_LIB_REL/7fa4-chat" "appimage" 40 || true
    window_geometry "appimage"
    rss_report "appimage"
    take_screenshot "screenshot-appimage.png" >/dev/null || true
  else
    bad "AppImage 启动失败（见 ${APP_LOG}）"
    tail -20 "$APP_LOG" | tee -a "$REPORT"
  fi
  # LD_DEBUG 证据（libs 级别，用解包目录 AppRun 跑 6 秒后杀掉，避免依赖 FUSE）
  LD_LOG="$DIST_DIR/logs/appimage-LD_DEBUG-libs.log"
  ( cd "$APP_DIR" && timeout 6 env LD_DEBUG=libs LD_DEBUG_OUTPUT="$WORK/lddebug" \
      WEBKIT_DISABLE_COMPOSITING_MODE=1 ./AppRun >/dev/null 2>&1 || true )
  cat "$WORK"/lddebug.* >"$LD_LOG" 2>/dev/null || true
  if grep -q "$BUNDLE_LIB_REL/webkit238/libwebkit2gtk-4.0.so.37" "$LD_LOG" 2>/dev/null; then
    ok "LD_DEBUG=libs 显示尝试从包内加载 libwebkit2gtk-4.0.so.37（${LD_LOG}）"
  else
    bad "LD_DEBUG=libs 未看到包内 webkit 加载路径"
  fi
  pkill -f "$BUNDLE_LIB_REL/7fa4-chat" 2>/dev/null || true
  sleep 1
fi

# ---------- 2. deb ----------
log "=== 2) deb ==="
DEB_PKG_NAME=$(dpkg-deb -f "$DEB" Package)
DEB_PKG_VER=$(dpkg-deb -f "$DEB" Version)
log "deb package=${DEB_PKG_NAME} version=${DEB_PKG_VER} installed_size=$(dpkg-deb -f "$DEB" Installed-Size)KB"
report "deb_package ${DEB_PKG_NAME} ${DEB_PKG_VER}"

# 2a. 包内容静态检查（不解包到系统）
EXTRACT_DIR="$WORK/deb-root"
mkdir -p "$EXTRACT_DIR"
dpkg-deb -x "$DEB" "$EXTRACT_DIR"
[ -f "$EXTRACT_DIR/usr/lib/7fa4-chat/webkit238/libwebkit2gtk-4.0.so.37" ] \
  && ok "deb 内含 webkit238/libwebkit2gtk-4.0.so.37" \
  || bad "deb 内缺少 webkit238"
grep -q '7FA4 Chat Linux 启动器' "$EXTRACT_DIR/usr/bin/7fa4-chat" 2>/dev/null \
  && ok "deb 的 /usr/bin/7fa4-chat 是启动器脚本" \
  || bad "deb 的 /usr/bin/7fa4-chat 不是启动器"
grep -q '^Exec=/usr/bin/7fa4-chat' "$EXTRACT_DIR/usr/share/applications/"*.desktop 2>/dev/null \
  && ok "deb desktop Exec=/usr/bin/7fa4-chat" \
  || bad "deb desktop Exec 未指向启动器"
[ -f "$EXTRACT_DIR/usr/lib/7fa4-chat/install-update.sh" ] \
  && ok "deb 内含 install-update.sh（updater 可发现）" \
  || bad "deb 内缺少 install-update.sh"
du -sh "$EXTRACT_DIR/usr/lib/7fa4-chat/webkit238" | tee -a "$REPORT" >/dev/null || true
report "deb_webkit238_bytes $(du -sb "$EXTRACT_DIR/usr/lib/7fa4-chat/webkit238" | cut -f1)"
report "deb_webkit238_du $(du -sh "$EXTRACT_DIR/usr/lib/7fa4-chat/webkit238" | cut -f1)"
report "deb_installed_size_kb $(dpkg-deb -f "$DEB" Installed-Size)"report "deb_binary_bytes $(stat -c %s "$EXTRACT_DIR/usr/lib/7fa4-chat/7fa4-chat" 2>/dev/null || echo 0)B"
if [ -x "$EXTRACT_DIR/usr/lib/7fa4-chat/lib/x86_64-linux-gnu/webkit2gtk-4.0/WebKitWebProcess" ]; then
  ok "deb 内含 webkit helper 相对路径树"
else
  bad "deb 缺少 webkit helper 相对路径树"
fi
report "deb_usr_lib_du $(du -sh "$EXTRACT_DIR/usr/lib/7fa4-chat" 2>/dev/null | cut -f1)"
# dpkg -c 包内容清单：webkit238 相关文件数 + /usr/bin/7fa4-chat 是否为脚本
dpkg -c "$DEB" >"$DIST_DIR/logs/deb-dpkg-c.txt" 2>/dev/null || true
report "deb_dpkg_c_lines $(wc -l <"$DIST_DIR/logs/deb-dpkg-c.txt")"
report "deb_dpkg_c_webkit238_files $(grep -c 'usr/lib/7fa4-chat/webkit238/' "$DIST_DIR/logs/deb-dpkg-c.txt" || true)"
report "deb_dpkg_c_tauri_dist_files $(grep -c 'usr/lib/7fa4-chat/tauri-dist/' "$DIST_DIR/logs/deb-dpkg-c.txt" || true)"
report "deb_usr_bin_7fa4_chat_head3 ---"
head -3 "$EXTRACT_DIR/usr/bin/7fa4-chat" 2>/dev/null | sed 's/^/  /' >>"$REPORT" || true
DB_WK="$EXTRACT_DIR/usr/lib/7fa4-chat/webkit238/libwebkit2gtk-4.0.so.37"
if [ -f "$DB_WK" ]; then
  db_nf=$(ldd "$DB_WK" 2>&1 | grep -c 'not found' || true)
  report "deb_webkit238_ldd_notfound ${db_nf:-0}"
fi

# 2b. 真实安装
if [ "${NO_INSTALL}" -eq 1 ]; then
  log "跳过 dpkg -i（--no-install，只做静态验收）"
elif [ "${SKIP_GUI}" -eq 1 ] || sudo -n true 2>/dev/null; then
  if sudo -n dpkg -i "$DEB" >"$DIST_DIR/logs/deb-install.log" 2>&1; then
    ok "sudo dpkg -i 安装成功"
  else
    bad "dpkg -i 安装失败（见 logs/deb-install.log）"
    tail -20 "$DIST_DIR/logs/deb-install.log" | tee -a "$REPORT"
  fi
  sudo -n dpkg -L "$DEB_PKG_NAME" >"$DIST_DIR/logs/deb-contents.txt" 2>/dev/null || true
  report "dpkg_L_lines $(wc -l <"$DIST_DIR/logs/deb-contents.txt" 2>/dev/null || echo 0)"
  if [ -x /usr/bin/7fa4-chat ]; then
    ok "已安装 /usr/bin/7fa4-chat（$(head -1 /usr/bin/7fa4-chat 2>/dev/null)）"
  else
    bad "/usr/bin/7fa4-chat 不存在"
  fi
  ls -l /usr/lib/7fa4-chat/7fa4-chat /usr/lib/7fa4-chat/webkit238/libwebkit2gtk-4.0.so.37 2>/dev/null | tee -a "$REPORT" >/dev/null || true

  if [ "${SKIP_GUI}" -eq 0 ]; then
    DEB_LOG="$DIST_DIR/logs/deb-run.log"
    : >"$DEB_LOG"
    setsid env WEBKIT_DISABLE_COMPOSITING_MODE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
      /usr/bin/7fa4-chat >>"$DEB_LOG" 2>&1 &
    sleep 3
    DEB_PID=$(pgrep -f '/usr/lib/7fa4-chat/7fa4-chat' | head -1 || true)
    [ -n "$DEB_PID" ] || DEB_PID=$(pgrep -f '7fa4-chat' | head -1 || true)
    if [ -n "$DEB_PID" ]; then
      ok "deb 安装版已启动（pid=${DEB_PID}）"
      proc_maps_proof "$DEB_PID" "deb"
      wait_window_and_pid '/usr/lib/7fa4-chat/7fa4-chat' "deb" 40 || true
      window_geometry "deb"
      rss_report "deb"
      take_screenshot "screenshot-deb.png" >/dev/null || true
    else
      bad "deb 安装版启动失败（见 ${DEB_LOG}）"
      tail -20 "$DEB_LOG" | tee -a "$REPORT"
    fi
    pkill -f '/usr/lib/7fa4-chat/7fa4-chat' 2>/dev/null || true
    sleep 1
  fi

  # 2c. 卸载
  if sudo -n dpkg -r "$DEB_PKG_NAME" >"$DIST_DIR/logs/deb-remove.log" 2>&1; then
    ok "sudo dpkg -r 卸载成功"
  else
    bad "dpkg -r 卸载失败"
  fi
  [ -e /usr/bin/7fa4-chat ] && bad "卸载后 /usr/bin/7fa4-chat 仍存在" || ok "卸载后 /usr/bin/7fa4-chat 已移除"
else
  bad "没有免密 sudo，无法执行 dpkg -i 安装验收"
fi

# ---------- 汇总 ----------
{
  echo
  echo "===== verify 结果汇总 $(date -Is) ====="
  printf '%s\n' "${RESULTS[@]}"
  echo
  echo "FAILED_CHECKS=${FAILED}"
  echo "appimage=${APPIMAGE}"
  echo "deb=${DEB}"
  echo "df:"; df -h "$DIST_DIR" / | sed 's/^/  /'
} >>"$REPORT"

log "报告: ${REPORT}"
if [ "${FAILED}" -eq 0 ]; then
  log "全部检查通过（PASS）"
  [ "${KEEP_WORK}" -eq 1 ] || rm -rf "$WORK"
  exit 0
else
  log "有 ${FAILED} 项失败（FAIL），工作目录保留: ${WORK}"
  exit 1
fi
