# 服务器自动拉取与部署（GitHub → jxoi）

本目录提供一套免人工 SSH 的服务端自动部署方案：服务器通过 `systemd timer` 每分钟检查一次 GitHub `origin/main` 是否有新提交，发现更新后自动拉取、按需增量安装依赖与构建网页端（官网 `/` 与网页版 `/7fa4-chat/web/`），重启 `7fa4-chat-site` 并做健康校验；若新提交导致启动或健康检查失败，会自动回滚到上一个可用提交（并在必要时恢复构建前静态文件快照）。

> 5.1.0 主线为 **Electron 桌面端 + 网页版（同一套渲染层代码）** 的纯 Node 方案（5.0.0 为上一代技术栈版本）。服务端**不构建 Electron 桌面包**，桌面端安装包由 GitHub Actions（`.github/workflows/release.yml`）构建并发布到 GitLab Generic Package；工具包由开发者本机 `npm run build:tools` 打出 zip 后提交到站点工具商店（`POST /api/tools/submit`），不进入 CI。

## 文件说明

| 文件 | 作用 |
| :--- | :--- |
| `deploy/auto-deploy.sh` | 自动检测 GitHub 更新、自举更新自身脚本、按需 `npm ci` / `npm run site:build`、重启服务、健康校验与失败自动回滚 |
| `deploy/start-site.sh` | 站点服务启动包装脚本（后续调整启动参数仅需 `git push`，无需改 systemd 单元） |
| `deploy/setup-server.sh` | 服务端一次性初始化脚本（克隆仓库、迁移已有反馈数据、配置 `/etc/7fa4-chat/{site,deploy}.env` 与 systemd 单元） |
| `deploy/7fa4-chat-site.service` | 官网 + 网页版 + 反馈后端的统一服务单元（`node site/server.js`） |
| `deploy/7fa4-chat-deploy.service` | 执行 `auto-deploy.sh` 的一次性任务单元 |
| `deploy/7fa4-chat-deploy.timer` | 定时器单元（开机 30s 后首次触发，之后每 1 分钟检查一次） |

## 以后如何零 SSH 上线新功能？

1. **修改网页版 / 官网功能**：
   - 修改 `src/renderer/**`（网页版与桌面端共用渲染层代码）：推送到 `main` 后服务器自动执行 `npm run site:build`，网页版经 staging 目录原子更新到 `site/public/web/`。
     `site:build` 包含两步：官网主页 → `site/public/`，网页版 SPA → `out/web` → `site/public/web/`。
   - 新增独立网页页面/子应用：把产物放进或构建到 `site/public/<模块名>/`，并修改 [scripts/web/build-site.mjs](../scripts/web/build-site.mjs)；`site/server.js` 自动支持子目录 `index.html` 路由与斜杠重定向。
   - 新增服务端 API：在 `site/server.js` / `site/<模块>.js` 中挂载路由并推送 `main`，服务器自动重启服务并校验健康状态。
2. **修改主进程（`src/main/**`、`src/preload/**`）**：只影响桌面端，服务器不会因此重建网页（`NON_WEB_ONLY_RE` 判定），但仍会重新拉取代码，桌面端由 GitHub Actions 发版。
3. **免 SSH 查看线上是否部署成功**：
   - 直接访问 `https://jx.7fa4.cn:8888/7fa4-chat/api/status`，可看到线上版本号、`commit` 短哈希、`deployedAt` 与 `webReady`（网页版产物是否就绪）。
   - 站点健康检查接口：`http://127.0.0.1:<PORT>/healthz`。

## 首次在服务器上启用

只需登录服务器执行一次初始化即可，之后日常更新只需 `git push origin main`：

```bash
# 1. 拉取仓库（若尚未克隆）
git clone https://github.com/for-fo-f-zsq/7fa4-chat.git ~/7fa4-chat
cd ~/7fa4-chat

# 2. 执行初始化（会保留并迁移旧反馈数据；5.1.0 不再需要反馈后台密码）
sudo bash deploy/setup-server.sh
```

初始化会写入：

- `/etc/7fa4-chat/site.env`（`root:<部署用户>`，640）：`HOST`、`PORT`、`GITLAB_BASE`、`GITLAB_PROJECT`、`OJ_BASE_URL`、`SITE_DATA_DIR`、`FEEDBACK_DIR`、`ADMIN_DATA_DIR`、`TOOLS_DATA_DIR`。
  - 5.1.0 已删除反馈后台「口令登录」（`POST /api/feedback/admin/login` → 404），`FEEDBACK_ADMIN_PASSWORD` 废弃；已有 `site.env` 中的该行可手动删除。
  - 真实数据位于 `site/data/`（不入库）；反馈附件与历史数据默认放在 `/var/lib/7fa4-chat/feedback`。
