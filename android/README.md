# 7FA4 Chat · Android 壳（A1 方案实现）

纯 Kotlin/WebView 外壳 + 复用 Rust 主逻辑（`crates/7fa4-core`），不依赖 Tauri。
架构与契约细节见 [`../docs/android-design.md`](../docs/android-design.md)（§5 JNI / §5.1 HostShell / §5.2 壳方法 / §7 启动时序）。

```
MainActivity ── WebView ──► http://127.0.0.1:<appPort>/   （core axum：/__rpc、/__events SSE、dist 静态）
     │
SyncService ── nativeStart(dataDir, distDir) ──► libchat7fa4_core.so（crates/7fa4-android-jni，cdylib）
                                     │ JNI 反向调用（阻塞、JSON 进出）
                                     ▼
                 NativeBridge.shellCall(name, payloadJson)  ──► SAF/相机/剪贴板/通知/工具窗/更新…
```

- **前端 ↔ 内核**：只走本地 HTTP（RPC + SSE），不注入 JS bridge；WebView 加载
  `http://127.0.0.1:<port>/`，origin 白名单只放行回环地址（`network_security_config.xml`）。
- **内核 ↔ 系统 UI**：Rust `AndroidShell` 经 `NativeBridge.shellCall` 同步调 Kotlin，
  Kotlin 侧回到主线程弹 SAF / 相机，再用 CountDownLatch 把 JSON 回填给 JNI 线程。
- **工具页**：`ToolActivity` 每工具一个任务栈槽位（`taskAffinity=""` + `singleInstance` 场景由
  `ToolWindowManager` 按 toolId 复用），加载 `http://127.0.0.1:<toolPort>/__tools/<id>/<entry>`。

## 目录结构

```
android/
├── app/
│   ├── build.gradle.kts          # compileSdk 35 / minSdk 24 / targetSdk 35 / ndk 27.2.12479018 / 仅 arm64-v8a
│   └── src/main/
│       ├── AndroidManifest.xml
│       ├── assets/dist/          # **web 构建**产物（vite.web.config，构建脚本生成，不入库）
│       ├── jniLibs/arm64-v8a/libchat7fa4_core.so   # Rust cdylib（构建脚本产物，不入库）
│       ├── java/com/forfof/chat7fa4/
│       │   ├── App.kt / MainActivity.kt / ToolActivity.kt
│       │   ├── NativeBridge.kt（JNI 声明）/ NativeEngine.kt（loadLibrary+启动）
│       │   ├── Bridge.kt（method 表 & envelope）/ ToolWindowManager.kt / JsEvents（工具事件）
│       │   ├── SyncService.kt / Notifier.kt / NotificationActionReceiver.kt
│       │   ├── FileGateway.kt / ShareGateway.kt / ClipboardGateway.kt / CameraGateway.kt
│       │   ├── InsetsGateway.kt / BadgeGateway.kt / UpdateInstaller.kt / WebViewHost.kt
│       │   └── logic/（纯 JVM：Version、NotifyPolicy、InsetsMath、BridgeArgs）
│       └── res/xml/network_security_config.xml、file_paths.xml
├── scripts/build.mjs             # 一键：web 前端 → .so（cargo/NDK clang）→ gradlew assembleDebug [→ adb install]
├── gradlew、gradlew.bat、gradle/wrapper/（jar + gradle-8.11.1-bin/all 配置）
└── README.md
```

Rust 侧：`crates/7fa4-android-jni/`（独立 package，不修改 `src-tauri/Cargo.toml`）

```
crates/7fa4-android-jni/
├── Cargo.toml            # [lib] name="chat7fa4_core" crate-type=["cdylib"]
└── src/
    ├── lib.rs            # JNI_OnLoad / nativeStart / nativeRpc / nativeShutdown / nativePollEvent
    └── shell.rs          # AndroidShell: impl 7fa4_core::shell::HostShell
```

## 工具链

