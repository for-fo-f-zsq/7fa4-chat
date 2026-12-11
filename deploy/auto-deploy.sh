#!/usr/bin/env bash
# 7FA4 Chat 服务器端自动拉取与部署脚本（Electron 5.0.0 主线）
# 由 systemd timer（7fa4-chat-deploy.timer）每分钟触发，也可手动执行：
#   bash deploy/auto-deploy.sh [--force] [--dry-run] [--no-snapshot]
#
# 5.0.0 起服务端只负责「官网 + 网页版 Web Host + 反馈后端」，不构建 Electron 桌面端：
#   git reset 到最新 main
#     → 仅 package-lock.json 变化（或 node_modules 缺失）时 npm ci（ELECTRON_SKIP_BINARY_DOWNLOAD=1，
#       timeout 600；超时且已有 node_modules 时降级继续，避免慢网络/io_uring 卡死整轮 timer）
#     → npm run site:build（scripts/web/build-site.mjs，已包含官网 + 网页版两步）
#         1) 官网主页 → site/public/
#         2) 网页版 SPA → out/web → site/public/web/（staging 原子切换）
#     → 重启 7fa4-chat-site，校验 /healthz 与 /api/status 的 webReady
# 事务语义：构建前快照 site/public；构建失败先恢复快照，再按上一提交重建；健康检查失败回滚。
# 桌面端安装包由 GitHub Actions release.yml 构建发布，与本脚本无关（全部为 Node/Electron 方案）。
set -Eeuo pipefail

# 规避 Linux 5.15 等内核下 libuv io_uring（iou-sqp）导致 npm ci 进入 D 状态卡死的问题
export UV_USE_IO_URING="${UV_USE_IO_URING:-0}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# 可选加载部署配置（导出环境变量供 git / npm 使用）
if [[ -f /etc/7fa4-chat/deploy.env ]]; then
  set -a
  # shellcheck disable=SC1091
  source /etc/7fa4-chat/deploy.env
  set +a
fi

REPO_DIR="${REPO_DIR:-$DEFAULT_REPO_DIR}"
REMOTE="${REMOTE:-origin}"
BRANCH="${BRANCH:-main}"
SERVICE_NAME="${SERVICE_NAME:-7fa4-chat-site}"
PORT="${PORT:-5300}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:${PORT}/healthz}"
STATUS_URL="${STATUS_URL:-http://127.0.0.1:${PORT}/api/status}"
LOCK_FILE="${LOCK_FILE:-/tmp/7fa4-chat-deploy.lock}"
NODE_MAX_MEM="${NODE_MAX_MEM:-2048}"
DEPLOY_PROXY="${DEPLOY_PROXY:-}"
SITE_PUBLIC_DIR="${REPO_DIR}/site/public"

# 构建事务快照开关（默认开启；--no-snapshot 或 DEPLOY_SNAPSHOT=0 可关闭）
DEPLOY_SNAPSHOT="${DEPLOY_SNAPSHOT:-1}"
case "$DEPLOY_SNAPSHOT" in
  0 | false | no | off) DEPLOY_SNAPSHOT=0 ;;
  *) DEPLOY_SNAPSHOT=1 ;;
esac
SNAPSHOT_DIR=""

if [[ -n "$DEPLOY_PROXY" ]]; then
  export HTTP_PROXY="$DEPLOY_PROXY" HTTPS_PROXY="$DEPLOY_PROXY" http_proxy="$DEPLOY_PROXY" https_proxy="$DEPLOY_PROXY"
fi
export NO_PROXY="${NO_PROXY:-127.0.0.1,localhost}"
export no_proxy="$NO_PROXY"
export GIT_TERMINAL_PROMPT=0
export npm_config_cache="${npm_config_cache:-/tmp/7fa4-npm-cache}"

FORCE=0
DRY_RUN=0
POST_PULL=0
OLD_SHA_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --post-pull) POST_PULL=1; shift ;;
    --no-snapshot) DEPLOY_SNAPSHOT=0; shift ;;
    --old-sha) OLD_SHA_ARG="${2:-}"; shift 2 ;;
    -h | --help)
      echo "用法: $0 [--force] [--dry-run] [--no-snapshot] [--post-pull] [--old-sha <sha>]"
      exit 0
      ;;
    *) shift ;;
  esac
done

