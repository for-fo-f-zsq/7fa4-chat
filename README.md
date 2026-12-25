# 7fa4-chat-server

[English](./README.en.md)

面向 **7FA4 Chat** 的自托管、**零外部运行时依赖**的 Node.js（`>=22.5.0`）+ 内置 `node:sqlite` 后端服务。

## 核心特性

- **零外部运行时依赖**：完全基于 Node.js 标准库（`node:http`、`node:sqlite`、`node:crypto`、`node:zlib` 等）实现。
- **内置 Web 客户端托管（`/web/`）**：从 `WEB_DIR` 托管静态 PWA 构建产物，支持 SPA 回退路由与静态资源长期缓存。
- **内置管理后台（`/admin`）**：支持用户、邀请码、群组、关注关系（Watch）、消息、文件、公告、工具包与审计日志管理；服务端品牌信息通过 `GET /api/public/info` 动态加载。
- **富媒体与 Range 分段传输**：流式上传配合 MIME 白名单校验，下载支持完整的 HTTP `Range` / `206 Partial Content` / `416`，满足音视频拖动播放需求。
- **Tool Protocol v2 工具商店**：纯 Node ZIP 校验（CRC32、ZIP-slip 路径穿越、符号链接及 zip-bomb 防护）、SemVer 2.0.0 校验、可选 SHA-256 逐文件校验与原子化目录更新。
- **默认安全加固**：异步非阻塞 `scrypt` 密码哈希、有界登录限流、CSRF `Origin`/`Referer` 校验、严格 CORS 白名单、安全响应头、WAL 模式 SQLite 迁移与优雅停机。

---

## 快速开始

### 方式一：Docker Compose（推荐）

```bash
cp .env.example .env
# 可选：编辑 .env（例如 SERVER_NAME、REGISTRATION_MODE、ADMIN_BOOTSTRAP_USER/PASS）

# 提前创建宿主机数据目录，并匹配容器内非 root node 用户（UID/GID 1000）
mkdir -p data/uploads data/packages
chown -R 1000:1000 data

docker compose up -d
curl -fsS http://127.0.0.1:8090/healthz
```

如需同时托管 Web 客户端（PWA），请将构建产物放入 `./web/`，并在 [docker-compose.yml](docker-compose.yml) 中取消 `./web:/app/web:ro` 挂载注释。

### 方式二：直接运行 Node.js（`>=22.5.0`）

```bash
cp .env.example .env
# 导出环境变量，或使用 config.json：
cp config.example.json config.json

npm start
```

验证服务健康状态：

```bash
curl -fsS http://127.0.0.1:8090/healthz
curl -fsS http://127.0.0.1:8090/readyz
```

### 方式三：systemd（Linux）

```bash
sudo useradd --system --home /opt/7fa4-chat-server --shell /usr/sbin/nologin chatuser
sudo mkdir -p /opt/7fa4-chat-server/data /opt/7fa4-chat-server/web
sudo cp -r . /opt/7fa4-chat-server/
sudo cp /opt/7fa4-chat-server/.env.example /opt/7fa4-chat-server/.env
sudo chown -R chatuser:chatuser /opt/7fa4-chat-server
sudo chmod 600 /opt/7fa4-chat-server/.env

sudo cp deploy/7fa4-chat-server.service /etc/systemd/system/7fa4-chat-server.service
sudo systemctl daemon-reload
sudo systemctl enable --now 7fa4-chat-server
sudo systemctl status 7fa4-chat-server
```

---

## 反向代理配置

生产环境请始终在反向代理层终结 TLS，并保持 Node 服务监听 `HOST=127.0.0.1`。同时设置：

```env
TRUST_PROXY=true
COOKIE_SECURE=auto
```

### Caddy（自动 HTTPS）

将 [deploy/Caddyfile.example](deploy/Caddyfile.example) 复制为 `/etc/caddy/Caddyfile`，将 `chat.example.com` 替换为你的域名后重载 Caddy：

```bash
sudo systemctl reload caddy
```

### Nginx

将 [deploy/nginx.conf.example](deploy/nginx.conf.example) 复制为 `/etc/nginx/sites-available/7fa4-chat-server`，替换 `chat.example.com` 与 TLS 证书路径，启用站点并重载 Nginx：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

