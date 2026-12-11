# 7FA4 Chat 官网与反馈服务 (site)

本项目为 **7FA4 Chat 官网**、**用户反馈系统** 与 **管理控制台** 的轻量 Node.js 服务端，同时负责托管 **网页端 (Web Client)** 静态构建产物。

## 目录结构

```
site/
├── server.js               # 官网与统一反向代理服务（端口 5300），负责静态资源 / 下载 / 页面路由
├── feedback.js             # 反馈功能核心逻辑（提交、列表、状态、删除、截图、个人备忘录）
├── tools-store.js          # 工具商店（作者提交 / 目录 / 下载 / 审核与下架）
├── admin-auth.js           # 后台身份层：OJ /chat/info 验证、管理员名单、审计日志、公告、备忘录
├── admin-api.js            # 管理控制台 API（/api/admin/*）：身份、概览、名单、审计、公告、备忘录
├── sponsors-store.js       # 赞助名单与赞赏码存储（原子写、仓库内置副本兜底）
├── public/                 # 静态托管资源根目录（由 npm run site:build 生成）
│   ├── index.html          # 官网主页
│   ├── style.css           # 官网 + 后台共用样式（Tailwind v4 构建产物）
│   ├── app.js              # 官网前端逻辑
│   ├── favicon.ico
│   ├── assets/             # 官网 / 反馈页 / 管理控制台构建产物（含 site-admin-*.js）
│   ├── feedback/
│   │   ├── index.html      # 意见反馈提交页（/feedback）
│   │   └── admin.html      # 管理控制台（/admin）
│   └── web/                # 网页版客户端部署目录（由 npm run build:web:site 同步产物）
├── data/                   # 运行时数据存储目录（不入库）
│   ├── feedback/           # 反馈数据（FEEDBACK_DIR 可覆盖）
│   │   ├── items.json      # 反馈列表数据
│   │   └── attachments/    # 用户提交的截图附件
│   ├── tools/              # 工具商店数据（TOOLS_DATA_DIR 可覆盖）
│   │   ├── catalog.json    # 已上架目录
│   │   ├── submissions.json# 待审 / 驳回的提交
│   │   ├── logs.json       # 工具商店自身审计日志
│   │   └── packages/       # 已上架工具包
│   └── admin/              # 管理控制台数据（ADMIN_DATA_DIR 可覆盖）
│       ├── admins.json     # 管理员名单 {"dev":[…],"admin":[…],"updatedAt":…}
│       ├── audit.jsonl     # 后台操作审计日志（逐行 JSON）
│       ├── announcement.json # 站点公告
│       └── memo-<uid>.json # 各管理员个人备忘录
│   └── (站点内容数据，SITE_DATA_DIR 可覆盖，默认即 site/data)
│       ├── sponsors.json   # 赞助名单 {"list":[{name,amount,date?}],"updatedAt":…}
│       └── donate-qr.png   # 赞赏码图片（上传 png/jpg，≤2MB；删除后写 donate-qr.deleted 标记）
└── README.md
```

> 站点、反馈、工具商店与管理 API 的联调测试已统一收拢至 [tests/site/local-check.js](../tests/site/local-check.js)（通过 `npm run site:test` 运行，内置 mock GitLab 与 mock 7FA4 OJ）。

## 身份与权限

后台**不再使用管理员口令**，每次请求直接验证 7FA4 OJ 登录态：

1. 取请求头 `Cookie`，转发 `GET ${OJ_BASE_URL}/chat/info`（默认 `http://127.0.0.1:5283`，3s 超时）；
2. OJ 返回 `{success:true,user:{id,…}}` 时取 `uid = user.id`，昵称取 `nickname || real_name || uid`；
3. 用 uid 查 `site/data/admin/admins.json` 得到等级：
   - `dev`（开发者）：可管理全部后台功能与管理员名单；初始仅 OJ UID **991**，且 991 永远不可被移除；
   - `admin`（管理员）：仅后台业务功能，不能进入「管理员管理」；初始仅 OJ UID **1**。
4. 名单在服务启动 / 读取时自愈：文件缺失或损坏会重建，并保证 991 始终存在于 dev 组；
5. OJ 不可达返回 503 JSON（页面提示「无法连接 OJ 验证身份」），不会导致服务崩溃。

