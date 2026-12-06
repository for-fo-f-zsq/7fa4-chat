//! 壳适配层契约（`HostShell`）：core 里所有「只有平台壳才能做」的动作都经此 trait。
//!
//! 设计依据：`docs/android-design.md` §5。桌面侧由 `src-tauri/src/shell.rs` 的 `TauriShell`
//! 用 `AppHandle` 实现（对话框/通知/剪贴板/多窗/更新器逐字等价于旧 `native.rs`/`windows.rs`），
//! Android 侧由 `crates/7fa4-android-jni` 的 `AndroidShell` 转发 JNI 到 Kotlin。
//!
//! 约束：
//! - **事件不在 trait 里**：事件统一由 [`crate::state::AppState::publish`] 走 core 的
//!   `EventBus`（桌面 SSE + `emit_event` 镜像给 Tauri `emit_all`，Android 只有 SSE）。
//! - trait 必须 `Send + Sync`：`AppState` 是 `Arc` 共享、RPC 在 `spawn_blocking` 线程执行。
//! - 文件写入/下载都经壳（Windows 走另存对话框 + `std::fs`，Android 走 MediaStore 流），
//!   core 只负责生成/校验字节与解析参数。
//! - `host_rpc` 是壳私有 channel 的兜底出口（桌面 `timer-float-*`、`window-start-*`、
//!   `site-notice-*`、单实例 `__internal-show` 等），不属于 27 条跨平台契约；Android 不实现。

use serde_json::Value;

use crate::rpc::RpcResult;

/// 壳动作失败：`code` 供 RPC 映射，`message` 给用户看。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostError {
    /// 机器可读错误码（`canceled` / `unsupported` / `internal` / `not_ready` …）。
    pub code: &'static str,
    /// 用户可读错误信息。
    pub message: String,
    /// 是否是「用户取消」（不算错误，RPC 返回 `{success:false,canceled:true}`）。
    pub canceled: bool,
}

impl HostError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            canceled: false,
        }
    }

    /// 用户取消（对话框/相机/分享面板被关掉）。
    pub fn canceled() -> Self {
        Self {
            code: "canceled",
            message: "已取消".to_string(),
            canceled: true,
        }
    }

    /// 壳能力缺失（平台不支持该动作）。
    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new("unsupported", message)
    }

    /// 壳内部错误（含 `std::io::Error` / `anyhow::Error` / `String` 的便捷转换）。
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message)
    }

    /// 转成 RPC 错误值（`RpcError.code` 只能 `&'static str`，这里保留 code）。
    pub fn to_rpc_error(&self) -> crate::rpc::RpcError {
        if self.canceled {
            crate::rpc::RpcError::new("canceled", self.message.clone())
        } else if self.code == "unsupported" {
            crate::rpc::RpcError::new("unsupported", self.message.clone())
        } else {
            crate::rpc::RpcError::new("internal", self.message.clone())
        }
    }
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for HostError {}

impl From<std::io::Error> for HostError {
    fn from(err: std::io::Error) -> Self {
        HostError::internal(err.to_string())
    }
}

impl HostError {
    /// 把壳结果里「用户取消」折成 RPC 成功值（对齐旧 `native.rs` 的 `{success:false,canceled:true}`）。
    pub fn into_canceled_result(&self) -> Option<RpcResult> {
        if self.canceled {
            Some(Ok(serde_json::json!({ "success": false, "canceled": true })))
        } else {
            None
        }
    }
}

