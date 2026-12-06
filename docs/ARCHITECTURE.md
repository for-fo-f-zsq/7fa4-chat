# 桌面端架构（Tauri 1.8 + Rust）

> **分支状态**：Tauri 迁移已并入主线（`main`，5.0.0）；原 Electron 4.0.3 代码保存在 `electron` 分支。
> 本仓库位于 `D:\projects\7fa4-chat`（Electron 旧仓可直接检出 `electron` 分支，或使用 `D:\projects\7fa4-chat-electron`）。

本文是现行运行期架构，代码在 `src-tauri/`，渲染层在仓库根（`src/`、`public/`、`dist/`）。

## 1. 进程模型

单个 Rust 进程，没有 Node sidecar。启动顺序（`src-tauri/src/main.rs`）：

1. 解析路径：数据目录 Windows `%APPDATA%\7FA4 Chat`、Linux `$XDG_CONFIG_HOME/7FA4 Chat`、macOS
   `~/Library/Application Support/7FA4 Chat`（`CHAT7FA4_DATA_DIR` 可覆盖）；前端产物默认仓库内
   `dist`（`CHAT7FA4_DIST` 可覆盖）。
2. 单实例：`data_dir/wake-port` 记录唤醒端口，第二个实例回连并唤起主窗后退出。
3. 绑定工具端口 `20020..20039`（`data_dir/local-port-tools`），供已安装工具页使用。
4. 建主窗：生产 `WindowUrl::App("index.html")` → `tauri://localhost`（编译期内嵌 `dist`）；
   开发 `CHAT7FA4_DEV_URL` → Vite `http://127.0.0.1:5173`。1100×830、无边框，加载完成后再显示。
5. `initialization_script` 注入：`webstore::restore_script`（恢复持久化 localStorage）+ 桥接
   `shim/api-shim.js`（编译期内嵌）。
6. Windows 建系统托盘；`register_uri_scheme_protocol("tool")` 仍注册但工具页实际走本地 HTTP
   端口（见 §6）；启动更新定时检查。

## 2. 前后端通信（Tauri 原生通道）

渲染层通过注入的 `window.api` 与 Rust 通信，**不经过本地 HTTP origin、没有 SSE**：

- **调用**：`window.__TAURI__.tauri.invoke('rpc', { method, args })` → `#[tauri::command] rpc`
  → `dispatch_rpc_async`（`tokio::task::spawn_blocking`）→ `rpc::dispatch` 显式 match。
- **事件**：Rust `app.emit_all(channel, payload)` → 渲染层 `window.__TAURI__.event.listen`。
- `window.api` 共 **89 个方法**（方法清单权威源：`src/platform/tauri-api-methods.js`）；
  其中 6 个同步方法（`getCachedWindowState`、`startFileDrag`、`appFlushDone`、`offToolProgress`、
  `replyToolUsers`、`syncSiteNotice`）在 shim 内
  读内存缓存同步返回，不阻塞页面。
- `tauri*.conf.json` 均为 `withGlobalTauri: true`，shim 直接用 `window.__TAURI__`；
  CSP 的 `frame-src` 额外允许 `http://127.0.0.1:*` 与 `http://localhost:*`（工具 iframe）。

## 3. OJ 引擎（网络交互全部在 Rust）

`src-tauri/src/oj/**`（HTTP 客户端、cookie jar、登录、消息、群操作、通知、排行榜）+ 
`src-tauri/src/engine/**`（调度器、状态机、事件）。

- 引擎跑在独立 std 线程 + `current_thread` tokio runtime；命令走主通道，交互式命令（info、
  拉消息、群操作）走 `fast_tx` 快通道（独立任务并发执行，不被 tick 阻塞）。
- tick 默认 1s：`target-times` → 增量拉取（翻页、同秒补拉、回填上限）→ `info`/`token`/通知按时间
  due（60s / 15s / 60s）。
- 首次启动（无基线）按旧语义全量拉取一次（user/send_user/group，`take=100`、自动翻页）；
  基线落盘 `data_dir/engine-baselines.json`，二次启动只补增量，启动 <1s 就绪。
- 会话失效 → 状态机 `session_valid=false` → 有保存的账号口令时自动重登（冷却 10min/30min）。
- 事件（`oj-status`、`oj-info`、`oj-chats`、`oj-token`、`oj-notices`、`oj-relogin`、`oj-error` 等）
  由引擎 `state.publish` 推给渲染层；`oj-chats` 带单调 `seq`，渲染层按 seq 去重。
- 图片：跨域图片经 `image-proxy` RPC 在 Rust 侧拉取并转 `data:` URL（限 http/https、拒绝内网、
  16MB / 20s 上限）。

## 4. 本地存储

- `data.db`（rusqlite，WAL）：`kv` / `messages` / `convos` / `prefs`；AES-256-GCM 信封
  `{v:2,iv,tag,data}`，口令 `7fa4-chat::userdata::v2`，**与 Electron 版字节兼容**；
  `kv.data-key-ver` 不符时整库作废重建（既定策略）。
