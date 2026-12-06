//! 桌面壳（Tauri 1.8）对 [`chat7fa4_core::shell::HostShell`] 的实现。
//!
//! 平台无关逻辑已全部搬进 `crates/7fa4-core`；本文件只负责「只有桌面壳能做」的动作，
//! 并把旧 `native.rs` / `windows.rs` / `updater.rs` 里对应的实现逐字等价地接上来：
//!
//! - `AppHandle` 在 Tauri `setup` 阶段才能拿到，而 `AppState` 需要在 `manage` 之前构造，
//!   所以本结构用 [`OnceLock`] 延迟注入（`TauriShell::new()` → `attach(app.handle())`）。
//! - 事件镜像：`AppState::publish` 已写 core 的 `EventBus`，这里再 `emit_all` 给 WebView，
//!   保持旧 `native.rs` 的 `__TAURI__.event` 订阅语义（订阅握手后前端靠它收事件）。
//! - 所有 RPC 返回值形状保持旧桌面壳不变（`{success:...}` / 裸 bool / `{status:...}`）。

use std::sync::{Arc, OnceLock};

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use chat7fa4_core::rpc::RpcResult;
use chat7fa4_core::shell::{
    CameraRequest, HostError, HostShell, PickKind, PickRequest, PickedFile, PickedSource,
    SaveImageRequest, SaveOutcome, SaveRequest, SaveSource, ShareImageRequest, ShareOutcome,
    ToolWindowRequest,
};
use chat7fa4_core::state::AppState;

use crate::{native, updater, windows};

/// 桌面壳适配器：持有 Tauri `AppHandle`，把 `HostShell` 动作转给原 `native.rs`/`windows.rs`/`updater.rs`。
pub struct TauriShell {
    app: OnceLock<AppHandle>,
}

impl TauriShell {
    pub fn new() -> Self {
        Self {
            app: OnceLock::new(),
        }
    }

    /// Tauri `setup` 阶段注入 `AppHandle`（只注入一次）。
    pub fn attach(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    fn app(&self) -> Result<AppHandle, HostError> {
        self.app
            .get()
            .cloned()
            .ok_or_else(|| HostError::new("not_ready", "壳未初始化（AppHandle 尚未注入）"))
    }

    fn state(&self) -> Result<Arc<AppState>, HostError> {
        self.app()?
            .try_state::<Arc<AppState>>()
            .map(|state| state.inner().clone())
            .ok_or_else(|| HostError::internal("AppState 未注册"))
    }
}

impl Default for TauriShell {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// 旧 RPC 返回形状 → trait 结果的适配
// ---------------------------------------------------------------------------

fn base64_encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// 旧 handler 的 `Err(RpcError)` → `HostError`。
fn legacy_value(result: RpcResult) -> Result<Value, HostError> {
    result.map_err(|err| HostError::new("internal", err.message))
}

/// 旧 handler 的 `{success:true}` / `{success:false,canceled:true}` / `{success:false,error}` 归一。
fn legacy_ok(result: RpcResult) -> Result<Value, HostError> {
    let value = legacy_value(result)?;
    if value.get("success").and_then(Value::as_bool) == Some(true) {
        return Ok(value);
    }
    if value.get("canceled").and_then(Value::as_bool) == Some(true) {
        return Err(HostError::canceled());
    }
    if value.get("unsupported").and_then(Value::as_bool) == Some(true) {
        let message = legacy_message(&value).unwrap_or_else(|| "当前平台不支持该操作".to_string());
        return Err(HostError::unsupported(message));
    }
    Err(HostError::internal(
        legacy_message(&value).unwrap_or_else(|| "壳动作失败".to_string()),
    ))
}

fn legacy_message(value: &Value) -> Option<String> {
    value
        .get("error")
        .and_then(Value::as_str)
        .or_else(|| value.get("message").and_then(Value::as_str))
        .map(str::to_string)
}

/// 旧 `select_file` 返回体 → [`PickedFile`]。
fn picked_from_value(value: &Value, source: PickedSource) -> PickedFile {
    PickedFile {
        name: value
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("file")
            .to_string(),
        path: value
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        size: value.get("size").and_then(Value::as_u64).unwrap_or(0),
        data_base64: value
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        mime: value
            .get("mime")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        source: Some(source),
    }
}

/// 旧 `save-file-to` / `download-file` / `download-url` / `export-markdown-png` 返回体 → [`SaveOutcome`]。
fn save_outcome_from_value(value: &Value) -> Result<SaveOutcome, HostError> {
    if value.get("unsupported").and_then(Value::as_bool) == Some(true) {
        return Ok(SaveOutcome::unsupported());
    }
    if value.get("canceled").and_then(Value::as_bool) == Some(true) {
        // 用户取消：`saved:false` → RPC 层还原成 `{success:false,canceled:true}`。
        return Ok(SaveOutcome::default());
    }
    if value.get("success").and_then(Value::as_bool) != Some(true) {
        return Err(HostError::internal(
            legacy_message(value).unwrap_or_else(|| "保存失败".to_string()),
        ));
    }
    Ok(SaveOutcome {
        saved: true,
        path: value
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string),
        unsupported: false,
        size: value.get("size").and_then(Value::as_u64),
    })
}

/// `save-file-to`：不做对话框、只写已授权路径。
fn save_bytes_to_path(path: &str, bytes: &[u8]) -> Result<SaveOutcome, HostError> {
    let value = legacy_ok(native::save_file_to(&json!({
        "filePath": path,
        "base64Data": base64_encode(bytes),
    })))?;
    Ok(SaveOutcome {
        saved: true,
        path: value
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| Some(path.to_string())),
        unsupported: false,
        size: Some(bytes.len() as u64),
    })
}

