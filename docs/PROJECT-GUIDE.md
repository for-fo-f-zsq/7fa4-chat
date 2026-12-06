# 7FA4 Chat 项目框架与开发指南（Tauri 版）

本文是迁移到 **Tauri 1.8 + Rust 主进程（Phase B 主流 Tauri 形态）** 后的完整说明：项目框架、运行方式、测试方法、打包与 NOILinux 分发。
目标平台：Windows（WebView2 + 系统托盘）/ Linux（NOILinux 20.04.1，系统 WebKitGTK 2.28.3，**安装包自带 WebKitGTK 2.38.6**）；Web / Android 暂缓开发（旧适配代码已删除，服务器 `/web/` 托管保留）。
Electron 主进程与相关构建链已全部移除，仓库只保留这一套桌面实现。

> **分支状态**：本仓库是 Tauri 迁移的**开发分支**，尚未并入主线（主线为 Electron 4.0.3），单独打包、单独测试。

---

## 1. 架构总览

```
┌────────────────────────────── Tauri 主进程（Rust，单进程） ──────────────────────────────┐
│  tauri 1.8 窗口与壳层  src-tauri/src/{main,windows,native,interaction}.rs                  │
│    ├─ 主窗 1100x830 无边框；原生拖动/边缘缩放（Win32 WM_NCLBUTTONDOWN / gdk begin_resize） │
│    ├─ 生产加载 WindowUrl::App("index.html") → tauri://localhost（内嵌 dist）       │
│    ├─ 开发加载 WindowUrl::External(CHAT7FA4_DEV_URL) → http://127.0.0.1:5173（Vite HMR）   │
│    ├─ 辅助窗：计时悬浮窗、站内通知窗、工具宿主窗（运行时 WindowBuilder + compat shim）     │
│    ├─ 工具页：本地 HTTP 工具端口 http://127.0.0.1:<tool_port>/__tools/<id>/<rel>              │
│    ├─ 单实例：data_dir/wake-port（native::single_instance::start_wake_listener）           │
│    └─ 托盘：Windows 启用 system-tray（左/双击唤起、右键菜单）；Linux 保持关窗隐藏+单实例   │
│                                                                                            │
│  IPC 与事件（Tauri 1.8 原生通道）  src-tauri/src/{main,lib,rpc,state,webstore}.rs          │
│    ├─ #[tauri::command] rpc(method, args) → dispatch_rpc_async (tokio::task::spawn_blocking)│
│    ├─ 事件广播：app.emit_all(channel, payload)（替代旧 SSE /__events）                     │
│    ├─ initialization_script：document-start 注入 webstore::restore_script + api-shim.js    │
│    └─ webstore.rs：白名单 localStorage 键值落盘 data_dir/webstore.json，跨 origin 迁移恢复 │
│                                                                                            │
│  OJ 引擎（后台线程 + 独立 tokio runtime）  src-tauri/src/engine/**  src-tauri/src/oj/**    │
│    ├─ 登录/cookie jar（data_dir/oj-cookies.json，AES 无关，普通 JSON 0600）                 │
│    ├─ 轮询：target-times → 增量拉取（翻页 + 同秒补拉）→ 回补 → info/token/notices（按时间 due）│
│    ├─ 首启一次性全量爬取（旧版 updateMessagesData(100,true) 语义），基线上磁盘               │
│    │   data_dir/engine-baselines.json，二次启动只补增量                                    │
│    └─ 事件经 state.publish → app.emit_all 推送，图片经 image-proxy RPC 转 dataUrl          │
│                                                                                            │
│  存储  src-tauri/src/storage.rs + settings.rs（rusqlite，与旧 Electron data.db 同格式）     │
│    data.db（AES-256-GCM 信封 v2，WAL）；setting.7c（safeStorage 兼容读取，写入明文降级）    │
└────────────────────────────────────────────────────────────────────────────────────────────┘
                 ▲ Tauri Events (listen) / ▼ Tauri Command (invoke('rpc'))
┌──────────────────────────── 渲染层（Vue 3 + Vite，纯展示） ───────────────────────────────┐
│ src/…                                                                          │
│   api-shim.src.js    window.__TAURI__.tauri.invoke('rpc') + window.__TAURI__.event.listen  │
│   engine/bridge.js   Tauri IPC/Event 桥接 + 各 oj-* / webstore-export 调用                 │
│   engine/apply.js    事件 → store（oj-chats→消息入库、oj-info→用户、oj-token 等）            │
│   composables/chat/usePollingSync.js  引擎模式下只订阅，不再轮询 HTTP                        │
│   platform/tauri-api-methods.js       preload 时代 76 个 window.api 方法的权威清单          │
└────────────────────────────────────────────────────────────────────────────────────────────┘
```

