//! RPC 分发里「壳动作」这一半（旧 `src-tauri/src/native.rs` 中平台无关的部分）。
//!
//! 只负责：参数归一化 → 调 [`HostShell`](crate::shell::HostShell) → 把结果/错误折成
//! core 的 [`RpcResult`]；**不碰**窗口对象、对话框、注册表、通知后端等平台 API。
//! 壳私有通道（桌面 `timer-float-*`、`window-start-*`、`site-notice-*` 等）统一走
//! [`HostShell::host_rpc`](crate::shell::HostShell::host_rpc) 兜底。

use std::path::Path;

use serde_json::{json, Value};

use crate::native_core::{
    arg, arg_bool, arg_str, decode_base64, failure, image_mime_for_path, mime_for_path,
    notify_decision, should_minimize_to_tray, success, NotifyDecision, NOTIF_APP_NAME,
};
use crate::rpc::RpcResult;
use crate::shell::{
    CameraRequest, HostError, PickRequest, PickedFile, SaveOutcome, SaveRequest, SaveSource,
    ToolWindowRequest,
};
use crate::state::{AppState, WindowState};

/// 分发壳动作通道；`None` = 不属于壳（继续交给 tools / updates 等钩子）。
pub fn dispatch(state: &AppState, method: &str, args: &Value) -> Option<RpcResult> {
    let shell = state.shell.as_ref();
    Some(match method {
        // ---- 主窗 ----
        "window-minimize" => {
            // 旧实现忽略 minimize 失败（窗口可能还没就绪）。
            let _ = shell.window_minimize();
            publish_main_window_state(state);
            success(Value::Bool(true))
        }
        "window-maximize" => {
            let maximized = match shell.window_maximize() {
                Ok(value) => value,
                Err(err) => return Some(host_failure(&err)),
            };
            if state.set_maximized(maximized) {
                state.publish("window-maximized", json!(maximized));
            }
            publish_main_window_state(state);
            success(Value::Bool(maximized))
        }
        "window-close" => window_close(state),
        "window-is-maximized" => success(Value::Bool(shell.window_is_maximized())),
        "get-window-state" => {
            refresh_window_state(state);
            success(state.window_state().to_json())
        }

        // ---- 剪贴板 ----
        "clipboard-write-text" => {
            let text = arg_str(args, "text", 0).unwrap_or_default();
            match shell.clipboard_write_text(&text) {
                Ok(()) => success(json!({ "success": true })),
                Err(err) => host_failure(&err),
            }
        }
        "clipboard-write-image" => {
            let raw = arg_str(args, "base64Data", 0).unwrap_or_default();
            let bytes = match decode_base64(&raw) {
                Some(bytes) if !bytes.is_empty() => bytes,
                Some(_) => return Some(success(json!({ "success": false }))),
                None => return Some(failure("图片数据无效")),
            };
            match shell.clipboard_write_image(&bytes) {
                Ok(()) => success(json!({ "success": true })),
                Err(err) => host_failure(&err),
            }
        }

        // ---- 通知 ----
        "notify" => notify(state, args),

        // ---- 文件 ----
        "select-file" => pick_file(state, false),
        "select-image" => pick_file(state, true),
        "save-file-to" => save_file_to(state, args),
        "download-file" => download_file(state, args),
        "download-url" => download_url(state, args),
        "export-markdown-png" => export_markdown_png(state, args),

        // ---- 外链 / 相机 / 拖出 / flush ----
        "open-external" => {
            let url = arg_str(args, "url", 0).unwrap_or_default();
            success(json!({ "success": shell.open_external(&url).is_ok() }))
        }
        "launch-camera" => launch_camera(state),
        "cancel-camera" => {
            if let Err(err) = shell.cancel_camera() {
                tracing::debug!(error = %err, "cancel-camera 失败");
            }
            success(Value::Bool(true))
        }
        "start-file-drag" => success(Value::Bool(false)),
        "app-flush-done" => {
            let _ = shell.app_flush_done();
            success(Value::Bool(true))
        }

        // ---- 工具宿主窗 ----
        "open-tool-window" => {
            let payload = arg(args, "tool", 0)
                .cloned()
                .unwrap_or_else(|| args.clone());
            host_value(shell.open_tool_window(ToolWindowRequest { payload }))
        }
        "tool-window-get-init" => host_value(shell.get_tool_window_init(args.clone())),
        "close-tool-window" => {
            let tool_id = arg_str(args, "toolId", 0)
                .or_else(|| arg_str(args, "id", 0))
                .unwrap_or_default();
            host_value(shell.close_tool_window(&tool_id))
        }
        "tools-stop-background" => {
            let tool_id = arg_str(args, "id", 0)
                .or_else(|| arg_str(args, "toolId", 0))
                .unwrap_or_default();
            host_value(shell.stop_background_tool(&tool_id))
        }
        "tools-list-background" => host_value(shell.list_background_tools()),
        "tool-window-set-dirty" => {
            let tool_id = arg_str(args, "id", 0)
                .or_else(|| arg_str(args, "toolId", 0))
                .unwrap_or_default();
            let dirty = arg_bool(args, "dirty", 1).unwrap_or(false);
            host_unit(shell.set_tool_window_dirty(&tool_id, dirty), json!({ "success": true }))
        }
        "tool-window-confirm-close" => {
            let tool_id = arg_str(args, "id", 0)
                .or_else(|| arg_str(args, "toolId", 0))
                .unwrap_or_default();
            let allow = arg_bool(args, "allow", 1).unwrap_or(true);
            host_value(shell.confirm_tool_window_close(&tool_id, allow))
        }
        "tool-window-set-title" => {
            let tool_id = arg_str(args, "id", 0)
                .or_else(|| arg_str(args, "toolId", 0))
                .unwrap_or_default();
            let title = arg_str(args, "title", 1).unwrap_or_default();
            host_unit(shell.set_tool_window_title(&tool_id, &title), json!({ "success": true }))
        }
        "tool-send-image" => {
            let payload = arg(args, "payload", 0)
                .cloned()
                .unwrap_or_else(|| args.clone());
            host_value(shell.send_tool_image(payload))
        }
        "tool-users-req" => host_value(shell.request_tool_users()),
        "tool-users-res" => {
            // bridge 发 [reqId, snapshot]；shim 可能发 {reqId,snapshot}。
            let req_id = arg(args, "reqId", 0).cloned().unwrap_or(Value::Null);
            let snapshot = arg(args, "snapshot", 1).cloned().unwrap_or(Value::Null);
            host_value(shell.resolve_tool_users(json!({ "reqId": req_id, "snapshot": snapshot })))
        }

        // ---- 更新三件套 ----
        // 桌面壳把旧 `updater::dispatch` 原样接到 `host_rpc`（保持返回 JSON 逐字一致）；
        // Android 走 trait 的三个方法（check_update / download_update / install_update）。
        "check-for-update" | "download-update" | "install-update" => {
            update_channel(state, method, args)
        }

        // ---- 单实例 / 自启 / 角标 ----
        "__internal-show" => {
            let _ = shell.show_main_window();
            success(Value::Bool(true))
        }
        "sync-autostart" => {
            let enabled = arg_bool(args, "enabled", 0).unwrap_or(true);
            match shell.sync_autostart(enabled) {
                Ok(()) => success(Value::Bool(true)),
                Err(err) => failure(err.message),
            }
        }
        "set-badge-count" => {
            let count = arg(args, "count", 0)
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let _ = shell.set_badge_count(count);
            tracing::debug!(count, "set-badge-count（壳侧暂不绘制角标，通道已接收）");
            success(Value::Bool(true))
        }

        // ---- 壳私有通道（timer-float-* / window-start-* / site-notice-* …）----
        _ => {
            let Some(result) = shell.host_rpc(method, args) else {
                return None;
            };
            match result {
                Ok(value) => Ok(value),
                Err(err) => host_failure(&err),
            }
        }
    })
}