两份模板均已配置：
- `64MB` 请求体上限（匹配默认的 `TOOL_MAX_ZIP_BYTES`）。
- 无缓冲流式转发与 `Range` / `206 Partial Content` 透传，保障移动端与 Safari 音视频拖动播放。
- 正确转发 `X-Forwarded-For` 与 `X-Forwarded-Proto`。

---

## 配置项

配置按以下优先级覆盖：

`内置默认值` < `config.json`（或 `CONFIG_PATH`） < `环境变量`

配置模板见 [.env.example](.env.example) 与 [config.example.json](config.example.json)。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址（Docker 中为 `0.0.0.0`）。 |
| `PORT` | `8090` | 监听端口。 |
| `SERVER_ID` | `self-hosted` | 通过 `/api/public/info` 与 `/chat/info` 暴露的服务端标识。 |
| `SERVER_NAME` | `7FA4 Chat Server` | 客户端与管理后台显示的服务器名称。 |
| `SERVER_DESCRIPTION` | `""` | 可选的服务器简介。 |
| `DATA_DIR` | `./data` | SQLite 数据库、上传文件与工具包根目录。 |
| `WEB_DIR` | `./web` | 静态 Web 客户端（PWA）构建产物目录。 |
| `ROOT_REDIRECT` | `/web/` | `GET /` 的跳转目标（设为空字符串可禁用跳转）。 |
| `REGISTRATION_MODE` | `closed` | 注册策略：`closed`（关闭）、`invite`（邀请码）或 `open`（开放）。 |
| `DEFAULT_GROUP_TITLE` | `General` | 自动创建的默认群组名称。 |
| `ADMIN_BOOTSTRAP_USER` | `""` | 可选的启动引导管理员用户名（幂等创建）。 |
| `ADMIN_BOOTSTRAP_PASS` | `""` | 引导管理员密码（绝不写入日志）。 |
| `SESSION_TTL_DAYS` | `30` | 会话有效期（天）。 |
| `COOKIE_SECURE` | `auto` | `auto`（根据 HTTPS 自动判断）、`true` 或 `false`。 |
| `LENGTH_LIMIT` | `102400` | 单条消息最大字节数。 |
| `FILE_LIMIT` | `10485760` | 单个文件上传大小上限（字节，默认 10 MiB）。 |
| `TOOL_MAX_ZIP_BYTES` | `67108864` | 工具包 ZIP 上传大小上限（字节，默认 64 MiB）。 |
| `TOKEN_MAX` | `100` | 滑动窗口内允许的最大聊天令牌数。 |
| `TOKEN_WINDOW_SEC` | `60` | 聊天限流滑动窗口时长（秒）。 |
| `TIME_LIMIT` | `2400` | 消息编辑/撤回时间窗口（秒）。 |
| `ENFORCE_DM_WATCHES` | `false` | 是否要求接收方先关注发送方才能发起私聊。 |
| `ANON_TOOL_CATALOG` | `true` | 是否允许匿名访问 `GET /api/tools/catalog`。 |
| `LEGACY_MD5_COMPAT` | `true` | 是否兼容提交 `md5(password + 'syzoj2_xxx')` 的旧版客户端。 |
| `CORS_ALLOWED_ORIGINS` | `""` | 逗号分隔的跨域白名单（留空表示仅同源）。 |
| `TRUST_PROXY` | `false` | 是否信任代理转发的 `X-Forwarded-For` / `X-Forwarded-Proto`。 |
| `ENABLE_TOOLS` | `true` | 是否启用 Tool Protocol v2 工具目录与下载。 |
| `ENABLE_ADMIN` | `true` | 是否启用 `/admin` 管理后台及 `/api/admin/*` 接口。 |
| `ENABLE_WEB` | `true` | 是否启用 `WEB_DIR` 在 `/web/` 下的静态托管。 |
| `LOGIN_RATE_MAX` | `10` | 窗口期内单个 IP/用户名的最大登录尝试次数。 |
| `LOGIN_RATE_WINDOW_SEC` | `600` | 登录限流窗口时长（秒）。 |

---

## 用户与邀请码管理 CLI

可直接通过命令行工具操作 SQLite 数据库中的用户与邀请码：

