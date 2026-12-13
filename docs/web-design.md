# 网页版（方案 A：轻客户端）

网页版与桌面端共用**同一套 Vue 前端**（`src/`），差异只在「引擎」这一层：

- 桌面端：`src/engine/bridge.js` → Tauri IPC → Rust 引擎（`src-tauri/src/engine/**`，SQLite 持久化 + 后台轮询）。
- 网页版：同一个 `bridge.js` → 浏览器内 `src/engine/web-engine.js` → 同源 HTTP（`/chat/*`、`/api/login`、`/notices`…）。

前端业务代码（`usePollingSync` / `apply.js` / store / 组件）**完全不需要为网页版分叉**：只要 web 后端
发出与 Rust 引擎一致的 RPC 返回与 `oj-*` 事件，同步、未读、发送、token、重连横幅等逻辑原样复用。

方案 A 明确**不做**：IndexedDB 本地聊天库、工具中心/工具窗口、后台完整同步（关掉页面即停止）、
离线可用的消息历史。刷新页面后历史由「全量重拉」重新建立。

## 数据流

```
Vue 组件 / composables
        │  调用 src/utils/*（sendChatMessage、刷新、翻页…）
        ▼
src/engine/bridge.js  ── 桌面：Tauri invoke('rpc') / event.listen
        │               网页：注入的 web-engine 后端（rpc / subscribe）
        ▼
src/engine/web-engine.js
        │  fetch('/chat/info'、'/chat/chat'、'/chat/target-times'、'/notices'、…)
        │  credentials: 'include'（同源 Cookie 即 OJ 登录态）
        ▼
7FA4 OJ（与站点同源部署时）
        │
        └─ 事件回灌：emit('oj-status' | 'oj-info' | 'oj-chats' | 'oj-token' | …)
                 ▼
        src/engine/apply.js → Vue store → 视图更新
```

关键点：**旧 Electron 网页版直接改 Vue store，本实现改为「发同样的事件」**，由 `apply.js` 统一落库，
避免网页版与桌面端出现两套状态更新语义。

## 事件契约

与 `src-tauri/src/engine/events.rs` 完全一致（`ENGINE_EVENT_NAMES`）：

| 事件 | payload |
| --- | --- |
| `oj-status` | `{ online, state, apiReachable, sessionValid, failCount, latencyMs, lastSyncAt, lastError }` |
| `oj-info` | `/chat/info` 原始对象（`{ success, user, friends, groups, limit, … }`） |
| `oj-chats` | `{ seq, kind:'user'|'group', id, chats, page:'new'|'older', initial, totalFetched? }`；`id=0` 表示初始同步整类 |
| `oj-initial-done` | `{ ok, totalFetched }` |
| `oj-token` | `{ remain, total, timeLimit }` |
| `oj-notices` | `{ notices, updatedAt }` |
| `oj-notice-updated` | `{ id, field, value }` |
| `oj-relogin` | `{ state:'cooldown'|'rejected'|'ok', retryAt?, lastError? }` |
| `oj-error` | `{ scope, code, message }` |

`seq` 全局单调递增（渲染层用它丢弃乱序事件）。web 引擎内部只有单条事件总线，顺序与 Rust 端发布顺序一致。

## RPC 契约

`web-engine.js` 的 `rpc(method, args)` 与 `src-tauri/src/rpc.rs` 的方法名一一对应（`bridge.js` 的封装层不感知差异）：

