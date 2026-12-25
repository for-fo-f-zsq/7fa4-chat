# 7FA4 Chat 开发指南（5.1.0 / Electron）

> 面向仓库贡献者的实操手册：环境、目录约定、命令、调试、工具开发、打包发布与常见坑。
> 架构与设计说明见 [ARCHITECTURE.md](ARCHITECTURE.md)；工具扩展的对外规范见 [tools/工具开发协议.md](tools/工具开发协议.md)。

## 目录

1. [环境准备](#1-环境准备)
2. [第一次上手](#2-第一次上手)
3. [目录约定与新增代码放哪儿](#3-目录约定与新增代码放哪儿)
4. [开发命令速查](#4-开发命令速查)
5. [调试](#5-调试)
6. [工具开发流程](#6-工具开发流程)
7. [主进程与引擎改动](#7-主进程与引擎改动)
8. [存储与数据迁移](#8-存储与数据迁移)
9. [打包与发布](#9-打包与发布)
10. [官网与网页版](#10-官网与网页版)
11. [测试门禁](#11-测试门禁)
12. [常见坑](#12-常见坑)
13. [提交前检查清单](#13-提交前检查清单)

---

## 1. 环境准备

- **Node.js 22+**（`node:sqlite` 的 `DatabaseSync` 依赖；CI 使用 Node 22）
- **npm**（仓库提供 `package-lock.json`，统一用 `npm ci` 安装）
- **Electron 二进制**：首次 `npm ci` 会下载 Electron 41；内网/离线环境可配置镜像或使用本地缓存（CI 中通过 `ELECTRON_SKIP_BINARY_DOWNLOAD=1` 只跑单测）
- **打包 Android** 需要 Android SDK、Gradle 与 JDK（见第 9 节）
- **打包桌面端** 需系统原生打包工具链：Windows 无需额外组件、macOS 需 Xcode Command Line Tools、Linux 打 deb 需 `fakeroot` / `dpkg`

## 2. 第一次上手

```bash
npm ci
npm run dev
```

`npm run dev`（`electron-vite dev -c config/electron.vite.config.js`）会：

1. 构建主进程、preload 与渲染层，启动 Electron；
2. 主进程在 `127.0.0.1` 启动本地 express（端口动态分配，写入系统临时目录的 `7fa4-chat-dev-port`），同时启动 Vite（`127.0.0.1:5173`）；
3. Vite 的 `dev-api-proxy` 插件读取握手文件，把 `/api`、`/chat`、`/user`、`/ranklist`、`/notices` 转发到主进程本地服务。

首次跑起来后建议先看终端日志：正常情况下应出现 `[engine] 主进程引擎已实例化，IPC 通道 engine:rpc 就绪`，窗口不应停在启动遮罩。

## 3. 目录约定与新增代码放哪儿

| 要改/新增的东西 | 放哪儿 | 注意 |
| --- | --- | --- |
| 主进程能力（窗口、托盘、文件、更新、工具安装） | `src/main/index.js` 及 `src/main/{app,lib,tools}/` 对应模块 | 新 IPC 必须用 `handleMainIpc` / `handleAllowedIpc` 注册 |
| 消息同步/引擎逻辑 | `src/main/engine/` 对应模块 | 纯 CommonJS；不直接 `import electron`，依赖全部从 `createEngine` 注入 |
| 本地存储 | `src/main/storage.js` | schema 变更需兼容旧库（`CREATE TABLE IF NOT EXISTS` + 迁移分支） |
| 渲染层页面与组件 | `src/renderer/src/{views,components,composables}` | 别名 `@` → `src/renderer/src` |
| 引擎桥/事件应用 | `src/renderer/src/engine/` | 传输改动只动 `bridge.js`；数据应用只动 `apply.js` |
| 运行环境适配 | `src/renderer/src/platform/` | Electron / Capacitor / 浏览器三套 `window.api` 实现 |
| 工具源码 | `tools/<id>/` | 每个工具自包含，公共能力放 `tools/shared/` |
| 构建/发布脚本 | `scripts/<domain>/` | 只用 Node 标准库 + 已有 devDependencies，不新增依赖 |
| 构建配置 | `config/` | 桌面 `electron.vite.config.js`、工具 `tools.vite.config.mjs`、网页 `vite.web.config.mjs`、Android `vite.android.config.mjs`、官网 `vite.site.config.mjs` |
| 测试 | `tests/`（引擎冒烟 `tests/engine/`、单测 `tests/unit/`、站点 `tests/site/`） | 新增测试请挂到 `package.json` 的 `test` 串联里 |
| 官网 / 商店 / 反馈 | `site/` | `site/server.js` 是服务入口，`site/public/` 是静态资源 |

**构建产物与源码的耦合点**（改这里最容易踩坑）：

- `config/electron.vite.config.js` 中 `MAIN_CJS_MODULES = ['storage.js', 'tool-windows.js', 'tool-platform.js', 'server-profile.js']` 与 `MAIN_CJS_DIRS = ['engine', 'lib', 'app', 'tools']` 决定哪些主进程 CommonJS 文件与目录被原样拷贝到 `out/main/`；**新增根级主进程 CJS 模块必须加入 `MAIN_CJS_MODULES`**（上述四个子目录下的 `.js` 会被递归自动拷贝）；
- 渲染层三个 HTML 入口（`index.html` / `tool-window.html` / `site-notice.html`）与 preload 三个入口（`index.js` / `site-notice.js` / `tool-host.js`）在配置中显式列出，新增窗口要同时补 preload、vite 输入和主进程禁止导航白名单。

## 4. 开发命令速查

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 启动桌面端（含本地服务与 Vite） |
| `npm run dev:web` | 启动网页版 SPA 开发服务器 |
| `npm run site:dev` | 启动官网 / 工具商店服务 |
| `npm run build` | 桌面端完整构建：主进程 + preload + 渲染层 + KaTeX 同步 + 裁剪字体 + 主进程 V8 字节码 |
| `npm run pack` | 构建并打免安装目录（`electron-builder --dir`） |
| `npm run dist` | 构建并打安装包 |
| `npm run build:tools` | 构建全部工具到 `dist-tools/`（可加 `-- --only <id>`） |
| `npm run install:tools:local` | 只安装 `dist-tools/` 到本机 `userData` |
| `npm run tools:local` | `build:tools` + 安装到本机，工具开发最常用 |
| `npm run publish:tools` | 历史兼容脚本：只打印待提交的商店 zip 与站点提交流程，不再上传（真实提交为 `POST /api/tools/submit`） |
| `npm run build:web` | 网页版构建到 `out/web/` |
| `npm run build:web:site` | 网页版构建并同步到 `site/public/web/` |
| `npm run build:android:assets` | 独立单入口构建 Android 产物到 `out/android/`（`config/vite.android.config.mjs`） |
| `npm run sync:android` | 构建并 `npx cap sync android` |
| `npm run build:android` | 构建 Android APK |
| `npm run site:build` / `site:test` | 官网构建 / 本地站点联调检查 |
| `npm test` / `node tests/run-all.mjs` | 全量测试（引擎冒烟 + SFC/选择器/单元 + 工具 + 网页引擎） |
| `npm run clean` | 清理构建产物 |

## 5. 调试

### 5.1 渲染进程

- 开发态可直接打开 DevTools（`Ctrl+Shift+I`）；主窗口拦截了 `F5` / `Ctrl+R`（含 `Ctrl+Shift+R`，避免误刷新丢未保存数据），需要重载时在 DevTools 里点 Reload，或重启 `npm run dev`；
- 前端日志、Vue 警告、网络请求（本地服务与 OJ 代理请求）都在 DevTools 里看；
- 白屏时先看主窗口是否加载到了 `loadRenderer` 的重试失败页（诊断页会提示端口占用与 `npm run dev`），再确认 Vite 是否在 `127.0.0.1:5173` 监听。

### 5.2 主进程与引擎

- 主进程日志直接输出到 `npm run dev` 的终端，常见前缀：`[engine]`、`[Updater]`、`[Tools]`、`[Store]`；
- 引擎问题优先跑冒烟测试：`node tests/engine/smoke.mjs`（不启动 GUI，覆盖 RPC 白名单、事件、首爬与关闭路径）；
- 需要断点调试主进程时，可用 `--inspect` 启动 Electron（`ELECTRON_RUN_AS_NODE` 仅用于脚本场景，不要用于正常启动）；
- 引擎初始化失败不会阻塞启动：窗口会出现但 `window.api.engine.invoke` 返回 `engine_unavailable`，按终端里 `[engine] 主进程引擎初始化失败` 的堆栈排查。

### 5.3 本地服务与端口

- 本地服务端口不固定：优先复用 `userData/local-port`，否则在 `20000–20019` 依次尝试，再退化为系统分配；
- 开发代理依赖 `%TEMP%/7fa4-chat-dev-port` 握手文件（Linux/macOS 为系统临时目录）；若 Vite 报「本地服务尚未就绪」，说明主进程还没写端口或已退出；
- 端口被占用时：`npm run dev` 会换端口重试；`5173` 被残留进程占用时 Vite 会失败，先结束残留进程（Windows：`Get-NetTCPConnection -LocalPort 5173` 找 PID 后 `Stop-Process`）。

### 5.4 preload 与原生窗口

- 修改 `src/preload/index.js` **不会热更新**，必须重启 `npm run dev`；
- 独立工具窗、站点通知窗的调试：工具窗同样带 DevTools（开发态），站点通知窗是 `file://` 页面，可在创建它的代码处临时打开；
- 修改 `src/main/tool-windows.js` 后需重启应用（主进程不 HMR）。

## 6. 工具开发流程

工具的对外规范（包格式、`manifest.json`、权限、RPC/事件、上架检查表）以 [tools/工具开发协议.md](tools/工具开发协议.md) 为准；下面是**在本仓库内开发内置工具**的流程。

### 6.1 新建工具

```text
tools/<id>/
├─ manifest.json      # 单一工具协议 v2 清单（id/name/summary/version/minAppVersion/entry/icon/permissions/window）
├─ index.html         # 唯一入口（vite root）
└─ src/
   ├─ main.js         # 推荐引入 ../../shared/sdk.js（或使用运行时 window.tool7fa4）
   └─ *.vue / *.js    # 工具自身源码
```

约束：

- 工具包是**纯静态产物**，不允许依赖 Node.js、原生模块或宿主渲染层代码（`@/ui`、`@shared` 分别指向 `tools/shared/vendor/ui` 与 `tools/shared`）；
- 资源必须用相对路径（构建配置 `base:'./'`），否则 `tool://` 下 404；
- 跨边界能力（主题、用户信息、存储、日志、关闭请求）全部走 RPC v2 桥接与统一 `window.tool7fa4` SDK（见 `tools/shared/sdk.js` 与 `tools/shared/bridge/`），旧 `window.__toolBridge` 仅作兼容垫片保留。

### 6.2 本地构建与安装

```bash
npm run build:tools -- --only calculator   # 只构建一个工具
npm run tools:local                        # 构建全部 + 安装到本机 userData
npm run install:tools:local -- --only calculator --dry-run   # 只看会做什么
```

安装目标是 `userData/tools/<id>/<version>/` + `installed.json`（与线上安装落盘形状一致）；工具中心打开工具时通过 `tool://` 加载当前 `installed.json` 记录的版本。

### 6.3 调试与发布

- 从工具中心打开工具窗；关闭有未保存改动的工具窗会弹确认；主题切换应实时下发；
- 工具单测放在 `tools/<id>/src/__tests__/`，并挂入 `npm test` 的 `test:tools`；
- 发布：`npm run build:tools` 打出商店 zip 后，先 `POST /api/tools/dev/token` 换取作者令牌，再以 raw zip（`Authorization: Bearer <token>`、`Content-Type: application/zip`）提交到 `POST /api/tools/submit`；新工具进入待审队列，同作者版本升级可直接发布，审核通过后由 `GET /api/tools/catalog` 公开目录、`GET /api/tools/:id/download` 下发 zip，客户端据此安装；`npm run publish:tools` 仅为历史兼容脚本（只打印清单与提交流程，不再上传）；
- 商店包为 `dist-tools/packages/<id>-<version>.zip`，包内 `manifest.json` 的 `files` 带 `size` / `sha256`，商店端与客户端都会校验 —— 手动改 `dist-tools/` 产物会导致校验失败，请改源码重新构建。

## 7. 主进程与引擎改动

改动引擎时，以下「契约点」必须**同时**改，否则会出现事件被丢弃、RPC 未知方法等问题：

| 契约 | 同步位置 |
| --- | --- |
| 事件名（当前 9 个） | `src/main/engine/events.js`、`src/main/index.js` 的 `ENGINE_EVENT_NAMES`、`src/renderer/src/engine/bridge.js` 的 `ENGINE_EVENT_NAMES`、`src/renderer/src/engine/web-engine.js` |
| RPC 方法 | `src/main/engine/index.js` 方法表、`src/renderer/src/engine/web-engine.js` 的同名实现（网页/安卓复用） |
| 事件 payload 字段 | `src/main/engine/index.js` 发送处、`src/renderer/src/engine/apply.js` 消费处、`web-engine.js` |
| 错误码 | `src/main/engine/errors.js`、渲染层对 `code` 的分支 |
| 存储 KV 键 | `src/main/engine/constants.js`、`storage-adapter.js`（键名变更需兼容旧键） |

原则：**引擎不写消息**（消息只由渲染层经 `store-save-all` 写入），引擎只维护基线/`seq`；不要在渲染层重新引入第二套 OJ 轮询逻辑（网页版的第二套引擎实现必须严格复制同一契约，不要各自演进）。

## 8. 存储与数据迁移

- 表结构在 `src/main/storage.js` 顶部 `SCHEMA`，只用 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`；新增列请写显式迁移（检测旧库 → `ALTER TABLE`）；
- 加密版本由 `DATA_KEY_VER` / `DATA_PASSPHRASE` 决定，**不要**随意提升版本号：升版本会让旧数据全部作废（设计如此，用于处理不可解密的旧数据）；
- `store-save-all` 是唯一的全量保存通道（单事务）；新增持久化字段时同时改 `saveAll` / 加载路径 / 导出导入（备份格式）；
- 旧数据来源：`userData/data/<uid>.7c` 由 `migrateLegacy()` 迁入 SQLite，改迁移逻辑要保留幂等；
- 测试：`npm run test:store`。

## 9. 打包与发布

### 9.1 本地打包

```bash
npm run pack   # 免安装目录（先验证启动）
npm run dist   # 安装包（Windows NSIS/zip，Linux AppImage/deb，macOS dmg/zip）
```

打包链路要点：

- `npm run build` 会把主进程编译成 V8 字节码（`bytenode`），`out/main/loader.js` 是实际入口；安装包内没有主进程源码明文；
- electron-builder 只收集 `dependencies`（主进程运行期依赖），前端依赖由 Vite 打包进渲染层产物；
- `resources/icon/` 与 `resources/katex/` 通过 `extraResources` 进入安装包（KaTeX 资源由 `sync-katex-assets.mjs` 从 `node_modules` 同步并只保留 woff2）；
- 渲染层非 woff2 字体会被 `prune-renderer-assets.mjs` 裁掉，减小体积；
- 更新元数据（`latest.yml` 等）由 CI 生成并上传，本地打出的安装包不会自动具备更新能力。

### 9.2 CI 发布

1. 修改 `package.json` 版本号，并在 `CHANGELOG` 顶部补对应版本段落（CI 会校验两者与 tag 一致，不一致直接拦截）；
2. 推送 `v5.1.0` 形式的 tag（或手动触发 `Build & Release`）；
3. 流水线：前置校验 → `npm test` → 三平台打包 → GitHub Releases（保留全部历史）+ GitLab 项目 886 `latest/`（只保留最新）；工具包不随应用发版，本机 `npm run build:tools` 打出 zip 后提交到站点工具商店（`POST /api/tools/submit`，与应用 CI 解耦）；
4. 服务器自动部署见 [deploy/README.md](../deploy/README.md)（systemd + 拉取脚本 + `/healthz` 校验）。

> 自动更新只在打包态（`app.isPackaged`）生效；验证更新流程请用 `npm run dist` 的产物，而不是 `npm run dev`。

## 10. 官网与网页版

- 官网 / 工具商店：`npm run site:dev`（Node 服务，端口见 `site/server.js`），`npm run site:build` 出静态站，`npm run site:test` 做本地联调检查；
- 网页版：`npm run build:web` → `out/web/`；发布到官网时用 `npm run build:web:site`（原子同步到 `site/public/web/`）；
- 网页版接口跨域受限时，优先通过官网服务同源托管联调；不要为了本地调试在浏览器端硬编码 API 域名。

## 11. 测试门禁

- 提交前必须 `npm test` 全绿（CI 的 `test` job 与 `release.yml` 门禁一致）；
- 只改文档可以跳过 `npm test`，但仍建议跑一次确认没有误改构建脚本；
- 新增主进程/引擎逻辑时补最小可复现的 Node 侧测试（`tests/unit/` 或 `tests/engine/`），不要依赖 GUI 手工验证。

## 12. 常见坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 开发态白屏 / 加载失败页 | Vite 只监听 `::1` 而 Electron 解析到 `127.0.0.1`；或主进程未就绪 | 配置已固定 `server.host='127.0.0.1'`；检查 `7fa4-chat-dev-port` 与终端日志 |
| 启动卡在遮罩 | 引擎初始化失败被静默处理 | 看 `[engine]` 日志与 `engine_unavailable` 错误 |
| `engine:rpc` 返回 `unsupported` | RPC 方法未在引擎方法表登记 | 在 `src/main/engine/index.js` 补方法（并同步 `web-engine.js`） |
| 事件收不到 | 事件名不在 9 个白名单里，或三处名单不一致 | 同步 `events.js`、`index.js`、`bridge.js`、`web-engine.js` |
| `ReferenceError` / 模块找不到（打包后） | 新增主进程 CJS 模块未进 `MAIN_CJS_MODULES` | 加入数组，或放到 `src/main/engine/` |
| 工具窗白屏 / 资源 404 | 工具产物用了绝对路径，或 `tool://` MIME 缺失 | 构建配置保持 `base:'./'`；不要引用外部 CDN |
| 工具安装失败「SHA-256 校验失败」 | `dist-tools/` 被手工改动 / 清单与文件不同步 | 重新 `npm run build:tools`，不要手改产物 |
| 工具安装到别的目录，App 读不到 | 用了 `productName` 而不是 `package.json` 的 `name` | `userData` 是 `%APPDATA%/7fa4-chat` |
| Linux 更新后无法启动 | AppImage pending 目录缺失/损坏 | 更新流程会校验 pending 目录与文件体积，按 `[Updater]` 日志排查 |
| `node:sqlite` 报不可用 | Node < 22 / Electron 版本过低 | 升级 Node，使用仓库 Electron 版本 |
| preload 改了没生效 | preload 不支持热更新 | 重启 `npm run dev` |
| 打包后更新检查无效 | 开发态不启用自动更新 | 用 `npm run dist` 产物验证 |

## 13. 提交前检查清单

- [ ] `npm test` 通过（文档-only 改动可略，但需自证未动代码）
- [ ] `git status` 只包含预期文件；构建产物（`out/`、`dist/`、`dist-tools/`、`site/public/web/`）不应提交
- [ ] 新增/变更的对外行为已同步 `docs/ARCHITECTURE.md` 或 `docs/PROJECT-GUIDE.md`
- [ ] 工具相关改动已同步 [tools/工具开发协议.md](tools/工具开发协议.md)（仅在协议语义变化时）
- [ ] 未在日志、文档、测试里写入真实账号、密码、Token、`GITLAB_TOKEN`
- [ ] CHANGELOG / 版本号仅在发布时变更（日常 PR 不提前改）
