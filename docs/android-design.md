# Android 版设计（A1：桌面 Tauri 1.8 不动 + 原生 Kotlin/WebView 壳 + 复用 Rust 主逻辑）

> 状态：设计已定稿方向（用户 2026-12-05 拍板 A1），待实施
> 关键词：A1、主逻辑单份、HostShell、本地 HTTP origin、JNI、前台服务
> 相关：`docs/PROJECT-GUIDE.md` §3.4、`docs/tools/工具开发协议.md`（platform=android）、`src-tauri/`

## 1. 目标与不变量

- 目标：产出可安装、可自更新的 Android APK，功能范围＝聊天核心（登录/会话/消息/投票/文件/通知）+ 工具平台 + 平板横屏；后续再谈 Web 版与 iOS。
- **主逻辑单份**（硬约束，用户 m03886）：
  - 前端 `dist/` 单份，所有 js/vue 文件桌面/Android 共用，不出现 `if (android)` 分支散落；
  - Rust 主逻辑（OJ 网络、轮询引擎、存储、反代、工具平台、更新检查）单份，放在 `7fa4-core` crate；
  - 唯一允许分叉的是「壳适配层」：桌面 `TauriShell` 与 Android `AndroidShell` 各实现同一个 `HostShell` trait。
- 桌面不变量：`D:\projects\7fa4-chat-tauri` 现有 Tauri 1.8 桌面版行为不变（`cargo test` 现有全绿、`npm run build` 不变），**NOILinux（Ubuntu 20.04 + webkit2gtk 4.0）必须继续可用**，因此不升级桌面 Tauri。
- 不在本期范围：计时器浮动窗（全平台删除，见 §11）、iOS、Web 版（另开设计）。

## 2. 已取证的事实（2026-12-05 实测，作为设计依据）

| 项 | 结论 |
| --- | --- |
| 真机 | Xiaomi Mi9 Pro 5G（crux），Android 11 / API 30，arm64-v8a，1080×2340 @440dpi，RAM 11.7GB；adb 无线调试已配对可用（`adb devices` 在线） |
| WebView | `com.google.android.webview` 158.0.8127.92（Chromium 158），满足全部前端能力（ES2022、`env(safe-area-inset-*)`、AVIF） |
| 本机工具链 | SDK `D:\tools\android-sdk`（platform android-35、build-tools 34/35、cmdline-tools、platform-tools 37.0.1）；**缺 JDK、NDK、Gradle**；Rust 仅 `x86_64-pc-windows-msvc` |
| 桌面传输 | 生产主窗 `WindowUrl::App("index.html")`（`tauri://localhost`），`src-tauri/shim/api-shim.src.js` 用 `window.__TAURI__.tauri.invoke('rpc',{method,args})` + `window.__TAURI__.event.listen(channel,…)`；`server.rs` 已有 axum `app_router`（`/__rpc`、`/__rpc/state`、`/__events` SSE、静态 fallback）但桌面主窗当前不用它 |
| 工具页 | 独立本地 HTTP origin（`port.rs` 的 `TOOL_PORT_RANGE`，`/__tools/<id>/<rel>`），`tool://` 自定义协议仅兜底（WebView2 子资源不可用） |
| 核心无 Tauri 面 | `src-tauri/src/{engine,oj,storage,settings,webstore,port,proxy,server}` 共约 20 文件、`tauri::` 命中 0；`rpc.rs` 仅 2 处、`tools.rs` 仅 1 处（都是文件对话框），其余 `tauri::` 集中在 `main.rs/windows.rs/native.rs/updater.rs/lib.rs/state.rs` |
| 方法面 | `src/platform/tauri-api-methods.js` 共 97 条：invoke 53 / send 6 / sync 8 / subscribe 15 / cache/listener 等；其中 **约 62 条可直接由 core 实现**，**约 27 条必须壳实现**（§5.2），8 条计时器浮窗随计时器删除 |
| 代码量基线 | 前端 163 个 js/vue；Rust 约 640KB 源码；`dist/` 352 文件 29.1MB（qqface 26.8MB AVIF） |

## 3. 总体架构

