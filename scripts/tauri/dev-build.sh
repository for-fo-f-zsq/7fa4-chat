#!/usr/bin/env bash
# 7FA4 Chat — Tauri 1.8 桌面端：Linux 构建脚本（Ubuntu 20.04 / webkit2gtk-4.0）
#
# 只构建 src-tauri/ 下的 Rust 壳；渲染层产物由 `npm run build` 生成到 dist。
# 用法见 --help。运行期 dist 目录优先级：CHAT7FA4_DIST > 可执行文件旁 tauri-dist/ > 仓库 dist。
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
TAURI_DIR="${REPO_ROOT}/src-tauri"
DIST_DIR="${REPO_ROOT}/dist"
DEV_URL="http://127.0.0.1:20000"
BIN_NAME="chat7fa4-tauri"

usage() {
  cat <<'EOF'
用法: bash scripts/tauri/dev-build.sh [--release | --help]
  无参数    cargo build（debug）。
  --release cargo build --release（opt-level=s + lto + strip，产物约 8MB）。
  两种构建都通过本地 Rust HTTP 服务托管渲染层，默认读 dist；
  也可用 CHAT7FA4_DIST=<目录> 覆盖，用 CHAT7FA4_DEV_URL=<url> 让窗口直接加载外部开发服务器。
  --help    显示本帮助。
EOF
}

PROFILE="debug"
CARGO_FLAGS=()
for arg in "$@"; do
  case "${arg}" in
    --release)
      PROFILE="release"
      # 主窗走 WindowUrl::External + 本地 HTTP 服务，不需要 custom-protocol 内嵌资源。
      CARGO_FLAGS+=("--release")
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数：${arg}（可用：--release / --help）" >&2
      exit 2
      ;;
  esac
done

echo "==> 环境自检"
if ! command -v cargo >/dev/null 2>&1 || ! command -v rustc >/dev/null 2>&1; then
  echo "错误：未找到 cargo/rustc。请按 scripts/tauri/README.md 用 rustup 安装 stable（rustc >= 1.70）。" >&2
  exit 1
fi
echo "    rustc: $(rustc --version)"
echo "    cargo: $(cargo --version)"

if command -v pkg-config >/dev/null 2>&1; then
  for lib in webkit2gtk-4.0 javascriptcoregtk-4.0 gtk+-3.0 libsoup-2.4 glib-2.0 cairo; do
    if version="$(pkg-config --modversion "${lib}" 2>/dev/null)"; then
      printf '    pkg-config %-23s %s\n' "${lib}" "${version}"
    else
      printf '    [warn] pkg-config 找不到 %s（apt 包见 scripts/tauri/README.md 的 apt-get install 一行）\n' "${lib}"
    fi
  done
else
  echo "    [warn] 未找到 pkg-config，cargo build 大概率会在 *-sys 依赖的构建阶段失败"
fi

if [ -f "${DIST_DIR}/index.html" ]; then
  echo "    distDir: ${DIST_DIR}（index.html 已存在）"
else
  echo "    [warn] 未找到 ${DIST_DIR}/index.html，先运行 npm run build（或 npm run build:android:assets 同款渲染层构建）"
  if [ "${PROFILE}" = "release" ]; then
    echo "错误：release 产物需要渲染层目录，请先 npm run build。" >&2
    exit 1
  fi
fi

echo "==> cargo build（${PROFILE}）"
cd "${TAURI_DIR}"
cargo build "${CARGO_FLAGS[@]}"

BIN="${TAURI_DIR}/target/${PROFILE}/${BIN_NAME}"
if [ ! -x "${BIN}" ]; then
  echo "错误：cargo build 成功但未找到可执行文件 ${BIN}" >&2
  exit 1
fi

echo "==> 产物：${BIN}"
ls -lh "${BIN}"
if command -v file >/dev/null 2>&1; then
  file "${BIN}"
fi

cat <<EOF

==> 运行方式（Tauri v1，主窗由 Rust 本地 HTTP 服务托管）
    1) 直接运行（读仓库 dist）：
         CHAT7FA4_DIST="${DIST_DIR}" "${BIN}"

    2) 前端开发服务器模式（窗口直接加载 Vite dev server，改前端可热更新）：
         npm run dev            # 终端 A：http://127.0.0.1:5173
         CHAT7FA4_DEV_URL=http://127.0.0.1:5173 "${BIN}"

    3) Linux 自带 WebKit 运行库（NOILinux 等老系统，仓库根目录打包时才需要）：
         LD_LIBRARY_PATH=<webkit238>/usr/lib/x86_64-linux-gnu "${BIN}"

    验证窗口：标题 "7FA4 Chat"、1100x830；stderr 有
         [7fa4] listening on http://127.0.0.1:<port> ...
    以及 [7fa4] storage ready: <data_dir>/data.db（首次启动会创建）。
EOF
