# 5.0.0 工作盘点（Tauri 版）— Electron 回迁对照清单

> 用途：记录 2026-12-04 ~ 12-11 期间「7FA4 Chat 5.0.0（Tauri 1.8 + Rust）」对软件本体做的全部实质改动，
> 作为回迁 Electron 时的施工图。**本文只盘点「做了什么、在哪、怎么验收」，不预设回迁方案。**
>
> - 基线：`7e0f063` = Electron 4.0.3 最后一个提交（保留在 `electron` 分支 / `D:\projects\7fa4-chat-electron`）
> - 5.0.0：tag `v5.0.0` → `80bc040`；`git diff --stat 7e0f063..HEAD` = **1537 个文件，+127,244 / −21,041 行**
> - 平台现状：Win10/11（Tauri + WebView2）、Linux（Tauri + 自带 WebKitGTK 2.38.6）、macOS（配置存在、未实机验证）、
>   网页版（纯浏览器轻客户端）、Android（Kotlin 原生壳 + Rust core，5.0.0 未随桌面端发版）

---

## 0. 速览：改动分三类

| 类别 | 含义 | 涉及工作项 |
| :--- | :--- | :--- |
| **A. 外壳无关，可直接搬** | 纯前端 / 站点 / 工具包 / 脚本 / 文档 / 测试，不依赖 Tauri 或 Electron | 前端 UI、网页版引擎、工具包与商店前端、官网与反馈、发布脚本、文档、单测 |
| **B. 逻辑迁移** | 业务逻辑在 Rust，回 Electron 需换承载方式（Node 主进程 / Rust sidecar / N-API），**语义与契约可原样保留** | OJ 引擎、本地存储、工具宿主运行时、自动更新器、原生能力、ToolRuntime |
| **C. 平台专属，Electron 下换实现或丢弃** | 由 Tauri 提供或专为 Tauri 写的东西 | `src-tauri/` 全部壳代码、shim 注入、webkit238、NSIS 定制、Tauri 配置/打包、`crates/7fa4-android-jni` 的桌面接入部分 |

> 关键结构性事实：**Rust 核心 `crates/7fa4-core` 从设计起就是「壳无关」的**——它通过 `HostShell` trait 抽象宿主
> （`crates/7fa4-core/src/shell.rs`，Android 用 JNI 接入、桌面用 Tauri 接入）。因此回 Electron 时引擎本身
> **不需要重写语义**，只需要换一种承载方式（推荐 ①Rust sidecar 进程 ②N-API 绑定），数据目录与文件格式不变。

---

## 1. 工作项清单

### 1.1 OJ 引擎「搬进后端」（最大的一块）

**改动**：4.0.3 的消息轮询/拉取/发送/群操作/排行等网络逻辑都在渲染层（浏览器直连 OJ，受 CORS/证书限制）。
5.0.0 把它们全部下沉到进程内后端，渲染层只消费 RPC 与事件。

- 代码：`crates/7fa4-core/src/oj/**`（client/cookie/auth/info/messages/send/group/notices/ranklist/targets）、
  `crates/7fa4-core/src/engine/**`（scheduler/state/status/sync/events）、`crates/7fa4-core/src/rpc.rs`、
  `src-tauri/src/rpc.rs`（薄分发）、`src-tauri/src/lib.rs`。
- 行为要点（均已实现并有测试）：
  - 引擎独立线程 + `current_thread` tokio runtime；tick 默认 1s：`target-times` 增量拉取（翻页、同秒补拉、回填上限）
    → `info`(60s)/`token`(15s)/通知(60s) 按 due 调度。
  - 首启无基线时按旧语义全量拉一次（user/send_user/group，`take=100` 自动翻页），基线落
    `data_dir/engine-baselines.json`；二次启动只补增量，<1s 就绪。
  - 会话失效状态机 `session_valid=false` → 有保存口令时自动重登（冷却 10min/30min），事件 `oj-relogin`。
  - 事件契约（`ENGINE_EVENT_NAMES`）：`oj-status` `oj-info` `oj-chats`(带单调 `seq`) `oj-initial-done`
    `oj-token` `oj-notices` `oj-notice-updated` `oj-relogin` `oj-error`。
  - 图片代理 `image-proxy`（Rust 侧拉取转 data URL，限 http/https、拒内网、16MB/20s 上限）；
    `oj-ranklist` 在 Rust 解析 HTML（fixtures：`crates/7fa4-core/tests/fixtures/ranklist_*.html`）。
