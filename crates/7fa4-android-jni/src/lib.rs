//! Android JNI 壳（`libchat7fa4_core.so`）。
//!
//! 设计依据：`docs/android-design.md` §5/§7。职责只有三件：
//! 1. 启动 core：构建 `AppState`（数据目录/默认 dist）、绑 127.0.0.1 随机端口、起 axum HTTP/SSE；
//! 2. 实现 `HostShell`（[`shell::AndroidShell`]）：经 JNI 同步调用 Kotlin
//!    `com.forfof.chat7fa4.NativeBridge.shellCall(name, payloadJson)`，JSON 字符串进出；
//! 3. 导出 JNI 入口：`nativeStart` / `nativeRpc` / `nativeShutdown` / `nativePollEvent`。
//!
//! WebView 侧不走 JS bridge：页面直接访问 core 的 `http://127.0.0.1:<port>/`（RPC + SSE）。

mod shell;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use chat7fa4_core::port;
use chat7fa4_core::rpc::{self, RpcResult};
use chat7fa4_core::server;
use chat7fa4_core::state::AppState;
use jni::objects::{GlobalRef, JClass, JString};
use jni::sys::{jint, jstring, JNI_VERSION_1_6};
use jni::JavaVM;
use serde_json::{json, Value};

use crate::shell::AndroidShell;

/// JVM 句柄：`JNI_OnLoad` 保存，`AndroidShell` 每次调用 `attach_current_thread`。
static JVM: OnceLock<Arc<JavaVM>> = OnceLock::new();

/// 已启动的引擎上下文（进程级单例；`nativeStart` 幂等）。
static ENGINE: Mutex<Option<EngineCtx>> = Mutex::new(None);

/// `com.forfof.chat7fa4.NativeBridge` 的全局引用。
///
/// **必须**在 `JNI_OnLoad` 里缓存：Rust 自己 spawn 的线程 attach 上来后没有 Java 栈帧，
/// `FindClass` 会走 bootstrap classloader，找不到 App 的类（实测会抛
/// `ClassNotFoundException` 并被 JVM 当成线程未捕获异常，直接杀进程）。
static BRIDGE_CLASS: OnceLock<GlobalRef> = OnceLock::new();

/// 供 `shell.rs` 调用 Kotlin 壳用（JNI_OnLoad 中缓存）。
pub(crate) fn bridge_class() -> Option<&'static GlobalRef> {
    BRIDGE_CLASS.get()
}

struct EngineCtx {
    state: Arc<AppState>,
    runtime: Option<tokio::runtime::Runtime>,
    app_port: u16,
    tool_port: Option<u16>,
}

// ---------------------------------------------------------------------------
// JNI 生命周期
// ---------------------------------------------------------------------------

/// 库加载时保存 JavaVM（JNI 规范：必须在 Java 线程调用，不能自行 attach）。
#[no_mangle]
pub extern "system" fn JNI_OnLoad(vm: JavaVM, _reserved: *mut std::ffi::c_void) -> jint {
    if JVM.set(Arc::new(vm)).is_err() {
        tracing::warn!("JNI_OnLoad: JavaVM 已保存（重复加载？）");
    }
    init_tracing();
    cache_bridge_class();
    tracing::info!("libchat7fa4_core.so loaded (JNI_OnLoad)");
    JNI_VERSION_1_6
}

/// 缓存 `NativeBridge` 类（详见 [`BRIDGE_CLASS`]）。
fn cache_bridge_class() {
    let Some(vm) = JVM.get() else {
        tracing::error!("JNI_OnLoad: JavaVM 未保存，跳过 NativeBridge 缓存");
        return;
    };
    let mut env = match vm.get_env() {
        Ok(env) => env,
        Err(err) => {
            tracing::error!(error = %err, "JNI_OnLoad: 获取 JNIEnv 失败");
            return;
        }
    };
    match env.find_class("com/forfof/chat7fa4/NativeBridge") {
        Ok(class) => match env.new_global_ref(class) {
            Ok(global) => {
                let _ = BRIDGE_CLASS.set(global);
                tracing::info!("JNI_OnLoad: 已缓存 NativeBridge class");
            }
            Err(err) => {
                let _ = env.exception_clear();
                tracing::error!(error = %err, "JNI_OnLoad: 创建 NativeBridge 全局引用失败");
            }
        },
        Err(err) => {
            // 清掉 pending 异常，避免 attach 线程 detach 时被 JVM 判为未捕获异常。
            let _ = env.exception_clear();
            tracing::error!(error = %err, "JNI_OnLoad: 找不到 NativeBridge 类");
        }
    }
}

fn init_tracing() {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(false)
        .with_target(true)
        .try_init();
}