fn window_close(state: &AppState) -> RpcResult {
    if should_minimize_to_tray(&state.settings.load()) {
        // 与旧 `native::hide_main_window` 逐字等价（事件先发，让前端 flush 数据）。
        state.publish("app-flush-before-close", json!({}));
        if let Err(err) = state.shell.hide_main_window() {
            tracing::debug!(error = %err, "隐藏主窗失败");
        }
        state.set_window_state(WindowState {
            visible: false,
            focused: false,
            minimized: false,
        });
        state.publish_window_state();
    } else if let Err(err) = state.shell.quit_app() {
        return host_failure(&err);
    }
    success(Value::Bool(true))
}

fn notify(state: &AppState, args: &Value) -> RpcResult {
    let payload = arg(args, "payload", 0)
        .cloned()
        .unwrap_or_else(|| args.clone());
    if !payload.is_object() {
        return success(json!({ "success": false, "error": "通知内容无效" }));
    }
    // 通知文案/开关的平台无关策略在 core 判定，壳只负责弹出来。
    match notify_decision(&payload, &state.settings.load()) {
        NotifyDecision::Skip => success(json!({ "success": true, "skipped": true })),
        NotifyDecision::Show(content) => {
            tracing::debug!(title = %content.title, "推送系统通知");
            match state.shell.notify(payload) {
                Ok(()) => success(json!({ "success": true, "app": NOTIF_APP_NAME })),
                Err(err) => host_failure(&err),
            }
        }
    }
}