```
┌────────────────────────── Android APK（单进程） ──────────────────────────┐
│ Kotlin 壳（android/app）                                                   │
│  MainActivity ── WebView(edge-to-edge) ── 加载 http://127.0.0.1:<port>/     │
│       │                        │                                          │
│       │                 /__rpc、/__events(SSE)、静态 dist                  │
│       │                        ▼                                          │
│  NativeBridge(Kotlin/JNI)  ◄──►  libchat7fa4_core.so（Rust cdylib）        │
│   文件/通知/剪贴板/相机/分享/更新   ├─ server.rs：axum 同源服务             │
│   前台服务 SyncService             ├─ rpc.rs：dispatch（与桌面同一张表）     │
│   通知渠道/角标/Insets             ├─ engine/oj/storage/proxy/tools         │
│                                   └─ HostShell（AndroidShell → JNI→Kotlin）│
└───────────────────────────────────────────────────────────────────────────┘
```

关键决定（与桌面同构）：

1. **Android 上 WebView 加载本地 HTTP origin**（不是 `file://`/`assets`），与工具页同源，且能复用 `server.rs` 已写好的 `/__rpc` + SSE + 静态托管。这样：
   - `server.rs` 从「桌面未用」升级为「Android 主通道」，同一份 Rust 代码；
   - 工具 iframe 与工具 HTTP origin 天然可用（工具页本来就要求 HTTP origin）；
   - 桌面继续用 Tauri IPC，行为不变。
2. **shim 增加 HTTP 传输回退**（`src-tauri/shim/api-shim.src.js`）：检测 `window.__TAURI__` 缺失且 `location.protocol === 'http:'` 时，改为 `fetch('__rpc'…)` 与 `EventSource('/__events')`；同一份 shim、同一份 dist，桌面走 IPC、Android 走 HTTP。测试补充：两条传输路径各自 402 断言全过。
3. **原生能力不经过 JS 桥**：JS 调 `window.api.xxx` → `/__rpc` → `rpc::dispatch` → core 调 `HostShell` → AndroidShell 发 JNI 阻塞调用到 Kotlin（UI 线程弹窗/选择器），结果原路返回。这样前端与 shim 零特判，主逻辑单份。
4. **Rust → Kotlin 用 JNI 同步调用 + CountDownLatch**（Kotlin 侧主线程操作，Rust 侧后台线程等待）；Kotlin 完成/取消后回填。JNI 只传 JSON 字符串（`jstring`），不传复杂对象。
5. **进程存活**：`SyncService`（前台服务，`foregroundServiceType="dataSync"`）持有 Rust 引擎线程存活；WebView 可在后台被系统回收而引擎与通知不受影响（正是「主逻辑在 Rust」的收益）。

## 4. 仓库结构改造

```text
crates/
  7fa4-core/                 # 新增：全部平台无关逻辑（无 tauri 依赖）
    Cargo.toml
    src/
      lib.rs
      shell.rs               # HostShell trait + HostError + 数据结构
      engine/  oj/  storage.rs  settings.rs  webstore.rs  port.rs
      proxy.rs  server.rs  rpc.rs  tools.rs  state.rs（去掉 AppHandle）
      native_core.rs          # native.rs 中可平台无关的部分（URL 白名单、通知策略等）
    tests/                    # 集成测试：MockShell 驱动 dispatch 全表
  7fa4-shell-desktop/        # 或在 src-tauri 内保留 shell 实现（见下）
  7fa4-android-jni/          # 新增：cdylib，JNI 导出 + AndroidShell + 启动 axum
src-tauri/                   # 保留为桌面壳 crate（tauri 1.8），依赖 7fa4-core
  src/main.rs                # 装配层不变，改 use 路径
  src/windows.rs  native.rs  updater.rs  state.rs  → 桌面壳实现（TauriShell 的成员）
android/                     # 新增：Gradle 工程（纯 Kotlin，不含 Tauri）
  settings.gradle.kts  build.gradle.kts  gradle.properties
  app/build.gradle.kts  src/main/AndroidManifest.xml
  app/src/main/java/com/forfof/chat7fa4/
    MainActivity.kt  ToolActivity.kt  WebViewHost.kt  NativeBridge.kt
    SyncService.kt  Notifier.kt  FileGateway.kt  ShareGateway.kt
    ClipboardGateway.kt  CameraGateway.kt  InsetsGateway.kt
    UpdateInstaller.kt  SingleInstance.kt
  app/src/test/…           # JVM 单测
  app/src/androidTest/…    # 真机 instrumented 测试
```

