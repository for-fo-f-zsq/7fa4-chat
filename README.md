# [下载安装包](https://github.com/for-fo-f-zsq/7fa4-chat/releases)

推荐从 **GitHub Releases** 下载（**全部历史版本**都会保留）：

- [GitHub Releases（全部历史版本）](https://github.com/for-fo-f-zsq/7fa4-chat/releases)
- [GitHub 仓库](https://github.com/for-fo-f-zsq/7fa4-chat)
- [GitLab 软件包（仅保留最新版本）](https://jx.7fa4.cn:9080/student-archive/7fa4-chat/-/packages)
- [GitLab 项目页](https://jx.7fa4.cn:9080/projects/886)

客户端「检查更新」读取的也是 GitLab 上的最新版本。

支持 Windows / Linux / macOS 桌面端，另提供**纯浏览器网页版**（轻客户端，与桌面端共用同一套 Vue 前端，
见 [docs/web-design.md](docs/web-design.md)）；Android 暂缓开发，待新架构重做。

一个基于 [7FA4 Chat API](https://jx.7fa4.cn:8888/article/134) 的跨平台聊天软件。桌面端是
**[Tauri 1.8](https://tauri.app/) + Rust 主进程**，渲染层使用 **[Vue 3](https://vuejs.org/)**（vue + js + css）；
桌面端前端与 Rust 后端共用同一份代码，仓库只维护这一套实现。

> **分支状态**：本仓库是 Tauri 迁移的**开发分支**，尚未并入主线——主线仍为 Electron 4.0.3。
> 桌面端已完成从 Electron 到 Tauri 1.8 + Rust 的迁移：仓库不再包含 Electron 主进程、preload、
> electron-vite / electron-builder 构建链与 `bytenode` 字节码，Node.js 只用于渲染层与其它端的构建。

## 多端架构与模块划分

本仓库作为统一单代码库（Monorepo），维护以下五个核心端与基础设施模块，开发与维护时需明确区分职责与边界：

| 端/模块 | 载体与核心目录 | 核心职责与边界说明 | 常用命令 |
| :--- | :--- | :--- | :--- |
| **桌面端 (Desktop)** | Tauri 1.8 + Rust 主进程<br>`src-tauri/`（Rust 后端）<br>`./`（共用前端） | Windows / Linux / macOS 原生客户端。生产主窗通过 `tauri://localhost` 加载内嵌 `dist`，`#[tauri::command] rpc` + `app.emit_all` 通信，本地 HTTP 工具端口托管离线工具，`webstore.rs` 迁移持久化 `localStorage`；Rust 侧提供 OJ 引擎、SQLite 加密存储、Windows 系统托盘与 `wake-port` 单实例、系统通知/对话框/剪贴板/文件、窗口与辅助窗、自启与自动更新；前端由注入的 `window.api` 通过 Tauri IPC（invoke/事件）驱动。 | `npm run tauri:dev`<br>`npm run tauri:build:win`<br>`npm run tauri:build:linux` |
| **安卓端 (Android)** | 暂缓开发（待新架构重做） | — | — |
| **网页端 (Web)** | 共用前端 + 浏览器内 JS 引擎<br>`src/engine/web-engine.js`<br>`src/platform/web-api.js`<br>`config/vite.web.config.mjs` | 轻客户端（方案 A）：不落本地库、不含工具中心、无后台同步；`bridge.js` 在 web 构建下改走浏览器内引擎，同源 HTTP 直连 OJ 并回灌与 Rust 引擎一致的 `oj-*` 事件。 | `npm run dev:web`<br>`npm run build:web`<br>`npm run build:web:site` |
| **官网与反馈 (Site + Feedback)** | Node 服务 + 静态站点<br>`site/server.js`<br>`site/feedback.js`<br>`site/public/` | 官方主页、多端安装包聚合（`/api/downloads`）、更新日志（`/api/changelog`）、赞助信息、流式下载（`/dl/`）、意见反馈提交与后台（`/feedback`、`/feedback/admin`），。 | `npm run site:build`<br>`npm run site:dev`<br>`npm run site:test` |
| **工具中心 (Tools)** | 独立静态工具包<br>`tools/`<br>`scripts/tools/` | 5 个按需下载的离线静态工具包（Markdown、图片编辑、图论编辑器、计算器、GeoGebra），源码在 `tools/` 下各自独立、可单独构建发版；**发布改由作者本地构建后提交官网工具商店**（不经 CI），客户端从商店下载并按包内 SHA-256 校验后安装到本地。 | `npm run build:tools`<br>`npm run tools:local` |
| **配置 / 脚本 / 测试** | `vite*.config.mjs`<br>`scripts/`<br>`tests/`<br>`resources/` | 构建配置统一放在仓库根（`vite.config.mjs` 是桌面端主前端构建配置，`vite.site/tools.config.mjs` 分别对应官网/工具包）；脚本按 `frontend/`、`web/`、`tools/`、`release/`、`data/`、`tauri/`、`tauri-shim/` 分类；单测与联调收拢在 `tests/`；品牌资源（主图标 `app-icon.png`、赞赏码、赞助名单）在 `resources/`。 | `npm test`<br>`npm run icons`<br>`npm run clean` |

### 仓库目录结构

```text
7fa4-chat-tauri/
- index.html / site-notice.html / tool-window.html   # 3 个前端入口
- vite.config.mjs          # 前端构建配置（桌面端，产物 → dist/）
- config/vite.web.config.mjs # 网页版构建配置（产物 → out/web/，部署到 /7fa4-chat/web/）
- vite.site.config.mjs / vite.tools.config.mjs                          # 官网 / 工具包构建配置
- public/                  # 前端静态资源（qqface 表情、icon.png 等，构建时原样拷贝）
- src/                     # 前端源码（Vue 3）：components/composables/views/engine/markdown/platform…
- dist/                    # 前端构建产物（git 忽略；打包时被复制为安装包内的 tauri-dist/）
- src-tauri/               # ★ Rust 桌面壳（Tauri 固定约定目录）
│  ├─ Cargo.toml / build.rs / tauri.conf.json / tauri.{windows,linux,macos}.conf.json
│  ├─ src/                  # Rust 源码（main/rpc/server/engine/oj/storage/proxy/native/windows…）
│  ├─ shim/                 # 注入渲染层的 window.api shim（src 源 + 构建产物）
│  ├─ icons/ launcher/ webkit238/   # 图标（由 resources/app-icon.png 生成）、Linux 启动器、自带 WebKitGTK 运行库
│  └─ tests/                # Rust 集成测试
- resources/               # 品牌资源单一来源：app-icon.png（运行 `npm run icons` 派生各端图标）、brand/（赞赏码、赞助名单）
- scripts/                 # 构建/发布脚本（tauri=打包、tauri-shim=注入层构建、frontend=产物裁剪与图标同步…）
- tests/                   # 前端单测与联调
- tools/ site/            # 工具中心包、官网与反馈服务
- docs/                    # 架构与项目指南
```

> **为什么是 `src-tauri/`？** 这是 Tauri CLI 的固定约定：`tauri.conf.json`、`Cargo.toml`、图标、打包资源（`bundle.resources`）和 Rust 源码都必须放在这个目录里，`tauri dev/build` 会直接按该路径工作；前端则放在仓库根（`index.html` + `src/` + `public/`），两侧通过 `dist/` 交接。改名只能靠 `tauri` 的 `--config`/自定义 CLI 包装，收益为零、却会让所有教程、插件与 CI 模板失效，所以按官方布局保留。
| **服务端自动部署 (Deploy)** | systemd + 拉取脚本<br>`deploy/` | 服务器定时检测 GitHub `origin/main` 更新，自动拉取、增量构建网页端、平滑重启 `7fa4-chat-site` 并做 `/healthz` 校验与失败自动回滚。 | 详见 [deploy/README.md](deploy/README.md) |

## 桌面端架构（Tauri 1.8 + Rust）

桌面端是**单进程 Rust 应用**（没有 Node sidecar、没有独立主进程脚本）：

1. **启动**：Rust 解析数据目录（Windows `%APPDATA%\7FA4 Chat`，Linux `~/.config/7FA4 Chat`，与旧版一致，旧数据可直接复用），初始化单实例 `wake-port` 监听、存储、设置与 OJ 后台引擎。
2. **加载渲染层**：生产主窗走 `WindowUrl::App("index.html")`（`tauri://localhost` 内嵌 `dist`）；开发模式走 `CHAT7FA4_DEV_URL`（Vite `http://127.0.0.1:5173`，支持 HMR）。工具页走本地 HTTP 工具端口 `http://127.0.0.1:<tool_port>/__tools/<id>/<rel>`（与主窗 origin 隔离；自定义协议 `tool://` 在 WebView2 下无法加载 iframe 子资源，仅保留作兜底）。
3. **前后端通信**：Rust 在页面 `document-start` 通过 `initialization_script` 注入 `webstore::restore_script` 与 bridge shim（`src-tauri/shim/api-shim.js`），将 76 个 `window.api` 方法映射到 `window.__TAURI__.tauri.invoke('rpc', { method, args })`（后端 `#[tauri::command] rpc`），事件广播由 `app.emit_all` 推送给 `window.__TAURI__.event.listen`。
4. **原生能力**：窗口控制 / 无边框拖动与边缘缩放、Windows 系统托盘（`system-tray`）、`wake-port` 单实例唤起、系统通知（点击回传 `notif-click`）、文件选择与另存、下载、剪贴板文本与图片、导出 Markdown PNG、外链打开、开机自启、辅助窗（计时悬浮窗、站点通知窗、工具宿主窗）。
5. **数据与网络**：`rusqlite`（WAL）+ AES-256-GCM v2 信封存 `data.db`，**与旧 Electron 版二进制兼容**；`setting.7c` 存设置（登录口令 `enc7f:` 加密）；OJ 引擎在 Rust 后台持久化 `oj-cookies.json` 并拉取消息，图片等媒体经 `image-proxy` RPC 转 dataUrl，渲染层不再直连 OJ。
6. **更新**：读取 GitLab 项目 886 的 generic 包（`latest.json` + 目录包），支持检查 / 下载 /
   安装；非 AppImage 或缺少安装脚本时降级为「手动下载」提示，不静默失败。

Rust 模块划分（`src-tauri/src/`）：

```
src-tauri/
├── src/
│   ├── main.rs      装配层：路径/日志/单实例/工具端口/建主窗/注入 shim/托盘
│   ├── rpc.rs       通道分发表（显式 match；native → tools → updater；`#[tauri::command] rpc`）
│   ├── engine/      OJ 调度引擎（tick、增量拉取、基线落盘、会话状态机、事件推送）
│   ├── oj/          OJ 网络层（客户端/cookie/登录/消息/群操作/通知/排行榜）
│   ├── storage.rs   data.db：rusqlite + AES-256-GCM v2 信封、分页、导入导出
│   ├── settings.rs  setting.7c：enc7f: 口令加解密、启动期迁移
│   ├── webstore.rs  localStorage 白名单键落盘与 document-start 恢复
│   ├── proxy.rs     图片代理（image-proxy，跨域兜底）与 7 条 OJ 反代（历史兼容）
│   ├── native.rs    剪贴板/通知/对话框/下载/导出 PNG/外链/自启/相机
│   ├── windows.rs   主窗 + 计时悬浮窗 + 站点通知窗 + 工具宿主窗
│   ├── tools.rs     在线工具：manifest/下载/sha256/原子安装/工具静态服务
│   ├── updater.rs   GitLab feed / 下载校验 / 安装降级 / CHANGELOG / 赞助名单
│   └── state.rs     AppState / 事件广播 / 窗口状态 / 引擎快照缓存
├── shim/            注入脚本：api-shim.js（76 个 window.api）+ 辅助窗兼容脚本 + 导出 PNG
├── tests/           Rust 集成测试（端口、静态服务、原生能力、工具、更新）
├── icons/           应用图标
├── build.rs         编译期把 shim 打进二进制、注入 package.json 版本号
├── Cargo.toml       tauri 1.8 + axum/tokio/reqwest(rustls)/rusqlite(bundled)/aes-gcm…
└── tauri.conf.json  v1 配置：distDir=../dist、bundle、窗口
```

已知降级（有意为之，均有代码注释与测试覆盖）：

- **Linux 不启用托盘**：Tauri v1 的托盘静态链接 `libayatana-appindicator3`，NOILinux 目标机可能缺该库导致启动失败，因此仅 Windows 启用 `system-tray`，Linux 保持「关窗隐藏 + `wake-port` 第二实例唤起主窗」。
- **拖拽消息到桌面（`startFileDrag`）**：no-op，渲染层已退化为「下载文件」。
- **摄像头**：Windows 拉起系统相机并从图片库（含 OneDrive 重定向后的 `Pictures\Camera Roll`）取最新照片；Linux/macOS 提示「当前系统请用『文件』选择图片」。
- **站点通知窗**：只保证右下角 + 置顶，不强制全工作区/全屏可见（Tauri 1.8 无对应 API）。

## Linux 兼容：分发包自带 WebKitGTK

目标环境 **NOILinux（Ubuntu 20.04）** 的系统 WebKitGTK 是 2.28.3，且用户端**不能升级、没有外网、
没有 sudo**，因此 Linux 分发包采用「自带运行库」形态：

- 包内附带从 2.38.6 抽出的 webkit2gtk-4.0 ABI 运行库（`webkit238/`，解包约 89MB），
  启动器在拉起主程序前注入 `LD_LIBRARY_PATH`，**不改动系统目录**；
- 启动器同时设置 `WEBKIT_DISABLE_COMPOSITING_MODE=1`（虚拟机/无 GPU 环境不加会白屏或花屏）；
- **只有 Linux 自带 WebKit**：Windows 使用系统 WebView2，macOS 使用系统 WKWebView，
  这两个平台的产物不含 webkit 运行库，体积也小得多。

体积对比（Linux，x64）：

| 项目 | 体积 | 说明 |
| :--- | ---: | :--- |
| Linux AppImage | 目标 ≤60MB | 旧 Electron 版约 171MB |
| Linux deb | 目标 ≤40MB | 安装后从桌面启动 |
| Rust 可执行文件 | 约 26MB | 内嵌 `dist`（20.5MB）后；纯 Rust 代码约 6MB |
| `dist` 渲染产物 | 20.54MB | 其中 qqface 18.21MB（312 个 WebP 表情，80px/12fps/`?v=3`），其余 assets 2.2MB |

## 下载与安装

| 平台 | 安装包 |
| --- | --- |
| Windows | NSIS 安装包（.exe），x64、arm64 |
| Linux | AppImage / deb，x64、arm64 |
| macOS | dmg，Intel、Apple Silicon |

## 功能

目前已经完全支持：

- 发送 markdown 消息/文件/表情/自定义表情
- 文件通过 base64 直接发送，图片自动压缩至 102400 字符以内
- 自定义表情包：添加本地图片/动图为表情，添加他人发送的表情
- 增量式获取消息，智能去重避免重复获取
- 获取并显示好友/群聊的信息
- 在本地存储消息、个人设置等数据
- 获取并显示自己的 token/username/realname 等信息
- 群聊操作：新建/离开群聊，添加/踢出成员，禁言，设置/取消管理员，转让群主（仅群主），解散群聊
- Markdown 渲染，支持行内公式 `$...$` 与块级公式 `$$...$$`（KaTeX）
- 文件/图片点击在模态框中预览（图片大图、文本内容、不支持则提示）
- 长文本折叠显示「查看更多」，在模态框中展开完整内容
- 消息右键菜单：复制（图片/文件写入剪贴板）、转发、下载、添加表情
- 拖拽消息气泡：文本消息拖到输入框编辑，拖到会话列表转发；非文本消息拖拽转发
- 会话置顶，排序按置顶 > 有 realname > 最新消息时间
- 系统通知卡片：窗口未聚焦或最小化时弹出玻璃态消息卡片，可选屏幕四角位置、停留时长 3–20 秒，同一会话的连续消息合并为一条并累加计数，鼠标悬停暂停倒计时
- 通知规则：会话级「消息免打扰」、全局免打扰、定时免打扰（支持跨零点时段），以及「仅提醒提及我的」（群聊只在 @我 / @全体成员 时提醒）
- 提示音与隐私：Web Audio 合成提示音、音量可调并可即时试听；「隐藏消息内容」使通知只显示「收到一条新消息」；支持一键发送测试通知
- 应用内提示：窗口在前台时，其它会话的新消息用顶部轻提示提醒，正在阅读的会话不打扰；提到我的消息、未读数字与任务栏角标统一计数
- 设置面板按用途分组：外观与主题 / 通知与提醒 / 消息与网络 / 账号与安全 / 桌面与系统 / 数据与存储
- Ctrl+Enter 发送，Enter 换行
- 自定义快捷键，可在设置中修改
- 多主题切换（22 款主题），淡入淡出过渡动画
- 引用他人消息，@他人，@所有人
- 个人头像默认浅灰色背景 + 首字符（头像上传已移除）
- 按年级显示颜色/自定义年级颜色
- 双击头像/昵称拍一拍对方
- 屏蔽群聊：退出后检测到被拉入自动退出
- 不显示会话：从列表中隐藏，仍可通过搜索找到，右键「取消不显示」恢复
- 消息搜索（当前会话/全局搜索）
- 输入草稿持久化，切换会话自动保存/恢复，会话列表显示草稿标识
- 图片粘贴发送（Ctrl+V），Enter/Ctrl+Enter 发送方式切换
- Markdown 实时预览，文件待发送队列
- 全部标记已读
- 群聊最后消息发送者名称
- 消息多选模式，批量转发
- 消息日期分组线，代码块一键复制按钮，消息加载动画
- 搜索关键词高亮，搜索结果分页加载
- 网络状态检测，断网提示横幅
- 字体大小调节，数据缓存管理
- 聊天记录备份/恢复（导出/导入到文件）
- 深色模式跟随系统
- 工具中心：Markdown 编辑器（实时预览/导出图片）、图片编辑、交互式图编辑器、科学计算器、GeoGebra 绘图；5 个工具均为独立静态包，可在应用内按需下载/更新/卸载，SHA-256 校验，下载后可离线使用
- ……

工具包由官方商店统一分发（目录接口 `/api/tools/catalog`，包下载接口 `/api/tools/dl/<sha256>.7ft` 或旧版 `/api/tools/<id>/download`），客户端安装与更新均校验包内 SHA-256。

赞助名单与赞赏码由 GitLab 仓库提供（本仓库 `resources/brand/sponsors.json`、`resources/brand/donate-qr.jpg` 为同一份备份），可在应用内「赞助」面板查看。

如果你有什么好的建议，请前往[议题/issues](https://jx.7fa4.cn:9080/student-archive/7fa4-chat/-/issues)提交。

## 开发、构建与自动化脚本

### 环境前置

- **Node.js 22+**，完整安装依赖（不要加 `--omit=dev`）：

  ```bash
  npm install
  ```

- **Rust 工具链**（桌面端必需）：用 [rustup](https://rustup.rs/) 安装，`rustc >= 1.70`
  （`src-tauri/Cargo.toml` 的 MSRV）；apt 里的 rustc 太旧，不满足要求。

  ```bash
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  source "$HOME/.cargo/env"
  rustc --version
  ```

- **Linux 编译依赖**（Ubuntu 20.04 / Debian 系）：

  ```bash
  sudo apt-get install -y \
    libwebkit2gtk-4.0-dev libjavascriptcoregtk-4.0-dev \
    libgtk-3-dev libsoup2.4-dev libglib2.0-dev libcairo2-dev \
    build-essential pkg-config
  ```

- **Windows**：Visual Studio Build Tools（含「使用 C++ 的桌面开发」工作负载）+ 系统 WebView2 Runtime。
- **macOS**：Xcode Command Line Tools（`xcode-select --install`）。

### 桌面端（Tauri 1.8 + Rust）

```bash
npm run build              # 构建渲染层产物到 dist/ 并裁剪冗余字体
npm run dev                # 一条命令：Vite（127.0.0.1:5173，HMR）+ Tauri 桌面端
                           # 换端口 npm run dev -- --port 5174；只起前端 npm run dev -- --web-only
npm run tauri:dev          # 配合 --web-only 时，在另一终端单独启动 Tauri 壳（两者都用 5173）

npm run tauri:build:win    # 打包 Windows 安装包（NSIS / MSI，使用 tauri.windows.conf.json）
npm run tauri:build:linux  # 打包 Linux 安装包（deb / AppImage / tar.gz，自带 WebKitGTK 2.38.6）
```

等价的手工构建命令（适合排查 Rust 侧问题）：

```bash
npm run build                                     # 先产出 dist
cd src-tauri
cargo build --release --features custom-protocol  # 构建内嵌 dist 的 Rust 主程序
cargo test                                        # Rust 单测 + 集成测试（Windows 需设 TEMP/TMP 到 .tmp\testtemp）
```

Rust 侧可用环境变量覆盖路径，便于本地调试：`CHAT7FA4_DATA_DIR`（数据目录）、
`CHAT7FA4_DIST`（静态产物目录）。

### 网页版（轻客户端）

网页版复用同一套 `src/` 前端，用 `src/engine/web-engine.js` 在浏览器内提供与 Tauri Rust 引擎相同的
RPC/事件契约，业务代码零分叉。方案与限制（无持久化/刷新全量重拉/无工具/无后台通知/需同源部署）见
[docs/web-design.md](docs/web-design.md)。

```bash
npm run dev:web             # 本地开发（Vite，base=/7fa4-chat/web/，http://127.0.0.1:5174）
npm run build:web           # 构建到 out/web/（单入口 index.html，不含 site-notice/tool-window）
npm run build:web:site      # 构建并原子同步到 site/public/web/，随官网一起发布
node tests/web/web-engine.test.mjs   # web 引擎单测（fake fetch + fake timers）
```

本地预览：先 `npm run site:dev`（或 `node site/server.js`），再访问 `http://127.0.0.1:5300/web/`。
真实 OJ 登录需要与 OJ 同源（Cookie 会话），本地只能验证页面与构建产物。

### 官网、工具中心与反馈服务

```bash
# 官网与反馈服务
npm run site:build           # 构建官网主页产物
npm run site:dev             # 启动官网与反馈本地服务（http://127.0.0.1:5300）
npm run site:test            # 运行官网与反馈本地联调检查（需开放回环网络）

# 工具中心（工具包构建；发布改为本地构建后提交官网工具商店，不再走 CI）
npm run build:tools          # 构建到 dist-tools/（packages/<id>/<version>.zip + tools.json，不入库）
npm run tools:local          # 构建并安装到本机数据目录调试
```

工具包**不再由 CI 发布**（旧的 GitLab `TOOLS` 软件包发布链与 `.github/workflows/tools.yml` 已移除）：
作者本地 `npm run build:tools` 后，把 `dist-tools/packages/<id>/<version>.zip` 提交到官网工具商店的
`POST /api/tools/submit`，由管理员审核/直接发布。完整契约（鉴权、manifest 要求、审核流程）见
[site/README.md](site/README.md#工具商店)。

```bash
# 示例：取开发者令牌后提交 zip（manifest.author 必须等于该 uid；新 id 进入待审，同作者升版直接发布）
TOKEN=$(curl -s -X POST https://jx.7fa4.cn:8888/7fa4-chat/api/tools/dev/token \
  -H 'Content-Type: application/json' -d '{"uid":<你的 OJ UID>}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
curl -X POST https://jx.7fa4.cn:8888/7fa4-chat/api/tools/submit \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/zip' \
  --data-binary @dist-tools/packages/<id>/<version>.zip
```

目录查询 `GET /api/tools/catalog`，自己的提交 `GET /api/tools/my`；服务端当前**不支持** `Idempotency-Key`，
重试前先用 `/api/tools/my` 确认是否已提交成功。

### 测试与校验

```bash
npm test                                               # 渲染层全部核心检查：sfc 绑定 / CSS / Markdown / 滚动 / 通知 / 发布脚本 / 工具
node scripts/tauri-shim/test-shim.mjs              # 321 条断言：76 个 window.api 方法与 Tauri 1.8 IPC/Event 契约
node scripts/tauri-shim/check-webkit-compat.mjs    # 检查 dist 产物的 WebKitGTK 2.38 / Safari 16.0+ 语法兼容性
npm run check:sfc                                      # 静态检查所有 .vue 模板与 <script setup> 绑定
npm run check:css                                      # 检查未使用的 CSS 选择器
npm run test:md                                        # Markdown 渲染、表情、输入区、消息格式测试


cd src-tauri && cargo test                             # Rust 单测 + 集成测试（Windows 需设 TEMP/TMP 到 .tmp\testtemp）
bash scripts/tauri/verify-linux-package.sh              # Linux 包验收：包内容 + ldd + 真实启动 + 截图（见 scripts/tauri/README.md）
```

### CI 与发布

仓库只有一条 CI 工作流 [.github/workflows/release.yml](.github/workflows/release.yml)，**只负责「整个应用」的构建与更新发布**：
工具包不在 CI 构建/发布（见上文「官网、工具中心与反馈服务」，发布 = 本地 `build:tools` + 官网商店提交）。

- 触发：推送 `v*` tag（构建并发布）或手动 `workflow_dispatch`（仅构建，产物从本次 Actions run 的 Artifacts 下载）。
- 权限：默认 `contents: read`，仅 GitHub Release job 提升 `contents: write`；GitLab 发布使用 secret `GITLAB_TOKEN`。
- Job 顺序：
  1. `preflight`：版本一致性门禁 —— `package.json` / `src-tauri/Cargo.toml` / `crates/7fa4-core/Cargo.toml` /
     `src-tauri/tauri.conf.json` / `CHANGELOG` 顶部段落 / tag 名必须一致，并验证 `build-release-body.mjs` 能提取正文；
  2. `test`：`npm ci` + `check:sfc` + `check:css` + 渲染层单测（`test:md/test:scroll/test:notify/test:release/test:tools`）
     + `cargo test --manifest-path crates/7fa4-core/Cargo.toml --features mock-shell`（平台无关核心 crate）；
  3. `build`：Windows NSIS（`tauri:build --bundles nsis`，x64）与 macOS dmg（x64/arm64）矩阵；
  4. `build-linux`：`ubuntu-22.04` runner + `ubuntu:20.04` 容器（glibc 2.31），自带 WebKitGTK 2.38.6，
     产出 AppImage/deb/目录更新包，并用 `verify-linux-package.sh --skip-gui --no-install` 做 CI 静态验收；
  5. `release-github`（仅 tag）：汇集产物 → 归一命名 → 生成 `latest.json` → GitHub Release；
  6. `release-gitlab`（仅 tag）：同一套产物上传到自建 GitLab（generic `latest/` + Release），并做发布后只读校验。
- 发布后校验脚本 `scripts/release/verify-release.mjs` 会顺带对比官网工具商店目录与本地 `tools/*/tool.json` 版本
  （只是提示性告警，提醒作者是否漏提交工具包）。
- 发版步骤：同步 `package.json` 版本 → 同步 `src-tauri/Cargo.toml` 与 `crates/7fa4-core/Cargo.toml` 的 `[package].version`
  → 在 `CHANGELOG` 顶部新增 `## <version>` 段落 → 打 `v<version>` tag 推送（`src-tauri/tauri.conf.json` 引用
  `../package.json`，无需单独改）。任何一处漏改都会在 `preflight` 直接失败。
- **剩余风险 / 待办**：macOS 仅构建未签名未公证（首次对外发布前需配证书与 notarytool）；Linux 构建依赖
  `apt-get download` 抓取 focal 固定版本 webkit2gtk（Launchpad 兜底），离线/上游撤包时可能失败；GitLab
  项目路径、token 名与 `https://jx.7fa4.cn:9080` 端点硬编码在 `release.yml`，迁移需同步修改。

### 维护

```bash
npm run sync:luogu           # 从上游 luogu-markdown-editor 同步模块与样式
npm run clean                # 清理构建输出与临时目录
```

### 文档索引

- [docs/PROJECT-GUIDE.md](docs/PROJECT-GUIDE.md)：**项目框架、运行方式、测试与打包的完整指南**（Tauri 架构总览、目录结构、Tauri IPC/事件、NOILinux 分发）
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：桌面端运行期架构（进程模型、Tauri IPC、OJ 引擎、存储、工具、更新、Linux 自带 WebKit）
- [docs/web-design.md](docs/web-design.md)：网页版（方案 A 轻客户端）数据流、事件/RPC 契约、构建部署与 web 降级清单
- [scripts/tauri/README.md](scripts/tauri/README.md)：Tauri 桌面端构建/打包/冒烟与 Linux 自带 WebKit 细节
- [scripts/tauri-shim/README.md](scripts/tauri-shim/README.md)：bridge shim 与 WebKit 兼容守卫
- [site/README.md](site/README.md)：官网 / 反馈 / 工具商店服务（含「工具商店」提交契约）
- [.github/workflows/release.yml](.github/workflows/release.yml)：应用构建与发布 CI（工具包不走 CI）
- [deploy/README.md](deploy/README.md)：服务器自动部署
- [CHANGELOG](CHANGELOG)：版本更新记录

服务器自动更新与部署（无需再手动 SSH 登录改文件）详见 [deploy/README.md](deploy/README.md)。