`FEEDBACK_ADMIN_PASSWORD` 与 `fb_admin` cookie 相关的口令登录逻辑已彻底移除，`POST /api/feedback/admin/login` 返回 404。

## 核心职责划分

1. **官网 (Landing Page)**：
   - 托管在根路径 `/`。
   - `/api/downloads`：从 GitLab generic packages 获取最新多平台安装包的版本号、文件大小与 SHA256。
   - `/api/changelog`：更新日志（GitLab 优先、仓库 CHANGELOG 兜底）。
   - `/api/sponsors`、`/api/donate-qr`：赞助名单与赞赏二维码，**由后台维护**（见下方「赞助与赞赏」），不再依赖 GitLab；未维护时回退仓库内置副本 `resources/brand/`。
   - `/dl/<filename>`：流式转发安装包下载请求（支持 Range）。

2. **用户反馈系统 (Feedback System)**：
   - `POST /api/feedback`：提交反馈（开放式 CORS，供桌面端与网页端直接 POST）。
   - `GET /feedback`：独立反馈页。
   - `/api/feedback/admin/*`：列表 / 状态流转 / 删除 / 截图附件 / 个人备忘录（按 uid 隔离）。

3. **管理控制台 (Admin Console)**：
   - `GET /admin`：左侧导航式控制台（概览 / 反馈管理 / 工具审核 / 赞助与赞赏 / 审计日志 / 管理员管理[仅 dev] / 公告与备忘录）。
   - `/api/admin/*`：身份、概览统计、管理员名单、赞助名单与赞赏码、审计日志、公告、备忘录。
   - 审计日志追加写入 `site/data/admin/audit.jsonl`，覆盖反馈、工具审核、赞助内容与管理员变更等写操作。

4. **网页端宿主 (Web Client Host)**：
   - 托管于 `/web/`，优先读取 `site/public/web/`，未同步时回退到根目录 `out/web/`。

## 赞助与赞赏（站内维护）

「关于 → 赞助」页所需的赞助名单与赞赏码已从 GitLab 迁到站点自身维护，管理端任意管理员可编辑，客户端 / 网页端只读：