- `src-tauri/Cargo.toml` 变 workspace 根：`[workspace] members = ["core", "android-jni"]`，根 package 保持 `chat7fa4-tauri`（tauri 1.8 依赖留在根 crate，不污染 core）。
- core 的 Cargo.toml 依赖：tokio/axum/futures-util/anyhow/serde/serde_json/tracing/rand/hex/url/reqwest(rustls)/cookie_store/md-5/rusqlite(bundled)/aes-gcm/sha2/base64/zip/png（视模块需要）；**不允许 tauri、arboard、notify-rust、winreg、gtk、gdk**。
- 桌面 `TauriShell` 放 `src-tauri/src/shell.rs`（新文件），成员来自现有 `native.rs/windows.rs/updater.rs` 的实现，trait 方法直接转调，保持行为逐字不变。

## 5. 平台契约

### 5.1 `HostShell` trait（`crates/7fa4-core/src/shell.rs`）

```rust
pub trait HostShell: Send + Sync {
    fn pick_files(&self, req: PickRequest) -> Result<Vec<PickedFile>, HostError>;
    fn save_file(&self, req: SaveRequest) -> Result<SaveOutcome, HostError>;
    fn save_image(&self, req: SaveImageRequest) -> Result<SaveOutcome, HostError>;
    fn notify(&self, payload: Value) -> Result<(), HostError>;
    fn clipboard_write_text(&self, text: &str) -> Result<(), HostError>;
    fn clipboard_write_image(&self, png: &[u8]) -> Result<(), HostError>;
    fn open_external(&self, url: &str) -> Result<(), HostError>;
    fn share_image(&self, req: ShareImageRequest) -> Result<ShareOutcome, HostError>;
    // 窗口（桌面多窗；Android 用 Activity/Intent 等价）
    fn window_state(&self) -> Value;
    fn window_minimize(&self) / window_maximize / window_close / window_is_maximized;
    fn open_tool_window(&self, req: ToolWindowRequest) -> Result<Value, HostError>;
    fn close_tool_window(&self, tool_id: &str) -> Result<Value, HostError>;
    fn set_tool_window_title(&self, tool_id: &str, title: &str) -> Result<(), HostError>;
    fn set_tool_window_dirty(&self, tool_id: &str, dirty: bool) -> Result<(), HostError>;
    fn send_tool_image(&self, payload: Value) -> Result<Value, HostError>;
    fn request_tool_users(&self) -> Result<Value, HostError>;
    fn get_tool_window_init(&self, args: Value) -> Result<Value, HostError>;
    // 更新
    fn check_update(&self) -> Result<Value, HostError>;
    fn download_update(&self, url: &str) -> Result<String, HostError>; // 返回本地路径
    fn install_update(&self, path: &str) -> Result<(), HostError>;
    fn update_status(&self) -> Value;
    // 杂项
    fn launch_camera(&self, req: CameraRequest) -> Result<PickedFile, HostError>;
    fn set_badge_count(&self, n: i64) -> Result<(), HostError>;
    fn app_info(&self) -> Value; // version/platform/locale/data_dir 等
}
```

- 事件方向由 core 的 `state.publish(channel,…)` 统一（桌面 `emit_all`、Android SSE），trait 不负责事件。
- 桌面 `TauriShell` 内部持有 `AppHandle`；Android `AndroidShell` 内部持有 `JavaVM + GlobalRef(activity)`。
- `MockShell`（`#[cfg(test)]` 或测试 feature）记录调用并返回固定值，供 core 单测与 dispatch 全表测试。

### 5.2 壳方法对照（必须壳实现的 27 条）