| 组件 | 版本 / 路径 |
| --- | --- |
| JDK | 17（`D:\tools\jdk-17`，`gradle.properties` 已写 `org.gradle.java.home`） |
| Android SDK | platform 35、build-tools 35（`local.properties`: `sdk.dir=D:\tools\android-sdk`） |
| NDK | 27.2.12479018（r27c，`D:\tools\android-sdk\ndk\27.2.12479018`） |
| Gradle | **8.11.1**（`android/gradlew` 自带 wrapper jar；AGP 8.7.3 / Kotlin 2.0.21） |
| Rust | 1.100.1 + `rustup target add aarch64-linux-android`（本机 CARGO_HOME=`D:\tools\rust\cargo`） |
| cargo-ndk | **4.1.2**（`D:\tools\rust\cargo\bin\cargo-ndk.exe`；`build.mjs` 优先用它，缺省回退 NDK clang 直接交叉编译） |

一次性准备（本机已全部完成，记录备查）：

```powershell
# 国内网络建议镜像（直连 static.rust-lang.org 会卡死）
$env:RUSTUP_DIST_SERVER="https://rsproxy.cn"; $env:RUSTUP_UPDATE_ROOT="https://rsproxy.cn/rustup"
rustup target add aarch64-linux-android
# Gradle wrapper 已随仓库带好（8.11.1）；如缺失可用已缓存的发行版重建：
# D:\tools\gradle-8.11.1\bin\gradle.bat -p android wrapper --gradle-version 8.11.1
```

## 构建

```powershell
# 全流程：web 前端 + .so + assembleDebug（不装）
node android/scripts/build.mjs
# 构建并 adb install -r + 启动（无线设备先 --connect=<ip:port>）
node android/scripts/build.mjs --connect=192.168.3.37:42171 --install
# 只跑 Gradle（assets/dist 与 .so 都已就位）
node android/scripts/build.mjs --apk-only
# Release（需签名）
node android/scripts/build.mjs --release
```

> ⚠️ **前端必须用 web 构建**：桌面 `dist/` 是 Tauri 产物，没有 `window.api`，直接塞进 APK 会白屏并报
> `Cannot read properties of undefined (reading 'windowIsMaximized')`。web 构建的 `__7FA4_WEB_BUILD__=true`，
> `src/main.js` 才会动态装载 web-bootstrap 的 `window.api`。另外 `base` 必须是 `/`（默认子路径
> `/7fa4-chat/web/` 会让 WebView 里资源 404）。

根 `package.json` 建议条目（**本仓库约束不允许改 package.json，故只在此给出**）：

```json
"scripts": {
  "android:build": "node android/scripts/build.mjs",
  "android:install": "node android/scripts/build.mjs --install",
  "android:release": "node android/scripts/build.mjs --release"
}
```

手工等价命令（**已在本机真机验证**）：

```powershell
$Repo = "D:\projects\7fa4-chat-tauri"
# 1. web 前端 → assets/dist（base=/ 是关键）
Set-Location $Repo
node node_modules\vite\bin\vite.js build --config config\vite.web.config.mjs --base=/ `
  --outDir $Repo\android\app\src\main\assets\dist

# 2. Rust cdylib（推荐 cargo-ndk；注意它是 cargo 子命令，不能直接执行 cargo-ndk.exe，
#    且必须在 crate 目录下执行，否则读不到 Cargo.toml）
$env:CARGO_HOME = "D:\tools\rust\cargo"; $env:RUSTUP_HOME = "D:\tools\rust\rustup"
$env:PATH = "D:\tools\rust\cargo\bin;$env:PATH"
$env:ANDROID_NDK_HOME = "D:\tools\android-sdk\ndk\27.2.12479018"
Set-Location "$Repo\crates\7fa4-android-jni"
cargo ndk -t arm64-v8a -o ..\..\android\app\src\main\jniLibs build --release

