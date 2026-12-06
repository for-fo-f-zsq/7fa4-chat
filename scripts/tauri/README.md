# Tauri 桌面端脚本（scripts/tauri）

本目录放 **Tauri 桌面端的构建、打包与验证脚本**；Rust 主进程源码在 `src-tauri/`。

> 分支说明：本仓库是 Tauri 迁移的**开发分支**，尚未并入主线（主线仍为 Electron 4.0.3）。

目标运行环境：**NOILinux（Ubuntu 20.04.1，系统 WebKit 为 webkit2gtk-4.0 ABI：2.28.3 → 2.38.6）**。

## 为什么锁定 Tauri 1.8（而不是 2.x）

| | Tauri 1.x | Tauri 2.x |
| --- | --- | --- |
| Linux webview ABI | **webkit2gtk-4.0**（`libwebkit2gtk-4.0-37` / `-dev`） | webkit2gtk-4.1（`libwebkit2gtk-4.1-dev`） |
| Ubuntu 20.04 官方包 | 有，系统已带 4.0 运行库 | 无官方 4.1 dev 包，需自行编译 WebKit |
| 结论 | **可用** | 不适用 |

## Linux 分发：包内自带 WebKitGTK 2.38.6

NOILinux 不能升级系统 WebKit、没有外网、没有 sudo，因此 Linux 包采用「自带运行库 + 启动器注入
`LD_LIBRARY_PATH`」：

- 包内附带 `webkit238/`（从 2.38.6 抽出的 webkit2gtk-4.0 ABI 运行库，解包约 89MB）。
- 启动器（`src-tauri/launcher/launcher.sh`、AppImage 的 `AppRun`）在 exec 主程序前注入
  `LD_LIBRARY_PATH` 与 `WEBKIT_DISABLE_COMPOSITING_MODE=1`，并把工作目录切到
  `usr/lib/7fa4-chat`（2.38.6 的 helper 按相对路径查找）。
- ABI 前提：2.28.3 → 2.38.6 同属 webkit2gtk-4.0（SONAME 不变）；**不要换成 4.1**。
- **只有 Linux 自带 WebKit**：Windows 用系统 WebView2、macOS 用系统 WKWebView。

## 脚本一览

| 脚本 | 用途 |
| --- | --- |
| `dev-all.mjs` | `npm run dev`：一条命令先起 Vite（`--strictPort`，默认 5173）并轮询就绪，再设 `CHAT7FA4_DEV_URL` 启动 `tauri dev`；Ctrl+C/Tauri 退出时连带关闭 Vite。`--port N` 换端口，`--web-only` 只起前端 |
| `dev.mjs` | `npm run tauri:dev`：设 `CHAT7FA4_DEV_URL` 后只启动 `tauri dev`（配合另开 `npm run dev:web` 使用） |
| `dev-build.sh` | Linux 上 `cargo build`（debug/release），打印产物与运行提示（`LD_LIBRARY_PATH`、`CHAT7FA4_DIST`） |
| `package-linux.sh` | Linux 出包主脚本：准备 webkit238 → `tauri build --bundles deb,appimage` → deb/AppImage 后处理 → `7fa4-chat-linux-x64.tar.gz` + `summary.json`（体积预算 deb ≤55MB、AppImage ≤60MB） |
| `prepare-webkit238.sh` | 免 sudo 拉取并解包 WebKitGTK 2.38.6（`apt-get download` + `dpkg -x`，失败回退 Launchpad），`--check-only` 只校验 |
| `appimage-repack.py` | 重组 AppImage（Tauri 生成的 runtime 前缀未 4K 对齐时按 squashfs 超级块定位） |
| `verify-linux-package.sh` | 产物验收：静态布局 + `ldd` + 真实启动（窗口标题 / `/proc/<pid>/maps` 命中包内 webkit / 截图）+ 可选 `dpkg -i`；CI 用 `--skip-gui --no-install` |
| `gen-icons.py` | 从 `resources/app-icon.png` 生成应用图标（等价于 `npm run icons`） |
| `bin/wget` | 打包期垫片：命中已缓存的 linuxdeploy 文件直接成功，避免从 GitHub 下载（离线/受限网络） |

## 常用命令

```bash
# 前端产物（dist/）
npm run build

# Windows：产出 NSIS 安装包（tauri 会顺带执行 cargo build --release --features custom-protocol）
npm run tauri:build:win

# Linux：自带 WebKitGTK 2.38.6 的 deb / AppImage / 目录包
npm run tauri:build:linux

# 验收 Linux 包（GUI 部分需要桌面会话；CI 只用 --skip-gui --no-install）
bash scripts/tauri/verify-linux-package.sh --dist ~/tauri-smoke/dist --skip-gui --no-install
```

## 目录结构（关键）

```
src-tauri/
├── Cargo.toml            # tauri 1.8（shell-open + dialog）、tokio、reqwest(rustls)、rusqlite…
├── build.rs              # tauri_build + 编译期内嵌 shim / 版本号
├── tauri.conf.json       # v1 schema：distDir=../dist；windows 由 Rust 运行时创建
├── tauri.{windows,linux,macos}.conf.json   # 平台差异（bundle、resources、CSP）
├── icons/                # 由 resources/app-icon.png 生成（npm run icons）
├── launcher/             # Linux 启动器与更新落位脚本
├── shim/                 # 注入脚本（api-shim.src.js 为源码，api-shim.js 为构建产物）
└── src/                  # Rust 主进程（见 docs/ARCHITECTURE.md）
```

## 已知注意事项

- 生产构建必须带 `--features custom-protocol`（缺了会被当作 dev 构建，去连 `http://127.0.0.1:5173`）。
- `tauri build` 会把 cargo 产物改名为 `7FA4 Chat.exe`；打 zip 时用它，不是 `chat7fa4-tauri.exe`。
- Windows 重装前若曾用自定义目录测试安装，需清 `HKCU\Software\7FA4 Chat` 下的 `InstallLocation` 残留。
- 打包机的 `~/.cache/tauri/` 里已有 linuxdeploy 相关文件时，走 `bin/wget` 垫片可完全离线完成 AppImage 打包。
