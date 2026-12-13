<p align="center"><img src="site/public/assets/icon.png" width="96" alt="7FA4 Chat"></p>

# 7FA4 Chat

面向 7FA4 OJ 社区的跨平台聊天客户端：桌面端（Windows / Linux / macOS）、Android 端与纯浏览器网页版共用同一套 Vue 3 前端与消息引擎协议。

当前主线版本为 **5.1.0**，桌面壳为 **Electron**，消息引擎运行在**主进程 JS** 中（`src/main/engine/`），渲染层通过 `window.api.engine` 桥与引擎通信。

[下载安装包](https://github.com/for-fo-f-zsq/7fa4-chat/releases) · [GitHub 仓库](https://github.com/for-fo-f-zsq/7fa4-chat) · [GitLab 项目（886）](https://jx.7fa4.cn:9080/projects/886) · [更新日志](CHANGELOG) · [接口文档](https://jx.7fa4.cn:8888/article/134)

---

## 简介

7FA4 Chat 基于 [7FA4 Chat API](https://jx.7fa4.cn:8888/article/134) 构建，提供即时消息、文件与图片收发、Markdown、站点通知、OJ 题库工具等能力：

- **桌面端**：Electron 原生窗口、托盘常驻、系统通知、SQLite 本地消息库、自动更新；
- **Android 端**：Capacitor 原生壳，复用同一份渲染层产物；
- **网页端**：纯浏览器 SPA，无需安装，轻量首屏，绑定 OJ 登录状态；
- **工具平台**：工具以独立静态包发布，可单独构建与更新，并支持第三方按公开协议开发。

## 核心特性

### 5.1.0 主要变化

- **系统与界面**：桌面端回归 Electron 原生标题栏与主进程 JS 消息引擎（`src/main/engine/`）；设置面板新增独立「后端与服务」一级分类，分类跳转优化至 `220ms`，窄屏自动切换抽屉栏。
- **多后端与账号**：支持官方镜像与自建后端同包切换，展示 `caps` 扩展能力与限流；数据库、附件缓存、工具包、工具草稿与加密凭据按 `serverId` 严格隔离，切服自动登录；新增应用内修改个人资料（兼容 OJ 与自建后端 `POST /user/:id/edit`）。
- **消息与体验**：新增右键扣 QQ 表情、语音 / 纯文本 / Markdown 三态输入栏与语音上拉取消；图片预览支持全屏与左翻加载；收到的文件支持点击下载直开与首次拖出等待缓存。
- **存储与安全**：存储分布图新增「附件与图片缓存」与「其他后端数据」独立展示，彻底修复工具草稿清理；加固消息媒体公网白名单与文件 URL / 私网 SSRF 防护。
- **工具与通知**：内置 12 个上课免打扰时段与解除自动补弹；工具商店支持一键下载/更新，重设计计算器、图片、Markdown 与 Graph Editor（`minWidth` 放宽至 `320`）。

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

### 自建后端（多后端）

- 登录页与设置里可切换「API 网址」，同一个安装包既能连官方 OJ，也能连自己部署的后端，不需要改代码或重新打包；
- 后端只需实现 OJ 的接口子集（登录、`/chat/info`、`/chat/chat`、`/chat/users`、`/chat/group`、`/notices`、`/api/files`）；`/chat/info` 的 `caps` 与 `limit` 决定文件上传、用户列表、消息与文件大小上限等差异化能力；
- 数据按后端分区：每个后端独立的 `data-<serverId>.db` 与 `files-cache/<serverId>/`，登录 cookie 按 host 隔离，切换后端等于换一套账号与数据；
- 附件消息可以是「只有 url」的引用（不再内嵌 base64），客户端用当前登录态下载、预览、另存与拖出。

### 工具

| 工具 | 说明 |
| --- | --- |
| 计算器 | 科学计算器：表达式求值、阶乘、快速幂、对数、组合排列、gcd/lcm、质因数分解、模逆元 |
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
| 官网 / 商店 | Node 服务 + 静态站点（`site/`），工具商店 API 提供 catalog / 详情 / zip 下载（`site/tools-store.js`） |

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
├─ tools/                    # 5 个独立工具工程 + shared/（桥接库、UI、工具链）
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
2. 推送形如 `v5.1.0` 的 tag（或手动触发 `Build & Release` 工作流）；
3. CI 依次执行：版本与 CHANGELOG 前置校验 → `npm test` → 三平台打包（Windows x64/arm64、Linux、macOS）→ 发布；
4. 产物发布到 **GitHub Releases**（保留全部历史版本）与 **GitLab 项目 886** 的 `latest/` Generic Package（客户端自动更新读取此处，只保留最新一版）；
5. 工具包由开发者本机 `npm run build:tools` 打出商店 zip 后提交到站点工具商店（`POST /api/tools/submit`，审核通过后客户端从 `/api/tools/catalog` 获取），与安装包发布解耦。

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