# 2b. 回退方案：无 cargo-ndk 时用 NDK clang 直接交叉编译
$ndk = "D:\tools\android-sdk\ndk\27.2.12479018"
$bin = "$ndk\toolchains\llvm\prebuilt\windows-x86_64\bin"
$env:ANDROID_NDK_HOME = $ndk; $env:ANDROID_NDK_ROOT = $ndk
$env:CC_aarch64_linux_android  = "$bin\aarch64-linux-android24-clang.cmd"
$env:AR_aarch64_linux_android  = "$bin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $env:CC_aarch64_linux_android
cargo build --release --target aarch64-linux-android
Copy-Item "$Repo\crates\7fa4-android-jni\target\aarch64-linux-android\release\libchat7fa4_core.so" `
  "$Repo\android\app\src\main\jniLibs\arm64-v8a\" -Force

# 3. APK
$env:JAVA_HOME="D:\tools\jdk-17"; $env:ANDROID_HOME="D:\tools\android-sdk"
Set-Location "$Repo\android"
.\gradlew.bat :app:assembleDebug -PversionName=4.0.3 -PversionCode=40003 --console=plain
```

产物：`android/app/build/outputs/apk/debug/app-debug.apk`（约 45 MB，含 10 MB .so）。

## 签名（Release）

1. 生成 keystore（勿入库）：

```powershell
& "D:\tools\jdk-17\bin\keytool.exe" -genkeypair -v -keystore android\keystore\release.jks -alias chat7fa4 ^
  -keyalg RSA -keysize 4096 -validity 10000
```

2. 在 `android/keystore.properties`（已 gitignore）写：

```properties
storeFile=keystore/release.jks
storePassword=***
keyAlias=chat7fa4
keyPassword=***
```

3. `app/build.gradle.kts` 的 `signingConfigs.release` 读取该文件；`assembleRelease` 产出签名 APK。
   **自更新要求 APK 签名与已安装版本一致**（同 keystore），否则 `ACTION_VIEW` 安装会被系统拒绝。

## 真机调试

```powershell
$adb = "D:\tools\android-sdk\platform-tools\adb.exe"
& $adb connect 192.168.3.37:42171                   # 本机无线调试设备（mDNS 名 adb-c4b988d9-...）
& $adb devices                                      # 应为 device 状态
& $adb install -r -t android\app\build\outputs\apk\debug\app-debug.apk
# ⚠️ debug 变体带 applicationIdSuffix=".debug"：
& $adb shell am start -n com.forfof.chat7fa4.debug/com.forfof.chat7fa4.MainActivity
& $adb logcat -s 7FA4:I AndroidRuntime:E chromium:E  # 壳日志用 Kotlin Log.i("7FA4", ...)
```

- **HTTP 冒烟**（端口转发后 curl 本机回环；Host/Origin/Token 必须匹配）：
  ```powershell
  & $adb forward tcp:20000 tcp:20000      # 端口必须等于 App 的 appPort（日志/`files/7fa4/local-port`）
  $html = (Invoke-WebRequest http://127.0.0.1:20000/).Content
  $token = [regex]::Match($html, '"token":"([0-9a-f]+)"').Groups[1].Value
  Invoke-WebRequest http://127.0.0.1:20000/__rpc -Method Post `
    -Headers @{ "X-7FA4-Token"=$token; Origin="http://127.0.0.1:20000"; "Content-Type"="application/json" } `
    -Body '{"method":"get-window-state","args":{}}'    # → {"ok":true,"data":{...}}
  ```
- 应用只有一个前台服务（`SyncService`，dataSync）+ 主 WebView；退出时 `nativeShutdown` 释放端口与线程。
- Rust 侧 `tracing` 日志目前**不会**进 logcat（未接 android_logger），JNI 结果由 Kotlin 侧
  `Log.i("7FA4", ...)` 打（`nativeStart port=… toolPort=…`、`assets/dist extracted -> …`、`WebView load/finished`）。
