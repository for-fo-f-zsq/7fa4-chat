# webkit238/ —— 包内自带的 WebKitGTK 2.38.6 运行库

目标环境 NOILinux（Ubuntu 20.04.1，系统 WebKitGTK 2.28.3，学生机无 sudo、无外网）无法升级系统
WebKit，因此 Linux 包（deb / AppImage / 目录包）必须自带一份 2.38.6 的 `webkit2gtk-4.0` ABI 运行库，
由 `src-tauri/launcher/launcher.sh` 用 `LD_LIBRARY_PATH` 加载，**不改系统目录**。

本目录就是「资源根」：`lib/` 下的文件会被 Tauri `bundle.resources` 原样装到
`<prefix>/lib/7fa4-chat/webkit238/`（AppImage 内即 `<AppDir>/usr/lib/7fa4-chat/webkit238/`）。

## 不提交二进制

89MB 的解包运行库不入库（见 `.gitignore`），由 `scripts/tauri/prepare-webkit238.sh` 生成：

```sh
# 从已解包的 2.38.6 deb 目录（构建 VM 上的 ~/tauri-smoke/webkit238/root/usr/lib/x86_64-linux-gnu）
bash scripts/tauri/prepare-webkit238.sh --root <解包目录>

# 或在有外网 / 有 apt 的 CI（ubuntu-20.04）里按 pinned 版本下载后解包
bash scripts/tauri/prepare-webkit238.sh --download

# 只检查当前是否已就绪（CI 可用作断言）
bash scripts/tauri/prepare-webkit238.sh --check
```

`scripts/tauri/package-linux.sh` 会在 `tauri build` 前自动调用上面的脚本。

## 需要随包的文件（最小集，解包 ~89MB）

| 包内路径 | 来源（聚焦 2.38.6-0ubuntu0.20.04.1） | 说明 |
| --- | --- | --- |
| `libwebkit2gtk-4.0.so.37` | `libwebkit2gtk-4.0-37` | WebKit 引擎本体（约 63MiB） |
| `libjavascriptcoregtk-4.0.so.18` | `libjavascriptcoregtk-4.0-18` | JavaScriptCore（约 24.5MiB） |
| `webkit2gtk-4.0/WebKitWebProcess` | 同上 | helper 存根（14KB，防缺文件告警） |
| `webkit2gtk-4.0/WebKitNetworkProcess` | 同上 | helper 存根 |
| `webkit2gtk-4.0/injected-bundle/libwebkit2gtkinjectedbundle.so` | 同上 | 注入 bundle 存根 |

不随包：`girepository-1.0/*.typelib`（只有 Python GI 需要）、`MiniBrowser`（调试工具）、
`usr/share/doc/**`（文档）。

## 已知约束（来自 tmp/tauri-probe 实测）

- 2.38.6 的 `libwebkit2gtk-4.0.so.37` 把 helper / injected-bundle 路径写死为
  `/usr/lib/x86_64-linux-gnu/webkit2gtk-4.0/...`，`WEBKIT_EXEC_PATH` 无效；因此**目标机仍需系统
  预装 webkit2gtk-4.0（学生机有 2.28.3）**，包内库只替换引擎与 JavaScriptCore，系统 helper stub
  会继承 `LD_LIBRARY_PATH` 加载包内引擎（已用 `/proc/<pid>/maps` 验证）。
- 2.28.3 helper stub + 2.38.6 引擎是非官方组合，`tmp/tauri-probe` 的 21 项冒烟测试全部通过；
  运行期 stderr 可能打印 `Oops, secure memory pool already initialized`（无害）。
- `WEBKIT_DISABLE_COMPOSITING_MODE=1` 在无 GPU / 虚拟显卡的学生机上必需（启动器已注入）。