| RPC / API | 桌面（现状） | Android（A1） |
| --- | --- | --- |
| `select-file` `select-image` `import-data` | rfd/tauri dialog | `ACTION_OPEN_DOCUMENT` + 读字节 → base64；import-data 同 |
| `download-file` `download-url` `save-file-to` `export-markdown-png` | 另存对话框/写文件 | MediaStore Downloads（`ACTION_CREATE_DOCUMENT` 或 MediaStore insert）+ 写流；导出 PNG 由 core 生成后同样落盘 |
| `share-image`（ext.chat.shareImage） | 无（桌面无） | `ACTION_SEND` + FileProvider |
| `clipboard-write-text` `clipboard-write-image` | arboard | `ClipboardManager`（文本/图像 URI） |
| `open-external` | open crate/tauri shell | `Intent.ACTION_VIEW`（仅 http/https + 白名单） |
| `notify` `on-notif-click` `tools-progress`（本地通知） | notify-rust | NotificationChannel + `NotificationManagerCompat`，点击→回传 RPC/事件 |
| `window-minimize` `window-maximize` `window-close` `window-is-maximized` `get-window-state` `on-window-state` | Tauri Window API | 等价映射：minimize→`moveTaskToBack`；maximize→无操作/全屏切换；close→`finish()`；state→尺寸+Insets+safe-area |
| `set-badge-count` | Windows 任务栏角标 | 桌面图标角标（ShortcutBadger 兼容层）/通知数量 |
| `check-for-update` `download-update` `install-update` `on-update-status` | 自研 updater（GitHub release） | 同源版本接口；下载 APK（WorkManager/前台服务）→ `FileProvider` + `ACTION_VIEW` 安装 |
| `launch-camera` `cancel-camera` | Windows/Mac 摄像头（native） | `ACTION_IMAGE_CAPTURE` + FileProvider 临时 URI |
| `open-tool-window` `get-tool-window-init` `set-tool-window-*` `confirm-tool-window-close` `tool-send-image` `tool-users-req` | BrowserWindow 工具窗 | `ToolActivity`（单实例 per tool）+ 第二 WebView 加载工具 HTTP origin；窗口动作→Activity/Intent |
| `timer-float-*` (8) | 浮动窗 | **删除**（见 §11），不入 Android |

> 其余 ~62 条（store-*, tools-*, tool-storage-*, `tools-fetch-manifest` 等）全部在 core 内处理，Android 自动获得，不需要 Kotlin 代码。

### 5.3 JNI 契约（`crates/7fa4-android-jni`）

导出函数（Rust，`#[no_mangle]`）：

```
Java_com_forfof_chat7fa4_NativeBridge_nativeStart(env, cls, dataDir: jstring, distDir: jstring) -> jint  // 返回端口
Java_com_forfof_chat7fa4_NativeBridge_nativeRpc(env, cls, method: jstring, argsJson: jstring) -> jstring
Java_com_forfof_chat7fa4_NativeBridge_nativePollEvent(env, cls) -> jstring   // 无 SSE 时备用
Java_com_forfof_chat7fa4_NativeBridge_nativeShutdown(env, cls)
```

- `nativeStart`：初始化 tracing → 建 `AppState`（`data_dir`＝`context.filesDir/7fa4`，`dist_dir`＝assets 解压目录）→ 绑 `127.0.0.1` 随机端口 → 起 axum（`server::serve`，与桌面的 `app_router` 同份）→ 返回端口；同时注册 AndroidShell（`JavaVM` 从 `JNI_OnLoad` 取）。
- `nativeRpc`：供 Kotlin 侧少数场景（如通知点击回传）使用，主通道仍是 HTTP。
- 事件：`/__events` SSE 由 WebView `EventSource` 消费（core 已有实现），不额外走 JNI。
- Rust→Kotlin 调用（AndroidShell 内）：获取 `JavaVM`，`attach_current_thread`，`CallStaticObjectMethod(NativeBridge, methodName, json)`，Kotlin 方法在 UI 线程执行后回填 JSON 字符串；阻塞等待用 `CountDownLatch`。异常/超时（默认 120s 交互、15s 普通）返回 `HostError::Timeout`。
- 线程规则：所有 Kotlin 反射调用必须在 `JavaVM` attach 的线程；UI 回调用 `runOnUiThread`。

## 6. Android 壳要点