impl HostShell for TauriShell {
    // ---- 文件 / 图片 ------------------------------------------------------
    fn pick_files(&self, req: PickRequest) -> Result<Vec<PickedFile>, HostError> {
        let kind = match req.kind {
            PickKind::File => "file",
            PickKind::Image => "image",
        };
        let value = legacy_ok(native::select_file(
            kind,
            req.title.as_deref(),
            &req.extensions,
        ))?;
        Ok(vec![picked_from_value(&value, PickedSource::Picker)])
    }

    fn save_file(&self, req: SaveRequest) -> Result<SaveOutcome, HostError> {
        match (&req.source, req.path.as_deref()) {
            (SaveSource::Bytes(bytes), Some(path)) => save_bytes_to_path(path, bytes),
            (SaveSource::Bytes(bytes), None) => {
                let value = legacy_ok(native::download_file(
                    &json!({
                        "base64Data": base64_encode(bytes),
                        "suggestedName": req.default_name,
                    }),
                    req.title.as_deref(),
                    &req.extensions,
                ))?;
                save_outcome_from_value(&value)
            }
            (SaveSource::Url(url), _) => {
                let value = legacy_ok(native::download_url(
                    &json!({
                        "url": url,
                        "suggestedName": req.default_name,
                    }),
                    req.title.as_deref(),
                ))?;
                save_outcome_from_value(&value)
            }
            (SaveSource::PickOnly, _) => {
                let value = legacy_ok(native::export_markdown_png(
                    &json!({ "suggestedName": req.default_name }),
                    req.title.as_deref(),
                    &req.extensions,
                ))?;
                save_outcome_from_value(&value)
            }
        }
    }

    fn save_image(&self, req: SaveImageRequest) -> Result<SaveOutcome, HostError> {
        let Some(png) = req.png.filter(|png| !png.is_empty()) else {
            return Err(HostError::unsupported(
                "桌面端导出 PNG：先取保存路径，再由 save-file-to 写入",
            ));
        };
        let default_name = if req.default_name.to_ascii_lowercase().ends_with(".png") {
            req.default_name
        } else {
            format!("{}.png", req.default_name)
        };
        let value = legacy_ok(native::download_file(
            &json!({
                "base64Data": base64_encode(&png),
                "suggestedName": default_name,
            }),
            req.title.as_deref(),
            &["png".to_string()],
        ))?;
        save_outcome_from_value(&value)
    }

    fn share_image(&self, _req: ShareImageRequest) -> Result<ShareOutcome, HostError> {
        Err(HostError::unsupported("桌面端不支持系统分享"))
    }

    // ---- 剪贴板 / 外链 / 通知 ---------------------------------------------
    fn clipboard_write_text(&self, text: &str) -> Result<(), HostError> {
        legacy_ok(native::clipboard_write_text(&json!({ "text": text })))?;
        Ok(())
    }