fn pick_file(state: &AppState, image: bool) -> RpcResult {
    let request = if image {
        PickRequest::image(
            "选择表情图片",
            &["jpg", "jpeg", "png", "gif", "bmp", "webp", "ico"],
        )
    } else {
        PickRequest::file("选择要发送的文件")
    };
    let files = match state.shell.pick_files(request) {
        Ok(files) => files,
        Err(err) => return host_failure(&err),
    };
    match files.into_iter().next() {
        Some(file) => success(picked_file_json(&file, image)),
        None => success(json!({ "success": false, "canceled": true })),
    }
}

fn picked_file_json(file: &PickedFile, image: bool) -> Value {
    let mime = if !file.mime.is_empty() {
        file.mime.clone()
    } else if image {
        image_mime_for_path(Path::new(&file.path)).to_string()
    } else {
        mime_for_path(Path::new(&file.path)).to_string()
    };
    json!({
        "success": true,
        "name": file.name,
        "path": file.path,
        "size": file.size,
        "data": file.data_base64,
        "mime": mime,
    })
}

fn save_file_to(state: &AppState, args: &Value) -> RpcResult {
    let path = arg_str(args, "filePath", 0).unwrap_or_default();
    if path.is_empty() {
        return success(json!({ "success": false, "unsupported": true }));
    }
    let Some(bytes) = decode_base64(&arg_str(args, "base64Data", 1).unwrap_or_default()) else {
        return failure("文件数据无效");
    };
    let request = SaveRequest {
        title: None,
        default_name: default_name_of(&path),
        extensions: Vec::new(),
        path: Some(path),
        source: SaveSource::Bytes(bytes),
    };
    match state.shell.save_file(request) {
        Ok(outcome) => save_outcome_json(&outcome, false),
        Err(err) => host_failure(&err),
    }
}

fn download_file(state: &AppState, args: &Value) -> RpcResult {
    let raw = arg_str(args, "base64Data", 0).unwrap_or_default();
    let suggested = arg_str(args, "suggestedName", 1).unwrap_or_else(|| "download".to_string());
    let Some(bytes) = decode_base64(&raw) else {
        return failure("文件数据无效");
    };
    let request = SaveRequest {
        title: None,
        default_name: suggested,
        extensions: Vec::new(),
        path: None,
        source: SaveSource::Bytes(bytes),
    };
    match state.shell.save_file(request) {
        Ok(outcome) => save_outcome_json(&outcome, false),
        Err(err) => host_failure(&err),
    }
}

fn download_url(state: &AppState, args: &Value) -> RpcResult {
    let url = arg_str(args, "url", 0).unwrap_or_default();
    let suggested = arg_str(args, "suggestedName", 1).unwrap_or_else(|| "download".to_string());
    match url::Url::parse(&url) {
        Ok(parsed) if matches!(parsed.scheme(), "http" | "https") => {}
        _ => return failure("地址无效"),
    }
    let request = SaveRequest {
        title: None,
        default_name: suggested,
        extensions: Vec::new(),
        path: None,
        source: SaveSource::Url(url),
    };
    match state.shell.save_file(request) {
        Ok(outcome) => save_outcome_json(&outcome, true),
        Err(err) => host_failure(&err),
    }
}

fn export_markdown_png(state: &AppState, args: &Value) -> RpcResult {
    let suggested = arg_str(args, "suggestedName", 0).unwrap_or_else(|| "markdown".to_string());
    let mut name = suggested;
    if !name.to_ascii_lowercase().ends_with(".png") {
        name.push_str(".png");
    }
    let request = SaveRequest {
        title: None,
        default_name: name,
        extensions: vec!["png".to_string()],
        path: None,
        source: SaveSource::PickOnly,
    };
    match state.shell.save_file(request) {
        Ok(outcome) => save_outcome_json(&outcome, false),
        Err(err) => host_failure(&err),
    }
}

fn launch_camera(state: &AppState) -> RpcResult {
    match state.shell.launch_camera(CameraRequest::default()) {
        Ok(Some(file)) => success(picked_file_json(&file, true)),
        Ok(None) => success(json!({ "success": false, "canceled": true })),
        Err(err) if err.code == "unsupported" => {
            success(json!({ "success": false, "code": "not_supported", "error": err.message }))
        }
        Err(err) => host_failure(&err),
    }
}