// ---------------------------------------------------------------------------
// 文件选择 / 保存
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickKind {
    File,
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum PickedSource {
    /// 用户从文件选择器选的（桌面：对话框返回的路径 → 加入可写白名单）。
    Picker,
    /// 拍照返回（Android 相机 / 桌面相机目录轮询）。
    Camera,
}

/// 一次「选择文件」请求。`extensions` 为空表示不过滤。
#[derive(Debug, Clone)]
pub struct PickRequest {
    pub kind: PickKind,
    pub title: Option<String>,
    pub extensions: Vec<String>,
    pub multiple: bool,
}

impl PickRequest {
    pub fn file(title: impl Into<String>) -> Self {
        Self {
            kind: PickKind::File,
            title: Some(title.into()),
            extensions: Vec::new(),
            multiple: false,
        }
    }

    pub fn image(title: impl Into<String>, extensions: &[&str]) -> Self {
        Self {
            kind: PickKind::Image,
            title: Some(title.into()),
            extensions: extensions.iter().map(|ext| ext.to_string()).collect(),
            multiple: false,
        }
    }
}

/// 用户选中的文件（桌面壳读字节后 base64 回传；Android 同样经 `ACTION_OPEN_DOCUMENT` 读流）。
#[derive(Debug, Clone, Default)]
pub struct PickedFile {
    pub name: String,
    pub path: String,
    pub size: u64,
    /// 文件内容（base64），供 `select-file` / `import-data` 直接回传前端。
    pub data_base64: String,
    pub mime: String,
    /// 选择来源（壳决定；用于 RPC 层标记可信路径）。
    pub source: Option<PickedSource>,
}

/// 保存内容的来源。
#[derive(Debug, Clone)]
pub enum SaveSource {
    /// 直接写这些字节（`download-file`、`save-file-to`）。
    Bytes(Vec<u8>),
    /// 壳自己下载后落盘（`download-url`：桌面保持「先弹另存框再下载」的旧顺序）。
    Url(String),
    /// 只选目标路径、不写内容（`export-markdown-png` 先拿路径，PNG 由 webview 渲染后再 `save-file-to`）。
    PickOnly,
}

/// 一次「另存/写文件」请求。
#[derive(Debug, Clone)]
pub struct SaveRequest {
    pub title: Option<String>,
    pub default_name: String,
    /// 对话框扩展名过滤（空 = 不过滤）。
    pub extensions: Vec<String>,
    /// 已确定的目标路径（`save-file-to`）；`None` 表示弹另存对话框由用户选。
    pub path: Option<String>,
    pub source: SaveSource,
}

impl SaveRequest {
    pub fn bytes(default_name: impl Into<String>, bytes: Vec<u8>) -> Self {
        Self {
            title: None,
            default_name: default_name.into(),
            extensions: Vec::new(),
            path: None,
            source: SaveSource::Bytes(bytes),
        }
    }
}

/// 保存/选路径结果。`path` 在成功或有路径时给出。
#[derive(Debug, Clone, Default)]
pub struct SaveOutcome {
    pub saved: bool,
    pub path: Option<String>,
    /// 壳明确不支持该动作（桌面 `save-file-to` 对未授权路径的旧行为：`{success:false,unsupported:true}`）。
    pub unsupported: bool,
    /// 实际写入字节数（`download-url` 旧行为会回传 `size`）。
    pub size: Option<u64>,
}

impl SaveOutcome {
    pub fn saved(path: Option<String>) -> Self {
        Self {
            saved: true,
            path,
            unsupported: false,
            size: None,
        }
    }

    pub fn unsupported() -> Self {
        Self {
            saved: false,
            path: None,
            unsupported: true,
            size: None,
        }
    }
}

/// 保存图片请求（Android「导出 PNG」用；桌面走 `SaveSource::PickOnly` + `save-file-to`）。
#[derive(Debug, Clone)]
pub struct SaveImageRequest {
    pub title: Option<String>,
    pub default_name: String,
    /// 已渲染好的 PNG 字节（Android 直接落盘；桌面壳可忽略并只选路径）。
    pub png: Option<Vec<u8>>,
}

/// 分享图片（Android `ACTION_SEND`；桌面无此能力，返回 `unsupported`）。
#[derive(Debug, Clone)]
pub struct ShareImageRequest {
    pub png: Vec<u8>,
    pub filename: String,
}

#[derive(Debug, Clone, Default)]
pub struct ShareOutcome {
    pub shared: bool,
}

/// 打开工具宿主窗（`payload` 为 `open-tool-window` 的原始参数，桌面 `windows::open_tool_window` 直接消费）。
#[derive(Debug, Clone)]
pub struct ToolWindowRequest {
    pub payload: Value,
}

/// 拉起相机（桌面：Windows 相机应用 + 目录轮询；Android：`ACTION_IMAGE_CAPTURE`）。
#[derive(Debug, Clone, Default)]
pub struct CameraRequest {
    pub title: Option<String>,
}

// ---------------------------------------------------------------------------
// 契约
// ---------------------------------------------------------------------------

/// 壳适配层。所有方法都必须是阻塞语义（RPC 已在线程池里跑）。
pub trait HostShell: Send + Sync {
    // ---- 文件 / 图片 ----
    fn pick_files(&self, req: PickRequest) -> Result<Vec<PickedFile>, HostError>;
    fn save_file(&self, req: SaveRequest) -> Result<SaveOutcome, HostError>;
    fn save_image(&self, req: SaveImageRequest) -> Result<SaveOutcome, HostError>;
    fn share_image(&self, req: ShareImageRequest) -> Result<ShareOutcome, HostError>;

    // ---- 剪贴板 / 外链 / 通知 ----
    fn clipboard_write_text(&self, text: &str) -> Result<(), HostError>;
    fn clipboard_write_image(&self, png: &[u8]) -> Result<(), HostError>;
    fn open_external(&self, url: &str) -> Result<(), HostError>;
    fn notify(&self, payload: Value) -> Result<(), HostError>;

    // ---- 主窗 ----
    fn window_state(&self) -> Value;
    fn window_minimize(&self) -> Result<(), HostError>;
    /// 切换最大化，返回切换后的最大化状态（旧桌面壳体 RPC 返回值就是裸 bool）。
    fn window_maximize(&self) -> Result<bool, HostError>;
    /// 关闭主窗：语义由 core 决定（托盘隐藏 or 退出），壳只做「退出应用」这一半。
    /// 桌面实现需保留旧 `native::quit_app` 的完整时序（publish flush → 关辅助窗 → 350ms → exit）。
    fn quit_app(&self) -> Result<(), HostError> {
        Ok(())
    }
    fn window_close(&self) -> Result<(), HostError>;
    fn window_is_maximized(&self) -> bool;
    /// 关闭主窗时只隐藏到托盘而不退出（桌面）。
    fn hide_main_window(&self) -> Result<(), HostError> {
        self.window_minimize()
    }

    // ---- 工具宿主窗 ----
    fn open_tool_window(&self, req: ToolWindowRequest) -> Result<Value, HostError>;
    fn close_tool_window(&self, tool_id: &str) -> Result<Value, HostError>;
    fn set_tool_window_title(&self, tool_id: &str, title: &str) -> Result<(), HostError>;
    fn set_tool_window_dirty(&self, tool_id: &str, dirty: bool) -> Result<(), HostError>;
    fn confirm_tool_window_close(&self, tool_id: &str, allow: bool) -> Result<Value, HostError>;
    fn send_tool_image(&self, payload: Value) -> Result<Value, HostError>;
    fn request_tool_users(&self) -> Result<Value, HostError>;
    fn resolve_tool_users(&self, args: Value) -> Result<Value, HostError>;
    fn get_tool_window_init(&self, args: Value) -> Result<Value, HostError>;
    fn stop_background_tool(&self, tool_id: &str) -> Result<Value, HostError>;
    fn list_background_tools(&self) -> Result<Value, HostError>;

    // ---- 更新（桌面：自研 updater；Android：APK 下载 + ACTION_VIEW 安装）----
    fn check_update(&self) -> Result<Value, HostError>;
    fn download_update(&self, url: &str) -> Result<String, HostError>;
    fn install_update(&self, path: &str) -> Result<(), HostError>;
    fn update_status(&self) -> Value;
    fn is_packaged(&self) -> bool {
        true
    }

    // ---- 相机 / 角标 / 应用信息 ----
    fn launch_camera(&self, req: CameraRequest) -> Result<Option<PickedFile>, HostError>;
    fn cancel_camera(&self) -> Result<(), HostError>;
    fn set_badge_count(&self, n: i64) -> Result<(), HostError>;
    fn app_info(&self) -> Value;

    // ---- 可选钩子（有默认实现，Android 可不实现）----

    /// 事件镜像出口：`AppState::publish` 已发 core bus，桌面壳在这里 `emit_all` 给 Tauri 窗口。
    /// 默认 no-op（Android 只走 SSE，不需要）。
    fn emit_event(&self, _channel: &str, _data: &Value) {}

    /// 开机自启开关（桌面：Windows Run 注册表 / Linux autostart desktop 文件）。
    fn sync_autostart(&self, _enabled: bool) -> Result<(), HostError> {
        Ok(())
    }

    /// 前端 flush 完成（桌面 QUITTING 时真正退出进程）。
    fn app_flush_done(&self) -> Result<(), HostError> {
        Ok(())
    }

    /// 单实例唤起（第二实例 loopback `__internal-show` 进来）。
    fn show_main_window(&self) -> Result<(), HostError> {
        Ok(())
    }

    /// 壳私有 channel 兜底（桌面 `timer-float-*` / `window-start-dragging` / `window-start-resize` /
    /// `site-notice-*` 等非跨平台契约的通道）。返回 `None` 表示壳不认识该 channel。
    fn host_rpc(&self, _method: &str, _args: &Value) -> Option<Result<Value, HostError>> {
        None
    }
}

// ---------------------------------------------------------------------------
// MockShell（core 单测 / 契约测试用；`cargo test` 或 `--features mock-shell`）
// ---------------------------------------------------------------------------

/// 固定返回值的壳：记录所有调用与落盘字节，供 RPC 全表测试断言路由。
#[cfg(any(test, feature = "mock-shell"))]
pub mod mock {
    use std::sync::Mutex;

    use serde_json::{json, Value};

    use super::*;

    #[derive(Debug, Default)]
    struct MockState {
        calls: Vec<String>,
        /// 下一次 `pick_files` 的结果（`None` → 视为用户取消）。
        pick: Option<Vec<PickedFile>>,
        /// `pick_files` 的强制错误。
        pick_error: Option<HostError>,
        save_outcome: Option<SaveOutcome>,
        save_error: Option<HostError>,
        /// 已写入的（路径/名称, 字节）记录。
        written: Vec<(String, Vec<u8>)>,
        notify_payloads: Vec<Value>,
        clipboard_texts: Vec<String>,
        clipboard_images: Vec<Vec<u8>>,
        external_urls: Vec<String>,
        badge_counts: Vec<i64>,
        autostart: Vec<bool>,
        tool_payloads: Vec<Value>,
        host_rpc_calls: Vec<(String, Value)>,
        app_info: Value,
        window_state: Value,
        maximized: bool,
        packaged: bool,
    }

    /// 记录调用并返回预设值的 [`HostShell`] 实现。
    #[derive(Debug, Default)]
    pub struct MockShell {
        state: Mutex<MockState>,
    }

    impl MockShell {
        pub fn new() -> Self {
            let mut state = MockState::default();
            state.packaged = true;
            state.window_state = json!({ "visible": true, "focused": true, "minimized": false });
            state.app_info = json!({
                "version": crate::VERSION,
                "platform": crate::state::platform_name(),
                "locale": "zh-CN",
                "dataDir": "",
                "appOrigin": "",
                "toolOrigin": "",
            });
            Self {
                state: Mutex::new(state),
            }
        }

        fn lock(&self) -> std::sync::MutexGuard<'_, MockState> {
            self.state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        }

        /// 本次测试以来的方法调用名（按顺序）。
        pub fn calls(&self) -> Vec<String> {
            self.lock().calls.clone()
        }

        pub fn clear_calls(&self) {
            self.lock().calls.clear();
        }

        pub fn set_pick_files(&self, files: Vec<PickedFile>) {
            self.lock().pick = Some(files);
        }

        pub fn set_pick_error(&self, err: HostError) {
            self.lock().pick_error = Some(err);
        }

        pub fn set_save_outcome(&self, outcome: SaveOutcome) {
            self.lock().save_outcome = Some(outcome);
        }

        pub fn set_save_error(&self, err: HostError) {
            self.lock().save_error = Some(err);
        }

        pub fn set_packaged(&self, packaged: bool) {
            self.lock().packaged = packaged;
        }

        pub fn written(&self) -> Vec<(String, Vec<u8>)> {
            self.lock().written.clone()
        }

        pub fn notify_payloads(&self) -> Vec<Value> {
            self.lock().notify_payloads.clone()
        }

        pub fn clipboard_texts(&self) -> Vec<String> {
            self.lock().clipboard_texts.clone()
        }

        pub fn external_urls(&self) -> Vec<String> {
            self.lock().external_urls.clone()
        }

        pub fn host_rpc_calls(&self) -> Vec<(String, Value)> {
            self.lock().host_rpc_calls.clone()
        }

        fn record(&self, method: &str) {
            self.lock().calls.push(method.to_string());
        }
    }

    impl HostShell for MockShell {
        fn pick_files(&self, req: PickRequest) -> Result<Vec<PickedFile>, HostError> {
            self.record("pick_files");
            let mut state = self.lock();
            if let Some(err) = state.pick_error.take() {
                return Err(err);
            }
            let files = state.pick.take();
            drop(state);
            match files {
                Some(files) => Ok(files),
                None => {
                    let _ = req;
                    Err(HostError::canceled())
                }
            }
        }

        fn save_file(&self, req: SaveRequest) -> Result<SaveOutcome, HostError> {
            self.record("save_file");
            let mut state = self.lock();
            if let Some(err) = state.save_error.take() {
                return Err(err);
            }
            let source = req.source;
            let path = req.path.clone().unwrap_or_else(|| format!("/mock/{}", req.default_name));
            if let Some(outcome) = state.save_outcome.take() {
                return Ok(outcome);
            }
            match source {
                SaveSource::Bytes(bytes) => {
                    state.written.push((path.clone(), bytes));
                    let size = state.written.last().map(|(_, b)| b.len() as u64);
                    Ok(SaveOutcome {
                        saved: true,
                        path: Some(path),
                        unsupported: false,
                        size,
                    })
                }
                SaveSource::Url(url) => {
                    state.written.push((path.clone(), url.into_bytes()));
                    Ok(SaveOutcome::saved(Some(path)))
                }
                SaveSource::PickOnly => Ok(SaveOutcome::saved(Some(path))),
            }
        }

        fn save_image(&self, req: SaveImageRequest) -> Result<SaveOutcome, HostError> {
            self.record("save_image");
            let path = format!("/mock/{}", req.default_name);
            if let Some(png) = req.png {
                self.lock().written.push((path.clone(), png));
            }
            Ok(SaveOutcome::saved(Some(path)))
        }

        fn share_image(&self, _req: ShareImageRequest) -> Result<ShareOutcome, HostError> {
            self.record("share_image");
            Ok(ShareOutcome { shared: true })
        }

        fn clipboard_write_text(&self, text: &str) -> Result<(), HostError> {
            self.record("clipboard_write_text");
            self.lock().clipboard_texts.push(text.to_string());
            Ok(())
        }

        fn clipboard_write_image(&self, png: &[u8]) -> Result<(), HostError> {
            self.record("clipboard_write_image");
            self.lock().clipboard_images.push(png.to_vec());
            Ok(())
        }

        fn open_external(&self, url: &str) -> Result<(), HostError> {
            self.record("open_external");
            self.lock().external_urls.push(url.to_string());
            Ok(())
        }

        fn notify(&self, payload: Value) -> Result<(), HostError> {
            self.record("notify");
            self.lock().notify_payloads.push(payload);
            Ok(())
        }

        fn window_state(&self) -> Value {
            self.record("window_state");
            self.lock().window_state.clone()
        }

        fn window_minimize(&self) -> Result<(), HostError> {
            self.record("window_minimize");
            Ok(())
        }

        fn window_maximize(&self) -> Result<bool, HostError> {
            self.record("window_maximize");
            let mut state = self.lock();
            state.maximized = !state.maximized;
            Ok(state.maximized)
        }

        fn quit_app(&self) -> Result<(), HostError> {
            self.record("quit_app");
            Ok(())
        }

        fn window_close(&self) -> Result<(), HostError> {
            self.record("window_close");
            Ok(())
        }

        fn hide_main_window(&self) -> Result<(), HostError> {
            self.record("hide_main_window");
            Ok(())
        }

        fn window_is_maximized(&self) -> bool {
            self.record("window_is_maximized");
            self.lock().maximized
        }

        fn open_tool_window(&self, req: ToolWindowRequest) -> Result<Value, HostError> {
            self.record("open_tool_window");
            self.lock().tool_payloads.push(req.payload);
            Ok(json!({ "success": true }))
        }

        fn close_tool_window(&self, _tool_id: &str) -> Result<Value, HostError> {
            self.record("close_tool_window");
            Ok(json!({ "success": true }))
        }

        fn set_tool_window_title(&self, _tool_id: &str, _title: &str) -> Result<(), HostError> {
            self.record("set_tool_window_title");
            Ok(())
        }

        fn set_tool_window_dirty(&self, _tool_id: &str, _dirty: bool) -> Result<(), HostError> {
            self.record("set_tool_window_dirty");
            Ok(())
        }

        fn confirm_tool_window_close(
            &self,
            _tool_id: &str,
            _allow: bool,
        ) -> Result<Value, HostError> {
            self.record("confirm_tool_window_close");
            Ok(json!({ "success": true }))
        }

        fn send_tool_image(&self, payload: Value) -> Result<Value, HostError> {
            self.record("send_tool_image");
            self.lock().tool_payloads.push(payload);
            Ok(json!({ "success": true }))
        }

        fn request_tool_users(&self) -> Result<Value, HostError> {
            self.record("request_tool_users");
            Ok(json!({ "success": true }))
        }

        fn resolve_tool_users(&self, _args: Value) -> Result<Value, HostError> {
            self.record("resolve_tool_users");
            Ok(json!({ "success": true }))
        }

        fn get_tool_window_init(&self, _args: Value) -> Result<Value, HostError> {
            self.record("get_tool_window_init");
            Ok(json!({ "success": true, "settings": {} }))
        }

        fn stop_background_tool(&self, _tool_id: &str) -> Result<Value, HostError> {
            self.record("stop_background_tool");
            Ok(json!({ "success": true }))
        }

        fn list_background_tools(&self) -> Result<Value, HostError> {
            self.record("list_background_tools");
            Ok(json!({ "success": true, "tools": [] }))
        }

        fn check_update(&self) -> Result<Value, HostError> {
            self.record("check_update");
            Ok(json!({ "status": "not-packaged" }))
        }

        fn download_update(&self, _url: &str) -> Result<String, HostError> {
            self.record("download_update");
            Ok("/mock/update".to_string())
        }

        fn install_update(&self, _path: &str) -> Result<(), HostError> {
            self.record("install_update");
            Ok(())
        }

        fn update_status(&self) -> Value {
            self.record("update_status");
            json!({ "status": "idle" })
        }

        fn is_packaged(&self) -> bool {
            self.lock().packaged
        }

        fn launch_camera(&self, _req: CameraRequest) -> Result<Option<PickedFile>, HostError> {
            self.record("launch_camera");
            Ok(Some(PickedFile {
                name: "camera.png".to_string(),
                path: "/mock/camera.png".to_string(),
                size: 4,
                data_base64: "iVBORw0KGgo=".to_string(),
                mime: "image/png".to_string(),
                source: Some(PickedSource::Camera),
            }))
        }

        fn cancel_camera(&self) -> Result<(), HostError> {
            self.record("cancel_camera");
            Ok(())
        }

        fn set_badge_count(&self, n: i64) -> Result<(), HostError> {
            self.record("set_badge_count");
            self.lock().badge_counts.push(n);
            Ok(())
        }

        fn app_info(&self) -> Value {
            self.record("app_info");
            self.lock().app_info.clone()
        }

        fn emit_event(&self, channel: &str, _data: &Value) {
            self.lock().calls.push(format!("emit_event:{channel}"));
        }

        fn sync_autostart(&self, enabled: bool) -> Result<(), HostError> {
            self.record("sync_autostart");
            self.lock().autostart.push(enabled);
            Ok(())
        }

        fn app_flush_done(&self) -> Result<(), HostError> {
            self.record("app_flush_done");
            Ok(())
        }

        fn show_main_window(&self) -> Result<(), HostError> {
            self.record("show_main_window");
            Ok(())
        }

        fn host_rpc(&self, method: &str, args: &Value) -> Option<Result<Value, HostError>> {
            self.record("host_rpc");
            self.lock().host_rpc_calls.push((method.to_string(), args.clone()));
            match method {
                "timer-float-open" | "timer-float-close" | "window-start-dragging"
                | "window-start-resize" | "site-notice-sync" | "__internal-show" => {
                    Some(Ok(json!({ "success": true })))
                }
                _ => None,
            }
        }
    }
}