// ---------------------------------------------------------------------------
// 导出：nativeStart(dataDir, distDir) -> 端口（0 = 失败）
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "system" fn Java_com_forfof_chat7fa4_NativeBridge_nativeStart(
    mut env: jni::JNIEnv,
    _class: JClass,
    data_dir: JString,
    dist_dir: JString,
) -> jint {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let data_dir: String = match env.get_string(&data_dir) {
            Ok(value) => value.into(),
            Err(err) => {
                tracing::error!(error = %err, "nativeStart: 读取 dataDir 失败");
                return 0;
            }
        };
        let dist_dir: String = match env.get_string(&dist_dir) {
            Ok(value) => value.into(),
            Err(err) => {
                tracing::error!(error = %err, "nativeStart: 读取 distDir 失败");
                return 0;
            }
        };
        start_engine(&data_dir, &dist_dir)
    }));
    match result {
        Ok(port) => port as jint,
        Err(_) => {
            tracing::error!("nativeStart: 未捕获 panic");
            0
        }
    }
}

fn start_engine(data_dir: &str, dist_dir: &str) -> u16 {
    let mut guard = match ENGINE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(ctx) = guard.as_ref() {
        tracing::info!(
            port = ctx.app_port,
            tool_port = ?ctx.tool_port,
            "nativeStart: 引擎已在运行（幂等返回）"
        );
        return ctx.app_port;
    }

    init_tracing();

    let vm = match JVM.get() {
        Some(vm) => Arc::clone(vm),
        None => {
            tracing::error!("nativeStart: JavaVM 未初始化（JNI_OnLoad 未执行）");
            return 0;
        }
    };

    let data_path = std::path::PathBuf::from(data_dir);
    let dist_path = std::path::PathBuf::from(dist_dir);
    if let Err(err) = std::fs::create_dir_all(&data_path) {
        tracing::error!(error = %err, dir = %data_path.display(), "创建数据目录失败");
        return 0;
    }

    let shell = Arc::new(AndroidShell::new(vm));
    let state = Arc::new(AppState::new(data_path.clone(), dist_path, shell));

    // 启动期设置解密（等价桌面 main 的 load_for_startup）。
    let _ = state.settings.load_for_startup();
    if let Err(err) = state.open_storage() {
        tracing::error!(error = %err, "打开本地存储失败（聊天记录不可用，但服务继续）");
    }

    // 绑定回环端口：主 origin + 工具 origin。
    let (app_listener, app_port) = match port::bind_listener(
        &data_path,
        port::APP_PORT_FILE,
        port::APP_PORT_RANGE,
    ) {
        Ok(pair) => pair,
        Err(err) => {
            tracing::error!(error = %err, "绑定主端口失败");
            return 0;
        }
    };
    let tool = match port::bind_listener(&data_path, port::TOOL_PORT_FILE, port::TOOL_PORT_RANGE) {
        Ok((listener, port)) => Some((listener, port)),
        Err(err) => {
            tracing::warn!(error = %err, "绑定工具端口失败（工具页降级不可用）");
            None
        }
    };
    let tool_port = tool.as_ref().map(|(_, port)| *port);
    state.set_ports(app_port, tool_port);
    state.proxy.set_local_port(app_port);

    // OJ 网络层必须先于引擎初始化（与桌面 src-tauri/src/main.rs 的接线一致）。
    // 引擎所有 oj-* 命令都经 `state.oj()` 取上游；漏掉这一步时登录会直接返回
    // 「OJ 状态未初始化」。ensure_oj 从设置里的 apiUrl 取上游且幂等，失败只降级。
    match state.ensure_oj() {
        Ok(oj) => {
            tracing::info!(upstream = oj.upstream(), "OJ 网络层已就绪");
            state.adopt_oj_cookies(&oj);
        }
        Err(err) => tracing::warn!(error = %err, "OJ 网络层初始化失败（oj-* 通道将返回失败）"),
    }

    // OJ 引擎（桌面同款后台轮询线程）；失败只降级，不阻塞壳启动。
    let engine = chat7fa4_core::engine::spawn(&state);
    let engine_for_start = engine.clone();
    state.set_engine(engine);
    if let Err(err) = engine_for_start.start(None) {
        tracing::warn!(error = %err, "OJ 引擎启动失败（登录后由 RPC 重试）");
    }

    // tokio 运行时 + axum：ready 信号确保监听器已进入 accept loop 再返回端口。
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .thread_name("7fa4-core")
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            tracing::error!(error = %err, "创建 tokio 运行时失败");
            return 0;
        }
    };
    let (ready_tx, ready_rx) = mpsc::channel::<()>();
    let tool_listener = tool.map(|(listener, _)| listener);
    let serve_state = state.clone();
    runtime.spawn(async move {
        if let Err(err) = server::serve(serve_state, app_listener, tool_listener, Some(ready_tx)).await
        {
            tracing::error!(error = %err, "HTTP 服务退出");
        }
    });
    if ready_rx.recv_timeout(Duration::from_secs(5)).is_err() {
        tracing::error!("等待 HTTP 服务就绪超时");
    }

    tracing::info!(
        app_port,
        tool_port = ?tool_port,
        data_dir = %data_path.display(),
        "nativeStart 完成"
    );
    *guard = Some(EngineCtx {
        state,
        runtime: Some(runtime),
        app_port,
        tool_port,
    });
    app_port
}

