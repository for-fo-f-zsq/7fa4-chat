#!/usr/bin/env bash
# 7FA4 Chat 服务器端自动拉取与部署脚本
# 由 systemd timer（7fa4-chat-deploy.timer）每分钟触发，也可手动执行：
#   bash deploy/auto-deploy.sh [--force] [--dry-run]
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
LOCK_FILE="${LOCK_FILE:-/tmp/7fa4-chat-deploy.lock}"
NODE_MAX_MEM="${NODE_MAX_MEM:-2048}"
DEPLOY_PROXY="${DEPLOY_PROXY:-}"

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
    --old-sha) OLD_SHA_ARG="${2:-}"; shift 2 ;;
    -h|--help)
      echo "用法: $0 [--force] [--dry-run]"
      exit 0
      ;;
    *) shift ;;
  esac
done

log() {
  echo "[auto-deploy $(date '+%Y-%m-%d %H:%M:%S')] $*"
}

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
[[ ! -f site/public/web/index.html ]] && NEED_WEB_BUILD=1

# 上次成功部署记录的 commit 与当前 HEAD 不一致，说明上一次构建/部署没走完（进程被杀、OOM、npm 卡死等）。
# 这种状态下 OLD_SHA == NEW_SHA，旧逻辑会每分钟静默退出；而代码已经被 reset 到新版本、只有 site/public/web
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
    exec /bin/bash "${REPO_DIR}/deploy/auto-deploy.sh" "${EXTRA_ARGS[@]}"
  fi
fi

# 判断是否仅改了纯桌面/安卓/文档文件；除此之外的任何网页/服务端/脚本更新都自动构建并部署。
# Tauri 仓库的纯桌面路径是 src-tauri/ 与 crates/（旧版 Electron 的 src/main/、src/preload/ 已不存在）。
NON_WEB_ONLY_RE='^(src-tauri/|crates/|android/|dist-tools/|dist-packages/|resources/|docs/|deploy/|\.github/|README\.md|CONTRIBUTING\.md|LICENSE|\.gitignore|\.gitattributes)'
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
  # 只有依赖清单（package-lock.json）变化或 node_modules 缺失才需要重装依赖；
  # 单纯改 package.json 的版本号/脚本（发布时最常见）不应该再触发几分钟的 npm ci，
  # 也能规避 5.15 内核上 npm ci 偶发卡在 io_uring 导致整轮部署超时。
  if echo "$CHANGED" | grep -qE '^package-lock\.json$' || [[ ! -d node_modules ]]; then
    NEED_NPM_INSTALL=1
    NEED_WEB_BUILD=1
    NEED_RESTART=1
  fi
  if [[ "$HAS_WEB_OR_SITE_CHANGE" -eq 1 ]]; then
    # 只要改了网页前端/工具/配置/构建脚本/站点代码，均走统一 site:build + 平滑重启
    if echo "$CHANGED" | grep -qE '^(./|tools/|config/|vite\.config|scripts/|package\.json)'; then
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

wait_healthy() {
  for _ in $(seq 1 30); do
    if curl --noproxy '*' -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then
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

rollback() {
  if [[ "$OLD_SHA" == "$NEW_SHA" ]]; then
    return 1
  fi
  log "ERROR: 部署失败，正在自动回滚到 ${OLD_SHA:0:7} ..."
  git reset --hard "$OLD_SHA"
  local rollback_failed=0
  if [[ "$NEED_NPM_INSTALL" -eq 1 ]]; then
    if ! timeout 600 npm ci --ignore-scripts --no-audit --no-fund && [[ ! -d node_modules ]]; then
      log "ERROR: 回滚阶段 npm ci 失败"
      rollback_failed=1
    fi
  fi
  if [[ "$NEED_WEB_BUILD" -eq 1 ]]; then
    if ! NODE_OPTIONS="--max-old-space-size=${NODE_MAX_MEM}" npm run site:build; then
      log "ERROR: 回滚阶段 site:build 失败"
      rollback_failed=1
    fi
    if ! NODE_OPTIONS="--max-old-space-size=${NODE_MAX_MEM}" npm run build:web:site; then
      log "ERROR: 回滚阶段 build:web:site 失败"
      rollback_failed=1
    fi
  fi
  write_deploy_meta "$OLD_SHA" || rollback_failed=1
  restart_service || rollback_failed=1
  if [[ "$rollback_failed" -eq 0 ]] && wait_healthy; then
    rm -f "${PENDING_STAMP:-}" 2>/dev/null || true
    log "已成功回滚至 ${OLD_SHA:0:7}，服务恢复健康"
  else
    log "CRITICAL: 回滚过程出现失败或健康检查未通过，请排查 journalctl -u ${SERVICE_NAME}"
  fi
  return 1
}

if [[ "$NEED_NPM_INSTALL" -eq 1 ]]; then
  log "安装依赖 (跳过安装脚本) ..."
  # 5.15 内核上 npm ci 偶发卡在 io_uring（D 状态进程不可杀）。限时执行，
  # 超时且有现成 node_modules 时降级继续构建，避免一次依赖安装卡死整轮部署。
  if ! timeout 600 npm ci --ignore-scripts --no-audit --no-fund; then
    if [[ -d node_modules ]]; then
      log "WARN: npm ci 失败/超时（可能卡在 io_uring），沿用现有 node_modules 继续构建"
    else
      log "ERROR: npm ci 失败且 node_modules 不存在，回滚"
      rollback
    fi
  fi
fi

if [[ "$NEED_WEB_BUILD" -eq 1 ]]; then
  log "执行统一网页构建 (npm run site:build) ..."
  NODE_OPTIONS="--max-old-space-size=${NODE_MAX_MEM}" npm run site:build || rollback
  # 网页端（轻客户端）与官网一起自动构建并同步到 site/public/web。
  # 历史上这里只跑 site:build（仅官网首页），网页端需要手工部署，导致 /web/ 版本落后；
  # 现在 build:web:site 会产出 out/web 并原子同步到 site/public/web。
  log "构建网页端并同步到 site/public/web (npm run build:web:site) ..."
  NODE_OPTIONS="--max-old-space-size=${NODE_MAX_MEM}" npm run build:web:site || rollback
fi

write_deploy_meta "$NEW_SHA"

if [[ "$NEED_RESTART" -eq 1 ]] || ! curl --noproxy '*' -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then
  log "重启服务 ${SERVICE_NAME} ..."
  restart_service || rollback
fi

if ! wait_healthy; then
  log "ERROR: 健康检查失败 (${HEALTH_URL})"
  rollback
fi

rm -f "$PENDING_STAMP" 2>/dev/null || true
log "部署成功！当前线上版本: ${NEW_SHA:0:7}"
