//! 7FA4 Chat **平台无关主逻辑**（desktop Tauri 壳 / Android 壳共用）。
//!
//! 拆分依据 `docs/android-design.md` §4-§5：
//! - 本 crate 不含 Tauri / 平台剪贴板 / 桌面通知 / Windows 注册表 / GTK 等平台依赖
//!   （架构测试 `tests/architecture.rs` 会断言源码里没有这些依赖的路径字符串）。
//! - 所有「只有壳能做」的动作（文件对话框、剪贴板、通知、多窗、更新安装、相机、角标…）
//!   统一经 [`shell::HostShell`] trait 调用；桌面由 `src-tauri/src/shell.rs::TauriShell`
//!   实现，Android 由 `crates/7fa4-android-jni` 的 `AndroidShell` 实现。
//! - 事件不经过 trait：`AppState::publish` 写 core 的 `EventBus`（SSE `/__events`），
//!   桌面壳再通过 `HostShell::emit_event` 镜像给 Tauri 窗口。
//!
//! 模块地图：
//! - `state` / `settings` / `storage` / `webstore` / `port`：持久化与运行期状态
//! - `server` / `rpc`：axum HTTP 面（`/__rpc`、`/__rpc/state`、`/__events`）+ 显式分发表
//! - `host_dispatch` / `native_core`：RPC 里「壳动作」的通道分发 + 平台无关的壳策略
//! - `engine/**` / `oj/**`：OJ 网络引擎（登录、轮询、发送、ranklist…）
//! - `proxy`：本地反代（7 条 OJ 路径 → apiUrl:8888）+ 图片代理
//! - `tools`：工具宿主（安装、权限、存储、后台工具）
//! - `updates`：CHANGELOG / 赞助名单 / 版本比较等平台无关更新逻辑

// 与桌面壳一致的 lint 口径：本项目只有壳侧 Win32/GTK FFI 需要 unsafe，core 内禁止。
#![deny(unsafe_code)]

pub mod engine;
pub mod host_dispatch;
pub mod native_core;
pub mod oj;
pub mod port;
pub mod proxy;
pub mod rpc;
pub mod server;
pub mod settings;
pub mod shell;
pub mod state;
pub mod storage;
pub mod tools;
pub mod updates;
pub mod webstore;

/// 包版本（RPC `get-version`、`__7FA4_RPC__.version`、启动日志）。
///
/// 唯一真相是仓库根 `package.json`，由 `build.rs` 在构建期解析并注入；读不到时回退
/// `CARGO_PKG_VERSION`（build.rs 会打印 warning）。
pub const VERSION: &str = env!("CHAT7FA4_VERSION");

/// 旧桌面壳的 rpc 命令与 JNI `nativeRpc` 共用的异步调度器：
/// 在阻塞线程池执行 [`rpc::dispatch`]，成功返回 `Ok(data)`，
/// 业务/任务失败返回 `Err({ ok: false, code, message, error: { code, message } })`。
///
/// 桌面壳与 Android JNI 只需把结果原样序列化回前端，错误形状保持与旧桌面壳逐字一致。
pub async fn dispatch_rpc_async(
    state: std::sync::Arc<state::AppState>,
    method: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    let joined = tokio::task::spawn_blocking(move || rpc::dispatch(&state, &method, &args)).await;
    match joined {
        Ok(Ok(data)) => Ok(data),
        Ok(Err(err)) => Err(serde_json::json!({
            "ok": false,
            "code": err.code,
            "message": err.message,
            "error": {
                "code": err.code,
                "message": err.message,
            }
        })),
        Err(err) => Err(serde_json::json!({
            "ok": false,
            "code": "internal",
            "message": format!("RPC 任务异常: {err}"),
            "error": {
                "code": "internal",
                "message": format!("RPC 任务异常: {err}"),
            }
        })),
    }
}