#[cfg(any(test, feature = "mock-shell"))]
pub use mock::MockShell;

// ---------------------------------------------------------------------------
// NullShell：无能力壳（桌面集成测试等只需要 AppState、不触发壳动作的场景）
// ---------------------------------------------------------------------------

/// 所有壳动作都返回 `unsupported` / 取消的壳；事件镜像 no-op。
#[derive(Debug, Default, Clone, Copy)]
pub struct NullShell;

impl HostShell for NullShell {
    fn pick_files(&self, _req: PickRequest) -> Result<Vec<PickedFile>, HostError> {
        Err(HostError::canceled())
    }

    fn save_file(&self, _req: SaveRequest) -> Result<SaveOutcome, HostError> {
        Err(HostError::unsupported("NullShell 不支持保存文件"))
    }

    fn save_image(&self, _req: SaveImageRequest) -> Result<SaveOutcome, HostError> {
        Err(HostError::unsupported("NullShell 不支持保存图片"))
    }

    fn share_image(&self, _req: ShareImageRequest) -> Result<ShareOutcome, HostError> {
        Err(HostError::unsupported("NullShell 不支持分享"))
    }

    fn clipboard_write_text(&self, _text: &str) -> Result<(), HostError> {
        Err(HostError::unsupported("NullShell 不支持剪贴板"))
    }