```bash
# 创建用户（无回显交互式输入密码）
npm run users -- create alice --nickname "Alice"
npm run users -- create admin --admin --nickname "Admin"

# 通过标准输入或环境变量非交互式传入密码
printf '%s\n' "$SECRET" | node scripts/manage-users.mjs create bob --password-stdin
USER_PASS="$SECRET" node scripts/manage-users.mjs passwd bob

# 权限与封禁管理
node scripts/manage-users.mjs promote alice
node scripts/manage-users.mjs demote alice
node scripts/manage-users.mjs ban bob --days 7
node scripts/manage-users.mjs unban bob
node scripts/manage-users.mjs delete bob
node scripts/manage-users.mjs list

# 邀请码管理（用于 REGISTRATION_MODE=invite）
node scripts/manage-users.mjs invite-create --max-uses 5 --days 30 --note "Batch A"
node scripts/manage-users.mjs invite-list
node scripts/manage-users.mjs invite-delete <CODE>
```

---

## 连接客户端

- **Web 客户端（PWA）**：访问 `https://<your-domain>/web/`（同源请求 `/api/*` 与 `/chat/*`）。
- **桌面端 / 移动端客户端**：在服务器设置中添加 `https://<your-domain>`，客户端通过 `GET /api/public/info` 与 `GET /chat/info` 自动获取能力与限制。
- **管理后台**：访问 `https://<your-domain>/admin`，使用管理员账号（`is_admin=1`）登录。

---

## API 与 Tool Protocol v2 概览

| 模块 | 接口 |
| --- | --- |
| 健康检查 | `GET /healthz`（数据库存活）、`GET /readyz`（数据库与可写数据目录） |
| 服务发现 | `GET /api/public/info`、`GET /chat/info` |
| 认证 | `POST /api/login`、`POST /api/register`、`POST /logout`（兼容 `GET /logout`） |
| 消息与关系 | `GET /chat/users`、`GET /chat/chat`、`POST /chat/chat`、`GET /chat/target-times`、`POST /chat/group`、`POST /user/:id/friend/json`、`POST /user/:id/edit`、`GET /notices`、`POST /notice/:id/:field/:val`（`checked\|noticed\|confirm\|read`，`1\|0`；兼容旧版 `GET`） |
| 文件 | `POST /api/files`（流式上传）、`GET/HEAD /api/files/:id`（32 位小写十六进制 ID，支持 `Range` / `206` / `416`） |
| 工具商店 v2 | `GET /api/tools/catalog`、`GET /api/tools/:id`、`GET/HEAD /api/tools/:id/download` |
| 管理后台 | `/admin`、`/api/admin/*`（含 `POST /api/admin/logout`、用户、邀请码、关注关系、群组、消息、文件、公告、工具包、审计日志与配置摘要） |

### Tool Protocol v2 工具包

管理员可上传包含 `manifest.json`（`manifestVersion: 2`，兼容 v1）的 `.zip` 工具包。上传时服务端会执行以下校验：
- ZIP 中央目录完整性与 CRC32 校验
- ZIP-slip 路径穿越、符号链接及 zip-bomb（单文件、总大小与压缩比）防护
- SemVer 2.0.0 版本号校验与规范粒度权限校验（支持单调递增版本校验，管理员可通过 `force` 覆盖）
- 当 `manifest.files` 声明了文件清单时，执行逐文件 SHA-256 校验（及可选字节大小校验）

---

## 备份与恢复

### 在线备份（服务运行期间可安全执行）

通过 SQLite `VACUUM INTO` 创建一致性快照，并将 `uploads/` 与 `packages/` 复制到带时间戳的目录（或自定义 `destDir`）：

```bash
npm run backup -- backup
# 或指定目标目录：
node scripts/backup.mjs backup ./backups/2026-12-25
```

### 恢复

请先停止服务，使用 `--force` 校验并恢复备份目录，然后再重启服务：

```bash
# systemd
sudo systemctl stop 7fa4-chat-server
node scripts/backup.mjs restore ./backups/2026-12-25 --force
sudo systemctl start 7fa4-chat-server
```

---

## 安全说明

- 生产环境请务必部署在 HTTPS 反向代理后，并配置 `TRUST_PROXY=true` 与 `COOKIE_SECURE=auto`。
- 位于本地反向代理后方时，保持 `HOST=127.0.0.1`。
- 切勿提交 `.env`、`config.json`、`data/`、`backups/` 或任何 TLS 私钥。
- 私有部署建议将 `REGISTRATION_MODE` 设为 `closed` 或 `invite`。
- 漏洞上报与运维加固指南见 [SECURITY.md](SECURITY.md)。

## 开源许可

[MIT](LICENSE)
