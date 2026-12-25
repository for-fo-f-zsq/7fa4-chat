简体中文 · [English](./README.en.md)

# 7FA4 Chat 官网、工具商店与管理服务（`site/`）

本目录托管 **7FA4 Chat 官网主页**、**官方工具商店（Tool Protocol v2）**、**用户反馈系统**、**管理控制台** 与 **网页版 PWA（`/web/`）**。服务端仅依赖 Node.js 内置模块（Node ≥ 18）。

## 模块化目录结构

```text
site/
├── server.js               # HTTP 服务入口（默认 127.0.0.1:5300），静态托管、页面路由与 API 分流
├── gitlab-client.js        # GitLab Generic Packages 客户端、TTL 缓存、下载清单聚合与 Range 流式转发
├── feedback.js             # 意见反馈系统（提交、截图附件、列表、状态流转、删除、个人备忘录）
├── admin-auth.js           # 后台身份层：OJ /chat/info 验证、管理员名单自愈、审计日志、公告、备忘录
├── admin-api.js            # 管理控制台聚合 API（/api/admin/*）
├── sponsors-store.js       # 赞助名单与赞赏码存储（原子写、仓库 resources/brand/ 兜底）
├── tools-store.js          # 工具商店门面与路由分发（委托给 site/tools/*）
├── lib/                    # 零依赖共享底层工具
│   ├── fs-store.js         # 原子写（tmp + rename）与 mtime 缓存串行 JSON 存储
│   ├── http.js             # 安全响应头、JSON/Text 输出、限长请求体解析与路径重写
│   ├── path-guard.js       # 路径穿越防护（safeJoin / safeStaticPath）
│   ├── semver.js           # SemVer 2.0.0 解析与预发布版本比较
│   └── zip.js              # 纯 JS ZIP 读写（仅依赖 zlib，含路径清洗与炸弹限制）
├── tools/                  # 工具商店子模块
│   ├── dev-auth.js         # 开发者令牌 HMAC 签发/校验、OJ Cookie 鉴权与管理审计辅助
│   ├── package.js          # ZIP 提取（raw / multipart / base64）、清单校验与公开摘要映射
│   ├── public-handlers.js  # 公开目录/详情/下载/图标与作者提交/查询
│   └── admin-handlers.js   # 待审队列、通过/驳回/下架/恢复/删除与统计汇总
├── web-src/                # 前端源码（React 19 + Tailwind CSS v4 + Motion）
│   ├── index.html          # 官网主页入口
│   ├── 404.html            # 404 页面入口
│   ├── feedback/           # 反馈页（index.html）与管理控制台（admin.html）入口
│   └── src/                # 主页组件（Hero / ScrollNarrative / BentoCapabilities / ArchitectureStrip / DownloadSection / ChangelogSection / SponsorsAndFaq / HorizonFooter）、ToolsStoreView 与 admin/ 控制台页面
├── public/                 # 构建产物根目录（由 npm run site:build 生成）
│   ├── index.html
│   ├── 404.html
│   ├── assets/             # 带 hash 的站点脚本、字体与样式产物
│   ├── feedback/           # 构建后的反馈页与管理控制台
│   └── web/                # 网页版 PWA 静态产物（由 build:web:site 同步）
├── data/                   # 运行时数据目录（不入库）
│   ├── feedback/           # FEEDBACK_DIR 可覆盖（items.json、attachments/）
│   ├── tools/              # TOOLS_DATA_DIR 可覆盖（catalog.json、submissions.json、logs.json、packages/、.secret）
│   ├── admin/              # ADMIN_DATA_DIR 可覆盖（admins.json、audit.jsonl、announcement.json、memo-<uid>.json）
│   ├── sponsors.json       # SITE_DATA_DIR 可覆盖
│   └── donate-qr.png       # SITE_DATA_DIR 可覆盖（.png / .jpg，≤2MB；删除后写入 donate-qr.deleted）
├── README.md
└── README.en.md
```

> 站点、反馈、工具商店与管理 API 的联调自检统一收拢在 [tests/site/local-check.js](../tests/site/local-check.js)，通过 `npm run site:test` 运行（内置 mock GitLab 与 mock 7FA4 OJ）。

## 核心职责