- 验收：`cd src-tauri && cargo test` → 222 passed / 3 ignored（含 `engine_test.rs` 的 mock OJ axum 服务、
  `contract.rs` 契约测试、`architecture.rs` 禁止 core 依赖 tauri）；clippy 少量历史 warning。
- 回迁建议：引擎语义以 `crates/7fa4-core` 为唯一规格；Electron 侧**不要重写网络逻辑**，优先：
  ① `7fa4-core` 编成 sidecar（保持 RPC/事件协议，主进程转发）或 ② N-API 嵌入。若必须用 JS 重写，
  `crates/7fa4-core/tests` 可直接当移植规格；`src/engine/bridge.js` + `src/engine/apply.js` 的契约不要动。

### 1.2 本地存储（`data.db` 字节兼容）

- `src-tauri/src/storage.rs` ↔ `crates/7fa4-core/src/storage.rs`：`rusqlite`（WAL）+ AES-256-GCM v2 信封
  `{v:2,iv,tag,data}`，口令 `7fa4-chat::userdata::v2`；表 `kv/messages/convos/prefs`；分页/导入导出。
  **与 Electron 4.0.3 二进制兼容**（旧数据可直接复用），`kv.data-key-ver` 不符才整库重建。
- `setting.7c`：设置；登录口令 `enc7f:` 前缀加密，安全存储不可用时降级明文并告警（`src-tauri/src/settings.rs`）。
- `users.7c`：内置用户库静态资源（`public/users.7c`，从 `src/renderer/public/users.7c` 迁移）。
- `webstore.json`（`crates/7fa4-core/src/webstore.rs`）：把 `localStorage` 白名单键落盘，`document-start`
  由注入脚本恢复；旧 `http://127.0.0.1:*` origin 的存储做历史迁移。
- 回迁建议：若 sidecar 方案 → 零改动（同一 `data_dir`）；若 JS 重写 → **必须保持同样的文件与信封格式**，
  4.0.3 `electron` 分支 `src/main/storage.js` 就是原始实现，可直接对照。

### 1.3 渲染层桥接（`window.api` / bridge / apply）

- `src/platform/tauri-api-methods.js`：**89 个 `window.api` 方法的权威清单**（文件注释里的 76 是旧数字，
  以 `API_METHODS` 数组为准），含 kind（invoke/send/subscribe/cache/listener）与 rpc 名。
- `src-tauri/shim/api-shim.src.js`（源，30.7KB）→ `scripts/tauri-shim/build-shim.mjs` 打包成
  `src-tauri/shim/api-shim.js`，由 Tauri `initialization_script` 注入；`scripts/tauri-shim/test-shim.mjs`
  共 402 条断言。
- 通信语义：渲染层 `invoke('rpc', {method,args})` / `event.listen`；`src/engine/bridge.js` 封装
  `EngineRpcError`、超时、事件分发；`src/engine/apply.js` 是**唯一状态落库点**（桌面/网页共用）。
- 回迁建议：Electron 4.0.3 的 `src/preload/index.js`（旧 `contextBridge.exposeInMainWorld('api', …)`）是
  现成底座；以 89 条清单为准补齐/裁剪，`bridge.js`/`apply.js` 原样保留。注意新增 API：webstore 导出、
  tool store、更新状态、engine 控制（`oj-*`）、site-notice、计时悬浮窗等。

### 1.4 工具平台 TP2（协议 + 工具包 + 官方商店 + 后台）

**协议**：`docs/tools/工具开发协议.md`（23.3KB，正式规范：包格式 `.zip`/目录、`manifest.json` schema、
独立源与 per-tool CSP、权限分级、握手 `tool:init`+端口、RPC/事件帧、`window.tool7fa4` SDK、
商店/本地导入/审核状态机）；`tools/README.md` 是 20 行上手文档。

