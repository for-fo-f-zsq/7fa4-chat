#!/usr/bin/env node
// Android 构建脚本（零依赖，Node >= 18）。
//
// 用法：
//   node android/scripts/build.mjs                 # web 前端 + .so + assembleDebug
//   node android/scripts/build.mjs --release       # assembleRelease（需签名配置）
//   node android/scripts/build.mjs --skip-web      # 跳过前端构建（复用 assets/dist）
//   node android/scripts/build.mjs --skip-natives  # 跳过 .so（复用 jniLibs 里已有的）
//   node android/scripts/build.mjs --install       # 构建后 adb install -r 并启动
//   node android/scripts/build.mjs --connect=192.168.3.37:42171   # 先 adb connect 无线设备
//   node android/scripts/build.mjs --apk-only      # 只跑 Gradle（前端与 .so 都不动）
//
// 建议的根 package.json 条目（本任务硬约束不允许改 package.json，仅列在这里）：
//   "android:build":   "node android/scripts/build.mjs",
//   "android:install": "node android/scripts/build.mjs --install",
//   "android:release": "node android/scripts/build.mjs --release"
//
// 说明：
// - 前端用桌面（默认）构建：`vite.config.mjs`。安卓壳没有 Tauri IPC，由 core 在
//   index.html 里注入 `__7FA4_RPC__` + `/__shim/api-shim.js`（HTTP 传输版 window.api）。
//   `--base=/` 直接输出到 app/src/main/assets/dist（避免子路径 base 导致资源 404）。
// - 构建前先跑 `scripts/tauri-shim/build-shim.mjs`：core 在编译期把 api-shim.js 内嵌进去，
//   顺序反了会嵌到旧 shim。
// - .so 优先用 cargo-ndk（4.1.2+，PATH 需含 D:\tools\rust\cargo\bin）；未安装时回退到
//   NDK clang 直接交叉编译。注意 cargo-ndk 需要以 crate 目录为工作目录（否则读不到 Cargo.toml），
//   产物落在 crates/7fa4-android-jni/target/（standalone package，不在仓库根 workspace）。

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, cpSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // android/scripts
const repoRoot = resolve(here, "..", ".."); // 仓库根
const androidDir = resolve(here, "..");
const appDir = join(androidDir, "app");

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};

const DEFAULTS = {
  jdkHome: process.env.JAVA_HOME || "D:\\tools\\jdk-17",
  sdkDir: process.env.ANDROID_HOME || "D:\\tools\\android-sdk",
  cargo: process.env.CARGO || "D:\\tools\\rust\\cargo\\bin\\cargo.exe",
  cargoHome: process.env.CARGO_HOME || "D:\\tools\\rust\\cargo",
  rustupHome: process.env.RUSTUP_HOME || "D:\\tools\\rust\\rustup",
  ndkVersion: "27.2.12479018",
  abi: "arm64-v8a",
  target: "aarch64-linux-android",
  apiLevel: "24",
};