log() {
  echo "[auto-deploy $(date '+%Y-%m-%d %H:%M:%S')] $*"
}

cleanup_snapshot() {
  if [[ -n "${SNAPSHOT_DIR:-}" && -d "$SNAPSHOT_DIR" ]]; then
    rm -rf "$SNAPSHOT_DIR" 2>/dev/null || true
  fi
  SNAPSHOT_DIR=""
}

# 无论正常退出、失败退出还是被 systemd 结束，都不留快照垃圾目录
trap cleanup_snapshot EXIT

# 防重入锁（自举重入时沿用当前锁，不重复抢锁）
if [[ "$POST_PULL" -eq 0 ]]; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    exit 0
  fi
fi

cd "$REPO_DIR"

if [[ ! -d .git ]]; then
  log "ERROR: $REPO_DIR 不是 git 仓库"
  exit 1
fi

git config --global --add safe.directory "$REPO_DIR" >/dev/null 2>&1 || true

# 兜底清理历史残留快照（进程被 kill/OOM 时 trap 不会执行）
find "$REPO_DIR" -maxdepth 1 -type d -name '.deploy-snapshot.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true

fetch_remote() {
  if timeout 45 git fetch --prune "$REMOTE" "$BRANCH" --quiet; then
    return 0
  fi
  if [[ -n "$DEPLOY_PROXY" ]]; then
    log "WARN: 经代理 ${DEPLOY_PROXY} 拉取失败，尝试直连回退..."
    if env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy timeout 45 git fetch --prune "$REMOTE" "$BRANCH" --quiet; then
      return 0
    fi
  fi
  return 1
}

if [[ "$POST_PULL" -eq 0 ]]; then
  if ! fetch_remote; then
    log "WARN: git fetch ${REMOTE}/${BRANCH} 失败或超时，稍后重试"
    exit 1
  fi
  OLD_SHA="$(git rev-parse HEAD)"
  NEW_SHA="$(git rev-parse "${REMOTE}/${BRANCH}")"
else
  OLD_SHA="${OLD_SHA_ARG:-$(git rev-parse HEAD)}"
  NEW_SHA="$(git rev-parse HEAD)"
fi

NEED_WEB_BUILD=0
NEED_NPM_INSTALL=0
NEED_RESTART=0

[[ ! -d node_modules ]] && NEED_NPM_INSTALL=1
# 网页版 index.html 缺失、或官网主页缺失，都视为需要完整重建
[[ ! -f site/public/web/index.html ]] && NEED_WEB_BUILD=1
[[ ! -f site/public/index.html ]] && NEED_WEB_BUILD=1

# 上次成功部署记录的 commit 与当前 HEAD 不一致，说明上一次构建/部署没走完（进程被杀、OOM、npm 卡死等）。
# 这种状态下 OLD_SHA == NEW_SHA，旧逻辑会每分钟静默退出；而代码已经被 reset 到新版本、只有 site/public
# 还停留在旧构建（表现为 /web/ 版本号、新资源全是旧的）。因此把「未完成的部署」当作待重建状态处理。
DEPLOYED_SHA=""
if [[ -f .deploy-meta.json ]]; then
  DEPLOYED_SHA="$(sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{1,40\}\)".*/\1/p' .deploy-meta.json 2>/dev/null | head -n 1 || true)"
fi
PENDING_BUILD=0
if [[ -n "$DEPLOYED_SHA" && "$DEPLOYED_SHA" != "${NEW_SHA:0:7}" && "$DEPLOYED_SHA" != "$NEW_SHA" ]]; then
  PENDING_BUILD=1
fi

# 反复被打断时不要把「每分钟一次」的定时器变成「每分钟一次的长构建」：同一份未完成部署 15 分钟内只重试一次
PENDING_STAMP="${REPO_DIR}/.deploy-pending.stamp"
PENDING_THROTTLE=0
PENDING_AGE=0
if [[ "$PENDING_BUILD" -eq 1 && "$OLD_SHA" == "$NEW_SHA" && "$FORCE" -eq 0 && -f "$PENDING_STAMP" ]]; then
  STAMP_MTIME="$(stat -c %Y "$PENDING_STAMP" 2>/dev/null || echo 0)"
  PENDING_AGE=$(( $(date +%s) - STAMP_MTIME ))
  if [[ "$PENDING_AGE" -lt 900 ]]; then
    PENDING_THROTTLE=1
  fi