    fn clipboard_write_image(&self, _png: &[u8]) -> Result<(), HostError> {
        Err(HostError::unsupported("NullShell 不支持剪贴板"))
    }

    fn open_external(&self, _url: &str) -> Result<(), HostError> {
        Err(HostError::unsupported("NullShell 不支持打开外链"))
    }

    fn notify(&self, _payload: Value) -> Result<(), HostError> {
        Ok(())
    }

    fn window_state(&self) -> Value {
        serde_json::json!({ "visible": true, "focused": false, "minimized": false })
    }

    fn window_minimize(&self) -> Result<(), HostError> {
        Ok(())
    }

    fn window_maximize(&self) -> Result<bool, HostError> {
        Ok(false)
    }

    fn window_close(&self) -> Result<(), HostError> {
        Ok(())
    }

    fn window_is_maximized(&self) -> bool {
        false
    }

    fn open_tool_window(&self, _req: ToolWindowRequest) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn close_tool_window(&self, _tool_id: &str) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn set_tool_window_title(&self, _tool_id: &str, _title: &str) -> Result<(), HostError> {
        Ok(())
    }

    fn set_tool_window_dirty(&self, _tool_id: &str, _dirty: bool) -> Result<(), HostError> {
        Ok(())
    }

    fn confirm_tool_window_close(&self, _tool_id: &str, _allow: bool) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn send_tool_image(&self, _payload: Value) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn request_tool_users(&self) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn resolve_tool_users(&self, _args: Value) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn get_tool_window_init(&self, _args: Value) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn stop_background_tool(&self, _tool_id: &str) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn list_background_tools(&self) -> Result<Value, HostError> {
        Err(HostError::unsupported("NullShell 不支持工具窗"))
    }

    fn check_update(&self) -> Result<Value, HostError> {
        Ok(serde_json::json!({ "status": "not-packaged" }))
    }

    fn download_update(&self, _url: &str) -> Result<String, HostError> {
        Err(HostError::unsupported("NullShell 不支持更新下载"))
    }

    fn install_update(&self, _path: &str) -> Result<(), HostError> {
        Err(HostError::unsupported("NullShell 不支持更新安装"))
    }

    fn update_status(&self) -> Value {
        serde_json::json!({ "status": "idle" })
    }

    fn is_packaged(&self) -> bool {
        false
    }

    fn launch_camera(&self, _req: CameraRequest) -> Result<Option<PickedFile>, HostError> {
        Ok(None)
    }

    fn cancel_camera(&self) -> Result<(), HostError> {
        Ok(())
    }

    fn set_badge_count(&self, _count: i64) -> Result<(), HostError> {
        Ok(())
    }

    fn app_info(&self) -> Value {
        serde_json::json!({
            "version": crate::VERSION,
            "platform": crate::state::platform_name(),
        })
    }
}