- 工具包：`tools/` 下 5 个独立静态包（无 Node、无归档）：
  `calculator 1.2.0`、`graph_editor 1.2.2`、`image 1.2.0`、`markdown 1.2.0`、`math 1.1.0`；
  共享层 `tools/shared/`（`sdk.js`、`bridge-client.js`、composables、CSS 主题/组件、Font Awesome 本地化、`utils/*`）。
  构建：`scripts/tools/build-tools.mjs` + `vite.tools.config.mjs` + `scripts/tools/zip-util.mjs`，
  产物 `dist-tools/<id>/<version>/` 与 `dist-tools/packages/<id>-<version>.zip`。
- 宿主侧：`crates/7fa4-core/src/tools.rs`（清单/下载/校验/原子安装/本地静态服务）、
  `src-tauri/src/windows.rs` 工具宿主窗、`src/views/ToolsView.vue`、`src/views/ToolStoreView.vue`、
  `src/components/panels/SettingsToolsPanel.vue`、`src/composables/modals/useToolsManager.js`、
  `src/components/tools/ToolCard.vue`。
- 商店与审核：`site/tools-store.js`（catalog/index/提交/审核）、`site/web-src/src/components/ToolsStoreView.jsx`、
  `site/web-src/src/components/admin/AdminToolsPage.jsx`；客户端 `crates/7fa4-core/src/webstore.rs` 与
  `crates/7fa4-core/src/updates.rs` 拉取商店目录/详情。
- 回迁建议：①协议、工具包、商店前端/后台 100% 可复用（A 类）；②**桌面工具宿主运行时**是平台相关部分
  （4.0.3 用 `tool://` + `src/main/tool-windows.js`；5.0.0 用本地 HTTP 端口 + 无 Node iframe）。
  Electron 下推荐保留「独立源 + iframe + 权限路由」模型：Electron 支持自定义 protocol 与 `webPreferences`
  隔离，可复用 5.0.0 的宿主逻辑（`tools.rs` 若 sidecar 化则端口服务可直接用）。

### 1.5 网页版（轻客户端）

- `docs/web-design.md`：与桌面共用同一套 Vue 前端，只在「引擎层」分叉——
  `src/engine/bridge.js` 在 web 构建下改走 `src/engine/web-engine.js`（浏览器内 fetch 同源 OJ，
  回灌与 Rust 引擎**完全一致的 `oj-*` 事件**），`src/platform/web-api.js` 是 `window.api` 的浏览器实现，
  `src/platform/web-bootstrap.js` 做启动引导；构建 `scripts/web/build-web-app.mjs` → `out/web/`，
  部署到 `site/public/web/`（`site/server.js` 的 `/web/*`），线上 `https://jx.7fa4.cn/7fa4-chat/web/`。
- 行为：首屏不拉历史（仅 `info` + `target-times` 建基线）、打开会话 30 条、上滑 30/100 翻页、
  会话失效走横幅、隐藏工具入口+下载入口、无 IndexedDB/工具/自动更新（降级清单见文档）。
- 回迁建议：**与 Electron 无关，原样保留**（它证明「同一前端 + 可替换引擎实现」可行，也正是回迁的理论依据）。

### 1.6 自动更新（GitLab generic feed）

- `src-tauri/src/updater.rs`：读 GitLab 项目 886 generic 包 `latest.json`
  `{version,sha256,size,url}` + 目录包；检查/下载/安装进度走 `update-status` 事件；
  AppImage/目录包交 `src-tauri/launcher/install-update.sh`（等旧进程退出、切换版本目录、exec）；
  非 AppImage/缺脚本 → `{status:"manual-required", url}` 提示手动下载（**不静默失败**）。
- 发布辅助：`scripts/release/make-latest-json.mjs`、`collect-artifacts.mjs`、`release-assets.mjs`、
  `publish-gitlab.mjs`（幂等：先传后删、保留旧包直到新包完整）、`verify-release.mjs`。