- `MainActivity`：edge-to-edge（`WindowCompat.setDecorFitsSystemWindows(false)`）、`WebView` + `WebViewClient`（拦截非 `127.0.0.1` 导航→浏览器；不允许 file://）、`WebChromeClient`（权限请求：通知 13+、相机）、返回键→`webView.evaluateJavascript` 派发 `history.back`/自定义事件、Inserts→通过 shell RPC `get-window-state` 回传、`onTrimMemory`/`onPause` 通知 shell 事件（对应 `lifecycle.suspend`）。
- `SyncService`：启动时 `nativeStart` 后 `startForeground`（低优先级常驻通知「7FA4 Chat 正在同步」）；WebView 进程被回收时服务仍在（Activity 销毁不销毁进程）；通知渠道 `messages`（高）/`sync`（低）。
- 网络：HTTP 只监听回环；WebView 的 `settings.mixedContentMode` 不允许；`usesCleartextTraffic=true` 仅允许 127.0.0.1（manifest `networkSecurityConfig` 白名单）。
- 文件：SAF（`ACTION_OPEN_DOCUMENT`/`ACTION_CREATE_DOCUMENT`），仅读用户选择；不申请 `MANAGE_EXTERNAL_STORAGE`。
- 工具窗：`ToolActivity`（`launchMode=singleTask`，按 toolId 复用），加载 `http://127.0.0.1:<toolPort>/__tools/<id>/<entry>?…`；`onBackPressed` 先问工具 `closeRequest`，再 finish。
- 自更新：版本接口与桌面同源（GitHub release / 站点 API），下载 `.apk` 到 `filesDir/updates`，`FileProvider` + `ACTION_VIEW` 触发系统安装；签名必须与已装版本一致（升级包用同一 keystore）。
- 数据目录：`context.filesDir/7fa4`（对应桌面 `data_dir`），`data.db` 用同一 rusqlite+AES-GCM 格式；卸载即清空（与桌面不同，接受）。

## 7. 启动时序

1. `Application.onCreate` → 初始化崩溃日志（`CrashHandler` 写 `filesDir/logs/crash.log`）。
2. `SyncService.onCreate` → `System.loadLibrary("chat7fa4_core")` → `nativeStart(filesDir/7fa4, distDir)`（解压 assets/dist 到 `filesDir/dist`，首次约 29MB，需要 1–2s）→ 返回端口，`startForeground`。
3. `MainActivity.onCreate` → 等端口（`NativeBridge.awaitPort`）→ `WebView.loadUrl("http://127.0.0.1:$port/")`。
4. 前端 `window.api` 就绪 → 常规登录/同步（与桌面完全同一份代码）。
5. 退出：Activity finish 不杀服务（保持后台同步）；用户「退出」→ `nativeShutdown` + `stopSelf`。

## 8. 构建与工具链

- 需要：JDK 17（Temurin）、Android SDK platform-35/build-tools 35、NDK **27.2.12479018**（r27c）、Gradle 8.10+（或 Gradle wrapper 8.10.2 + AGP 8.7.x）、Rust targets `aarch64-linux-android`、`armv7-linux-androideabi`、`x86_64-linux-android`、`cargo-ndk`。
- Rust 构建：
  ```bash
  cargo ndk -t arm64-v8a -o android/app/src/main/jniLibs build --release -p 7fa4-android-jni
  ```
- Gradle 配置 `ndkVersion = "27.2.12479018"`、`minSdk 24`、`targetSdk 35`、`compileSdk 35`、`abiFilters += ["arm64-v8a"]`（先只发 arm64，模拟器另加 x86_64）。
- 签名：`android/keystore/`（不入库，走 CI secret / 本机 `~/.7fa4-keystore`）；`versionCode` 与 `versionName` 来自仓库根 `package.json`（由构建脚本注入）。
- 构建命令：`npm run android:build`（脚本 `scripts/android/build.mjs`：解压 dist → cargo ndk → gradlew assembleRelease → 产物 `android/app/build/outputs/apk/release/app-release.apk`）。
- 调试：`npm run android:dev`（Gradle debug + `adb install -r` + `adb shell am start`），可复用现有 `adb`（无线调试端口已配对；`adb tcpip` 不需要）。

## 9. 测试策略（对应「完整编写/测试逻辑」）