要点：

- **渲染层不再直接访问 OJ**：登录、发送、轮询、排行榜、通知、群操作、图片代理全部走 `oj-*` / `image-proxy` RPC 与 Tauri Events。
- **主流 Tauri 1.8 传输层（Phase B 已完成）**：
  - 生产主窗使用 `tauri://localhost`（`WindowUrl::App("index.html")`）加载编译期内嵌的 `dist`；
  - `withGlobalTauri: true`（见 `src-tauri/tauri*.conf.json`），`api-shim.js` 通过 `window.__TAURI__.tauri.invoke('rpc', { method, args })` 与 `window.__TAURI__.event.listen` 桥接 76 个 `window.api` 方法，Vue 业务代码零改动；
  - 工具页通过**本地 HTTP 工具端口**加载：`http://127.0.0.1:<tool_port>/__tools/<id>/<rel>`（CSP 的 `frame-src` 允许 `http://127.0.0.1:*`）；自定义协议 `tool://`/`https://tool.localhost` 在 WebView2 下无法加载 iframe 子资源（历史白屏根因），仅保留注册作兜底；
  - `webstore.rs` 在旧 origin 下通过 `webstore-export` 导出业务 `localStorage` 键到 `data_dir/webstore.json`，新 origin 启动时由 `webstore::restore_script` 在 `document-start` 自动恢复。

---

## 2. 目录结构

本项目是**单仓单代码库**：前端在仓库根（`index.html` + `src/` + `public/`），Rust 桌面壳在 `src-tauri/`，两者通过 `dist/` 交接。