- 回迁建议：Electron 有 `electron-updater`（NSIS/AppImage 原生），但 feed 结构不同（需要 `latest.yml`）。
  两条路：①把 5.0.0 的 `updater.rs` 逻辑移植到主进程 JS（GitLab generic 格式保持，官网下载页/服务器不变）；
  ②改用 electron-updater generic provider，并在发布脚本里生成 `latest*.yml`（5.0.0 的 collect/publish 脚本可复用）。

### 1.7 窗口、原生能力、单实例

- `src-tauri/src/main.rs`（装配/注入/托盘/单实例/工具端口）、`windows.rs`（主窗 + 计时悬浮窗 + 站内通知窗 +
  工具宿主窗）、`interaction.rs`（无边框拖拽/边缘缩放：Windows `WM_NCLBUTTONDOWN`、Linux
  `gdk_window_begin_resize_drag`）、`native.rs`（剪贴板/通知/对话框/下载/导出 PNG/外链/自启/相机）。
- 行为：`wake-port` 单实例唤起；Windows AUMID 通知点击回传 `notif-click`；相机（Windows 拉起系统相机并轮询
  Pictures/Camera Roll，兼容 OneDrive 重定向）；**Linux 不启用托盘**（避免 NOILinux 缺 appindicator 库）。
- 回迁建议：4.0.3 的 `src/main/index.js` + `tool-windows.js` 已具备同类能力（含 DWM 圆角/边框修复），
  以 `electron` 分支为底座复制，再对照 5.0.0 新增能力（更新状态事件、engine 控制、站点通知窗、计时窗）。

### 1.8 Linux 分发（自带 WebKitGTK）

- 系统 WebKitGTK 2.28.3 无法升级/无 sudo/无外网 → 包内自带 `webkit238/`（2.38.6 抽出、解包约 89MB），
  启动器注入 `LD_LIBRARY_PATH`、`WEBKIT_DISABLE_COMPOSITING_MODE=1`，不改系统目录。
- 脚本：`scripts/tauri/prepare-webkit238.sh`、`package-linux.sh`、`verify-linux-package.sh`、
  `appimage-repack.py`、`integrate-linux-appimage.sh`；`src-tauri/launcher/*`。
- 回迁建议：Electron 自带 Chromium，**这套全部不再需要**；但 Linux 打包（deb/AppImage）仍要做，用
  electron-builder 即可。

### 1.9 Android（Kotlin 原生壳 + JNI）

- `android/`：`App/MainActivity/WebViewHost/Bridge/NativeBridge/NativeEngine`（引擎线程）、
  `SyncService`（前台同步）、`Notifier/BadgeGateway`、`CameraGateway/ClipboardGateway/FileGateway/
  ShareGateway/InsetsGateway`、`ToolActivity/ToolWindowManager`、`UpdateInstaller`、`logic/*`（纯逻辑单测）；
  `crates/7fa4-android-jni` 提供 JNI 层，`src-tauri` 不参与。
- 设计文档：`docs/android-design.md`（21.3KB，含 HostShell 契约 27 条、启动时序、测试策略）。
- 回迁建议：**这套与桌面外壳无关，可独立保留**（若 Rust core 保留即可继续构建）；`electron` 分支的
  Capacitor Android 已废弃（`android/` A34/D44 大改，根 `capacitor.config.json` 删除）。

### 1.10 官网 / 反馈 / 管理后台 / 工具商店服务

- `site/server.js`（Node 服务）：官网静态、`/feedback`、`/web/*`（网页版）、`/dl/*`（流式下载）、
  `/api/downloads`（多端安装包聚合）、`/api/status`（部署状态/版本/commit）、`/api/changelog`、
  `/api/sponsors`、工具商店 API、管理后台 `/admin`。
- 新增：`site/admin-api.js`、`site/admin-auth.js`、`site/sponsors-store.js`、`site/tools-store.js`、
  `site/data/admin/admins.json`；前端 `site/web-src/src/components/admin/*`（公告/反馈/赞助/工具/审计/管理员
  /概览 7 个页面 + AdminUI/AdminApi），公开页新增 `ToolsStoreView.jsx`、`ToolsAdminTab.jsx`。
