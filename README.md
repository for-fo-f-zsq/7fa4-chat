<p align="center"><img src="site/public/assets/icon.png" width="96" alt="7FA4 Chat"></p>

# 7FA4 Chat

面向 7FA4 OJ 社区的跨平台聊天客户端：桌面端（Windows / Linux / macOS）、Android 端与纯浏览器网页版共用同一套 Vue 3 前端与消息引擎协议。

当前主线版本为 **5.0.0**，桌面壳为 **Electron**，消息引擎运行在**主进程 JS** 中（`src/main/engine/`），渲染层通过 `window.api.engine` 桥与引擎通信。

[下载安装包](https://github.com/for-fo-f-zsq/7fa4-chat/releases) · [GitHub 仓库](https://github.com/for-fo-f-zsq/7fa4-chat) · [GitLab 项目（886）](https://jx.7fa4.cn:9080/projects/886) · [更新日志](CHANGELOG) · [接口文档](https://jx.7fa4.cn:8888/article/134)

---

## 简介

7FA4 Chat 基于 [7FA4 Chat API](https://jx.7fa4.cn:8888/article/134) 构建，提供即时消息、文件与图片收发、Markdown、站点通知、OJ 题库工具等能力：

- **桌面端**：Electron 原生窗口、托盘常驻、系统通知、SQLite 本地消息库、自动更新；
- **Android 端**：Capacitor 原生壳，复用同一份渲染层产物；
- **网页端**：纯浏览器 SPA，无需安装，轻量首屏，绑定 OJ 登录状态；
- **工具平台**：工具以独立静态包发布，可单独构建与更新，并支持第三方按公开协议开发。

## 核心特性

### 5.0.0 主要变化

- **桌面端基于 Electron 构建**：主进程负责窗口、托盘、通知、存储、代理与更新，渲染层保持 Vue 3 单页应用形态。
- **消息引擎 JS 化**：原引擎逻辑下沉到主进程 `src/main/engine/`（CommonJS，11 个模块），以 1 秒轮询做增量同步，通过 9 个白名单事件与 RPC 单通道驱动前端，渲染层只保留一份数据应用逻辑（`src/renderer/src/engine/apply.js`）。
- **工具独立化与协议公开**：6 个内置工具（计算器、计时器、图论编辑器、图片编辑、Markdown、GeoGebra 数学）拆分为 `tools/<id>/` 独立工程，逐工具构建为静态包；工具扩展协议（[docs/tools/工具开发协议.md](docs/tools/工具开发协议.md)）对外公开，支持第三方开发与上架。
- **官方工具商店与更新链路**：商店支持搜索、分类、下载量与一键安装/更新；安装包逐文件做 `SHA-256` 完整性校验并原子落盘。
- **桌面 / Android / 网页三端统一**：同一套前端与同一套引擎 RPC / 事件契约；网页版新增浏览器内引擎（`web-engine.js`），Android 适配窄屏返回、触摸操作与工具拖动。
- **体验与修复**：窗口圆角与网页顶部空白、启动遮罩卡死、更新页版本与日志显示、Android 更新检查等问题已修复。

### 聊天与消息

- Markdown 消息、图片、文件、表情与自定义表情（QQ 表情）发送与渲染；
- 消息日期分组、搜索与关键词高亮、图片预览（左右切换与快捷键）、消息滚动定位；
- 会话列表排序、草稿与免打扰偏好、未读计数、断线重连与连接状态可视化（最近 24 小时可用率、延迟与故障明细）；
- 站点强制通知：桌面端以独立置顶窗口展示，网页与安卓回退右下角浮层，支持「确认 / 已读 / 查看页面」。

### 客户端能力

- 多标签页式导航、主题系统（雾蓝 / 暖沙 / 鼠尾草 / 暗夜 / 石墨 / 高对比）、KaTeX 数学公式、代码高亮；
- 桌面端：系统通知、托盘、开机自启、最小化到托盘、窗口状态记忆、文件拖出保存、导出 Markdown / 导出图片；
- 本地数据：SQLite（WAL）持久化消息与偏好，敏感字段 AES-256-GCM 加密，支持备份导出与恢复；
- 自动更新：`electron-updater` + GitLab 包（`latest/`），检查更新、下载进度与退出安装全流程在应用内完成。

### 工具

| 工具 | 说明 |
| --- | --- |
| 计算器 | 科学计算器：表达式求值、阶乘、快速幂、对数、组合排列、gcd/lcm、质因数分解、模逆元 |
| 计时器 | 四宫格倒计时：每格可选一名用户，支持「时长 / 目标时刻」计时、1/2/4 格切换、全部开始暂停、快捷时长与归零提示音 |
| 图论编辑器 | 交互式图编辑器：点击建点、拖拽连边、力导向布局，连通分量 / 桥 / MST / 二分图高亮 |
| 图片编辑 | 画笔 / 橡皮 / 直线 / 箭头 / 矩形 / 椭圆 / 马赛克 / 文字，画布调整、旋转翻转、撤销重做、保存导出 |
| Markdown | Markdown 编写与预览：打开文件、新建、保存到文件、导出为图片 |
| 数学 | GeoGebra 图形计算器：官方 calculator.html 全屏嵌入，支持函数绘图与交互式几何 |

工具自身不含 Node.js / 原生代码，运行于独立窗口与独立隔离源（`tool://<id>/…`），跨边界能力全部经桥接协议 RPC。

## 技术栈

| 层次 | 选型 |
| --- | --- |
| 桌面壳 | Electron 41（`electron-vite` 构建，`electron-builder` 打包，`bytenode` 隐藏主进程源码） |
| 前端 | Vue 3 + Vite、TailwindCSS、KaTeX、Prism |
| 主进程 | Node.js（CommonJS）、`express` + `http-proxy-middleware`（本地回环服务与 OJ 代理）、`node:sqlite` |
| 数据 | SQLite（WAL） + AES-256-GCM；密码用 `safeStorage`（Windows DPAPI / macOS Keychain / Linux keyring） |
| 更新 | `electron-updater`（generic feed → GitLab 项目 886 的 `latest/`） |
| 移动端 | Capacitor 7（Android，复用 `out/renderer` 产物） |
| 官网 / 商店 | Node 服务 + 静态站点（`site/`），工具包托管的 GitLab Generic Package |

## 仓库结构

```text
7fa4-chat/
├─ src/
│  ├─ main/                  # Electron 主进程
│  │  ├─ index.js            # 入口：窗口/托盘/本地服务/代理/IPC/更新/工具安装
│  │  ├─ engine/             # 主进程 JS 消息引擎（11 个 CommonJS 模块）
│  │  ├─ storage.js          # SQLite 用户数据（会话/消息/偏好/kv，AES-256-GCM）
│  │  ├─ tool-windows.js     # 独立工具窗口宿主
│  │  └─ loader.js           # 打包入口（bytenode 加载 index.jsc）
│  ├─ preload/               # contextBridge 暴露 window.api / window.api.engine
│  └─ renderer/              # Vue 3 前端（src/renderer/src/）
│     ├─ index.html          # 主窗口入口
│     ├─ tool-window.html    # 独立工具窗入口
│     └─ site-notice.html    # 站点通知窗入口
├─ tools/                    # 6 个独立工具工程 + shared/（桥接库、UI、工具链）
├─ site/                     # 官网、工具商店、反馈与网页版托管
├─ android/                  # Capacitor Android 原生工程
├─ config/                   # electron-vite / tools / web / site 构建配置
├─ scripts/                  # desktop / web / android / tools / release / data 脚本
├─ tests/                    # 单元与联调测试（engine、site、unit）
├─ resources/                # 桌面图标、KaTeX 运行期资源
├─ deploy/                   # 服务器自动部署（systemd + 拉取脚本）
├─ docs/                     # 架构、开发指南、工具协议
├─ CHANGELOG                 # 版本更新日志（发布流程强校验）
├─ capacitor.config.json     # Android 壳配置
└─ package.json
```

## 快速开始

### 环境要求

- Node.js **22+**（`node:sqlite` / `DatabaseSync` 依赖，CI 使用 Node 22）
- 首次安装需要能下载 Electron 二进制；离线环境可用镜像
- Windows / Linux / macOS 均可开发，打包产物按平台区分

### 安装依赖

```bash
npm ci
```

> 依赖必须全量安装：`package.json` 只声明主进程运行期依赖（`electron-updater` / `express` / `http-proxy-middleware` / `bytenode`），前端与构建依赖全部在 `devDependencies`，由 Vite 打包；electron-builder 也只收集 `dependencies`，避免把整个依赖树塞进安装包。

### 开发

```bash
npm run dev            # 启动桌面端（electron-vite dev）
npm run dev:web        # 启动网页版（纯浏览器 SPA）
npm run site:dev       # 启动官网 / 工具商店本地服务
```

`npm run dev` 会启动主进程本地服务（`127.0.0.1` 上动态端口）与 Vite（`127.0.0.1:5173`）；渲染层的相对 API 请求由 Vite 插件转发到主进程 express。主进程把端口写入系统临时目录的 `7fa4-chat-dev-port` 握手文件，Vite 插件按该文件动态代理。

### 构建

```bash
npm run build                # 桌面端构建：主进程/预加载/渲染层 + KaTeX 同步 + 主进程 V8 字节码
npm run pack                 # 构建并打出免安装目录（electron-builder --dir）
npm run dist                 # 构建并打出安装包（Windows NSIS/zip、Linux AppImage/deb、macOS dmg/zip）
npm run build:tools          # 构建全部工具到 dist-tools/（含 tools.json 清单与 sha256）
npm run tools:local          # 构建工具并安装到本机 userData，便于开发调试
npm run build:web            # 构建网页版到 out/web/
npm run build:web:site       # 构建网页版并同步到 site/public/web/
npm run build:android:assets # 构建 Android 使用的渲染层产物（out/renderer）
npm run sync:android         # 构建产物并通过 Capacitor 同步到 android/ 工程
npm run build:android        # 构建 Android APK（需要 Android SDK / Gradle）
```

### 测试

```bash
npm test               # 全量：SFC 绑定/选择器检查 + Markdown/存储/滚动/通知/发布脚本/工具单测
```

## 发布流程

1. 更新 `package.json` 的 `version`，在 `CHANGELOG` 顶部补充对应版本段落；
2. 推送形如 `v5.0.0` 的 tag（或手动触发 `Build & Release` 工作流）；
3. CI 依次执行：版本与 CHANGELOG 前置校验 → `npm test` → 三平台打包（Windows x64/arm64、Linux、macOS）→ 发布；
4. 产物发布到 **GitHub Releases**（保留全部历史版本）与 **GitLab 项目 886** 的 `latest/` Generic Package（客户端自动更新读取此处，只保留最新一版）；
5. 工具包由 `Build & Publish Tools` 工作流独立发布到 GitLab `TOOLS/latest`，与安装包发布解耦。

工作站内出包可先 `npm run dist` 自测；服务器部署见 [deploy/README.md](deploy/README.md)。

## 文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：进程模型、主进程 JS 引擎、IPC、工具平台、存储、更新、多端构建
- [docs/PROJECT-GUIDE.md](docs/PROJECT-GUIDE.md)：目录约定、开发与调试、工具开发、打包发布、常见问题
- [docs/tools/工具开发协议.md](docs/tools/工具开发协议.md)：工具包格式、清单 Schema、权限与 RPC 协议
- [CHANGELOG](CHANGELOG)：版本更新日志

## 反馈与贡献

- 问题反馈：应用内「意见反馈」，或 [GitHub Issues](https://github.com/for-fo-f-zsq/7fa4-chat/issues)
- 赞助与致谢名单：`assets/sponsors.json`（客户端「关于」页展示）
- 提交代码前请先跑 `npm test`，并保持 `docs/` 中的描述与实现同步

## 许可证

[MIT](LICENSE)