fn update_channel(state: &AppState, method: &str, args: &Value) -> RpcResult {
    // 桌面：旧 updater 的返回 JSON 逐字透传（RPC 结果里带 `status` 字段，前端会读）。
    if let Some(result) = state.shell.host_rpc(method, args) {
        return match result {
            Ok(value) => Ok(value),
            Err(err) => host_failure(&err),
        };
    }
    // Android 等新壳：走 trait 三件套，并把结果发布成 `update-status` 事件。
    // 桌面壳内部自己 emit；新壳不会 emit，而 UpdatePanel 只监听事件、不读 RPC 返回值——
    // 不发布就会永远停在「正在检查…」。
    let result = match method {
        "check-for-update" => host_value(state.shell.check_update()),
        "download-update" => match state.shell.download_update("") {
            Ok(path) if path.is_empty() => success(json!({ "status": "downloaded" })),
            Ok(path) => success(json!({ "status": "downloaded", "path": path })),
            Err(err) => failure(err.message),
        },
        "install-update" => match state.shell.install_update("") {
            Ok(()) => success(json!({ "status": "installing" })),
            Err(err) => failure(err.message),
        },
        _ => failure("未知更新通道"),
    };
    publish_update_status(state, &result);
    result
}

/// 把新壳的更新结果归一为前端 `UpdatePanel` 认识的状态，并作为 sticky 事件广播。
fn publish_update_status(state: &AppState, result: &RpcResult) {
    let value = match result {
        Ok(value) => value,
        Err(err) => {
            state.publish(
                "update-status",
                json!({ "status": "error", "error": err.message }),
            );
            return;
        }
    };
    let status = value.get("status").and_then(Value::as_str).unwrap_or("");
    // 安卓 UpdateInstaller 用 `ready` 表示「下载完、待安装」，前端用 `downloaded`。
    let mapped = if status == "ready" { "downloaded" } else { status };
    let mut event = json!({ "status": mapped });
    if let Some(obj) = event.as_object_mut() {
        for key in [
            "version", "current", "url", "notes", "path", "size", "sha256", "progress", "error",
        ] {
            if let Some(field) = value.get(key) {
                if !field.is_null() {
                    obj.insert(key.to_string(), field.clone());
                }
            }
        }
    }
    state.publish("update-status", event);
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

fn host_failure(err: &HostError) -> RpcResult {
    if let Some(canceled) = err.into_canceled_result() {
        return canceled;
    }
    failure(err.message.clone())
}

fn host_value(result: Result<Value, HostError>) -> RpcResult {
    match result {
        Ok(value) => Ok(value),
        Err(err) => host_failure(&err),
    }
}

fn host_unit(result: Result<(), HostError>, ok_value: Value) -> RpcResult {
    match result {
        Ok(()) => Ok(ok_value),
        Err(err) => host_failure(&err),
    }
}

fn save_outcome_json(outcome: &SaveOutcome, with_size: bool) -> RpcResult {
    if outcome.unsupported {
        return success(json!({ "success": false, "unsupported": true }));
    }
    if !outcome.saved {
        return success(json!({ "success": false, "canceled": true }));
    }
    let mut value = json!({ "success": true });
    if let Some(slot) = value.as_object_mut() {
        if let Some(path) = &outcome.path {
            slot.insert("path".into(), json!(path));
        }
        if with_size {
            if let Some(size) = outcome.size {
                slot.insert("size".into(), json!(size));
            }
        }
    }
    success(value)
}

/// 去掉目录后的文件名（`save-file-to` 的默认文件名展示用）。
fn default_name_of(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file")
        .to_string()
}

fn refresh_window_state(state: &AppState) {
    let value = state.shell.window_state();
    let visible = value.get("visible").and_then(Value::as_bool).unwrap_or(false);
    let focused = value.get("focused").and_then(Value::as_bool).unwrap_or(false);
    let minimized = value
        .get("minimized")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    state.set_window_state(WindowState {
        visible,
        focused,
        minimized,
    });
}

fn publish_main_window_state(state: &AppState) {
    refresh_window_state(state);
    state.publish_window_state();
}

/// 便于契约测试：壳动作通道名清单（与旧 `native::dispatch` 的 arm 一一对应）。
pub const HOST_CHANNELS: [&str; 36] = [
    "window-minimize",
    "window-maximize",
    "window-close",
    "window-is-maximized",
    "get-window-state",
    "clipboard-write-text",
    "clipboard-write-image",
    "notify",
    "select-file",
    "select-image",
    "save-file-to",
    "download-file",
    "download-url",
    "export-markdown-png",
    "open-external",
    "launch-camera",
    "cancel-camera",
    "start-file-drag",
    "app-flush-done",
    "open-tool-window",
    "tool-window-get-init",
    "close-tool-window",
    "tools-stop-background",
    "tools-list-background",
    "tool-window-set-dirty",
    "tool-window-confirm-close",
    "tool-window-set-title",
    "tool-send-image",
    "tool-users-req",
    "tool-users-res",
    "check-for-update",
    "download-update",
    "install-update",
    "__internal-show",
    "sync-autostart",
    "set-badge-count",
];