```
index.html / site-notice.html / tool-window.html   3 个前端入口（Vite 多入口）
vite.config.mjs                    前端构建配置（root=仓库根、publicDir=public、产物 → dist/、target=safari15）
public/                            前端静态资源（icon、qqface 表情 AVIF（128px 动画、q60，约 26.8MB）、users.7c 等，原样拷贝进 dist）
src/                               前端源码（Vue 3）
  main.js / site-notice-main.js / tool-window-main.js   3 个入口脚本
  components/  composables/  views/  css/  markdown/  ui/  utils/            业务代码
  engine/                          bridge.js（RPC 客户端）/ apply.js（事件 → store）
  platform/                        tauri-api-methods.js（76 通道清单）
dist/                              前端构建产物（git 忽略；打包时被复制为安装包内 tauri-dist/）

src-tauri/                         Tauri（Rust）工程（CLI 固定约定目录）
  Cargo.toml                       依赖（linux: webkit2gtk/gtk/gdk/notify-rust zbus；windows: winreg + system-tray）
  build.rs                         编译期嵌入 shim / 版本号 / 资源
  tauri.conf.json                  基础配置（distDir=../dist、devPath=http://127.0.0.1:5173、CSP）
  tauri.linux.conf.json            Linux 打包（deb+appimage，resources: webkit238 / launcher）
  tauri.windows.conf.json          Windows 打包（nsis+msi，template: installer.nsi，installMode: currentUser）
  tauri.macos.conf.json            macOS dmg（保留配置，未实机验证）
  installer.nsi                    自定义 NSIS 模板（初始化 TEMP / LOCALAPPDATA\Temp，规避 8.3 短路径报错）
  launcher/                        launcher.sh、appimage-AppRun.sh、install-update.sh
  webkit238/                       自带 WebKitGTK 2.38.6 运行库（.so 不入 git；prepare-webkit238.sh 生成）
  icons/                           应用图标（png/ico/icns）
  shim/                            api-shim.src.js（ESM 源）+ api-shim.js（构建产物，include_str!）+ export-png.js + 辅助窗 compat
  src/
    main.rs                        启动、#[tauri::command] rpc、工具端口/静态服务、Windows 系统托盘、建窗、注入 shim
    lib.rs                         dispatch_rpc_async（spawn_blocking 调度）与公共模块导出
    rpc.rs                         RPC 分发（window/storage/settings/native/oj/oj-friends/image-proxy/tools/updater/webstore）
    state.rs                       AppState（data_dir/dist_dir/app_handle/settings/storage/engine/oj/proxy）
    native.rs / windows.rs         原生能力：窗口控制、wake-port 单实例、剪贴板、通知、对话框、文件、辅助窗
    interaction.rs                 原生拖拽 / 边缘缩放（Win32 FFI / gdk）
    engine/                        轮询引擎：mod(线程/命令/预算)、scheduler(tick/初始同步/命令)、sync、status、events
    oj/                            OJ HTTP 客户端：client/cookie/auth/info/messages/send/targets/notices/ranklist/group
    proxy.rs / server.rs           OJ 反代 / 图片代理内核与兼容层
    storage.rs / settings.rs       sqlite 存储（与旧 data.db 兼容）与设置
    tools.rs / updater.rs          工具包安装/更新（静态包，无需 Node）
    webstore.rs                    渲染层 localStorage 白名单迁移（webstore.json + restore_script）
  tests/                           engine_test / oj_client_test / tools_test / updater_test / server_static_test …

vite.config.mjs                    主前端构建配置（桌面端，产物 → dist/）
vite.site.config.mjs               官网构建配置
vite.tools.config.mjs              工具包构建配置
scripts/                           构建与发布脚本
  tauri/                           package-linux.sh、prepare-webkit238.sh、verify-linux-package.sh、dev.mjs、dev-build.sh
  tauri-shim/                      build-shim.mjs（打包注入层）、test-shim.mjs（321 断言）、check-webkit-compat.mjs（语法守卫）
  frontend/                        prune-renderer-assets.mjs（产物字体裁剪）、sync-icons.mjs（主图标派生各端图标）
  android/ web/ tools/ release/ data/   发布、官网、数据同步脚本（Android 已删，web 仅剩官网构建）
tests/                             前端单测与联调
docs/                              ARCHITECTURE（运行期架构）/ PROJECT-GUIDE（本文）
resources/                         品牌资源单一来源：app-icon.png（改图标后跑 npm run icons）、brand/（赞赏码、赞助名单）
```

> **为什么前端在根、Rust 在 `src-tauri/`？** 这是 Tauri CLI 的固定约定：`tauri dev/build` 只在 `src-tauri/` 下找 `Cargo.toml` 与 `tauri.conf.json`，前端目录由 `build.distDir`（本项目 `../dist`）指定。前端放根的收益是 `index.html`/`src/`/`public/` 与 Vite 默认布局一致，不必再套一层 `renderer/`。

---

## 3. 运行方式

### 3.1 环境要求

| 用途 | 需要 |
|---|---|
| 渲染层（Vue + Vite） | Node.js 22+，`npm install` |
| Windows 桌面运行/打包 | Rust 1.89+（`stable-x86_64-pc-windows-msvc`）+ VS Build Tools（MSVC + Windows SDK）+ WebView2 Runtime |
| Linux 桌面运行 | Rust + `libwebkit2gtk-4.0-dev libgtk-3-dev libsoup2.4-dev` 等（`scripts/tauri/README.md` 有清单） |
| Linux 打包（deb/AppImage） | 上述 + `squashfs-tools`、`dpkg-deb`、`python3`、`@tauri-apps/cli@1.6.3` |

