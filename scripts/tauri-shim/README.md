# Tauri 渲染层脚本（scripts/tauri-shim）

> 分支说明：本仓库是 Tauri 迁移的**开发分支**，尚未并入主线（主线仍为 Electron 4.0.3）。

本目录放渲染层 shim 的构建与 WebKit 兼容检查脚本。

## 1. shim：Rust 注入、渲染层零改动

```
node scripts/tauri-shim/build-shim.mjs          # 打包 shim 产物
node scripts/tauri-shim/build-shim.mjs --test   # 打包 + 跑 shim 单测
```

- 源：`src-tauri/shim/api-shim.src.js`（ESM 源，仅打包/单测用）。
- 产物：`src-tauri/shim/api-shim.js`（classic IIFE 单文件），由 Rust 的
  `initialization_script` 在页面加载时注入；Rust 侧只读这一个文件。
- 契约：`window.api` 的 76 个方法与旧 preload 同名同签名。
  - 调用：`window.__TAURI__.tauri.invoke('rpc', { method, args })`，
    `method` 即原 ipcRenderer 通道名（kebab-case）。
  - 订阅：`window.__TAURI__.event.listen(name, handler)`，返回退订函数；
    事件由 Rust 侧 `app.emit_all` 推送。
  - 8 个同步方法（`getCachedWindowState`/`appFlushDone`/`startFileDrag` 等）同步返回，
    由注入初值 + 事件回填维护，不走异步。
- 方法表唯一真源：`src/platform/tauri-api-methods.js`（由 Rust 侧通道清单对齐，勿手改）。
- 单测：`scripts/tauri-shim/test-shim.mjs`（mock `__TAURI__`，覆盖 76 方法、
  通道名、同步方法、订阅/退订与打包产物注入）。
- 说明：没有 `POST /__rpc`、没有 SSE —— 旧方案的本地 HTTP RPC 已随
  `WindowUrl::App`（`tauri://localhost`）迁移一并移除。

## 2. WebKit 2.38 兼容守卫（check-webkit-compat.mjs）

```
node scripts/tauri-shim/check-webkit-compat.mjs --root dist
```

扫渲染层产物中的 Safari < 16.4 不支持语法（RegExp lookbehind、`\p{` 字符类、
`d`/`v` flag、重复命名捕获组），命中即 exit 1。构建流程已接入：
`npm run build` 之后建议跑一次；Linux 目标的 WebKitGTK 2.38.6 对应 Safari 16.0。

用法要点：

- 默认扫描 `dist/`；`--all` 扫描全仓库源码。
- `--allow-unicode-props`：`\p{...}` 只提示不失败（Safari 11.1+ 已支持）。
- 字符串与注释会先屏蔽，避免把运行期 `new RegExp` 探测误报。