function log(msg) {
  process.stdout.write(`[android:build] ${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`[android:build] 错误: ${msg}\n`);
  process.exit(1);
}
function run(cmd, args, opts = {}) {
  log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || repoRoot,
    env: { ...process.env, ...(opts.env || {}) },
    stdio: "inherit",
    shell: opts.shell ?? false,
  });
  if (r.error) fail(`无法启动 ${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} 退出码 ${r.status}${opts.hint ? " — " + opts.hint : ""}`);
}
function requireFile(path, what) {
  if (!existsSync(path)) fail(`缺少${what}: ${path}`);
}

// ---------- 0. 版本号（与桌面同源） ----------
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const versionName = pkg.version || "5.0.0";
const versionCode = versionName.split(".").reduce((acc, seg) => acc * 100 + (parseInt(seg, 10) || 0), 0) || 50000;
log(`版本 ${versionName} (versionCode=${versionCode})`);

// ---------- 1. 校验工具链 ----------
requireFile(join(DEFAULTS.jdkHome, "bin", process.platform === "win32" ? "java.exe" : "java"), "JDK17");
requireFile(join(DEFAULTS.sdkDir, "platforms", "android-35", "android.jar"), "Android SDK platform 35");
const ndkDir = join(DEFAULTS.sdkDir, "ndk", DEFAULTS.ndkVersion);
const wantNatives = !flag("skip-natives");
const wantWeb = !flag("skip-web") && !flag("apk-only");
if (wantNatives) requireFile(join(ndkDir, "toolchains", "llvm", "prebuilt"), "NDK " + DEFAULTS.ndkVersion);

// ---------- 2. 前端 → app/src/main/assets/dist ----------
const assetsDist = join(appDir, "src", "main", "assets", "dist");
if (wantWeb) {
  // 2.1 shim 先行：core 编译期会 include_str! 这里的 api-shim.js
  run(process.execPath, [join(repoRoot, "scripts", "tauri-shim", "build-shim.mjs")], {
    hint: "shim 构建失败；确认 scripts/tauri-shim/build-shim.mjs 可用",
  });
  requireFile(join(repoRoot, "src-tauri", "shim", "api-shim.js"), "shim 产物 src-tauri/shim/api-shim.js");
  // 2.2 前端：桌面构建（含 window.api 契约，运行时由 core 注入）
  const vite = join(repoRoot, "node_modules", "vite", "bin", "vite.js");
  requireFile(vite, "vite（先 npm install）");
  rmSync(assetsDist, { recursive: true, force: true });
  mkdirSync(assetsDist, { recursive: true });
  run(
    process.execPath,
    [vite, "build", "--base=/", "--outDir", assetsDist],
    { hint: "前端构建失败；确认 node_modules 存在且 vite.config.mjs 未改" },
  );
  requireFile(join(assetsDist, "index.html"), "前端产物 index.html");
} else {
  requireFile(join(assetsDist, "index.html"), "assets/dist/index.html（加 --skip-web 时需已存在）");
  log("跳过 web 前端构建");
}

// ---------- 3. Rust cdylib（libchat7fa4_core.so） ----------
const jniCrate = join(repoRoot, "crates", "7fa4-android-jni");
const soName = "libchat7fa4_core.so";
const jniLibDir = join(appDir, "src", "main", "jniLibs", DEFAULTS.abi);
if (wantNatives) {
  requireFile(join(jniCrate, "Cargo.toml"), "JNI crate（crates/7fa4-android-jni）");
  const cargoNdk = join(dirname(DEFAULTS.cargo), process.platform === "win32" ? "cargo-ndk.exe" : "cargo-ndk");
  const baseEnv = { CARGO_HOME: DEFAULTS.cargoHome, RUSTUP_HOME: DEFAULTS.rustupHome };
  if (existsSync(cargoNdk)) {
    // cargo-ndk 是 cargo 子命令（不能直接执行 cargo-ndk.exe，会提示
    // "This binary may only be called via `cargo ndk`"）。
    // ⚠️ `-o` 必须给 `jniLibs` 根目录（cargo-ndk 自己追加 ABI 子目录）。
    // 早前传的是 `jniLibs/arm64-v8a`，产物落到 `jniLibs/arm64-v8a/arm64-v8a/`，
    // Gradle 打包的却是 jniLibs 根下那份旧 .so（新 core 从未进包）。
    const jniLibsRoot = join(appDir, "src", "main", "jniLibs");
    run(DEFAULTS.cargo, ["ndk", "-t", DEFAULTS.abi, "-o", jniLibsRoot, "build", "--release"], {
      cwd: jniCrate,
      env: {
        ...baseEnv,
        ANDROID_HOME: DEFAULTS.sdkDir,
        ANDROID_NDK_HOME: ndkDir,
        ANDROID_NDK_ROOT: ndkDir,
        PATH: `${dirname(cargoNdk)};${process.env.PATH ?? ""}`,
      },
      hint: "cargo ndk 失败时检查 NDK 版本与 rustup target",
    });
  } else {
    log("cargo-ndk 未安装，使用 NDK clang 直接交叉编译（等价 cargo ndk）");
    const hostDir = process.platform === "win32" ? "windows-x86_64" : "linux-x86_64";
    const bin = join(ndkDir, "toolchains", "llvm", "prebuilt", hostDir, "bin");
    const clang = join(bin, `aarch64-linux-android${DEFAULTS.apiLevel}-clang${process.platform === "win32" ? ".cmd" : ""}`);
    const ar = join(bin, process.platform === "win32" ? "llvm-ar.exe" : "llvm-ar");
    run(DEFAULTS.cargo, ["build", "--release", "--target", DEFAULTS.target], {
      cwd: jniCrate,
      env: {
        ...baseEnv,
        ANDROID_NDK_HOME: ndkDir,
        ANDROID_NDK_ROOT: ndkDir,
        [`CC_${DEFAULTS.target.replace(/-/g, "_")}`]: clang,
        [`AR_${DEFAULTS.target.replace(/-/g, "_")}`]: ar,
        [`CARGO_TARGET_${DEFAULTS.target.toUpperCase().replace(/-/g, "_")}_LINKER`]: clang,
      },
      hint: "检查 rustup target add aarch64-linux-android 与 NDK clang 路径",
    });
    const built = join(jniCrate, "target", DEFAULTS.target, "release", soName);
    requireFile(built, "Rust cdylib 产物 " + soName);
    mkdirSync(jniLibDir, { recursive: true });
    cpSync(built, join(jniLibDir, soName));
  }
  // 双保险：cargo-ndk 的输出位置曾踩坑，这里从 target 目录显式覆盖到 Gradle 读取的位置，
  // 保证打进 APK 的 .so 一定是本次编译产物。
  const builtSo = join(jniCrate, "target", DEFAULTS.target, "release", soName);
  requireFile(builtSo, "Rust cdylib 产物 " + soName);
  mkdirSync(jniLibDir, { recursive: true });
  cpSync(builtSo, join(jniLibDir, soName));
  // 清掉旧版 cargo-ndk 留下的嵌套目录，避免下次再混淆。
  rmSync(join(jniLibDir, DEFAULTS.abi), { recursive: true, force: true });
  requireFile(join(jniLibDir, soName), "jniLibs/" + soName);
  log(`.so 就绪: ${join(jniLibDir, soName)} (${(statSync(join(jniLibDir, soName)).size / 1024 / 1024).toFixed(1)} MB)`);
} else {
  log("跳过 .so 构建");
}

// ---------- 4. Gradle ----------
const gradleCmd = process.platform === "win32" ? join(androidDir, "gradlew.bat") : join(androidDir, "gradlew");
requireFile(gradleCmd, "Gradle wrapper（android/gradlew[.bat]，版本 8.11.1）");
// git 里 gradlew 的 mode 是 100644；Linux/CI 上直接 exec 会 EACCES，这里补可执行位。
if (process.platform !== "win32") chmodSync(gradleCmd, 0o755);
const task = flag("release") ? "assembleRelease" : "assembleDebug";
const gargs = [task, "-PversionName=" + versionName, "-PversionCode=" + String(versionCode), "--console=plain"];
const manifestUrl = opt("manifest") || process.env.UPDATE_MANIFEST_URL;
if (manifestUrl) gargs.push("-PupdateManifestUrl=" + manifestUrl);
if (flag("clean")) gargs.unshift("clean");
const gradleEnv = { JAVA_HOME: DEFAULTS.jdkHome, ANDROID_HOME: DEFAULTS.sdkDir };
run(gradleCmd, gargs, { cwd: androidDir, env: gradleEnv, shell: process.platform === "win32" });

// ---------- 5. 产物 & 安装 ----------
const variant = flag("release") ? "release" : "debug";
const apk = join(appDir, "build", "outputs", "apk", variant, `app-${variant}.apk`);
requireFile(apk, "APK");
log(`APK: ${apk} (${(statSync(apk).size / 1024 / 1024).toFixed(1)} MB)`);

if (flag("install")) {
  const adb = process.platform === "win32" ? join(DEFAULTS.sdkDir, "platform-tools", "adb.exe") : "adb";
  const connect = opt("connect");
  if (connect) {
    run(adb, ["connect", connect], { hint: "无线调试需已配对（adb pair）" });
  }
  const serial = process.env.ANDROID_SERIAL;
  const adbArgs = serial ? ["-s", serial] : [];
  run(adb, [...adbArgs, "install", "-r", "-t", apk], { hint: "检查 adb devices 与无线调试" });
  // debug 变体带 applicationIdSuffix=".debug"
  const pkgName = flag("release") ? "com.forfof.chat7fa4" : "com.forfof.chat7fa4.debug";
  run(adb, [...adbArgs, "shell", "am", "start", "-n", `${pkgName}/com.forfof.chat7fa4.MainActivity`], {
    hint: "启动失败时看 adb logcat -s 7FA4:I AndroidRuntime:E",
  });
  log("提示：实时日志  adb logcat -s 7FA4:I AndroidRuntime:E chromium:E");
}
log("完成");