| 方法 | 路由 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/sponsors` | 公开 | `{success:true,list:[{name,amount}],updatedAt}`，`Cache-Control: no-cache` |
| GET | `/api/donate-qr` | 公开 | 赞赏码图片二进制（按上传格式 `image/png` / `image/jpeg`），`no-cache`；未上传时 404 |
| GET | `/api/admin/sponsors` | 管理员 | 后台完整列表（含 `date`、`exists`、`source`） |
| PUT | `/api/admin/sponsors` | 管理员 | body `{list:[{name,amount,date?}]}`，上限 200 条，数字金额自动补 `￥` |
| GET | `/api/admin/donate-qr` | 管理员 | 赞赏码元信息（格式 / 大小 / 落盘路径 / 来源） |
| POST | `/api/admin/donate-qr` | 管理员 | 上传：`{data:"data:image/png;base64,…"}` 或裸 `image/png` / `image/jpeg` 二进制，≤2MB |
| DELETE | `/api/admin/donate-qr` | 管理员 | 删除已上传赞赏码（写删除标记，避免回退到内置旧图） |

数据落盘（默认路径，`SITE_DATA_DIR` 可整体覆盖）：`site/data/sponsors.json`、`site/data/donate-qr.png`。写入使用「同目录临时文件 + rename」原子替换；JSON 损坏或图片缺失时回退仓库内置副本 `resources/brand/sponsors.json` / `donate-qr.jpg`。

生产环境 Caddy 使用 `handle_path /7fa4-chat/*` 剥离前缀，因此客户端调用的是外部地址：

- 赞助名单：`https://jx.7fa4.cn:8888/7fa4-chat/api/sponsors`
- 赞赏码：`https://jx.7fa4.cn:8888/7fa4-chat/api/donate-qr`

## 工具商店

工具包（`tools/*`）**不再走 CI / GitLab `TOOLS` 软件包发布**：作者在本地构建 zip 后，直接提交到本服务的
`POST /api/tools/submit`，由管理员审核或按规则直接发布。客户端从本服务目录下载。

### 作者提交流程

```bash
# 1) 本地构建：产出 dist-tools/packages/<id>/<version>.zip 与 dist-tools/tools.json
npm run build:tools
npm run build:tools -- --only math        # 只构建单个工具

# 2) 取开发者令牌（服务端未设置 TOOLS_ALLOW_DEV_TOKEN=0 时可用；生产环境可关闭）
curl -s -X POST https://jx.7fa4.cn:8888/7fa4-chat/api/tools/dev/token \
  -H 'Content-Type: application/json' -d '{"uid":<你的 OJ UID>}'
# -> {"ok":true,"uid":…,"name":…,"token":"<7 天有效>"}

# 3) 提交 zip（raw binary；也支持 multipart 或 base64 JSON）
curl -X POST https://jx.7fa4.cn:8888/7fa4-chat/api/tools/submit \
  -H "Authorization: Bearer <token>" \
  -H 'Content-Type: application/zip' \
  --data-binary @dist-tools/packages/<id>/<version>.zip
```

鉴权方式（`resolveDeveloper`）：`Authorization: Bearer <dev token>`、`X-Dev-Token: <token>`、
`Cookie: 7fa4_dev_token=…`，或浏览器已登录 7FA4 OJ 时的 `oj_session` cookie（`X-OJ-Uid` 仅在服务端允许时生效）。

### 提交契约

- 包内 `manifest.json` 必填 `id`（2–49 位 `[a-z0-9][a-z0-9_-]*`）、`name`、`version`（semver）、`author`（必须等于登录 uid）；
  `entry` 默认 `index.html`，且必须存在于 zip 内。
- 新 `id`：写入待审队列（`201`，同作者重复提交会顶掉旧待审）。
- 同作者已有工具且版本更高：直接发布（`200`）；版本未升：`400 version_not_increased`；占用他人 `id`：`409 id_conflict`。
- 服务端当前**不支持** `Idempotency-Key`；不确定是否提交成功时用 `GET /api/tools/my` 查询后再重试。

### 查询与审核

| 方法 | 路由 | 权限 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/tools/catalog` | 公开 | 已上架目录 `{ok,total,items:[{id,version,…}]}`，支持 `q` / `category` / `sort` |
| GET | `/api/tools/:id` | 公开 | 工具详情（含 readme/changelog） |
| GET | `/api/tools/:id/download` | 公开 | 下载已上架 zip（累计下载量） |
| GET | `/api/tools/my` | 作者 | 我的待审 / 已上架 / 已驳回 / 已下架列表 |
| GET | `/api/tools/admin/queue` | 管理员 | 待审队列与线上目录总览 |
| POST | `/api/tools/admin/:id/approve` | 管理员 | 审核通过并上架 |
| POST | `/api/tools/admin/:id/reject` | 管理员 | 驳回（必须带 `reason`） |
| POST | `/api/tools/admin/:id/takedown` | 管理员 | 下架 |
| POST | `/api/tools/admin/:id/restore` | 管理员 | 恢复已下架工具 |
| DELETE | `/api/tools/admin/:id` | 管理员 | 彻底删除工具 |

发布后 `scripts/release/verify-release.mjs` 会对比线上目录与本地 `tools/*/tool.json` 版本，缺失/落后只打告警，提醒作者补提交。

## 运行与测试

在仓库根目录下执行：

```bash
# 构建官网 + 反馈页 + 管理控制台产物（输出至 site/public/）
npm run site:build

# 启动服务（默认监听 127.0.0.1:5300；需本机有可用的 7FA4 OJ 才能登录后台）
npm run site:dev

# 自定义端口 / OJ 地址 / 数据目录
# PowerShell:
$env:PORT=8080; $env:OJ_BASE_URL='http://127.0.0.1:5283'; node site/server.js

# 运行本地联调检查（内置 mock GitLab + mock OJ，无需真实 OJ）
npm run site:test
```

本地查看后台：先登录 7FA4 OJ（浏览器持有 OJ cookie），再访问 `http://127.0.0.1:5300/admin`。
`npm run site:test` 自带 mock OJ，可用 cookie `uid=1` 模拟 admin、`uid=991` 模拟 dev。