- `setting.7c`：设置；登录口令 `enc7f:` 前缀加密，安全存储不可用时降级明文并在日志告警。
- `users.7c`：内置用户库静态资源（`7fa4-chat::users-db::v1`）。
- `webstore.json`：`localStorage` 白名单键（登录态、设置、连接历史等）的落盘副本。旧 origin
  （`http://127.0.0.1:*`）的存储由历史迁移逻辑导出，`tauri://localhost` 启动时由
  `restore_script` 在 document-start 恢复。

## 5. 窗口、原生能力

- `native.rs` / `windows.rs` / `interaction.rs`：主窗与三种辅助窗（计时悬浮窗、站内通知窗、
  工具宿主窗）、窗口拖拽与边缘缩放（Windows 走 `WM_NCLBUTTONDOWN`，Linux 走
  `gdk_window_begin_resize_drag`；顶部边缘带 4px 判缩放）、托盘（Windows：
  显示窗口/重启/退出）、单实例、开机自启、剪贴板、文件/图片选择、下载、导出 PNG、系统通知
  （Windows 注册 AUMID 身份，通知点击回传 `notif-click`）、相机（Windows 拉起系统相机并轮询
  Pictures / Camera Roll 目录，兼容 OneDrive 重定向后的图片库）。

## 6. 在线工具

- 工具包 = 纯静态 HTML/JS 目录（无归档、无 Node 进程）；清单在
  `${gitlab}:9080/api/v4/projects/886/packages/generic/TOOLS/latest/tools.json`，逐文件下载并校验
  size + sha256，原子安装到 `data_dir/tools/<id>/<version>/`。
- 入口 URL：`http://127.0.0.1:<tool_port>/__tools/<id>/<entry>`，由 `tools-get-entry-url` 返回，
  渲染层塞进工具宿主窗的 iframe。**自定义协议 `tool://`/`https://tool.localhost` 在 WebView2 下
  无法加载 iframe 子资源（历史白屏根因），仅保留协议注册作兜底。**
- 工具端口只暴露 installed.json 清单内文件，并做路径穿越防护。

## 7. 自动更新

- 读取 GitLab generic 包：`latest.json`（`{version, sha256, size, url}`）+ 目录包；检查/下载/安装
  进度通过 `update-status` 事件推送。
- 安装：AppImage/目录包交给随包 `install-update.sh`（等旧进程退出后切换版本目录再 exec）；
  非 AppImage 或缺少脚本时返回 `{status:"manual-required", url}` 提示手动下载。

## 8. Linux 分发（自带 WebKitGTK）

NOILinux（Ubuntu 20.04.1）系统 WebKitGTK 是 2.28.3，且不能升级、无外网、无 sudo：

- deb / AppImage 内附 `webkit238/`（WebKitGTK 2.38.6 的 webkit2gtk-4.0 ABI 运行库，解包约 89MB），
  启动器在 exec 前注入 `LD_LIBRARY_PATH` 并 `cd` 到库目录（helper 用相对路径查找），不改系统目录。
- 目标机仍需系统自带 webkit2gtk-4.0（helper 存根来自系统），包内库只替换引擎与 JavaScriptCore。
- Windows 用系统 WebView2、macOS 用系统 WKWebView，均不打包 webkit。

## 9. 测试与验收

- `cd src-tauri && cargo test`（离线）：222 passed / 3 ignored，覆盖端口/静态守卫/RPC 分发/存储/
  引擎（mock OJ 的 axum 服务）/工具安装/更新解析；`cargo clippy --all-targets` 仅有少量历史 warning。
- `npm test`：SFC 绑定、CSS 选择器、Markdown、滚动、通知、发布脚本、工具包等渲染层检查。
- `scripts/tauri/verify-linux-package.sh`：Linux 包验收（静态布局、`ldd`、真实启动、截图，
  CI 可用 `--skip-gui --no-install`）；`scripts/tauri-shim/check-webkit-compat.mjs`：
  扫产物中 WebKitGTK 2.38.6（Safari 16.0）不支持的语法（lookbehind 等）。
- 手动验收：Windows 实机（安装包/便携包）+ Linux VM（deb/AppImage）。

## 10. 已知限制

| 能力 | 现状 |
| :--- | :--- |
| 消息/文件拖出到桌面 | `start-file-drag` 仍为降级实现（返回 false，渲染层退化为下载） |
| 站内通知窗 | 右下角置顶，不强制全工作区可见（Tauri 1.8 无对应 API） |
| 通知图标 | 使用系统默认图标 |
| 内存 | WebKit/WebView2 引擎基线较重，真实数据稳态约 300MB+（Electron 版约 170MB） |
| 会话列表最新消息 | 偶发「有消息但列表没显示最新」仍在排查 |
| macOS | 配置存在，未实机验证 |
| Web / Android | 暂缓开发（旧适配代码已删除，服务器 `/web/` 托管保留） |