本机（Windows）已配置：`RUSTUP_HOME=D:\tools\rust\rustup`、`CARGO_HOME=D:\tools\rust\cargo`、PATH 含 `D:\tools\rust\cargo\bin`。

### 3.2 开发模式（Vite + Tauri dev）

```bash
npm install
# 一条命令：先起 Vite（http://127.0.0.1:5173，热更新），就绪后自动起 Tauri dev
npm run dev
# 换端口：npm run dev -- --port 5174
# 只调试桌面前端（不开 Tauri 窗口）：npm run dev -- --web-only
```

`npm run dev` = `node scripts/tauri/dev-all.mjs`：用 `--strictPort` 起 Vite，轮询就绪后设置
`CHAT7FA4_DEV_URL=http://127.0.0.1:5173` 并调用 `node_modules/.bin/tauri dev`；Ctrl+C 或 Tauri 退出时连带关闭 Vite。

需要两个终端分别调试时仍可用：终端 1 `npm run dev -- --web-only`，终端 2 `npm run tauri:dev`（= `node scripts/tauri/dev.mjs`）。
注意：Tauri 侧没有 Electron 那种 HMR；改 Vue 代码靠 Vite 热更新，改 Rust 需要重新编译（增量约 1~2 分钟），即重启 `npm run dev`。

### 3.3 生产运行（本机）

```powershell
npm run build                                    # 产出 dist 并自动裁剪冗余字体（约 4~5s）
$env:RUSTUP_HOME='D:\tools\rust\rustup'; $env:CARGO_HOME='D:\tools\rust\cargo'   # PowerShell
cd src-tauri
cargo build --release --features custom-protocol
# 产物：src-tauri\target\release\chat7fa4-tauri.exe（已内嵌 dist，无需额外拷 tauri-dist）
```

调试日志：`RUST_LOG=info`（RPC 与引擎日志输出到 stderr）。WebView2 调试：`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`。
数据目录覆盖：`CHAT7FA4_DATA_DIR=...`；静态目录覆盖：`CHAT7FA4_DIST=...`；Vite dev 页面覆盖：`CHAT7FA4_DEV_URL=...`。

### 3.4 Web 版 / Android（暂停维护）

纯浏览器网页端与 Capacitor 安卓壳已按新架构重新规划，旧的 `web-api.js` 适配层与相关轮询代码已删除，当前仓库只提供桌面端。
新方案（网页端 Worker 化、Android 原生后台服务/复用 Rust 引擎）见讨论记录，实施后再补本节的构建与运行命令。

### 3.5 Linux（NOILinux）运行

在 VM / NOILinux 上构建后可直接运行 `target/release/chat7fa4-tauri`，但**必须让 WebKitGTK 2.38.6 自带的库优先**（系统只有 2.28.3，无法渲染）：

```bash
LD_LIBRARY_PATH="$HOME/tauri-smoke/src-tauri/webkit238/usr/lib/x86_64-linux-gnu" \
WEBKIT_DISABLE_COMPOSITING_MODE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 \
CHAT7FA4_DIST="$HOME/tauri-smoke/dist" \
./target/release/chat7fa4-tauri
```

（程序启动时会自行兜底设置两个 `WEBKIT_DISABLE_*`；打包产物由 launcher 设置 `LD_LIBRARY_PATH`。）

---

## 4. 打包

### 4.1 Windows：NSIS / MSI 安装包

```powershell
$env:RUSTUP_HOME='D:\tools\rust\rustup'; $env:CARGO_HOME='D:\tools\rust\cargo'
npm run build
npm run tauri:build:win
# 仅打 NSIS 时可传参：npm run tauri:build:win -- --bundles nsis
# 产物：
#   src-tauri\target\release\bundle\nsis\7FA4 Chat_<ver>_x64-setup.exe
#   src-tauri\target\release\bundle\msi\7FA4 Chat_<ver>_x64_en-US.msi
```

