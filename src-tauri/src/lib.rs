//! 7FA4 Chat **桌面壳**（Tauri 1.8）：平台无关逻辑全部在 `crates/7fa4-core`。
//!
//! 本 crate 只保留：
//! - `main.rs`：Tauri 启动、窗口/托盘/单实例/工具端口装配；
//! - `shell.rs`：`TauriShell`（`HostShell` 的桌面实现：对话框/剪贴板/通知/多窗/更新）；
//! - `native.rs`：窗口控制、相机、开机自启、单实例、通知身份等 Tauri/Win32 侧动作；
//! - `windows.rs`：工具宿主窗与站内公告窗（多窗）；
//! - `updater.rs`：桌面自动更新（GitLab 包 + NSIS/MSI/安装脚本）；
//! - `interaction.rs`：无边框窗口的原生拖拽/缩放。
//!
//! 其余模块（engine/oj/storage/settings/server/rpc/tools/…）通过 `pub use` 从 core 转出，
//! 既保持 `chat7fa4_tauri::state::AppState` 等旧路径可用，也让桌面壳测试无需改 import。

#![deny(unsafe_code)]

pub mod interaction;
pub mod native;
pub mod shell;
pub mod updater;
pub mod windows;

// 平台无关模块：唯一实现在 `crates/7fa4-core`，这里按旧名字转出（迁移期兼容）。
pub use chat7fa4_core::{
    engine, host_dispatch, native_core, oj, port, proxy, rpc, server, settings, state, storage,
    tools, updates, webstore,
};

/// 包版本（与 core 同一真相：仓库根 `package.json`，由 build.rs 注入）。
pub const VERSION: &str = env!("PACKAGE_VERSION");

pub use chat7fa4_core::shell::{HostError, HostShell, NullShell};

/// 桌面 RPC 入口（`#[tauri::command] rpc` 与测试共用）：转给 core 的异步调度器。
pub async fn dispatch_rpc_async(
    state: std::sync::Arc<state::AppState>,
    method: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    chat7fa4_core::dispatch_rpc_async(state, method, args).await
}