1. **官网（`/`）**
   - `GET /healthz`：健康检查，返回 `200 ok`。
   - `GET /api/downloads`：从 GitLab Generic Packages 聚合多平台安装包版本、大小与 SHA-256（不可达时可回退本地兜底清单）。
   - `GET /api/changelog`：更新日志（GitLab 优先，仓库 `CHANGELOG` 兜底）。
   - `GET /api/sponsors`、`GET /api/donate-qr`：站内维护的赞助名单与赞赏码（未维护时回退 `resources/brand/`）。
   - `GET /dl/<filename>`：白名单正则校验后流式转发安装包下载（支持 HTTP `Range`）。
   - 支持 `?weburl=<http(s) URL>` 查询参数覆盖「网页版」入口，指向自托管 Web PWA（默认 `https://jx.7fa4.cn:8888/7fa4-chat/web/`）。
   - `/tools` 重定向至 `?page=tools` 工具商店视图。

2. **网页版 PWA 宿主（`/web/`）**
   - 优先托管 `site/public/web/`，未同步时自动回退至仓库根目录 `out/web/`。
   - 配套开源自建后端见主仓库 [`server` 分支](https://github.com/for-fo-f-zsq/7fa4-chat/tree/server)。

3. **反馈系统（`/feedback` & `/api/feedback`）**
   - `POST /api/feedback`：免登录提交反馈（支持开放 CORS 与截图附件）。
   - `/api/feedback/admin/*`：列表、状态流转、删除、截图查看与按 `uid` 隔离的个人备忘录。

4. **管理控制台（`/admin` & `/api/admin/*`）**
   - 左侧导航式控制台：概览 / 反馈管理 / 工具审核 / 赞助与赞赏 / 审计日志 / 管理员管理（仅 `dev`） / 公告与备忘录。
   - 写操作追加审计至 `site/data/admin/audit.jsonl`。

## 身份与权限

管理后台**不使用口令登录**，每次请求直接转发 Cookie 验证 7FA4 OJ 登录态：

1. 转发 `Cookie` 至 `GET ${OJ_BASE_URL}/chat/info`（默认 `http://127.0.0.1:5283`，超时由 `OJ_TIMEOUT_MS` 控制）；
2. 根据 `user.id` 查询 `site/data/admin/admins.json`：
   - `dev`：最高权限，含管理员名单管理（内置 UID `991` 不可移除）；
   - `admin`：业务管理权限（初始 UID `1`）。
3. 文件缺失或损坏时自动重建并保留内置 `dev` UID `991`；OJ 不可达返回 `503 JSON`。

## 赞助与赞赏（站内维护）

| 方法 | 路由 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/sponsors` | 公开 | `{success:true,list:[{name,amount}],updatedAt}`，`no-cache` |
| GET | `/api/donate-qr` | 公开 | 赞赏码二进制（`image/png` / `image/jpeg`），未上传返回 `404` |
| GET | `/api/admin/sponsors` | 管理员 | 完整列表（含 `date`、`exists`、`source`） |
| PUT | `/api/admin/sponsors` | 管理员 | `{list:[{name,amount,date?}]}`，上限 200 条，纯数字自动补 `￥` |
| GET | `/api/admin/donate-qr` | 管理员 | 赞赏码元信息 |
| POST | `/api/admin/donate-qr` | 管理员 | 上传 data URL 或裸 PNG/JPEG 二进制（≤ 2MB） |
| DELETE | `/api/admin/donate-qr` | 管理员 | 删除并写入 `donate-qr.deleted` 标记 |

## 工具商店（Tool Protocol v2）

工具包（`tools/*`）采用 **Tool Protocol v2**（单一 `manifest.json` 作为唯一元数据来源），构建为纯静态 `.zip` 后通过 `POST /api/tools/submit` 提交至本服务，客户端直接从本服务目录下载与校验。

### 作者提交流程

```bash
# 1) 本地构建（产出 dist-tools/packages/<id>-<version>.zip）
npm run build:tools
npm run build:tools -- --only math

# 2) 获取开发者令牌（生产环境可设 TOOLS_ALLOW_DEV_TOKEN=0 关闭）
curl -s -X POST https://jx.7fa4.cn:8888/7fa4-chat/api/tools/dev/token \
  -H 'Content-Type: application/json' -d '{"uid":<你的 OJ UID>}'

# 3) 提交 ZIP（支持 raw binary / multipart / base64 JSON）
curl -X POST https://jx.7fa4.cn:8888/7fa4-chat/api/tools/submit \
  -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/zip' \
  --data-binary @dist-tools/packages/<id>-<version>.zip
```

鉴权支持：`Authorization: Bearer <dev token>`、`X-Dev-Token`、`Cookie: 7fa4_dev_token=…` 或已登录 OJ 的 `oj_session` cookie。

### 提交校验要点

- ZIP 根目录须含 `manifest.json`（必填 `id`、`name`、`version`、`author`；`entry` 默认 `index.html` 且须存在）。
- `id` 规则：`^[a-z0-9][a-z0-9_-]{1,48}$`；`version` 遵循 SemVer 2.0.0（含预发布优先级比较）。
- 新 `id` 进入待审队列（`201`）；同作者已有工具且版本严格递增直接发布（`200`）；版本未递增返回 `400`；占用他人 `id` 返回 `409`。
- `site/lib/zip.js` 校验路径安全性（拒绝 `..`、绝对路径、反斜杠）与解压总量上限。

### 查询与审核接口

| 方法 | 路由 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/tools/catalog` | 公开 | 已上架目录，支持 `q` / `category` / `sort` |
| GET | `/api/tools/:id` | 公开 | 工具详情（含权限、联网声明、SHA-256 清单、readme / changelog） |
| GET | `/api/tools/:id/download` | 公开 | 下载已上架 ZIP 并累计下载量 |
| GET | `/api/tools/my` | 作者 | 我的待审 / 已上架 / 已驳回 / 已下架列表 |
| GET | `/api/tools/admin/queue` | 管理员 | 待审队列与线上目录总览 |
| POST | `/api/tools/admin/:id/approve` | 管理员 | 审核通过并上架 |
| POST | `/api/tools/admin/:id/reject` | 管理员 | 驳回（必须带 `reason`） |
| POST | `/api/tools/admin/:id/takedown` | 管理员 | 下架 |
| POST | `/api/tools/admin/:id/restore` | 管理员 | 恢复已下架工具 |
| DELETE | `/api/tools/admin/:id` | 管理员 | 彻底删除工具 |

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `5300` | 监听地址与端口 |
| `GITLAB_BASE` | `http://127.0.0.1:9081` | GitLab 服务地址 |
| `GITLAB_PROJECT` | `886` | GitLab 项目 ID |
| `PKG_NAME` / `PKG_VERSION` | `7FA4-Chat` / `latest` | Generic Package 名称与版本 |
| `OJ_BASE_URL` | `http://127.0.0.1:5283` | 7FA4 OJ 登录态校验地址 |
| `OJ_TIMEOUT_MS` | `3000` | OJ 校验请求超时（最小 `300`） |
| `FEEDBACK_DIR` | `site/data/feedback` | 反馈数据与附件目录 |
| `TOOLS_DATA_DIR` | `site/data/tools` | 工具商店数据与包目录 |
| `ADMIN_DATA_DIR` | `site/data/admin` | 管理员名单、审计、公告与备忘目录 |
| `SITE_DATA_DIR` | `site/data` | 赞助名单与赞赏码目录 |
| `TOOLS_ALLOW_DEV_TOKEN` | 开启（设 `0` 关闭） | 是否允许 `/api/tools/dev/token` 与明文开发令牌 |
| `TOOLS_TRUST_OJ_HEADERS` | 关闭（设 `1` 开启） | 关闭开发令牌时是否信任上游注入的 OJ 请求头 |

## 本地开发、构建与测试

在仓库根目录执行：

```bash
# 完整构建（官网 React 产物 + 网页版 PWA 同步到 site/public/web/）
npm run site:build

# 仅构建官网主页 / 反馈页 / 管理控制台（输出到 site/public/）
npm run site:build:home

# 启动前端开发服务器（Vite）
npm run site:dev:ui

# 启动 Node 服务端（默认 http://127.0.0.1:5300）
npm run site:dev

# 运行站点联调自检（内置 mock GitLab 与 mock OJ，无需真实 OJ）
npm run site:test
```

PowerShell 自定义环境变量启动示例：

```powershell
$env:PORT=8080; $env:OJ_BASE_URL='http://127.0.0.1:5283'; node site/server.js
```

## 部署说明

- 生产环境通过反向代理（如 Caddy）挂载在 `/7fa4-chat/*` 下，使用 `handle_path /7fa4-chat/*` 剥离前缀后转发至 `127.0.0.1:5300`；服务内部同时兼容本地直访 `/7fa4-chat/web/`。
- 自动部署固定调用 `npm run site:build` 构建官网与 Web PWA 静态产物，配合 systemd 托管 `node site/server.js` 并以 `GET /healthz` 探活。
- 生产环境建议设置 `TOOLS_ALLOW_DEV_TOKEN=0`，并持久化挂载 `site/data/`（或通过 `*_DIR` 环境变量指向独立数据卷）。
- 对自托管后端用户，可在服务端根路径跳转时附带 `?weburl=<自建 PWA 地址>`，让官网「打开网页版」按钮直达对应实例。