- `tauri:build:win` 使用 `src-tauri/tauri.windows.conf.json`，静态资源已内嵌在可执行文件中，不再复制 `tauri-dist/`。
- 安装模式：`currentUser`（无需管理员），使用自定义 `src-tauri/installer.nsi` 模板（`.onInit` 预先创建 `$TEMP` 与 `$LOCALAPPDATA\Temp` 并调用 `InitPluginsDir`，规避 8.3 短路径环境下的临时文件写入失败）。
- **Windows 不打包 WebKit 运行库**（使用系统 WebView2），并原生启用 Windows 系统托盘。

### 4.2 Linux：deb + AppImage + 目录更新包（自带 WebKitGTK 2.38.6）

```bash
# 构建机（Ubuntu 20.04 / NOILinux / CI 容器）
npm run build
bash scripts/tauri/prepare-webkit238.sh --check-only   # 首次用 --download 下载 2.38.6 运行库
npm run tauri:build:linux                              # 等价 bash scripts/tauri/package-linux.sh
bash scripts/tauri/verify-linux-package.sh             # 静态 + GUI 验收（--skip-gui 供 CI）
```

产物（`dist/`）：

| 文件 | 说明 |
|---|---|
| `7fa4-chat_<ver>_amd64.deb` | 安装到 `/usr/bin/7fa4-chat`（启动器）+ `/usr/lib/7fa4-chat/`（主程序、webkit238） |
| `7fa4-chat_<ver>_amd64.AppImage` | 单文件，AppRun 设好 `LD_LIBRARY_PATH`，`--appimage-extract` 可验证 |
| `7fa4-chat-linux-x64.tar.gz` | 自动更新用目录包（与 `latest.json` 契约一致） |
| `summary.json` | 体积/sha256/预算结果 |

关键设计：

- 主程序 ELF 藏在 `/usr/lib/7fa4-chat/`，`/usr/bin/7fa4-chat` 是 shell 启动器（设 `LD_LIBRARY_PATH`、`WEBKIT_DISABLE_COMPOSITING_MODE=1`、`WEBKIT_DISABLE_DMABUF_RENDERER=1`、`cd` 到库目录再 exec）——因为 WebKitGTK 2.38 的 helper 进程按相对 cwd 找 `lib/x86_64-linux-gnu/webkit2gtk-4.0/`。
- GTK 运行库在打包时裁掉，只保留 WebKitGTK 2.38.6 本体（解包约 88MB，deb xz 后约 48MB、AppImage 约 52MB）。
- 目标体积：deb ≤ 55MB、AppImage ≤ 60MB（`DEB_MAX_MB`/`APPIMAGE_MAX_MB` 可调；超预算自动 xz 重压）。

### 4.3 CI

