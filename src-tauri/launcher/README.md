# Linux 启动器与目录包更新脚本

`src-tauri/launcher/` 是 Linux 分发包的「入口层」：Tauri 打出来的 ELF 主程序不直接暴露给用户，
统一由这里的脚本注入包内自带运行库后再 exec。Windows / macOS 不使用本目录（系统 WebView2 / WKWebView）。

## 文件

| 文件 | 作用 | 打包后位置 |
| --- | --- | --- |
| `launcher.sh` | 通用启动器：定位包内 `lib/7fa4-chat`，注入 `LD_LIBRARY_PATH=<lib>/webkit238`、`WEBKIT_DISABLE_COMPOSITING_MODE=1`、`WEBKIT_DISABLE_DMABUF_RENDERER=1`、`CHAT7FA4_DIST=<lib>/tauri-dist`，再 exec 真主程序；目录包形态下直接 exec 包内 `*.AppImage` | deb: `/usr/bin/7fa4-chat`（ELF 主程序移到 `/usr/lib/7fa4-chat/7fa4-chat`）；AppImage: `<AppDir>/usr/bin/7fa4-chat` |
| `appimage-AppRun.sh` | 替换 linuxdeploy 生成的 `AppRun`，注入同样环境后调用 `usr/bin/7fa4-chat` | AppImage 根 `AppRun` |
| `install-update.sh` | 目录包（`7fa4-chat-linux-x64.tar.gz`）安装/更新：解包到 `~/.local/share/7fa4-chat/versions/<ver>`、原子切换 `current` 软链、启动新版本；供 `src-tauri/src/updater.rs` 在旧进程退出后调用 | 包内 `/usr/lib/7fa4-chat/install-update.sh`，并随 tar.gz 分发 |

## 为什么 ELF 主程序藏在 lib 里

学生机 NOILinux（Ubuntu 20.04，无 sudo、无外网、系统 WebKitGTK 2.28.3）必须用包内 2.38.6 引擎。
`LD_LIBRARY_PATH` 只在启动时生效，因此 **用户能点到的入口必须是脚本**：

- deb：`/usr/bin/7fa4-chat` 是 `launcher.sh`，桌面文件 / 终端 / autostart 都命中它；
- AppImage：`AppRun` 是 `appimage-AppRun.sh`（再由它调用 `usr/bin/7fa4-chat` 启动器）；
- 目录包：`current/launcher.sh` 由 `install-update.sh` exec。

真实 ELF 一律放在 `usr/lib/7fa4-chat/7fa4-chat`，避免被直接调用而丢掉环境注入。

## 目录包更新流程

1. `updater.rs` 下载 `7fa4-chat-linux-x64.tar.gz` 到 `$XDG_CACHE_HOME/7fa4-chat-updater/pending/`；
2. 校验 sha256/size 后，`install_update` 找到包内 `install-update.sh`（`current_exe` 同级或其 `resources/`），
   用 `sh -c 'while kill -0 <pid>; do sleep 0.2; done; exec install-update.sh <pending 目录>'` 脱离启动；
3. `install-update.sh` 解包到 `versions/<新版本>` → 原子切换 `current` → 保留最近 2 个版本 → 启动新版本；
4. 新版本的 `launcher.sh` 继续注入包内 webkit238（AppImage 内部还有一份同版本运行库，双保险）。

tar.gz 内容（由 `scripts/tauri/package-linux.sh` / CI 生成）：

```
7fa4-chat_<ver>_amd64.AppImage
launcher.sh
install-update.sh
webkit238/{libwebkit2gtk-4.0.so.37, libjavascriptcoregtk-4.0.so.18, webkit2gtk-4.0/...}
```

## 手工安装（离线）

```sh
mkdir -p ~/.local/share/7fa4-chat
tar -xzf 7fa4-chat-linux-x64.tar.gz -C ~/.local/share/7fa4-chat/versions/4.0.3   # 或直接跑 install-update.sh
sh ~/.local/share/7fa4-chat/versions/4.0.3/launcher.sh
```