fi

if [[ "$POST_PULL" -eq 0 && "$OLD_SHA" == "$NEW_SHA" && "$FORCE" -eq 0 && "$NEED_NPM_INSTALL" -eq 0 && "$NEED_WEB_BUILD" -eq 0 && "$PENDING_BUILD" -eq 0 ]]; then
  # 无更新且服务健康时静默退出，避免刷屏日志
  if curl --noproxy '*' -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then
    exit 0
  fi
  log "WARN: 代码无变更但健康检查未通过，尝试恢复服务..."
  NEED_RESTART=1
fi

if [[ "$POST_PULL" -eq 0 ]]; then
  log "检测到更新或待构建状态: ${OLD_SHA:0:7} -> ${NEW_SHA:0:7} (force=${FORCE})"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    if [[ "$OLD_SHA" != "$NEW_SHA" ]]; then
      git diff --stat "$OLD_SHA" "$NEW_SHA"
    fi
    log "[dry-run] 未执行实际修改"
    exit 0
  fi
fi

CHANGED=""
if [[ "$OLD_SHA" != "$NEW_SHA" ]]; then
  CHANGED="$(git diff --name-only "$OLD_SHA" "$NEW_SHA" || true)"
fi

if [[ "$POST_PULL" -eq 0 && "$OLD_SHA" != "$NEW_SHA" ]]; then
  log "同步代码到 ${NEW_SHA:0:7} ..."
  git reset --hard "$NEW_SHA"
  chmod +x deploy/auto-deploy.sh deploy/start-site.sh deploy/setup-server.sh 2>/dev/null || true

  # 若部署脚本自身被更新，立即切换执行新版脚本，无需人工 SSH
  if echo "$CHANGED" | grep -qE '^deploy/auto-deploy\.sh$'; then
    log "检测到 deploy/auto-deploy.sh 已更新，切换至新版部署脚本继续执行..."
    EXTRA_ARGS=(--post-pull --old-sha "$OLD_SHA")
    [[ "$FORCE" -eq 1 ]] && EXTRA_ARGS+=(--force)
    [[ "$DEPLOY_SNAPSHOT" -eq 0 ]] && EXTRA_ARGS+=(--no-snapshot)
    exec /bin/bash "${REPO_DIR}/deploy/auto-deploy.sh" "${EXTRA_ARGS[@]}"
  fi
fi

# 判断是否仅改了纯桌面/安卓/文档文件；除此之外的任何网页/服务端/脚本更新都自动构建并部署。
# 注意：resources/ 不再整体视为桌面专属——resources/icon 会被官网构建复制为站点图标，
# 因此它交给下面的 WEB_BUILD_RE 判断是否触发网页重建，避免线上图标与代码长期不一致。
NON_WEB_ONLY_RE='^(src/main/|src/preload/|android/|\.github/|README\.md|CONTRIBUTING\.md|LICENSE|\.gitignore|\.gitattributes)'
HAS_WEB_OR_SITE_CHANGE=0
if [[ -n "$CHANGED" ]]; then
  if echo "$CHANGED" | grep -qvE "$NON_WEB_ONLY_RE"; then
    HAS_WEB_OR_SITE_CHANGE=1
  fi
fi

if [[ "$FORCE" -eq 1 ]]; then
  NEED_NPM_INSTALL=1
  NEED_WEB_BUILD=1
  NEED_RESTART=1
else
  if echo "$CHANGED" | grep -qE '^package-lock\.json$'; then
    # 只有锁文件变化才重装依赖；纯 package.json 版本号/脚本变化不再触发长时间 npm ci
    NEED_NPM_INSTALL=1
  fi
  if echo "$CHANGED" | grep -qE '^(package\.json|package-lock\.json)$'; then
    NEED_WEB_BUILD=1
    NEED_RESTART=1
  fi
  if [[ "$HAS_WEB_OR_SITE_CHANGE" -eq 1 ]]; then
    # 只要改了网页前端/工具/官网源码/配置/构建脚本/站点图标，均走统一 site:build + 平滑重启
    if echo "$CHANGED" | grep -qE '^(src/renderer/|tools/|site/|config/|scripts/|resources/icon/|resources/katex/|package\.json)'; then
      NEED_WEB_BUILD=1
    fi
    NEED_RESTART=1
  fi
fi