- 服务器自动部署：`deploy/auto-deploy.sh` 升级（git 拉取 → 增量 npm ci（按 lockfile 变化、限时降级）→
  `build:web:site` → `build-site-home` → 平滑重启 `7fa4-chat-site`；`.deploy-meta.json` 记录 commit/deployedAt；
  systemd timer 每分钟触发、失败回滚；`/api/status` 由部署脚本回写）。见 `deploy/README.md`。
- 回迁建议：与桌面外壳无关，**全部复用**。

### 1.11 CI / 发布流水线

- `.github/workflows/release.yml`（20.5KB）重写：`preflight`（版本/CHANGELOG 校验）→ `test`（前端单测 +
  cargo test）→ `build`（Windows x64/arm64 NSIS+便携 zip；macOS x64/arm64 dmg）→ `build-linux`
  （ubuntu-22.04 + ubuntu:20.04 容器，x64）→ `build-linux-arm64`（ubuntu-22.04-arm 原生）→ `build-android`
  （APK）→ `release-github`（softprops 上传 14 资产）→ `release-gitlab`（发布到 886 generic 包 + Release 链接）。
- 脚本：`scripts/release/{collect-artifacts,release-assets,make-latest-json,publish-gitlab,verify-release}.mjs`；
  删除了旧 `tools.yml`（工具发布改为作者本地构建提交官网商店）。
- 回迁建议：Electron 用 electron-builder，job 结构要重写（产物名/`latest*.yml`/签名），但**发布脚本、
  资产清单、GitHub/GitLab 分发、自动部署链路可复用**；4.0.3 `electron` 分支的 release.yml 是 Electron 版底座。

### 1.12 前端 UI / 交互改动（A 类为主）

- 目录迁移：`src/renderer/src/**` → `src/**`（260 个 rename），入口 `src/renderer/index.html` → 根
  `index.html`、`site-notice.html`、`tool-window.html`；`src/engine/{bridge,apply,web-engine,diagnostics}.js`
  为新增；`src/platform/*` 新增；`src/css/app-frame.css`、主题新增/调整。
- 新增页面/组件：`src/views/ToolsView.vue`、`src/views/ToolStoreView.vue`、
  `src/components/panels/SettingsToolsPanel.vue`（两栏：已安装/开发者操作）、`useToolsManager.js`（可更新徽标、
  全部更新、新增权限确认、上次检查时间）、`src/components/tools/ToolCard.vue`、`src/composables/chat/usePollingSync.js`
  （对齐引擎事件）、`src/components/modals/AnnouncementModal.vue`（5.0.0 六页公告）、`src/ui/overlayStack.js`、
  `src/markdown/luogu-theme.css`。
- 交互修复：桌面窗口圆角/边框 Win10/11 一致、网页版顶部空白/加载遮罩卡死、Android 窄屏返回一帧、
  工具列表长按拖动、Graph Editor 触摸拖动、更新页版本/日志显示、公告页高度与标题去重、按钮灰态可点性、
  副标题字号统一、下载入口移到导航最后。
- 回迁建议：**整目录搬**；需要重接的只有 `window.api`（89 方法）与平台判断（`src/utils/env.js` 的
  `isDesktopShell()/isWebBrowser()` 等）。

### 1.13 素材 / 体积 / 版本

- 表情：`public/qqface/` 由 312 个 APNG 改为 **312 个 AVIF**（CI 里用 Pillow 转码、帧时长保留；测试
  `tests/unit/test-qqface.mjs` 校验 AVIF 魔数/`ispe` 尺寸/下载）；体积显著下降（具体数值见 CHANGELOG/构建日志）。
- 品牌资源单一来源：`resources/app-icon.png`、`resources/brand/{donate-qr.jpg,sponsors.json}`；
  `npm run icons` → `scripts/frontend/sync-icons.mjs` 派生各端图标。
- 体积对比（Windows x64）：Electron 4.0.3 安装包 142.2MB / 便携 zip 176.8MB；
  Tauri 5.0.0 exe 31.3MB / 便携 zip 30.2MB。