- 内部数据：`/data/data/com.forfof.chat7fa4.debug/files/7fa4/`（data.db、local-port、local-port-tools），
  dist 在 `files/dist`。
- 崩溃日志：`files/logs/crash.log`（`App.CrashHandler`）。
- 首次启动会把 `assets/dist` 解压到 `files/dist`（约 30 MB，`versionName:versionCode` 变更时重解压）。

## 测试

```powershell
$env:JAVA_HOME="D:\tools\jdk-17"; $env:ANDROID_HOME="D:\tools\android-sdk"
Set-Location D:\projects\7fa4-chat-tauri\android

# 纯 JVM 单测（版本比较 / 通知渠道 / Insets / JSON 参数 / 更新清单）——25 个，全部通过
.\gradlew.bat :app:testDebugUnitTest --console=plain

# 真机冒烟（nativeStart 端口>0 + WebView 加载本地 origin）
.\gradlew.bat :app:connectedDebugAndroidTest --console=plain
# 注意：AGP 在 connectedDebugAndroidTest 结束后会卸载 App，需重新 install
```

JVM 单测只覆盖 `logic/` 纯函数，不触碰 `android.*`（`unitTests.isReturnDefaultValues = true` 兜底）；
Android 相关逻辑通过 `ShellHost`/gateway 接口隔离，真机行为由 `androidTest` 冒烟覆盖。

Rust JNI crate 单测（envelope 解析 / alias 映射 / 无引擎时的错误语义）：

```powershell
cargo test --manifest-path crates\7fa4-android-jni\Cargo.toml   # 8 passed
```

## 壳方法对照（Rust `AndroidShell` → Kotlin `Bridge`）

| 类别 | 方法名（同 core RPC） |
| --- | --- |
| 文件 | `select-file` `select-image` `save-file-to` `save-image` `download-url` |
| 分享/剪贴板 | `share-image` `clipboard-write-text` `clipboard-write-image` `open-external` |
| 通知/角标 | `notify`（点击回传 `__notif-click`）`set-badge-count` |
| 窗口 | `get-window-state` `window-minimize` `window-maximize` `window-close` |
| 工具窗 | `open-tool-window` `close-tool-window` `get-tool-window-init` `set-tool-window-title` `set-tool-window-dirty` `confirm-tool-window-close` `send-tool-image` `request-tool-users` `resolve-tool-users` |
| 相机 | `launch-camera` `cancel-camera` |
| 更新 | `check-update` `download-update` `install-update` `update-status` |
| 信息 | `app-info` |

桌面独有的 `timer-float-*`（8 条浮动计时器）按设计 §5.2 不在 Android 实现。

## 验证记录（2026-12-06，真机 Mi9 Pro 5G / Android 11）

| 项 | 结果 |
| --- | --- |
| Gradle `:app:assembleDebug` | ✅ BUILD SUCCESSFUL，APK 45.0 MB |
| `node android/scripts/build.mjs` | ✅ 全流程（web→cargo ndk→gradle→`--install`/`--connect`）实测通过 |
| `:app:connectedDebugAndroidTest` | ✅ BUILD SUCCESSFUL，2/2（见下两行） |
| JVM 单测 `:app:testDebugUnitTest` | ✅ 25 tests / 0 failed（BridgeArgs 6、InsetsMath 5、NotifyPolicy 6、Version 8） |
| Rust JNI crate `cargo test` | ✅ 8 passed |
| 真机启动 | ✅ `nativeStart port=20000 toolPort=20020 (666ms)`，`WebView finished: http://127.0.0.1:20000/` |
| WebView UI | ✅ 完整渲染（截图 `tmp/android-launch-fixed.png`），无 JS console error |
| `/__health` + 注入 | ✅ 200；`__7FA4_RPC__.platform="android"`、version 4.0.3 |
| JNI 壳方法冒烟（经 RPC） | ✅ `get-window-state` `{"visible":true,...}`、`notify` `{success:true}`、`set-badge-count` `true`、`clipboard-write-text` `success`、`window-is-maximized` `false` |
| 通知 | ✅ `pkg=com.forfof.chat7fa4.debug channel=messages`（消息）+ `channel=sync`「7FA4 Chat 正在同步」（前台服务） |
| 数据目录 | ✅ `files/7fa4/{data.db,local-port,local-port-tools}`、`files/dist`（首次解压 30 MB） |
| androidTest 冒烟 | ✅ 2/2：`NativeStartSmokeTest`（nativeStart 端口>0 + `/__health` 200）、`WebViewLoadSmokeTest`（窗口显示 + nativeStart/WebView 日志） |