| RPC | 网页版实现 |
| --- | --- |
| `oj-start` | 探测 `/chat/info` 判断登录态 → 拉初始会话列表 → 启动轮询定时器 |
| `oj-stop` / `oj-set-visibility` / `oj-set-poll-interval` | 停止/隐藏降频/改轮询间隔 |
| `oj-login` / `oj-logout` | POST `/api/login`、POST `/logout` |
| `oj-snapshot` | 返回 `{ self, status, token, lastSendTimes, initialDone, initialFetchCount, seq }` |
| `oj-info` | GET `/chat/info` |
| `oj-fetch-chats` | GET `/chat/chat`，返回 `{ success, chats, oldestSendTime, hasMore }` |
| `oj-send` | POST `/chat/chat`，成功后回灌 `oj-chats`(page=new) + `oj-token` |
| `oj-send-token-refresh` | POST `/chat/chat` `{type:"none"}` |
| `oj-notices-fetch` / `oj-notice-set` | GET `/notices`、GET `/notice/:id/:field/:flag` |
| `oj-reconnect` | 重新探测并强制一轮同步 |
| `oj-ranklist` | GET `/ranklist?page=N` 后解析 HTML |
| `oj-group-action` / `oj-friends` | POST `/chat/group`、POST `/user/:uid/friend/json` |
| `image-proxy` | 仅同源 URL 直接返回，跨域无法代理 |
| `webstore-export` | 返回 `null`（无桌面 webstore） |

失败语义与 `bridge.js` 的 `EngineRpcError` 对齐：web 引擎自己**不抛超时**（超时由 `bridge.js` 的
`rpc()` 统一控制），业务失败返回 `{ success:false, code, message }`；`code` 取 `network` /
`session_invalid` / `bad_response` / `unsupported`。

## 轮询节奏（与旧网页版/Rust 引擎对齐）

| 项目 | 节奏 |
| --- | --- |
| 列表增量（target-times） | 每轮按 `pollInterval`（默认 1s，可设 200ms～60s） |
| info | 60s（启动后立即一轮）；连续失败 3 次改为每轮重试 |
| token | 15s |
| 公告 | 60s（内容变化才发事件） |
| 页面隐藏 | 降频到 `max(pollInterval, 10s)`；回到前台立即补一轮 |
| 打开会话 | 最近 30 条（user 会话合并 `user` + `send_user` 两路） |
| 上滑翻页 | 30 条/页；整页满且无新增时升到 100 条重拉；同秒溢出即停 |
| 初始同步 | `info` → `target-times` 建基线 → user / send_user / group 各 100 条/页流式 `oj-chats` → `oj-initial-done` |

## 构建与部署

```bash
npm run dev:web        # 网页版本地开发（Vite，base=/7fa4-chat/web/）
npm run build:web      # 产出 out/web/
npm run build:web:site # 构建并原子同步到 site/public/web/（node site/server.js 直接可访问）
```

产物：`out/web/index.html` + `out/web/assets/`（单一入口，不含 `site-notice` / `tool-window`）。
`base` 固定为 `/7fa4-chat/web/`，可用 `WEB_BASE` 覆盖；站点由 `site/server.js` 的 `/web/*` 路由提供
（`site/public/web/` 优先，缺失时回退仓库根 `out/web/`）。产物里的 JS/CSS 按绝对路径
`/7fa4-chat/web/assets/...` 引用，所以本地 `site/server.js` 额外把 `/7fa4-chat/web/*` 映射到 `/web/*`，
让浏览器直接打开 `/web/` 也能加载完整页面；线上 Caddy 的 `handle_path /7fa4-chat/*` 会先剥前缀，
不会走到这条映射。

本地验证：

```bash
node site/server.js        # http://127.0.0.1:5300/web/
```

> 真实 OJ 登录需要**同源环境**：网页版用 Cookie 会话（`/chat/*` 与登录页同源）。本地 `127.0.0.1:5300`
> 与 OJ 不同源，只能验证页面加载与本地构建；登录/收发消息需部署到 `https://jx.7fa4.cn/7fa4-chat/web/`
> 这类与 OJ 同源的路径下（或本地起反向代理把 `/chat/*`、`/api/*`、`/notices`、`/ranklist` 等转发到 OJ）。

## PWA（添加到主屏幕）

网页版就是 PWA：同一个构建产物里带安装清单和 Service Worker，手机/桌面「添加到主屏幕」后以独立窗口打开，
不需要 iOS 开发者签名，也不走 App Store。

资源与注入（只在网页版构建生效，桌面 Electron 与 Android WebView 不受影响）：