- `/etc/7fa4-chat/deploy.env`（644）：`REPO_DIR`、`REMOTE`、`BRANCH`、`SERVICE_NAME`、`PORT`、`HEALTH_URL`、`DEPLOY_PROXY`。
  - 若已有 `site.env` 使用非默认端口（如生产历史值 `5388`），脚本会沿用该 `PORT` 生成 `HEALTH_URL`，避免健康检查端口不一致。
- `/etc/sudoers.d/7fa4-chat-deploy`：仅允许部署用户免密执行 `systemctl restart 7fa4-chat-site`。

> **安全提示**：早期版本的 `scripts/deploy_to_server.py` 与 `site/feedback.js` 曾提交过明文凭据，现已移除。建议核对 `/etc/7fa4-chat/site.env` 中无遗留凭据，并定期更新 `jxoi` 账户密码。

## 增量构建与回滚策略

`auto-deploy.sh` 对比 `git diff --name-only <old> <new>` 仅执行必要步骤：

1. **依赖**：仅 `package-lock.json` 变化或 `node_modules` 缺失时执行
   `timeout 600 env ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --no-audit --no-fund`
   （跳过 100MB+ Electron 下载；超时且已有 `node_modules` 时降级继续，避免慢网络/`io_uring` 卡死整轮部署）。纯 `package.json` 版本号/脚本变更不再触发重装。
2. **网页构建**：`src/renderer/**`、`scripts/web/**`、`config/vite.web.config.mjs`、`site/**`、`resources/icon/**`、`resources/katex/**`、`package.json` 变化，或 `site/public/index.html` 缺失时，执行 `npm run site:build`（含官网 + 网页版两步），网页版经 staging 目录原子切换 `site/public/web/`；构建后校验 5 个关键产物文件。
3. **重启**：`site/**`、`CHANGELOG`、`assets/`、`deploy/**`、`package.json` 变化，或服务/接口不健康时，免密执行 `sudo -n systemctl restart 7fa4-chat-site`。
4. **健康校验**：轮询 `HEALTH_URL`（默认 `http://127.0.0.1:5300/healthz`）与 `/api/status` 的 `webReady`；失败则自动 `git reset --hard <old>`、按需重装依赖/重建网页，并恢复构建前 `site/public` 快照后重启。

### `auto-deploy.sh` 用法

```bash
bash deploy/auto-deploy.sh                # 正常增量部署（timer 每分钟调用）
bash deploy/auto-deploy.sh --force        # 强制走完整流程
bash deploy/auto-deploy.sh --dry-run      # 只打印计划，不改动仓库/服务
bash deploy/auto-deploy.sh --no-snapshot  # 跳过 site/public 构建前快照（不建议）
```

## 常用运维命令

```bash
# 查看站点服务日志
journalctl -u 7fa4-chat-site -f

# 查看自动部署日志
journalctl -u 7fa4-chat-deploy -n 50 --no-pager

# 查看定时器状态
systemctl list-timers 7fa4-chat-deploy.timer

# 手动触发一次立即检测 / 强制重部署
sudo -u jxoi bash /home/jxoi/7fa4-chat/deploy/auto-deploy.sh --force

# 部署前预检（不写任何状态文件）
sudo -u jxoi bash /home/jxoi/7fa4-chat/deploy/auto-deploy.sh --dry-run
```

## 与 CI 的分工

| 场景 | 负责方 | 说明 |
| :--- | :--- | :--- |
| 桌面端安装包（Windows/macOS/Linux/Android） | GitHub Actions `release.yml` | 打 `v*` tag 或手动触发；构建后发布到 GitLab Generic Package 并生成 `latest.yml`（含网页版信息不随桌面包发布） |
| 官网 + 网页版部署 | 服务器 `auto-deploy.sh` | 每次 `main` 更新后自动构建与发布，无需 CI 产物 |
| 工具包（tools/） | 开发者本机 `npm run build:tools` + 站点提交 | 打出的 zip 提交到站点工具商店（`POST /api/tools/submit`，审核通过后客户端从 `/api/tools/catalog` 获取），不进入应用 CI |
| CI 网页构建校验 | `release.yml` 的 `build-web` job | 独立 job 验证同 commit 可构建官网+网页版，不阻塞发布 |