- 版本：`package.json` 5.0.0；`build.rs` 注入版本；`CHANGELOG` 5.0.0 条目（10 条）。

### 1.14 测试 / 文档

- 测试：`npm test` = `check:sfc`（87 断言）+ `check:css`（262）+ `test:md` + `test:scroll` + `test:notify` +
  `test:release`（42）+ `test:tools`；新增 `tests/unit/{test-sync-polling,test-chat-composer,test-chat-md-bubble,
  test-chat-scroll-search,test-chat-workspace,test-shell-modals,test-shell-panels,test-ui-primitives}.mjs`、
  `tests/web/web-engine.test.mjs`（6 用例）；Rust：`cargo test` 222 passed；shim：402 断言。
- 文档：`docs/ARCHITECTURE.md`（Tauri 架构）、`docs/PROJECT-GUIDE.md`（24.8KB 全流程）、
  `docs/web-design.md`、`docs/android-design.md`、`docs/tools/工具开发协议.md`、
  `docs/tools/新工具计划要求.md`、`tools/README.md`、`site/README.md`、`README.md` 重写、`CHANGELOG`。

---

## 2. 回迁 Electron 时的工作拆解（建议顺序）

| 阶段 | 内容 | 依赖 | 备注 |
| :--- | :--- | :--- | :--- |
| P0 基线复原 | 从 `electron` 分支恢复 4.0.3（Electron 主进程/preload/electron-builder 链路），把 5.0.0 的 `src/`、`public/`、`tools/`、`site/`、`scripts/`、`tests/`、`docs/` 覆盖进去 | — | 先让前端在 Electron 里跑起来（`window.api` 用旧 preload 顶住） |
| P1 桥接层 | 按 `src/platform/tauri-api-methods.js` 89 方法重写 preload/主进程 handler；事件名、超时、`EngineRpcError` 语义对齐 | P0 | `src/engine/bridge.js`/`apply.js` 不改；`webstore`/`setting`/`users` 迁移保留 |
| P2 引擎承载 | 二选一：Rust sidecar（`7fa4-core` 编二进制，主进程 stdio/HTTP 转发 RPC+事件）或 N-API（`napi-rs` 绑定）；或 JS 重写（以 cargo tests 为规格） | P1 | 推荐 sidecar：数据目录/`data.db`/`engine-baselines.json` 零改动，Android 也继续共用 |
| P3 工具平台 | 复用 TP2 协议/工具包/商店/后台；Electron 侧重写工具宿主（iframe + 独立源/权限路由 + 工具窗口） | P1 | 4.0.3 `tool-windows.js` 可作底座；若 sidecar，`tools.rs` 的静态服务可直接由 sidecar 提供 |
| P4 更新/发布/CI | 更新器（移植 `updater.rs` 或 electron-updater generic+latest.yml）；release.yml 改 electron-builder 矩阵；保留 GitLab 886/官网下载/自动部署 | P0 | 发布脚本 `scripts/release/*` 与服务器链路可复用 |
| P5 打磨 | 5.0.0 的前端成果（工具商店页、设置两栏、公告、更新页、主题、AVIF 表情、网页版） | P1 | 均为 A 类，随前端一起搬 |

**已知坑 / 注意点**（来自 5.0.0 的踩坑记录）：

1. `window.api` 新旧方法集合不同（4.0.3 preload 是 5.0.0 的母集/子集混合），必须按 89 条清单逐条对齐，
   尤其是 engine 控制（`oj-*`）、工具商店、更新状态、`site-notice`、`timer` 系列。
2. 工具 iframe 的源隔离：Tauri 下 `tool://` 在 WebView2 无法加载子资源（历史白屏根因），最终改用本地 HTTP
   端口 `http://127.0.0.1:<port>/__tools/…`；Electron 自定义 protocol 行为不同，建议直接采用「本地 HTTP 端口」
   或 Electron protocol + `partition` 方案，二者都需保证 CSP 与路径穿越防护（`tools.rs` 已有实现可借鉴）。