- 源文件放根目录 `web-pwa/`：`manifest.webmanifest`、`sw.js`、`icons/`（192/512/512 maskable/apple-touch-icon-180）。
  图标由 `resources/icon/icon.png` 缩放生成；manifest 里用相对路径（`start_url: "./"`），换部署子路径不用改。
- `scripts/web/build-web-app.mjs` 构建后把 `web-pwa/` 复制进 `out/web/`，并给 `out/web/index.html` 注入
  `manifest`、`apple-touch-icon`、`theme-color`、`apple-mobile-web-app-*` 等标签和 SW 注册脚本。
- `site/server.js` 给 `.webmanifest` 配 `application/manifest+json`，`sw.js` 与 manifest 走 `no-cache`，
  其余静态资源仍按 `max-age=86400`。

Service Worker 边界（`web-pwa/sw.js`）：

- 页面导航：网络优先，成功即刷新外壳缓存；断网回落到缓存的 `index.html`。
- `assets/`（文件名带 hash）：缓存优先，命中即用。
- 其余请求（`/chat/*`、`/api/*`、`/notices`、`/ranklist`、图片等）**一律不拦截**，登录态与错误提示仍由页面处理。
- 缓存放 `7fa4-web-shell-v1` / `7fa4-web-assets-v1`；要强制换壳就改版本号，旧 cache 在 activate 时清掉。

安装方式：Android Chrome 地址栏「安装」或菜单「添加到主屏幕」；iOS Safari 共享 →「添加到主屏幕」
（必须 https 且证书有效）；桌面 Chrome/Edge 地址栏右侧安装图标。

能力边界：网页版本身没有本地聊天库（见下表），所以断网只能打开界面外壳，登录、消息、工具都依赖网络；
不做离线发消息队列。iOS 的 Web Push 需要页面加入主屏 + 系统 16.4+，且推送要靠服务端代收，暂未实现。

## web 降级清单

| 桌面能力 | 网页版处理 | 影响 |
| --- | --- | --- |
| SQLite 本地聊天库 / IndexedDB | `store*` 系列 `window.api` 返回空数据（`{success:true,data:[]}` 等） | 刷新后历史全量重拉；无离线历史；备份/恢复导出为空备份 |
| `safeStorage` 加密记住密码 | 不保存密码（`loadSetting` 删除 `loginPassword`） | 每次打开需重新登录；`canEncryptPassword=false` |
| 工具中心 / 工具窗口 / 工具商店 | 隐藏入口（ChatView / SettingsPanel 分类）+ 工具类 `window.api` 空实现 | 网页版无工具能力 |
| 自动更新 / 托盘 / 窗口控制 / 开机自启 | 空实现，`checkForUpdate` 返回 `not-packaged` | 网页版随站点更新 |
| 系统通知（原生） | Web Notification（需页面打开且授权） | 关页后无通知 |
| 文件选择 / 另存 / 下载 | `<input type=file>` + `a[download]`（base64） | 大文件受浏览器内存限制 |
| 图片代理 | 仅同源图片可返回，跨域返回错误 | 部分外链图片可能不显示 |
| 拖拽文件到系统（`startFileDrag`） | 不支持 | — |
| 数据目录/日志/崩溃上报 | 不适用 | — |

## 测试

```bash
node tests/web/web-engine.test.mjs          # 6 个用例，fake fetch + fake timers
node --test tests/web/web-engine.test.mjs   # 等同
```

覆盖：启动 info + 初始列表、打开会话 30 条、翻页（首屏 take / 后续 100 / end_time 推进）、
发送回灌事件顺序、隐藏降频、token 刷新节奏。

## 已知风险

- OJ 的 `/chat/info` 未登录时可能 302 到登录页并返回 HTML：web 引擎把「JSON 解析失败」映射为
  `session_invalid`，避免把网络错误误判为会话失效。
- 定时器在后台标签页会被浏览器节流（Chrome 最低约 1 分钟）；引擎自身按可见性降频，恢复可见时补一轮，
  不保证后台秒级同步。
- `oj-chats` 的 `seq` 由 web 引擎本地生成，刷新后从 1 重新开始；`apply.js` 的守卫只在单次会话内有效。
