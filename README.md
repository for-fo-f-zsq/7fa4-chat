<p align="center"><img src="site/public/assets/icon.png" width="96" alt="7FA4 Chat"></p>

<h1 align="center">7FA4 Chat</h1>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

<p align="center">
  面向 7FA4 OJ 社区与自建后端的跨平台聊天客户端（Electron 桌面端 · Web PWA · Android Capacitor · 自托管服务端）
</p>

<p align="center">
  <a href="https://github.com/for-fo-f-zsq/7fa4-chat/releases">下载安装包</a> ·
  <a href="https://github.com/for-fo-f-zsq/7fa4-chat">GitHub 仓库</a> ·
  <a href="https://github.com/for-fo-f-zsq/7fa4-chat/tree/server">自建后端（server 分支）</a> ·
  <a href="CHANGELOG">更新日志</a> ·
  <a href="docs/README.md">文档索引</a> ·
  <a href="https://jx.7fa4.cn:8888/article/134">接口文档</a>
</p>

---

## 简介

7FA4 Chat 当前主线版本为 **5.1.0**（`main` 分支），由 Vue 3 前端与统一的消息引擎契约驱动，同时支持以下形态：

- **桌面端（Windows / Linux / macOS）**：Electron 41 原生壳、托盘常驻、系统通知、SQLite 本地加密库、V8 字节码构建与自动更新；
- **网页版（Web PWA）**：独立构建的轻客户端 SPA，支持安装为 PWA 独立窗口，兼容官方 OJ Cookie 与自建后端应用内登录；
- **Android 端**：Capacitor 7 原生壳 + 独立单入口构建（`out/android`），接入原生存储、通知、浏览器与分享能力；
- **自建后端**：位于独立 [`server`](https://github.com/for-fo-f-zsq/7fa4-chat/tree/server) 分支的零依赖 Node.js 22+ + SQLite 后端，同一客户端安装包即可切换连接官方镜像或自建实例。

## 核心亮点

- **统一能力注册表与模块化引擎**：`src/renderer/src/platform/capabilities.js` 作为单一事实来源合并宿主能力与服务端协商 `caps`；浏览器/移动端引擎拆分出 `engine/core` 与 `engine/web`，支持 `web-lite`（轻客户端基线同步）与 `android-full`（全量首爬 + 持久化基线）双策略；Android 端接入 Capacitor 原生插件与独立单入口构建（`config/vite.android.config.mjs` → `out/android`）。
- **跨平台语音升级**：录制侧采用状态机（`useVoiceRecorder.js`），支持实时波形采样、上传 / 内联（`files` / `inline`）双传输模式与按 `limit.length_limit` 动态预算时长；交互侧采用 `pointerId` 手势跟踪与上滑取消（`useVoiceGesture.js`）；播放侧为全局单例（`useVoicePlayer.js`），支持拖拽进度（`seek`）、倍速播放、自动连播未听语音（`autoNext`）与 LRU Blob 缓存。
- **Tool Protocol v2 工具平台**：统一采用单一 `manifest.json` v2 清单（移除旧版重复清单），独立工具宿主窗口使用最小化隔离预加载脚本（`src/preload/tool-host.js`），通信层升级至 RPC v2（结构化错误码、`AbortSignal` 取消、`Transferable` 零拷贝传输），并提供统一 `window.tool7fa4` SDK（`tools/shared/sdk.js`）。
- **自建开源后端（[`server`](https://github.com/for-fo-f-zsq/7fa4-chat/tree/server) 分支）**：零外部运行时依赖（Node.js `>=22.5.0` + `node:sqlite`），支持 Docker Compose / systemd / Caddy / Nginx 部署，提供 HTTP `Range`/`206` 媒体流式下载、Tool Protocol v2 ZIP 校验商店、内置管理后台（`/admin`）、健康检查与 MIT 开源许可。
- **原生应用质感打磨**：界面外壳默认禁用文本选择（`user-select: none`）并为输入框/代码块/可编辑区保留选择白名单；默认箭头光标、精细的 `hover` / `active` / `focus-visible` 状态、全局 `overscroll-behavior: none` 防回弹，以及仅在可编辑控件/链接/已选文本处放行的全局右键菜单拦截（`src/renderer/src/main.js`）。
- **多后端严格隔离**：支持在登录页或设置中切换「API 网址」，数据库、附件缓存、工具数据与加密凭据按 `serverId` 独立分区；支持应用内修改个人资料、12 个上课免打扰时段、主题系统（雾蓝 / 暖沙 / 鼠尾草 / 暗夜 / 石墨 / 高对比）、KaTeX 公式与代码高亮。

### 内置工具

| 工具 | 说明 |
| --- | --- |
| 计算器 | 科学计算器：表达式求值、阶乘、快速幂、对数、组合排列、gcd/lcm、质因数分解、模逆元 |
| 图论编辑器 | 交互式图编辑器：点击建点、拖拽连边、力导向布局，连通分量 / 桥 / MST / 二分图高亮 |
| 图片编辑 | 画笔 / 橡皮 / 直线 / 箭头 / 矩形 / 椭圆 / 马赛克 / 文字，画布调整、旋转翻转、撤销重做、导出 |
| Markdown | Markdown 编写与预览：打开/新建/保存文件、导出为图片 |
| 数学 | GeoGebra 图形计算器：离线嵌入，支持函数绘图与交互式几何 |

工具不含 Node.js 或原生代码，运行于独立沙箱窗口与隔离源（`tool://<id>/…`），详见 [工具开发协议 v2](docs/tools/工具开发协议.md)。

## 仓库分支

| 分支 | 说明 |
| --- | --- |
| `main` | 当前主线（5.1.0）：Electron 桌面端、Web PWA、Android Capacitor、工具平台与官网 |
| [`server`](https://github.com/for-fo-f-zsq/7fa4-chat/tree/server) | 自托管开源后端：零依赖 Node.js 22+ + SQLite、管理后台、Tool v2 商店（MIT） |
| `tauri` | 历史 Tauri + Rust 版本归档（5.0.0），仅作参考 |

## 仓库结构

```text
7fa4-chat/
├─ src/
│  ├─ main/                     # Electron 主进程
│  │  ├─ app/                   # 应用模块（代理服务/安全/设置/更新/文件拖拽/引擎桥/通知窗）
│  │  ├─ engine/                # 主进程 JS 消息引擎（14 个 CommonJS 模块）
│  │  ├─ lib/                   # 基础库（原子写盘/MIME/网络防护/ZIP）
│  │  ├─ tools/                 # 工具平台服务端模块（CSP/KV 存储/商店/投稿/系统能力）
│  │  ├─ storage.js             # SQLite（WAL）+ AES-256-GCM 本地存储
│  │  ├─ tool-platform.js       # 工具平台 v2 调度
│  │  ├─ tool-windows.js        # 独立工具窗口宿主
│  │  ├─ server-profile.js      # 多后端 serverId 分区
│  │  ├─ index.js               # 主进程入口
│  │  └─ loader.js              # 打包入口（bytenode 加载 index.jsc）
│  ├─ preload/                  # index.js / site-notice.js / tool-host.js（最小化工具宿主桥）
│  ├─ shared/                   # 跨进程共享协议常量（tool-protocol.js）
│  └─ renderer/src/             # Vue 3 前端
│     ├─ platform/              # 运行时画像与统一能力注册表（electron / web / android）
│     ├─ engine/                # 引擎桥与核心（bridge/apply/web-engine、core/、web/）
│     ├─ tools/                 # 渲染层工具桥接宿主（协议/权限/主题/处理器）
│     ├─ composables/           # 组合式逻辑（含语音录制/手势/播放状态机、轮询、设置、工具）
│     ├─ components/            # UI 组件（聊天/弹窗/面板/设置子模块/工具宿主）
│     └─ css/                   # 设计令牌、主题、底座与组件样式
├─ tools/                       # 5 个独立工具工程（单一 manifest.json v2）
│  └─ shared/bridge/            # RPC v2 客户端、错误模型与统一 SDK（sdk.js）
├─ site/                        # 官网、工具商店、反馈与网页版托管
│  ├─ lib/                      # 站点基础库（存储/HTTP/路径守卫/SemVer/ZIP）
│  ├─ tools/                    # 工具商店公开与管理处理器
│  └─ web-src/                  # 官网前端源码
├─ android/                     # Capacitor 7 Android 原生工程
├─ config/                      # electron / tools / web / android / site Vite 配置
├─ scripts/                     # desktop / web / android / tools / release / data 脚本
├─ tests/                       # engine / unit / web / site 测试与 run-all.mjs 入口
├─ deploy/                      # 服务端自动部署配置
└─ docs/                        # 架构、开发指南与工具协议 v2 文档
```

## 快速开始

### 环境要求

- **Node.js 22+**（主进程与自建后端依赖 `node:sqlite`）
- 统一使用 `npm ci` 全量安装依赖（`devDependencies` 包含前端、Vite 与 Capacitor 依赖；`electron-builder` 仅收集运行期 `dependencies`）
- Android 打包需要 Android SDK、Gradle 与 JDK

### 安装与开发

```bash
npm ci

npm run dev            # 启动 Electron 桌面端（主进程 express + Vite 127.0.0.1:5173）
npm run dev:web        # 启动网页版 SPA 开发服务器
npm run site:dev       # 启动官网 / 工具商店本地服务
```

### 构建

```bash
npm run build                  # 桌面端完整构建（含 KaTeX 同步、字体裁剪与 V8 字节码）
npm run pack                   # 构建并生成免安装目录（electron-builder --dir）
npm run dist                   # 构建并生成安装包（Win NSIS/zip · Linux AppImage/deb · macOS dmg/zip）
npm run build:web              # 构建 Web PWA 到 out/web/
npm run build:web:site         # 构建 Web PWA 并同步到 site/public/web/
npm run build:android:assets   # 独立单入口构建 Android 前端产物到 out/android/
npm run sync:android           # 构建产物并执行 npx cap sync android
npm run build:android          # 构建 Android APK
npm run build:tools            # 构建全部工具与商店 zip（dist-tools/packages/）
npm run tools:local            # 构建工具并安装到本机 userData 便于调试
npm run site:build             # 构建官网静态站点
```

### 测试

```bash
node tests/run-all.mjs         # 运行全部测试（等效 npm test：engine / unit / tools / web）
node tests/run-all.mjs --list  # 仅列出测试清单
npm run site:test              # 官网与工具商店本地联调检查
```

## 文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：进程模型、模块化主进程与引擎、能力注册表、安全模型、工具平台 v2、存储与多端构建
- [docs/PROJECT-GUIDE.md](docs/PROJECT-GUIDE.md)：环境准备、目录约定、开发命令、调试、工具开发与发布流程
- [docs/tools/工具开发协议.md](docs/tools/工具开发协议.md)：工具扩展开放协议 v2（`manifest.json`、权限、RPC v2、`window.tool7fa4` SDK）
- [CHANGELOG](CHANGELOG)：版本更新日志

## 反馈与许可

- 问题反馈：应用内「意见反馈」，或 [GitHub Issues](https://github.com/for-fo-f-zsq/7fa4-chat/issues)
- 许可证：[MIT](LICENSE)
