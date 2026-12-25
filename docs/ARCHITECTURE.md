# 7FA4 Chat 架构说明（5.1.0 / Electron）

> 适用版本：Electron 主线 5.1.0 及以后（5.0.0 是 Tauri 分支的历史版本，仅迁移参考）。桌面端由 Electron 构建，消息引擎为主进程 CommonJS JS 模块，前端与 Android / 网页端共用同一套 Vue 3 代码与引擎契约。
>
> 本文描述**现行实现**。阅读时配合源码：主进程入口 `src/main/index.js`、引擎 `src/main/engine/`、桥 `src/preload/index.js` 与 `src/renderer/src/engine/`。

## 目录

1. [总体设计](#1-总体设计)
2. [进程模型](#2-进程模型)
3. [主进程](#3-主进程)
4. [主进程 JS 消息引擎](#4-主进程-js-消息引擎)
5. [preload 与 window.api](#5-preload-与-windowapi)
6. [渲染进程](#6-渲染进程)
7. [IPC 白名单与安全模型](#7-ipc-白名单与安全模型)
8. [工具平台](#8-工具平台)
9. [本地存储](#9-本地存储)
10. [自动更新](#10-自动更新)
11. [网页版](#11-网页版)
12. [Android](#12-android)
13. [测试与 CI](#13-测试与-ci)
14. [数据目录](#14-数据目录)
15. [已知限制](#15-已知限制)
16. [关键文件索引](#16-关键文件索引)

---

## 1. 总体设计

客户端是一个「薄渲染层 + 厚主进程」结构：

```text
┌────────────────────────────── Electron main（Node.js） ──────────────────────────────┐
│  index.js                                                                             │
│   ├─ 本地回环 HTTP 服务（express + OJ 反向代理）          ← 渲染层所有 API 请求走这里   │
│   ├─ BrowserWindow / Tray / Notification / 独立工具窗     ← 原生能力                   │
│   ├─ src/main/engine/  （消息引擎：轮询、同步、RPC、事件） ← 唯一 OJ 会话持有者          │
│   ├─ src/main/storage.js（SQLite + AES-256-GCM）          ← 唯一落盘者                  │
│   └─ electron-updater / 工具安装器 / tool:// 协议                                       │
└───────────────────────────────────────────────────────────────────────────────────────┘
            ▲ contextBridge（preload）            │ 127.0.0.1 本机 HTTP（API / 静态资源）
            │ window.api / window.api.engine       ▼
┌─────────────────────────────── Renderer（Vue 3 + Vite） ──────────────────────────────┐
│  store / views / composables                                                          │
│   └─ engine/bridge.js  ← 传输选择：IPC（Electron）｜浏览器内 web-engine｜HTTP/SSE（旧壳） │
│   └─ engine/apply.js   ← 事件与 RPC 结果统一落 store（唯一数据应用层）                    │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

三条硬性原则贯穿全仓：

1. **单一写者**：消息数据只由渲染层的 store 写（经 `store-save-all` 全量快照），引擎只持久化同步基线（`engine-baselines:<uid>`）与 `oj-chats` 的 `seq`；引擎不直写消息，避免双写竞态。
2. **单通道**：同步与消息读写全部收口到 `src/main/engine/` 的 RPC / 事件；渲染层不再自己发 OJ 轮询请求（网页版例外，由浏览器内 `web-engine.js` 顶替主进程引擎，契约完全一致）。
3. **白名单**：IPC 通道、IPC 调用来源、事件名、工具 URL、导航 URL、本地服务 Host/Origin 都按白名单校验，默认拒绝。

## 2. 进程模型

| 进程 | 载体 | 职责 | 约束 |
| --- | --- | --- | --- |
| main | Electron 主进程（Node.js，CommonJS） | 窗口、托盘、通知、本地服务与代理、消息引擎、SQLite 存储、工具安装与 `tool://`、自动更新、退出落盘 | 不阻塞启动：引擎初始化失败只让 `engine:rpc` 返回结构化错误 |
| preload | 每个窗口一个，隔离上下文 | 用 `contextBridge` 暴露 `window.api`（含 `window.api.engine`），转发 IPC 并解包 `{ok,data,error}` | 无业务逻辑，不做网络与存储 |
| renderer | Electron Chromium（Vue 3 SPA） | UI、状态、消息应用（`apply.js`）、分页、通知渲染 | `nodeIntegration:false`、`contextIsolation:true`、`sandbox` 视窗口而定 |

主进程没有额外原生扩展：引擎与存储都是纯 JS / Node 内置模块（`node:sqlite`、`node:crypto`、`node:fs`），因此无需编译原生依赖。

窗口清单：

| 窗口 | 入口 | webPreferences |
| --- | --- | --- |
| 主窗口 | `http://127.0.0.1:<port>/`（开发态为 Vite `127.0.0.1:5173`） | `preload`、`contextIsolation:true`、`nodeIntegration:false`、`webSecurity:true`；保留 `backgroundThrottling` 默认值，让页面可见性驱动轮询降频 |
| 独立工具窗 | `tool://<id>/<entry>`（生产）或 `tool-window.html`（开发） | 专用最小化 preload（`src/preload/tool-host.js`，剥离主窗口 IPC），额外 `sandbox:true` |
| 站点强制通知窗 | `site-notice.html`（`file://` 本机页面） | 独立 preload（`site-notice.js`）、`sandbox:true` |

## 3. 主进程

入口 `src/main/index.js`，已按职责拆分为 `src/main/app/`（代理服务、安全、设置、更新、文件拖拽、引擎桥、通知窗）、`src/main/lib/`（原子写盘、MIME、网络防护、ZIP）、`src/main/tools/`（CSP、KV 存储、商店、投稿、系统能力）与 `src/main/engine/`（14 个 CommonJS 消息引擎模块），并辅以 `storage.js`、`tool-platform.js`、`tool-windows.js` 与 `server-profile.js`。打包后的入口是 `src/main/loader.js` → `require('bytenode')` → `require('./index.jsc')`（`npm run build` 中的 `scripts/desktop/build-jsc.mjs` 生成，安装包内不含主进程源码明文）。

### 3.1 启动时序

```text
模块顶层
  ├─ protocol.registerSchemesAsPrivileged([tool])
  └─ app.setAppUserModelId('com.7fa4.chat') / 单实例锁

app.whenReady()
  ├─ protocol.handle('tool')          注册 tool:// → userData/tools/<id>/<version>/
  ├─ new UserStore(data.db).init()    建表、WAL、加密校验
  ├─ 读 setting.7c（密码经 safeStorage 解密，旧明文迁移加密）
  ├─ 应用设置：最小化到托盘 / 开机自启 / API 源站 / 自动更新
  ├─ ensureEngineReady()              引擎实例化（失败不阻塞）
  ├─ ToolWindowManager(...)           独立工具窗宿主
  ├─ setPermissionRequestHandler      仅放行必要权限
  ├─ app.on('web-contents-created')   window.open / 导航拦截
  ├─ await startServer()              本地 express（动态端口）
  ├─ createWindow()                   主窗口 + loadRenderer 重试
  ├─ createTray()                     托盘
  └─ initAutoUpdater()                仅打包态
```

### 3.2 本地 HTTP 服务与代理

渲染层的 API 请求全部是**相对路径**，由主进程的本地 express 服务转发到 OJ：

- 监听 `127.0.0.1`，端口优先复用上次记录（`userData/local-port`），否则在 `20000–20019` 区间尝试，再退化为系统分配；
- 端口写入系统临时目录的 `7fa4-chat-dev-port` 握手文件，供 Vite 开发服务器动态代理（`config/electron.vite.config.js` 的 `dev-api-proxy` 插件按握手文件转发 `/api`、`/chat`、`/user`、`/ranklist`、`/notices`）；
- 生产环境同一服务用 `express.static(out/renderer)` 托管前端，并对未知路径回 `index.html`（SPA 路由兜底）；
- 反向代理路由（`http-proxy-middleware`，`changeOrigin`）把 `/api`、`/chat`、`/user`、`/ranklist`、`/notices`、`/notice`、`/logout` 转发到当前「API 网址」源站的 `:8888`；
- 入口先做 **Host / Origin / Sec-Fetch-Site 白名单**校验（只接受本机端口与开发端口），防止 DNS rebinding / 跨站请求伪造；
- 退出时停止服务并清空握手文件（写入 0）。

### 3.3 窗口、托盘与通知

- 主窗口 1100×830、无边框（`frame:false`）、按当前主题设置 `backgroundColor`，避免加载闪烁；
- `loadRenderer()` 会依次尝试 `localhost` / `127.0.0.1` / `::1`（最多 3 次），失败时加载 `data:` 诊断页（提示端口占用与 `npm run dev`）；
- 关闭按钮按设置「最小化到托盘」或触发 `ensureFlushedBeforeQuit` 后再关；托盘菜单提供显示窗口 / 重启 / 退出；
- 站点强制通知使用独立无边框置顶窗口（`screen` 右下角定位）：主进程向通知窗推送 `site-notice-state`，渲染层用 `site-notice-sync` / `site-notice-resize` 同步状态与高度，通知窗的「确认 / 已读 / 查看页面」通过 `site-notice-cmd` 与 `site-notice-action` 回传主进程；
- 系统通知使用 Electron `Notification`，点击后聚焦主窗口并跳到对应会话。

### 3.4 退出与落盘

退出流程保证「先落盘再退出」：

1. `close` / `before-quit` 拦截 → `ensureFlushedBeforeQuit()`：向渲染层发 `app-flush-before-close`，渲染层写库完成后回 `app-flush-done`，超时 5 秒放弃等待；
2. 关闭辅助窗口（工具窗、站点通知窗）；
3. `will-quit`：清空 dev 端口握手文件 → `disposeEngine()`（`flush()` → `stop()` → `dispose()`）→ 清理文件拖出临时目录 → `UserStore.checkpoint()` + `close()`。

### 3.5 站点切换与 chat.forfof.cloud（多后端）

一个安装包可以连多个后端，靠 `settings.apiUrl`（「API 网址」）切换，不需要另外打包：

- **协议子集**：chat.forfof.cloud 实现 OJ 的接口子集即可（`/api/login`、`/api/files`、`/chat/info`、`/chat/chat`、`/chat/users`、`/chat/group`、`/notices`），引擎 `src/main/engine/client.js` 以 `resolveBaseUrl(apiUrl)` 拼接所有请求（带端口则保留端口，无端口且是官方镜像才补 `:8888`），渲染层一律用相对路径。
- **能力协商**：`/chat/info` 的 `caps`（如 `files`、`users`）决定差异功能是否出现（上传按钮、用户列表），`limit` 决定消息/文件大小上限；OJ 不带 caps 时按空数组处理，行为不变。
- **数据分区**：`src/main/server-profile.js` 用 `deriveServerIdFromUrl(url, reportedServerId)` 生成分区 id（优先信任后端自报的 `server.id`，否则用 `host_port`），决定 `data-<serverId>.db`、`files-cache/<serverId>/`、工具子目录与商店缓存文件。后端在 `/chat/info` 回报 `server.id` 时，渲染层调用 `syncServerId` → 主进程 `sync-server-id`：写 `setting.serverId` → 关旧 `UserStore` → 按新分区开库 → 重启引擎 → 重载窗口。**同一后端换 http/https 或域名/IP 也会落到不同分区**，这是有意的（宁可多一个空库，也不让两份数据混在一个文件里）。
- **登录信息分开**：cookie 按 host 存在 Chromium `session` 里（引擎与文件下载共用 `session.defaultSession`），切后端必须重新登录；主题、快捷键等与后端无关的偏好保持全局。
- **切换时序**：`stopServer()`（等 close）→ `startServer(newPort)`（等 listening）→ `ensureEngineReady()` → `webContents.reload()`，避免重载请求落在旧引擎窗口期白屏。
- **文件下载登录态**：消息只带 `url` 的附件（chat.forfof.cloud 上传的文件）由主进程 `download-file-from-url` / `open-file-from-url` 用 `session.defaultSession.fetch` 拉取（带 cookie），`cache-file-from-url` 预热缓存供拖出；三者都做私网地址拦截、32MB 上限与扩展名白名单，白名单外的文件只定位不执行。
- **工具商店**：`toolsStoreBase()` 跟随当前后端，catalog 由各后端自己下发；工具包格式与安装路径不变。

## 4. 主进程 JS 消息引擎

位置：`src/main/engine/`（CommonJS，14 个模块；构建时由 `config/electron.vite.config.js` 的 `MAIN_CJS_DIRS` 原样拷贝到 `out/main/engine/`，运行时通过 `require` 加载）。提供方：

```js
createEngine({ app, session, userDataDir, logger, store, getSettings, fetchImpl, timers, now })
// → { start, stop, rpc, on, flush, dispose, snapshot, getStatus }
```

网络依赖 Electron `session.defaultSession.fetch`，因此请求自动携带 OJ 登录 Cookie，主进程不需要自建 Cookie 容器。

### 4.1 模块职责

| 模块 | 职责 |
| --- | --- |
| `index.js` | 引擎装配：状态对象、生命周期（`start` / `stop` / `flush` / `dispose`）、轮询调度、首爬、RPC 方法表、事件发送 |
| `constants.js` | 常量：`BASE_URL`、轮询/退避间隔、周期刷新间隔、基线 key 规则、`PASSWORD_SALT` 等 |
| `client.js` | OJ HTTP 客户端：`/chat/*`、`/api/login`、`/logout`、`/notices`、`/notice/:id/:field/:flag`、`/user/:uid/friend/json`、`/ranklist`；失败返回 `{ok:false, code, message}`，`code ∈ network / session_invalid / bad_response` |
| `auth.js` | 登录辅助：`md5(password + salt)`、登录/登出、自动重登与冷却（只依赖 `node:crypto`） |
| `sync.js` | 同步纯函数层：`target-times` → 变更列表 → 拉取 → 按 `id` 去重与 `send_time` 排序（不碰网络与状态，便于单测） |
| `status.js` | 连接状态机：`ok / connecting / reconnecting / offline / rejected`，连续失败 3 次判定离线，状态迁移时广播 `oj-status` |
| `events.js` | 事件通道校验与转发（9 个白名单事件、`oj-chats` 全局单调 `seq`） |
| `storage-adapter.js` | 引擎持久化边界：只读写 `kv` 表的 `engine-baselines:<uid>`（发送时间基线）与 `engine-seq`；消息一律不写 |
| `rpc.js` | RPC 分派：未知方法/参数非法/未实现抛带 `code` 的 `EngineError`，业务失败返回 `{success:false, reason, message}` |
| `ranklist.js` | 排行榜 HTML 解析（无 DOM）：输出 `{success, users:[{uid,username,nickname,grade,score,realname,seat,rating,rank}], page, hasNext}` |
| `errors.js` | 统一错误码：`network / session_invalid / not_logged_in / bad_response / invalid_args / unsupported / internal / not_found` |

### 4.2 同步算法

每 1 秒一轮（页面隐藏时降频到 10 秒，连续失败 ≥3 次退避 10 秒）：

```text
tick:
  1. GET /chat/target-times?group_ids=…&user_ids=…   → 各 target 的最新 send_time
  2. 与基线（KV 中的 engine-baselines:<uid>）比较：
       - 无基线（fresh）→ 只登记基线，不拉历史
       - sec > 基线      → 产生变更，增量拉取
       - sec === 基线    → 本秒已补拉过则忽略（sameSecond 去重），否则补拉一次
       - sec < 基线      → 过期响应，忽略
  3. 对变更 target 分页 GET /chat/chat?…&end_time=&take=&target_id=
  4. 过滤脏数据 → 按 id 去重 → 按 send_time 升序 → 合并为一条 oj-chats 事件
     （附全局递增 seq，渲染层用它丢弃乱序/重复事件）
```

周期任务与轮询并行：每轮 tick 拉 `/chat/target-times` 与站点通知；每 5 轮刷新一次 `/chat/info`（桌面与网页引擎同一节拍，渲染层随这次 `oj-info` 刷新 `/chat/users`）；token（剩余发言额度）按 15 秒续期。启动后的首次同步（首爬）会拉取会话/消息基线，完成后广播 `oj-initial-done`。

### 4.3 RPC 方法（渲染端 → 引擎）

| 方法 | 说明 |
| --- | --- |
| `oj-start` / `oj-stop` | 启动 / 停止引擎（`oj-start` 携带登录态信息） |
| `oj-snapshot` | 取引擎当前快照（连接状态、基线、计数等） |
| `oj-login` / `oj-logout` / `oj-reconnect` | 登录、登出、重连 |
| `oj-set-visibility` | 页面可见性变化（驱动降频/恢复） |
| `oj-set-poll-interval` | 调整轮询间隔 |
| `oj-set-active` | 当前激活会话（用于优先级） |
| `oj-info` | 拉取 `/chat/info`（好友/群/额度） |
| `oj-fetch-chats` | 分页拉取历史消息（上滑加载） |
| `oj-send` | 发送消息（本秒内重复发送会被去重/限流） |
| `oj-send-token-refresh` | 刷新剩余发言额度 |
| `oj-notices-fetch` / `oj-notice-set` | 拉取站点通知 / 标记确认与已读 |
| `oj-ranklist` | 排行榜分页（最多 200 页） |
| `oj-group-action` / `oj-friends` | 群操作、好友相关请求 |

调用约定：成功直接返回业务数据（多为 `{success:true,…}`）；业务失败返回 `{success:false, reason, message}`；结构性失败抛带 `code` 的错误，经 IPC 变成 `{ok:false, error:{code,message}}`。

### 4.4 事件（引擎 → 渲染端）

主进程把引擎事件广播为 `engine:event:<name>`，仅 9 个白名单事件（未登记事件会被丢弃）：

| 事件 | payload |
| --- | --- |
| `oj-status` | 连接状态对象（state/online/apiReachable/sessionValid/延迟等） |
| `oj-info` | `/chat/info` 原始响应 |
| `oj-chats` | `{seq, kind, id, chats, page, initial, totalFetched?}`，`seq` 全局单调 |
| `oj-initial-done` | `{ok, totalFetched}` |
| `oj-token` | `{remain, total, timeLimit}` |
| `oj-notices` | `{notices, updatedAt}` |
| `oj-notice-updated` | `{id, field, value}` |
| `oj-relogin` | `{state, lastError?}` |
| `oj-error` | `{scope, code, message}` |

引擎生命周期与主进程绑定：`app.whenReady` 时实例化，退出时 `flush()` → `stop()` → `dispose()`；实例化失败只让 `engine:rpc` 返回 `{code:'engine_unavailable'}`，不阻塞窗口与工具。

## 5. preload 与 window.api

`src/preload/index.js` 用 `contextBridge.exposeInMainWorld('api', {...})` 暴露能力，分三组：

1. **平台能力**：版本/平台、设置读写、窗口控制（最小化/最大化/关闭/状态订阅）、剪贴板、文件选择与保存、文件拖出、外链打开、系统通知、应用角标；
2. **业务能力**：SQLite 存储（`store-init` / `store-load-convos` / `store-load-messages` / `store-save-all` / `store-export-all` / `store-import-all` 等）、更新检查与下载、CHANGELOG 拉取、备份导入导出、用户库（`users.7c`）、导出 Markdown PNG、站点通知窗同步、独立工具窗消息与主题同步、在线工具（清单/安装/卸载/入口 URL/进度事件）；
3. **引擎桥**：

```js
await window.api.engine.invoke('rpc', { method, args })  // 成功 resolve data，失败 reject Error(code,message)
const off = window.api.engine.listen('oj-chats', cb)     // 返回退订函数
```

实现：`invoke` → `ipcRenderer.invoke('engine:rpc', { channel:'rpc', payload:{method,args} })`；主进程统一返回 `{ok:true,data}` / `{ok:false,error}`，preload 展开为 resolve / reject（错误带 `code`，默认 `rpc_failed`）。

> **状态说明**：preload 中的「工具平台 v2」方法（后台工具、更新/导入/提交、工具存储、权限、日志、窗口动作与关闭请求）已由 `src/main/tool-platform.js` 实现，preload 只做 IPC 通道转发；工具存储位于 `userData/tool-data/<id>/storage.json`（单键 256KiB、500 键、总量 1MiB），更新/提交走官网 API。

另外 preload 暴露 `window.__7FA4_ELECTRON__ = true`，供渲染层判断运行环境。

## 6. 渲染进程

`src/renderer/src/`（Vue 3，入口 `src/renderer/index.html`）。目录职责：

| 目录 | 职责 |
| --- | --- |
| `components/` | 通用组件与页面区块（消息、输入、侧栏、弹窗、工具宿主等） |
| `views/` | 页面级视图 |
| `composables/` | 组合式逻辑；`chat/usePollingSync.js` 是同步装配与生命周期入口 |
| `engine/` | 引擎桥（`bridge.js`）、数据应用层（`apply.js`）、浏览器/移动端引擎（`web-engine.js`，装配 `core/` 与 `web/` 模块，支持 `web-lite` / `android-full` 双策略）、诊断（`diagnostics.js`） |
| `platform/` | 运行环境适配与统一能力注册表（`capabilities.js`）：Electron / Capacitor / Web 的 `window.api` 实现与引导（`android-api.js`、`android-bootstrap.js`、`android-media.js`、`android-notify.js`、`chat-store-idb.js`、`web-api.js`、`web-bootstrap.js`、`electron-bootstrap.js`、`shared-api-helpers.js`、`asset-base.js`） |
| `store.js` | 前端全局状态（会话、消息、设置、UI 状态） |
| `utils/` / `markdown/` / `ui/` / `css/` / `assets/` | 工具函数、Markdown 渲染、UI 基础组件、样式、静态资源 |

`engine/bridge.js` 负责选择传输，优先级：

1. **Electron 主线**：`window.api.engine`（IPC）；
2. **注入 backend**：网页版由 `platform/web-bootstrap.js` 装入 `engine/web-engine.js`（浏览器内按同样契约发同源 HTTP 请求）；
3. **HTTP/SSE（旧壳兼容）**：页面引导脚本注入 `window.__7FA4_RPC__` 时启用（`POST /__rpc` + `GET /__events` 的 SSE）。

`engine/apply.js` 是唯一的数据应用层：`oj-chats` 事件与 `oj-fetch-chats` RPC 结果走同一套入库、未读、通知逻辑；`createSeqGuard()` 按 `seq` 丢弃过期事件，避免未读重复计数。

## 7. IPC 白名单与安全模型

### 7.1 IPC 调用来源校验

所有业务 IPC 都通过包装函数注册：

```js
handleAllowedIpc(channel, targets, handler)  // targets: 'main' | 'tool' | 'site-notice'
handleMainIpc(channel, handler)              // 等价于 targets: 'main'
```

- 要求 `event.senderFrame === event.sender.mainFrame`（拒绝 iframe / 非主框架调用）；
- 要求发送方窗口属于声明的目标类型；
- 要求发送方 URL 通过 `isAllowedAppNavigation()`：放行 `about:` / `data:` / `blob:` / `devtools:` / `tool:`；`file:` 只放行本机页面（`site-notice.html` / `tool-window.html` 的产物与源码路径）；`http:` 只放行主进程本地端口与开发服务器端口；
- 校验失败返回 `{success:false, error:'未授权的调用来源'}`，不抛异常。

### 7.2 窗口与导航安全

- 所有窗口 `contextIsolation:true`、`nodeIntegration:false`、`webSecurity:true`；工具窗与通知窗 `sandbox:true`；
- `setWindowOpenHandler`：`http/https/mailto` 交给系统浏览器，其余一律拒绝新窗口；
- `will-navigate`：非白名单 URL 阻止导航；
- `setPermissionRequestHandler`：主窗口放行媒体权限；主窗口/工具窗且 URL 合法时放行 `clipboard-read`、`clipboard-sanitized-write`、`fullscreen`；其余默认拒绝。

### 7.3 数据安全

- 设置中的密码用 `safeStorage` 加密（Windows DPAPI / macOS Keychain / Linux keyring），不可用时降级为明文并打印告警；旧版明文密码在读取时自动迁移；
- 用户数据（`data.db`）与用户库（`users.7c`）为 AES-256-GCM 加密（密钥随客户端分发，属混淆级防护，用于防明文直读）；
- 本地服务与开发代理均绑定 `127.0.0.1`，并校验 Host/Origin/Sec-Fetch-Site 白名单；
- 工具安装路径逐段校验，拒绝 `..` 穿越；`tool://` 映射前做 `path.resolve` 边界检查。

## 8. 工具平台

工具是**纯静态前端包**（HTML/CSS/JS/静态资源，不含原生代码），由主进程安装到用户目录并通过私有协议加载。

### 8.1 包格式与清单

- 工具源码位于 `tools/<id>/`，统一使用单一 `manifest.json` v2 描述 `id / name / summary / version / minAppVersion / entry / icon / permissions / window / network / csp`；
- 构建产物 `dist-tools/<id>/<version>/`（`config/tools.vite.config.mjs`，`base:'./'`、`assetsInlineLimit:0`、单入口），供本地安装与联调；
- 商店提交包 `dist-tools/packages/<id>-<version>.zip`（包内带 `manifest.json`，`files` 含相对路径、`size`、`sha256`），由 `scripts/tools/build-tools.mjs` 生成；
- 清单 `dist-tools/tools.json` 由 `scripts/tools/build-tools.mjs` 生成，包含每个工具每个文件的 `size` 与 `sha256`；
- 对外协议见 [docs/tools/工具开发协议.md](tools/工具开发协议.md)（ZIP 包、`manifest.json` Schema、权限、`tool:init` 握手、RPC 与事件目录）。

### 8.2 发布链路

```text
tools/<id>/           ──build-tools──▶  dist-tools/<id>/<version>/（本地安装）
tools/shared/  ──▶ 构建时抽成公共依赖          │
                                              ▼
                    dist-tools/packages/<id>-<version>.zip（商店包，含 manifest.json）
                                              │
                     author token ──▶  POST /api/tools/submit（raw zip，审核后上架）
                                              ▼
                    GET /api/tools/catalog   ──▶  客户端取目录/详情，下载 zip 安装
                    GET /api/tools/:id                （GET /api/tools/:id/download 流式下发）
```

- 构建：`npm run build:tools` 生成所有商店 zip 与 `dist-tools/tools.json`；`npm run publish:tools` 仅为兼容旧习惯的历史脚本，只打印待提交包与提交流程，不再上传任何文件；
- 商店服务端为站点进程（`site/tools-store.js`）：开发者先用 `POST /api/tools/dev/token` 换取令牌（生产可关闭），再 `POST /api/tools/submit` 提交 zip（raw / multipart / base64 均可）；新工具进入待审队列，同作者版本升级可直接发布；审核通过后由 `GET /api/tools/catalog` 暴露目录、`GET /api/tools/:id` 给出详情、`GET /api/tools/:id/download` 下发 zip；上架包由服务端按包内文件重新计算 `size` / `sha256` 并写回清单，客户端安装时逐文件校验；
- 该链路与 Tauri 时代（5.0.0）的 GitLab 扁平文件名包完全解耦：不再上传 `calculator__1.1.1__index.html` 这类扁平名，也不再由应用 CI 发布工具；
- 本地开发用 `npm run tools:local`（构建 + 安装到本机 `userData/tools/`）。

### 8.3 安装与本地布局

```text
userData/tools/<id>/
├─ installed.json                 # { version, installedAt, size, files:[{path,size,sha256}] }
└─ <version>/…                    # 当前生效版本的全部静态文件
```

安装流程：拉清单 → 逐文件下载并校验 `size` + `SHA-256` → 写入 `.staging-*` 临时目录 → 关闭该工具已打开的窗口 → 原子替换版本目录 → **最后原子写 `installed.json`**（写成功才算安装完成）→ 清理旧版本目录。同一工具用文件锁串行化安装。

### 8.4 tool:// 协议

- 模块顶层 `protocol.registerSchemesAsPrivileged` 注册标准、安全、支持 fetch 的 `tool` scheme；`app.whenReady` 后 `protocol.handle('tool')`；
- 映射：`tool://<id>/<relpath>` → `userData/tools/<id>/<installed.version>/<relpath>`；`tool://` 的 host 会被小写化，因此工具 id 统一限定为小写（`^[a-z0-9][a-z0-9_-]*$`）；
- 响应经 `net.fetch(file://…)` 读取，并按扩展名补 `Content-Type`（`file://` 的 Response 可能不带 MIME，而 ES module / CSS 对 MIME 有强校验）；
- 入口 URL 由 `tools-get-entry-url` 生成，渲染层据此打开工具窗口。

### 8.5 独立工具窗与桥接

- `src/main/tool-windows.js` 的 `ToolWindowManager` 管理独立工具窗口：校验 id 与 `tool:` URL、同 id 复用并转发待处理事件、`Ctrl/Cmd + = / - / 0` 缩放、关闭时询问未保存改动；
- 工具页内的组件级通信走 `tools/shared/bridge/` 与 `tools/shared/sdk.js`（Tool Protocol v2）：宿主向页面注入 `MessageChannel` 端口（`tool:init`），支持 `{ v: 2, t: 'req'|'res'|'cancel'|'evt' }` RPC v2 信封、结构化 `ToolError`、`AbortSignal` 取消、`Transferable` 零拷贝传输，以及统一全局 `window.tool7fa4` SDK（同时向后兼容 v1 帧与旧 `window.__toolBridge`）；
- 独立工具窗这一层使用最小化隔离预加载脚本 `src/preload/tool-host.js`，主进程在 `did-finish-load` 后下发 `tool-window-init`（工具元数据、待处理事件、主题设置），主题变化由 `tool-theme-changed` 广播。两层通道互补：前者面向工具页内的组件，后者面向工具窗进程的窗口生命周期。

## 9. 本地存储

`src/main/storage.js` 基于 Node 内置 `node:sqlite`（`DatabaseSync`），取代早期的单文件 JSON 存储：

```sql
convos(uid, kind, cid, meta, updated)      -- 会话元数据
messages(uid, kind, cid, mid, send_time, content)  -- 消息（按会话索引）
prefs(uid, key, value)                     -- 偏好（草稿、免打扰等）
kv(key, value)                             -- 全局键值（引擎基线、seq、数据密钥版本等）
```

- 事务 + WAL：写一半崩溃不损坏；退出 / 系统关机时 `checkpoint()`；
- 加密：表内敏感内容 AES-256-GCM（密钥版本 `DATA_KEY_VER=2`，`kv` 存版本标记；旧版密文会被判为作废，交服务端重新拉取）；模块内缓存派生密钥与内容指纹，避免重复加密；
- 读写路径：`store-save-all` 是**唯一保存通道**（会话元数据 + 偏好 + 待写消息，单事务原子）；`store-load-messages` 按会话懒加载，`store-load-last-messages` 供会话列表预览；
- 旧数据迁移：`migrateLegacy()` 把 `userData/data/<uid>.7c` 迁入 SQLite；`importLegacyData()` 处理备份恢复；导出接口用于备份。

偏好之外的小配置在 `userData/setting.7c`（JSON + 密码加密字段）。

## 10. 自动更新

- 打包态启用 `electron-updater`，feed 为 `generic`：`https://<API 主机>:9080/api/v4/projects/886/packages/generic/7FA4-Chat/latest`，随「API 网址」设置切换 jx / in 镜像；
- 检查策略：启动后 30 秒做首次检查，此后每 4 小时一次；手动检查通过 IPC 立即执行；
- `autoDownload=false`：发现新版本后由设置中的自动更新开关决定是否直接下载，下载进度、完成、失败都通过 `update-status` 事件同步给设置页；
- 下载完成 → 退出前 `quitAndInstall`（Linux 额外校验 pending 目录中的 AppImage 是否存在且体积合理）；
- CHANGELOG 通过 GitLab 公开接口按版本读取，更新页自行渲染 Markdown；
- CI 发布时向 GitLab 上传 `latest.yml` 等更新元数据（仅保留最新一版），因此客户端始终只看到最新版本。

## 11. 网页版

网页版是**独立构建目标**，不依赖 Electron：

- 构建：`npm run build:web` → `config/vite.web.config.mjs` → `out/web/`；`npm run build:web:site` 原子同步到 `site/public/web/`，由官网服务托管；
- 宿主适配：`src/renderer/src/platform/web-api.js` 在浏览器里实现一份 `window.api`（设置存 `localStorage`、通知用 Web Notification、文件保存用 `a[download]`、剪贴板用 `navigator.clipboard`；更新安装、工具商店、独立工具窗等明确 `unsupported`）；
- 引擎：`platform/web-bootstrap.js` 把 `engine/web-engine.js` 注入 `bridge.js`，浏览器内按与主进程引擎相同的 RPC / 事件契约发同源 HTTP 请求；
- 轻客户端语义：刷新后不主动回补全部历史，列表每类只拉最新 10 条，增量每目标最多 2 页 ×16 条，更早历史由用户上滑分页显式触发；本地消息库为内存实现，不落盘；
- OJ 登录状态绑定浏览器 Cookie，与桌面端共用同一 OJ 账号体系。

## 12. Android

- Capacitor 7（`capacitor.config.json`：`appId: cn.forfof.chat`、`webDir: out/android`、`androidScheme: https`、启用 `CapacitorCookies` 与 `CapacitorHttp`）；
- 独立单入口构建：`npm run build:android:assets` 使用 `config/vite.android.config.mjs` 输出到 `out/android/` 并裁剪非 woff2 字体，`npm run sync:android` 再 `npx cap sync android`，`npm run build:android` 走 `scripts/android/build-android.mjs` 出 APK；
- 原生工程在 `android/`（Gradle），适配器 `platform/android-api.js` 接入 Capacitor 原生插件（App / Browser / Filesystem / LocalNotifications / Share）与 IndexedDB 本地消息库（`platform/chat-store-idb.js`）；
- Android 上的引擎走 `web-engine.js` 的 `android-full` 策略（支持全量首爬与持久化基线），不依赖主进程。

## 13. 测试与 CI

| 测试 | 内容 |
| --- | --- |
| `tests/engine/smoke.mjs` | 引擎冒烟：RPC 白名单、事件、首爬与关闭路径 |
| `tests/unit/*` | SFC 绑定/选择器静态检查、Markdown/QQ 表情、存储、消息滚动、通知策略、发布脚本 |
| `tests/site/local-check.js` | 官网与工具商店本地联调 |

`npm test` 串联上述检查。CI：

- `.github/workflows/release.yml`：tag `v*` 或手动触发 → 版本与 CHANGELOG 前置校验 → `npm test` 门禁 → Windows（x64/arm64）、Linux、macOS 并行打包 → GitHub Releases（全历史）+ GitLab `latest/`（仅最新）；
- 工具包不在应用 CI 中发布：由开发者本机 `npm run build:tools` 打出商店 zip，再取令牌提交到站点工具商店 `POST /api/tools/submit`，审核通过后客户端从 `GET /api/tools/catalog` 获取目录。

## 14. 数据目录

以 Windows 为例（其余平台为对应 `userData` 目录）。注意 Electron 的 `userData` 取 `package.json` 的 `name`（`7fa4-chat`），不是产品名：

```text
%APPDATA%/7fa4-chat/
├─ setting.7c              # 应用设置（JSON，密码字段加密）
├─ data.db / -wal / -shm   # SQLite 用户数据（会话、消息、偏好、kv）
├─ data/<uid>.7c           # 旧版单文件存储（仅迁移用）
├─ tools/<id>/<version>/   # 已安装工具
└─ local-port              # 上次使用的本地服务端口
```

两类数据**不在** `userData` 中，需注意区分：

- `users.7c`（OJ 用户姓名库，262KB，AES-256-GCM 加密）是随客户端分发的**静态资源**：打包态在 `out/renderer/users.7c`，开发态在 `public/users.7c`；
- `resources/katex/` 与图标等运行期资源由打包 `extraResources` 带入安装目录，不在用户数据目录内。

## 15. 已知限制

- 工具平台 v2 已接线（`src/main/tool-platform.js`）：工具存储（单键 256KiB、500 键、总量 1MiB）、单工具/批量更新、本地 zip 导入、提交审核与投稿列表、权限授予、窗口标题/未保存状态与关闭确认、工具日志（环形缓冲 + 限速）；后台工具（keepAlive）在 Electron 端暂为空实现；
- 网页版为轻客户端：不持久化聊天记录、不保存密码、不支持工具商店与自动更新；
- 本地数据加密密钥随客户端分发，属混淆级防护，不能替代系统级磁盘加密；
- 主进程入口已按职责拆分为 `src/main/{app,lib,tools,engine}` 模块目录，新增 CJS 模块时需确认已被 `config/electron.vite.config.js` 的 `MAIN_CJS_MODULES` / `MAIN_CJS_DIRS` 覆盖；
- 自动更新只支持打包态（`app.isPackaged`），开发态手动检查无效。

## 16. 关键文件索引

| 路径 | 说明 |
| --- | --- |
| `src/main/index.js` | 主进程入口：窗口/托盘/本地服务/代理/IPC/工具/更新 |
| `src/main/engine/` | 主进程 JS 消息引擎（14 模块） |
| `src/main/{app,lib,tools}/` | 主进程应用模块、基础库与工具平台服务 |
| `src/preload/tool-host.js` | 独立工具窗专用最小化隔离 preload |
| `src/renderer/src/platform/capabilities.js` | 统一平台能力与运行时画像注册表 |
| `src/main/storage.js` | SQLite + AES-256-GCM 存储 |
| `src/main/tool-windows.js` | 独立工具窗宿主 |
| `src/preload/index.js` | `window.api` / `window.api.engine` 暴露面 |
| `src/renderer/src/engine/bridge.js` | 引擎传输选择与 RPC / 事件 API |
| `src/renderer/src/engine/apply.js` | 引擎事件与 RPC 结果的统一落 store 层 |
| `src/renderer/src/engine/web-engine.js` | 浏览器内的同契约引擎 |
| `config/electron.vite.config.js` | electron-vite 三端构建配置与 dev 代理 |
| `scripts/tools/build-tools.mjs` | 工具构建（目录 + 商店 zip `dist-tools/packages/<id>-<version>.zip`） |
| `scripts/tools/publish-tools.mjs` | 历史兼容脚本：只打印待提交 zip 与站点提交流程（真实提交 `POST /api/tools/submit`） |
| `.github/workflows/release.yml` | 应用发布流水线（工具包不走应用 CI，由作者提交到站点商店） |
| `docs/tools/工具开发协议.md` | 工具扩展开放协议规范 |