仓库只有 `.github/workflows/release.yml`，**CI = 整个应用的构建与更新发布**；工具包（`tools/*`）不走 CI，
由作者本地 `npm run build:tools` 后提交官网工具商店（`POST /api/tools/submit`，见 [site/README.md](../site/README.md#工具商店)）。

- 触发：`push` tag `v*`（构建 + 发布）或 `workflow_dispatch`（仅构建，产物在 Actions Artifacts）；默认 `permissions: contents: read`，仅 GitHub Release job 提升为 `contents: write`。
- `preflight`（5min）：版本一致性门禁 —— `package.json` / `src-tauri/Cargo.toml` / `crates/7fa4-core/Cargo.toml` / `CHANGELOG` 顶部 `## <ver>` / tag 全部一致，否则 `::error::` 立即失败；同时用 `build-release-body.mjs` 验证发布正文可提取。
- `test`（20min）：`npm ci` + `check:sfc` + `check:css` + `test:md/test:scroll/test:notify/test:release/test:tools`，再跑 `cargo test --manifest-path crates/7fa4-core/Cargo.toml --features mock-shell`（核心 crate 无 webkit 依赖，ubuntu runner 可跑完整契约/架构测试；`src-tauri` 的 GUI 集成测试留待本地/VM）。
- `build`（matrix，60min）：Windows `nsis` x64 与 macOS `dmg` x64/arm64，命令为 `npm run tauri:build -- --target <triple> --bundles nsis|dmg --ci`（CLI 来自 devDependencies `@tauri-apps/cli` 1.6.3）。
- `build-linux`（60min）：`ubuntu-22.04` runner + `container: ubuntu:20.04`（保 glibc 2.31 兼容），流程 = 容器内引导 git/Node 22 → npm ci → npm run build → `prepare-webkit238.sh --download` → `npm run tauri:build:linux`（deb + AppImage + 目录更新包）→ `verify-linux-package.sh --skip-gui --no-install` + 断言包内 webkit238/启动器。
- `release-github` / `release-gitlab`（仅 tag，30min / 120min）：下载 `dist-*` 产物 → `collect-artifacts.mjs` 归一命名并做跨 job 同名冲突拦截 → `make-latest-json.mjs` 生成更新 feed → GitHub Release / 自建 GitLab generic `latest/` + Release；GitLab 侧需要 secret `GITLAB_TOKEN`，发布后跑 `verify-release.mjs` 只读核对（官网下载区、latest.json、工具商店目录版本提示）。

---

## 5. 测试

### 5.1 渲染层 / Shim / WebKit 兼容检查（Node）

```bash
npm test                                               # = check:sfc + check:css + test:md + test:scroll + test:notify + test:release + test:tools
node scripts/tauri-shim/test-shim.mjs              # 321 条断言，校验 76 个 window.api 方法与 Tauri 1.8 IPC/Event 契约
node scripts/tauri-shim/check-webkit-compat.mjs    # 校验 dist 产物的 WebKitGTK 2.38 / Safari 16.0+ 语法兼容性
```

### 5.2 Rust 后端（主力）

```powershell
# Windows 上必须设置 TEMP/TMP 到仓库内目录，避免 8.3 短路径权限问题
$env:TEMP='d:\projects\7fa4-chat-tauri\.tmp\testtemp'; $env:TMP=$env:TEMP
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
cd src-tauri
cargo check --all-targets
cargo check --features custom-protocol
cargo test
```

当前基线：**222 passed / 0 failed / 3 ignored**（lib 146 + dev_mode 3 + engine 16(+2 ignored) + native_functions 5 + oj_client 15 + port 5 + server_static 11 + tools 11 + updater 10 + 1 doctest ignored；ignored 为真实 OJ 联网测试）。
测试覆盖：OJ 客户端（axum mock）、引擎 tick/初始同步/基线持久化/会话失效/按时间节流、RPC 通道登记、存储与设置、反代与 SSRF、工具包安装、更新器。

真实 OJ 联调（不写库、只读）：

```powershell
$env:OJ_LIVE_USER='for_fo_f'; $env:OJ_LIVE_PW='<密码>'
cargo test --manifest-path src-tauri\Cargo.toml --release --offline live_engine_against_real_oj -- --ignored --nocapture
```

### 5.3 Linux 包验收（VM）

```bash
# 出包（debian / AppImage / 目录包，自带 WebKitGTK 2.38.6）
npm run tauri:build:linux

# 产物验收：包内容 + ldd + 真实启动 + /proc/<pid>/maps + 截图（CI 用 --skip-gui --no-install）
bash scripts/tauri/verify-linux-package.sh --dist "$HOME/tauri-smoke/dist"
```

### 5.4 渲染层构建守卫

`scripts/tauri-shim/check-webkit-compat.mjs` 会扫描产物是否含 WebKitGTK 2.38（Safari 15/16）不支持的语法（lookbehind、`\p{…}` 等），构建链已接入，命中即失败。

---

## 6. 数据与运行时文件

| 平台 | 数据目录 |
|---|---|
| Windows | `%APPDATA%\7FA4 Chat\` |
| Linux | `$XDG_CONFIG_HOME/7FA4 Chat/`（默认 `~/.config/7FA4 Chat/`） |
| 缓存 | `$XDG_CACHE_HOME/7FA4 Chat/`（下载/更新） |

| 文件 | 作用 |
|---|---|
| `data.db`（+`-wal`/`-shm`） | 消息/会话/设置（AES-256-GCM，与旧 Electron 版同格式，可整体迁移；迁移时必须三件套一起拷，否则会被判 stale 重建） |
| `setting.7c` | 加密设置（旧版 safeStorage；Rust 写入为明文降级） |
| `oj-cookies.json` | OJ 会话 cookie（0600，跨重启复用） |
| `engine-baselines.json` | 轮询基线（二次启动免全量爬取） |
| `wake-port` | 单实例本地唤醒监听端口（第二实例通过 `127.0.0.1:<wake-port>` 唤起主窗） |
| `webstore.json` | 从旧 origin 迁移并持久化的渲染层 `localStorage` 白名单键值 |

---

## 7. Tauri 1.8 IPC / 事件速查

- **Command IPC**：`#[tauri::command] rpc(method, args)` → 渲染层通过 `window.__TAURI__.tauri.invoke('rpc', { method, args })` 调用，成功返回 `Ok(data)`，失败返回 `Err({ ok: false, code, message, error: { code, message } })`。
- **事件通道**：Rust 通过 `app.emit_all(channel, payload)` 广播，渲染层通过 `window.__TAURI__.event.listen(channel, cb)` 接收（解包 `event.payload`）。主要通道：`oj-status`、`oj-info`、`oj-chats`（带 seq）、`oj-token`、`oj-notices`、`oj-notice-updated`、`oj-relogin`、`oj-error`、`window-state`、`window-maximized`、`tool-progress`、`update-status` 等。
- **工具页**：本地 HTTP 工具端口托管已安装工具（`http://127.0.0.1:<tool_port>/__tools/<id>/<encoded>`，见 `tools.rs` `tools-get-entry-url`）；`tool://localhost` 仅作协议兜底（WebView2 下 iframe 子资源不可用）。
- **权威通道清单**：`src/platform/tauri-api-methods.js`（76 个 `window.api` 方法）+ `rpc.rs` 的 `OJ_CHANNELS` / `SHIM_CHANNELS`。

---

## 8. 已知限制 / 后续

1. **Linux 托盘未启用**（Tauri v1 静态链接 `libayatana-appindicator3`，部分 NOILinux 缺 `.so` 会导致启动失败）：Windows 已启用 `system-tray`；Linux 保持关窗隐藏到后台 + `wake-port` 单实例唤起主窗。
2. `start-file-drag` 返回 false（WebKitGTK 不支持文件拖出）；Linux 上 `minimizeToTray` 简化为隐藏。
3. 排行榜仍由渲染层循环调用 `oj-ranklist`（已加 1.2s 页间节流），后续可整体下沉到 Rust 引擎。
4. 主窗已切至 `tauri://localhost`（Phase B 已完成），`withGlobalTauri: true`，全部通信走 Tauri IPC/事件，不再需要本地 HTTP origin。
5. macOS 只有配置、未实机打包验证。
6. 内存：WebKitGTK 2.38.6 WebProcess 基线约 230MB，真实数据稳态总 RSS 约 354MB（Electron 版约 173MB）——换引擎的内存代价，目前通过关窗隐藏 + 单实例缓解。

---

## 9. 常见问题

- **Windows 上 `cargo` 找不到**：设置 `RUSTUP_HOME`/`CARGO_HOME` 并把 `D:\tools\rust\cargo\bin` 放到 PATH 最前（或新开终端）。
- **`cargo test` 报 PermissionDenied 创建临时目录**：把 `TEMP`/`TMP` 指到仓库内 `.tmp\testtemp`。
- **WebKit 渲染白屏（Linux）**：确认 `LD_LIBRARY_PATH` 指向自带 2.38.6、且设置了 `WEBKIT_DISABLE_COMPOSITING_MODE=1`；`ldd` 不应有 not found。
- **窗口边缘缩放/拖动异常**：`interaction.rs` 的原生缩放 + `api-shim` 的 8px 边缘带；若指针落在按钮等豁免元素上不会触发缩放。
- **数据打不开/被重建（malformed）**：旧库迁移必须 `data.db`+`-wal`+`-shm` 三件套一起拷；版本不符会按既定策略整库作废重建。