    fn clipboard_write_image(&self, png: &[u8]) -> Result<(), HostError> {
        legacy_ok(native::clipboard_write_image(&json!({
            "base64Data": base64_encode(png),
        })))?;
        Ok(())
    }

    fn open_external(&self, url: &str) -> Result<(), HostError> {
        if native::open_external_url(url) {
            Ok(())
        } else {
            Err(HostError::unsupported(format!("无法打开链接: {url}")))
        }
    }

    fn notify(&self, payload: Value) -> Result<(), HostError> {
        legacy_ok(native::notify(&payload))?;
        Ok(())
    }

    // ---- 主窗 -------------------------------------------------------------
    fn window_state(&self) -> Value {
        match self.state() {
            Ok(state) => {
                native::refresh_main_state(&state);
                state.window_state().to_json()
            }
            Err(_) => json!({ "visible": false, "focused": false, "minimized": false }),
        }
    }

    fn window_minimize(&self) -> Result<(), HostError> {
        let state = self.state()?;
        legacy_value(native::window_minimize(&state))?;
        Ok(())
    }

    fn window_maximize(&self) -> Result<bool, HostError> {
        let state = self.state()?;
        let value = legacy_value(native::window_maximize(&state))?;
        Ok(value.as_bool().unwrap_or(false))
    }

    fn window_close(&self) -> Result<(), HostError> {
        let state = self.state()?;
        legacy_value(native::window_close(&state))?;
        Ok(())
    }

    fn window_is_maximized(&self) -> bool {
        match self.state() {
            Ok(state) => legacy_value(native::window_is_maximized(&state))
                .ok()
                .and_then(|value| value.as_bool())
                .unwrap_or_else(|| state.is_maximized()),
            Err(_) => false,
        }
    }

    fn hide_main_window(&self) -> Result<(), HostError> {
        let state = self.state()?;
        native::hide_main_on_close(&state);
        Ok(())
    }

    fn show_main_window(&self) -> Result<(), HostError> {
        native::show_main_window();
        Ok(())
    }

    fn quit_app(&self) -> Result<(), HostError> {
        native::quit_app();
        Ok(())
    }

    fn app_flush_done(&self) -> Result<(), HostError> {
        native::flush_done();
        Ok(())
    }

    // ---- 工具宿主窗 -------------------------------------------------------
    fn open_tool_window(&self, req: ToolWindowRequest) -> Result<Value, HostError> {
        let state = self.state()?;
        legacy_value(windows::open_tool_window(&state, &req.payload))
    }

    fn close_tool_window(&self, tool_id: &str) -> Result<Value, HostError> {
        legacy_value(windows::close_tool_window(tool_id))
    }

    fn set_tool_window_title(&self, tool_id: &str, title: &str) -> Result<(), HostError> {
        legacy_value(windows::set_tool_window_title(tool_id, title))?;
        Ok(())
    }

    fn set_tool_window_dirty(&self, tool_id: &str, dirty: bool) -> Result<(), HostError> {
        legacy_value(windows::set_tool_window_dirty(tool_id, dirty))?;
        Ok(())
    }

    fn confirm_tool_window_close(&self, tool_id: &str, allow: bool) -> Result<Value, HostError> {
        let state = self.state()?;
        legacy_value(windows::confirm_tool_window_close(&state, tool_id, allow))
    }

    fn send_tool_image(&self, payload: Value) -> Result<Value, HostError> {
        let state = self.state()?;
        legacy_value(windows::send_tool_image(&state, &payload))
    }

    fn request_tool_users(&self) -> Result<Value, HostError> {
        let state = self.state()?;
        legacy_value(windows::request_tool_users(&state))
    }

    fn resolve_tool_users(&self, args: Value) -> Result<Value, HostError> {
        legacy_value(windows::resolve_tool_users(&args))
    }

    fn get_tool_window_init(&self, args: Value) -> Result<Value, HostError> {
        let state = self.state()?;
        legacy_value(windows::get_tool_window_init(&state, &args))
    }

    fn stop_background_tool(&self, tool_id: &str) -> Result<Value, HostError> {
        let state = self.state()?;
        legacy_value(windows::stop_background_tool(&state, tool_id))
    }

    fn list_background_tools(&self) -> Result<Value, HostError> {
        legacy_value(windows::list_background_tools())
    }