3. 存储格式（`data.db` AES-GCM v2、`setting.7c`、`webstore.json`）**必须字节兼容**，否则用户升级即丢数据。
4. 更新渠道：5.0.0 的 canonical feed 是 GitLab 886 generic 的 `latest.json`；服务器/官网下载页已按此格式工作，
   Electron 若用 electron-updater 需生成对应 `latest.yml`，并保持「旧包保留、先传后删」的发布语义。
5. Linux 目标机（NOILinux）无外网/无 sudo/系统 WebKitGTK 2.28 是 Tauri 版自带 webkit238 的原因；
   Electron 自带 Chromium 后该问题自然消失，但 glibc 2.31 的构建约定（ubuntu:20.04 容器）仍需保留。
6. macOS 在 5.0.0 只有 CI 构建、无实机验证；若回 Electron，macOS 打包/签名（Developer ID/公证）需要补。

---

## 3. 原始事实索引

- 提交链：`5d8fcb4 feat: 迁移到 Tauri 5.0.0（tauri 分支）` → `581efdd Merge branch 'tauri' into main` →
  `e98daa3 docs` → `bbe4a4a release: 5.0.0` → `357d171 ci(deploy)` → `f98d310` → `29e1834` → `d0c3ef6` →
  `e150199` → `fa5909d` → `d730673` → `53af551` → `80bc040`(v5.0.0)。
- 目录变更规模（`git diff --numstat 7e0f063..HEAD` 汇总）：`tools/ +49,753`、`crates/ +23,530`、
  `src-tauri/ +17,183`、`src/ +10,737/−10,342`、`site/ +7,327/−1,245`、`tests/ +6,711/−1,646`、
  `android/ +4,118/−419`、`scripts/ +3,953/−808`、`docs/ +1,877`、`public/ +313 files`。
- 删除的 Electron 侧文件（示例）：`src/main/{index,loader,storage,tool-windows}.js`、`src/preload/{index,
  site-notice,timer-float}.js`、`config/electron.vite.config.js`、`scripts/desktop/*`、`capacitor.config.json`、
  `resources/katex/*`、旧 `android/` Capacitor 工程、`tools/timer/*`（计时器工具删除）、`.github/workflows/tools.yml`。
- 当前产物/发布事实：GitHub Release v5.0.0 = 14 资产；GitLab 886 = 12 Release 链接 / 14 包文件；
  官网 `/api/downloads` = 11 项；`/api/status` 由服务器自动部署回写。
- 关键规格文档（回迁时按此验收）：`docs/ARCHITECTURE.md`、`docs/PROJECT-GUIDE.md`、`docs/web-design.md`、
  `docs/android-design.md`、`docs/tools/工具开发协议.md`、`docs/tools/新工具计划要求.md`。

---

## 4. 与 Electron 4.0.3 的能力差异速查

| 能力 | 4.0.3（Electron） | 5.0.0（Tauri） | 回迁时 |
| :--- | :--- | :--- | :--- |
| 主进程逻辑 | JS（Node） | Rust 单进程 | 引擎/存储/工具/更新换承载，其余回到 JS |
| 本地库 | `src/main/storage.js`（SQLite 加密） | Rust 同格式（字节兼容） | 直接用 4.0.3 实现 |
| 工具宿主 | `tool://` 协议 + 独立 BrowserWindow | 本地 HTTP 端口 + iframe + 工具宿主窗 | 换回 BrowserWindow/协议方案，协议不变 |
| 更新 | electron-updater + latest.yml | 自研 GitLab generic feed + 安装脚本 | 二选一，发布链路复用 |
| 网页版 | 旧版直改 Vue store | 同一前端 + 可替换引擎（事件契约） | 原样保留 |
| Android | Capacitor 工程 | Kotlin 原生壳 + JNI + core | 建议保留 Kotlin 壳，桌面与移动解耦 |
| Linux 兼容 | Electron 自带 Chromium | 自带 WebKitGTK 2.38 运行库 | 回 Electron 后不再需要 webkit238 |
| 体积（Win x64） | 142.2MB / 176.8MB zip | 31.3MB / 30.2MB zip | 预期回到 ~150MB 级 |