if [[ "$PENDING_BUILD" -eq 1 ]]; then
  if [[ "$PENDING_THROTTLE" -eq 1 ]]; then
    log "WARN: 上次部署未完成（${DEPLOYED_SHA:0:7} != ${NEW_SHA:0:7}），${PENDING_AGE}s 前刚重试过，本次暂缓"
    exit 0
  fi
  log "WARN: 上次成功部署为 ${DEPLOYED_SHA:0:7}，与当前 HEAD ${NEW_SHA:0:7} 不一致，判定上次部署被中断，强制重建网页端"
  NEED_WEB_BUILD=1
  NEED_RESTART=1
  date +%s > "$PENDING_STAMP"
fi

restart_service() {
  if [[ "$EUID" -eq 0 ]]; then
    systemctl restart "$SERVICE_NAME"
  else
    sudo -n systemctl restart "$SERVICE_NAME"
  fi
}

# npm ci 兜底：Linux 5.15 + 慢网络/io_uring 场景下 npm ci 可能长时间卡死（D 状态）。
# 用 timeout 600 包住：超时但 node_modules 已存在时降级继续部署，避免一次依赖安装卡死整轮 timer。
install_dependencies() {
  local rc=0
  log "安装依赖（timeout 600，ELECTRON_SKIP_BINARY_DOWNLOAD=1，跳过安装脚本）..."
  set +e
  timeout 600 env ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund
  rc=$?
  set -e
  if [[ "$rc" -eq 0 ]]; then
    return 0
  fi
  if [[ "$rc" -eq 124 && -d node_modules ]]; then
    log "WARN: npm ci 超时（600s），但 node_modules 已存在，降级使用现有依赖继续部署"
    return 0
  fi
  log "ERROR: npm ci 失败 (exit=${rc})"
  return "$rc"
}

# /api/status 的 webReady 标记（site/server.js 依据 site/public/web/index.html 是否存在计算）。
# 兼容旧版服务端：接口不存在/非 JSON/不包含该字段时视为通过，避免升级过渡期误回滚。
status_web_ready() {
  local body
  body="$(curl --noproxy '*' -fsS -m 3 "$STATUS_URL" 2>/dev/null)" || return 0
  case "$body" in
    *'"webReady": true'* | *'"webReady":true'*) return 0 ;;
    *'"webReady"'*) return 1 ;;
    *) return 0 ;;
  esac
}