- Rust（可在 Windows 本机跑，无需 Android 工具链）：
  - `7fa4-core` 单元测试：现有 `rpc.rs`/`storage.rs`/`engine` 测试迁移后全绿；
  - `MockShell` 契约测试：遍历 97 条 RPC，壳方法走 MockShell、core 方法直接执行，断言无 `E_INTERNAL`；
  - 架构测试：`grep tauri:: crates/7fa4-core/src` 必须为 0（测试里断言）；
  - 桌面回归：`cargo test`（现有 222 通过）必须保持。
- shim：`node --test` 覆盖两条传输（IPC mock / fetch+SSE mock），现有 402 断言扩展。
- Kotlin：JVM 单测（通知渠道映射、更新版本比较、Insets 解析、SAF URI 读取）；`androidTest` 真机冒烟（WebView 加载成功、通知发送、文件选择回调）。
- E2E（真机，adb）：安装 debug APK → 冷启动 → logcat 断言 `nativeStart port=` → `uiautomator dump` 断言登录页元素 → 登录测试账号（`for_fo_f`）→ 列表出现会话 → 杀进程重开验证数据持久化 → 前台服务存活检查（`dumpsys activity services`）。
- 验收清单（用户可感知）：登录/会话/发消息/收通知/投票/文件上传下载/工具打开/平板横屏/深色主题/离线缓存/后台同步。

## 10. 实施顺序与依赖（不给时间表）

1. **core 拆分**（前置）：workspace + `7fa4-core` + `HostShell` + `MockShell`；桌面 crate 改依赖 core，`TauriShell` 承接原实现；保证 `cargo test` 全绿、桌面功能不变。
2. **shim 双传输**：HTTP 回退 + SSE 事件；桌面 IPC 路径回归。
3. **Android JNI 最小可用**：`nativeStart`/`nativeRpc`/`nativeShutdown` + `AndroidShell` 桩（先只实现 notify/pick/save/clipboard/open_external）；Gradle 工程 + MainActivity/WebView + SyncService；真机跑通「加载→登录→聊天」。
4. **壳方法 27 条补齐**：文件/相机/分享/更新/工具窗/Insets/角标。
5. **测试与打包**：JVM/真机/E2E + 签名 + `npm run android:build`。
6. **CI/发布**：GitHub Actions 构建 APK（可选后续）。

## 11. 计时器删除（与本设计并行）

- 计时器全平台下线的删除面：`src-tauri/src/windows.rs`（timer_float_*，约 70 处）、`rpc.rs`（17）、`native.rs`（16）、`src-tauri/shim/{timer-float-compat.js}`、前端 `src/**`（tool-bridge-host 21、bridge-client 29、tauri-api-methods 26、浮窗页面/入口）、`tools/timer/`、`site/` 商店条目、文档。计时器不进入 Android。

## 12. 风险与对策

| 风险 | 对策 |
| --- | --- |
| WebView 后台被系统回收导致 JS 停摆 | 主逻辑在 Rust + 前台服务；通知由 Rust 发起（不依赖 JS） |
| 首次解压 29MB dist 到 filesDir 慢/占空间 | 用 assets 压缩包一次性解压 + 版本标记；升级覆盖；可考虑 APK 内 `assets/dist` 直接经 HTTP 暴露（后续优化） |
| 国产 ROM 后台限制（MIUI 等） | 引导用户加白名单（`onboarding` 提示）；前台服务 + `WAKE_LOCK` 最小化；真机（Mi9 Pro）实测 |
| Rust 交叉编译体积/ABI | 只发 arm64-v8a；`opt-level="s"` + LTO + strip（沿用桌面 profile） |
| JNI 阻塞调用导致 ANR | 所有交互调用在后台线程（Rust 线程 attach），Kotlin 侧 UI 线程只弹窗；超时/取消语义与桌面一致 |
| 桌面 core 拆分破坏 NOILinux | 桌面 crate 行为逐字保持；`cargo test` + `npm run build` + NOILinux 冒烟作为门禁 |
Open objectives: 按本设计实施 A1（core 拆分→shim 双传输→JNI 最小可用→27 壳方法→测试打包）（m03928）；计时器全平台删除（m03928）；网页版设计讨论（m03928）。