// ---------------------------------------------------------------------------
// 导出：nativeRpc(method, argsJson) -> envelope JSON
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "system" fn Java_com_forfof_chat7fa4_NativeBridge_nativeRpc(
    mut env: jni::JNIEnv,
    _class: JClass,
    method: JString,
    args_json: JString,
) -> jstring {
    let json = catch_unwind(AssertUnwindSafe(|| {
        let method: String = match env.get_string(&method) {
            Ok(value) => value.into(),
            Err(err) => {
                return error_envelope("invalid_args", &format!("读取 method 失败: {err}"));
            }
        };
        let args: String = match env.get_string(&args_json) {
            Ok(value) => value.into(),
            Err(err) => {
                return error_envelope("invalid_args", &format!("读取 args 失败: {err}"));
            }
        };
        dispatch_to_json(&method, &args)
    }))
    .unwrap_or_else(|_| error_envelope("internal", "nativeRpc panic"));

    match env.new_string(json) {
        Ok(value) => value.into_raw(),
        Err(err) => {
            tracing::error!(error = %err, "nativeRpc: 构造返回字符串失败");
            std::ptr::null_mut()
        }
    }
}

fn dispatch_to_json(method: &str, args_json: &str) -> String {
    let args: Value = if args_json.trim().is_empty() {
        Value::Null
    } else {
        match serde_json::from_str(args_json) {
            Ok(value) => value,
            Err(err) => return error_envelope("invalid_args", &format!("args 不是合法 JSON: {err}")),
        }
    };

    let guard = match ENGINE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let ctx = match guard.as_ref() {
        Some(ctx) => ctx,
        None => return error_envelope("internal", "引擎尚未启动（nativeStart 未调用）"),
    };

    // 壳私有通道：通知点击/前后台（Kotlin 拿不到 AppState，走 core 事件总线）。
    match method {
        "__notif-click" => {
            ctx.state.publish("notif-click", args);
            return ok_envelope(Value::Null);
        }
        "__lifecycle" => {
            ctx.state.publish("lifecycle", args);
            return ok_envelope(Value::Null);
        }
        _ => {}
    }

    let result: RpcResult = rpc::dispatch(&ctx.state, method, &args);
    match result {
        Ok(value) => ok_envelope(value),
        Err(err) => error_envelope(err.code, &err.message),
    }
}

fn ok_envelope(data: Value) -> String {
    json!({ "ok": true, "data": data }).to_string()
}

fn error_envelope(code: &str, message: &str) -> String {
    json!({ "ok": false, "error": { "code": code, "message": message } }).to_string()
}

// ---------------------------------------------------------------------------
// 导出：nativeShutdown()
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "system" fn Java_com_forfof_chat7fa4_NativeBridge_nativeShutdown(
    _env: jni::JNIEnv,
    _class: JClass,
) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        let mut guard = match ENGINE.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let Some(mut ctx) = guard.take() else {
            return;
        };
        if let Some(engine) = ctx.state.engine() {
            let _ = engine.shutdown();
        }
        if let Some(runtime) = ctx.runtime.take() {
            // axum::serve 永不完成，drop Runtime 会等待任务退出；后台关闭避免卡死。
            runtime.shutdown_background();
        }
        tracing::info!("nativeShutdown 完成");
    }));
}

// ---------------------------------------------------------------------------
// 导出：nativePollEvent() -> JSON 字符串（Android 事件走 SSE，本入口仅保留契约/兜底）
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "system" fn Java_com_forfof_chat7fa4_NativeBridge_nativePollEvent(
    env: jni::JNIEnv,
    _class: JClass,
) -> jstring {
    // 事件统一由 core EventBus 经 `/__events`(SSE) 推送；此处返回 null 保持 JNI 契约完整。
    match env.new_string("null") {
        Ok(value) => value.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

// ---------------------------------------------------------------------------
// 单元测试（纯 Rust，不依赖 Android：验证 envelope 与参数映射）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn ok_envelope_shape() {
        let value: Value = serde_json::from_str(&ok_envelope(json!({"a": 1}))).unwrap();
        assert_eq!(value["ok"], json!(true));
        assert_eq!(value["data"]["a"], json!(1));
    }

    #[test]
    fn error_envelope_shape() {
        let value: Value = serde_json::from_str(&error_envelope("canceled", "用户取消")).unwrap();
        assert_eq!(value["ok"], json!(false));
        assert_eq!(value["error"]["code"], json!("canceled"));
        assert_eq!(value["error"]["message"], json!("用户取消"));
    }

    #[test]
    fn dispatch_without_engine_reports_internal() {
        // 引擎未启动时 dispatch 必须给稳定 envelope，而不是 panic。
        let value: Value = serde_json::from_str(&dispatch_to_json("app-info", "{}")).unwrap();
        assert_eq!(value["ok"], json!(false));
        assert_eq!(value["error"]["code"], json!("internal"));
    }
}