wait_healthy() {
  for _ in $(seq 1 30); do
    if curl --noproxy '*' -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1 && status_web_ready; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

write_deploy_meta() {
  local sha="$1"
  local ts
  ts="$(date -Iseconds)"
  printf '{"commit":"%s","deployedAt":"%s"}\n' "${sha:0:7}" "$ts" > "${REPO_DIR}/.deploy-meta.json"
}

snapshot_public() {
  if [[ "$DEPLOY_SNAPSHOT" -eq 0 ]]; then
    log "已关闭 site/public 快照（--no-snapshot）"
    return 0
  fi
  if [[ ! -d "$SITE_PUBLIC_DIR" ]]; then
    log "site/public 尚不存在，跳过快照"
    return 0
  fi
  cleanup_snapshot
  SNAPSHOT_DIR="$(mktemp -d "${REPO_DIR}/.deploy-snapshot.XXXXXX")"
  if ! cp -a "$SITE_PUBLIC_DIR/." "$SNAPSHOT_DIR/" 2>/dev/null; then
    log "WARN: 快照 site/public 失败，本次构建不具备站点文件回滚保护"
    cleanup_snapshot
    return 0
  fi
  log "已快照 site/public -> ${SNAPSHOT_DIR}"
  return 0
}

restore_public_snapshot() {
  if [[ -z "${SNAPSHOT_DIR:-}" || ! -d "$SNAPSHOT_DIR" ]]; then
    return 1
  fi
  log "恢复部署前 site/public 快照 ..."
  rm -rf "$SITE_PUBLIC_DIR"
  mkdir -p "$SITE_PUBLIC_DIR"
  if ! cp -a "$SNAPSHOT_DIR/." "$SITE_PUBLIC_DIR/"; then
    log "ERROR: site/public 快照恢复失败"
    return 1
  fi
  log "site/public 已恢复到部署前状态"
  return 0
}

build_site() {
  local scripts
  scripts="$(node -p "Object.keys(require('./package.json').scripts || {}).join(' ')" 2>/dev/null || true)"
  if [[ " ${scripts} " == *" site:build "* ]]; then
    # 5.0.0：统一入口内部已包含 build:web:site（网页版原子同步）与 site:build:home（官网主页）
    log "执行统一网页构建（npm run site:build：官网主页 + 网页版 SPA）..."
    NODE_OPTIONS="--max-old-space-size=${NODE_MAX_MEM}" npm run site:build || return 1
  else
    log "未发现 site:build，回退 5.0.0 两步构建（build:web:site + site:build:home）..."
    NODE_OPTIONS="--max-old-space-size=${NODE_MAX_MEM}" npm run build:web:site || return 1
    NODE_OPTIONS="--max-old-space-size=${NODE_MAX_MEM}" npm run site:build:home || return 1
  fi
  verify_web_outputs
}

verify_web_outputs() {
  local missing=0
  local rel
  for rel in index.html 404.html feedback/index.html feedback/admin.html web/index.html; do
    if [[ ! -f "${SITE_PUBLIC_DIR}/${rel}" ]]; then
      log "ERROR: 网页构建产物缺失: ${SITE_PUBLIC_DIR}/${rel}"
      missing=1
    fi
  done
  return "$missing"
}

rollback() {
  if [[ "$OLD_SHA" == "$NEW_SHA" ]]; then
    log "ERROR: 当前提交 ${NEW_SHA:0:7} 部署失败且无可回滚的上一提交"
    if restore_public_snapshot; then
      log "已恢复部署前 site/public 快照，服务继续使用上一版网页产物"
    else
      log "CRITICAL: 无可用快照，站点静态文件可能不完整，请人工介入"
    fi
    return 1
  fi
  log "ERROR: 部署失败，正在自动回滚到 ${OLD_SHA:0:7} ..."
  git reset --hard "$OLD_SHA"
  local rollback_failed=0
  if [[ "$NEED_NPM_INSTALL" -eq 1 ]]; then
    if ! install_dependencies; then
      log "ERROR: 回滚阶段依赖安装失败"
      rollback_failed=1
    fi
  fi
  if [[ "$NEED_WEB_BUILD" -eq 1 ]]; then
    if ! build_site; then
      log "ERROR: 回滚阶段 site:build 失败，尝试恢复部署前 site/public 快照"
      if restore_public_snapshot; then
        log "已恢复部署前 site/public 快照"
      else
        log "ERROR: 快照恢复失败，站点静态文件可能不完整"
        rollback_failed=1
      fi
    fi
  fi
  write_deploy_meta "$OLD_SHA" || rollback_failed=1
  restart_service || rollback_failed=1
  if [[ "$rollback_failed" -eq 0 ]] && wait_healthy; then
    cleanup_snapshot
    rm -f "${PENDING_STAMP:-}" 2>/dev/null || true
    log "已成功回滚至 ${OLD_SHA:0:7}，服务恢复健康"
  else
    log "CRITICAL: 回滚过程出现失败或健康检查未通过，请排查 journalctl -u ${SERVICE_NAME}"
  fi
  return 1
}

if [[ "$NEED_NPM_INSTALL" -eq 1 ]]; then
  log "安装依赖 (跳过 Electron 二进制与安装脚本，服务端不构建桌面端) ..."
  if ! install_dependencies; then
    rollback
    exit 1
  fi
fi

if [[ "$NEED_WEB_BUILD" -eq 1 ]]; then
  snapshot_public
  log "执行网页构建（官网 + 网页版；失败将恢复部署前 site/public 快照并回滚代码）..."
  if ! build_site; then
    log "ERROR: 网页构建失败"
    rollback
    exit 1
  fi
  cleanup_snapshot
fi

write_deploy_meta "$NEW_SHA"

if [[ "$NEED_RESTART" -eq 1 ]] || ! curl --noproxy '*' -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then
  log "重启服务 ${SERVICE_NAME} ..."
  restart_service || rollback
fi

if ! wait_healthy; then
  log "ERROR: 健康检查失败 (${HEALTH_URL} / ${STATUS_URL})"
  rollback
fi

rm -f "$PENDING_STAMP" 2>/dev/null || true
log "部署成功！当前线上版本: ${NEW_SHA:0:7}（官网 site/public + 网页版 site/public/web 已更新）"