    // ---- 更新 -------------------------------------------------------------
    fn check_update(&self) -> Result<Value, HostError> {
        let state = self.state()?;
        let result = updater::dispatch(&state, "check-for-update", &json!({}))
            .ok_or_else(|| HostError::unsupported("桌面更新器不可用"))?;
        legacy_value(result)
    }

    fn download_update(&self, _url: &str) -> Result<String, HostError> {
        let state = self.state()?;
        let result = updater::dispatch(&state, "download-update", &json!({}))
            .ok_or_else(|| HostError::unsupported("桌面更新器不可用"))?;
        let value = legacy_value(result)?;
        value
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| {
                HostError::internal(
                    legacy_message(&value).unwrap_or_else(|| "更新下载失败".to_string()),
                )
            })
    }

    fn install_update(&self, _path: &str) -> Result<(), HostError> {
        let state = self.state()?;
        let result = updater::dispatch(&state, "install-update", &json!({}))
            .ok_or_else(|| HostError::unsupported("桌面更新器不可用"))?;
        legacy_value(result)?;
        Ok(())
    }

    fn update_status(&self) -> Value {
        json!({ "status": "idle" })
    }

    fn is_packaged(&self) -> bool {
        updater::is_packaged()
    }

    // ---- 相机 / 角标 / 应用信息 -------------------------------------------
    fn launch_camera(&self, _req: CameraRequest) -> Result<Option<PickedFile>, HostError> {
        let value = legacy_ok(native::launch_camera())?;
        Ok(Some(picked_from_value(&value, PickedSource::Camera)))
    }

    fn cancel_camera(&self) -> Result<(), HostError> {
        legacy_ok(native::cancel_camera())?;
        Ok(())
    }

    fn set_badge_count(&self, count: i64) -> Result<(), HostError> {
        tracing::debug!(count, "set-badge-count（桌面壳无角标实现）");
        Ok(())
    }

    fn app_info(&self) -> Value {
        match self.state() {
            Ok(state) => json!({
                "version": state.version,
                "platform": state.platform,
                "dataDir": state.data_dir.to_string_lossy(),
            }),
            Err(_) => json!({
                "version": chat7fa4_core::VERSION,
                "platform": chat7fa4_core::state::platform_name(),
            }),
        }
    }

    // ---- 可选钩子 ---------------------------------------------------------
    fn emit_event(&self, channel: &str, data: &Value) {
        match self.app.get() {
            Some(app) => {
                if let Err(err) = app.emit_all(channel, data.clone()) {
                    tracing::debug!(channel, error = %err, "Tauri 事件镜像失败");
                }
            }
            None => tracing::debug!(channel, "Tauri 事件镜像跳过（AppHandle 尚未注入）"),
        }
    }

    fn sync_autostart(&self, enabled: bool) -> Result<(), HostError> {
        native::sync_autostart(enabled).map_err(HostError::internal)
    }

    fn host_rpc(&self, method: &str, args: &Value) -> Option<Result<Value, HostError>> {
        // 壳私有通道：拖拽/缩放交给 interaction，站内公告窗交给 windows，更新器沿用旧 JSON。
        match method {
            "window-start-dragging" => Some(legacy_ok(native::window_start_dragging(args))),
            "window-start-resize" => Some(legacy_ok(native::window_start_resize(args))),
            "site-notice-sync" | "site-notice-cmd" => {
                let state = self.state().ok()?;
                let payload = args.get("payload").cloned().unwrap_or_else(|| args.clone());
                let result = if method == "site-notice-sync" {
                    windows::site_notice_sync(&state, &payload)
                } else {
                    windows::site_notice_cmd(&state, &payload)
                };
                Some(legacy_ok(result))
            }
            "site-notice-resize" => {
                let height = args
                    .get("height")
                    .and_then(Value::as_f64)
                    .or_else(|| {
                        args.as_array()
                            .and_then(|items| items.first())
                            .and_then(Value::as_f64)
                    })
                    .unwrap_or(168.0);
                Some(legacy_ok(windows::site_notice_resize(height)))
            }
            "site-notice-get-state" => Some(Ok(windows::site_notice_state_json())),
            "check-for-update" | "download-update" | "install-update" | "update-status" => {
                let state = self.state().ok()?;
                // 旧 updater 的返回 JSON 逐字透传（`{status:...}`，前端直接读）。
                updater::dispatch(&state, method, args).map(legacy_value)
            }
            _ => None,
        }
    }
}