期间修复的关键 bug：Rust 自建线程经 JNI 调 Kotlin 时 `FindClass` 走 bootstrap classloader →
`ClassNotFoundException` 导致进程崩溃。修法：`JNI_OnLoad` 里 `find_class` + `new_global_ref`
缓存 `NativeBridge` 的 `GlobalRef`，`shell.rs` 改用它调 `call_static_method`，并在错误分支
`exception_clear()`。

## 已知限制 / 待联调

1. **`.so` 名称**：JNI crate `[lib].name = "chat7fa4_core"` 与 core rlib 同名不同 `crate-type`
   （本机交叉编译与加载已实测正常，无需改）。
2. **Rust 日志**：`tracing` 输出未接 `android_logger`，logcat 里看不到内核日志；排障依赖
   Kotlin 侧日志与 `tmp/` 下抓包。后续可在 `init_tracing` 里加 `tracing_android`。
3. **更新清单**：默认 GitHub Releases API（本机网络访问 GitHub 返回 404，`check-for-update`
   得到 `{status:"error",error:"HTTP 404"}`，属预期降级）；自托管 GitLab 886 的 `latest.json`
   （`{version,url,notesUrl}`）也已兼容解析，地址可通过 Gradle `-PupdateManifestUrl=` 覆盖，
   最终应改由 core settings 提供（避免双份配置）。
4. **相机**：`ACTION_IMAGE_CAPTURE` 委托系统相机，未申请 `CAMERA` 权限（声明权限反而可能因第三方相机
   无权限而失败）；如需 App 内预览/连拍再补权限与 CameraX。
5. **多选文件**：SAF 一次多选后按个 JSON 返回；`ExportMarkdownPng` 在 Android 端若前端只给 HTML，
   `save_image` 需 base64 PNG（前端应先用 `canvas`/`__shim/export-png.js` 转码）。
6. **窗口最大化**：手机无最大化语义，`window-maximize` 返回 `{maximized:false}`。
7. **`nativePollEvent`** 仅为 JNI 契约占位（事件统一走 SSE），返回 `"null"`。
8. **安全**：`usesCleartextTraffic=true` 仅因回环明文；`network_security_config` 只放行
   `127.0.0.1`/`localhost`，不要扩展域名。
9. **MIUI 下的 instrumentation**：MIUI 会拦截 instrumentation 从后台拉起 Activity，
   `ActivityScenario.launch` 会一直等到超时（logcat 里 `ActivityScenario: ... intent does not match`
   且没有 ActivityRecord）。`WebViewLoadSmokeTest` 因此改为 `UiAutomation.executeShellCommand("am start ...")`
   + 轮询 `rootInActiveWindow` + logcat 断言；换非 MIUI 设备时可改回 `ActivityScenario`。
10. **前端按桌面渲染**：关于页 platform 标签仍显示「桌面端」、标题栏保留最小化/最大化/关闭按钮；
   壳已注入 `window.__7FA4_RPC__.platform="android"`，需要前端按该字段适配（不在本任务范围）。
11. **构建产物目录**：`android/app/build/`、`android/app/.gradle/` 均为本地产物（已 .gitignore）；
   若仓库根跑着 vite dev，建议在 `server.watch.ignored` 里排除 `android/**`，否则 Test 报告写入
   会触发页面热更新噪音。
