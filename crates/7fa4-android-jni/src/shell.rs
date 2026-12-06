//! Android 侧 [`HostShell`]：JSON over JNI 转发到 Kotlin `NativeBridge.shellCall`。
//!
//! 契约（docs/android-design.md §5.1/§5.2）：
//! - 每个壳方法 = 一个 `name` + 一个 JSON payload，Kotlin 返回统一 envelope
//!   `{"ok":true,"data":…}` 或 `{"ok":false,"error":{"code","message"}}`；
//! - Kotlin 侧可阻塞等待用户交互（SAF/相机/分享面板），因此 Rust 在独立 attach 线程上等待；
//! - 默认超时 15s、交互类（选文件/保存/分享/相机/安装）120s，超时映射 `HostError{code:"timeout"}`。

use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chat7fa4_core::shell::{
    CameraRequest, HostError, HostShell, PickKind, PickRequest, PickedFile, PickedSource,
    SaveImageRequest, SaveOutcome, SaveRequest, SaveSource, ShareImageRequest, ShareOutcome,
    ToolWindowRequest,
};
use jni::objects::{JString, JValue};
use jni::JavaVM;
use serde_json::{json, Value};

/// 普通壳方法超时（窗口状态/剪贴板/通知/badge 等）。
const NORMAL_TIMEOUT: Duration = Duration::from_secs(15);
/// 需要用户交互的壳方法超时（SAF 选择器、分享面板、相机、安装确认）。
const INTERACTIVE_TIMEOUT: Duration = Duration::from_secs(120);

/// 通过 JNI 调 Kotlin 壳的 [`HostShell`] 实现。字段只有 JavaVM（无状态、可跨线程）。
pub struct AndroidShell {
    vm: Arc<JavaVM>,
}

impl AndroidShell {
    pub fn new(vm: Arc<JavaVM>) -> Self {
        Self { vm }
    }

    /// 调用 Kotlin `NativeBridge.shellCall(name, payloadJson)` 并解析 envelope。
    fn call(&self, name: &str, payload: Value, timeout: Duration) -> Result<Value, HostError> {
        let vm = self.vm.clone();
        let method = name.to_string();
        let payload_text = payload.to_string();
        let (tx, rx) = mpsc::channel::<Result<Value, HostError>>();
        std::thread::Builder::new()
            .name(format!("7fa4-shell-{name}"))
            .spawn(move || {
                let _ = tx.send(call_blocking(&vm, &method, &payload_text));
            })
            .map_err(|err| HostError::internal(format!("创建 JNI 调用线程失败: {err}")))?;

        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(HostError::new(
                "timeout",
                format!("壳调用 {} 超时（{}s）", name, timeout.as_secs()),
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(HostError::internal(format!("壳调用 {} 线程异常退出", name)))
            }
        }
    }

    fn call_ok(&self, name: &str, payload: Value, timeout: Duration) -> Result<(), HostError> {
        self.call(name, payload, timeout).map(|_| ())
    }
}

impl HostShell for AndroidShell {
    // ---- 文件 / 图片 ----

    fn pick_files(&self, req: PickRequest) -> Result<Vec<PickedFile>, HostError> {
        let method = match req.kind {
            PickKind::File => "select-file",
            PickKind::Image => "select-image",
        };
        let payload = json!({
            "title": req.title,
            "extensions": req.extensions,
            "multiple": req.multiple,
        });
        let data = self.call(method, payload, INTERACTIVE_TIMEOUT)?;
        if is_canceled(&data) {
            return Err(HostError::canceled());
        }
        let values: Vec<Value> = if let Some(files) = data.get("files").and_then(Value::as_array) {
            files.clone()
        } else if let Some(array) = data.as_array() {
            array.clone()
        } else {
            vec![data]
        };
        let picked: Vec<PickedFile> = values.iter().filter_map(picked_from_value).collect();
        if picked.is_empty() {
            return Err(HostError::canceled());
        }
        Ok(picked)
    }

    fn save_file(&self, req: SaveRequest) -> Result<SaveOutcome, HostError> {
        match req.source {
            SaveSource::Bytes(bytes) => {
                self.save_bytes(&req.default_name, bytes, "application/octet-stream", req.title)
            }
            SaveSource::Url(url) => {
                let data = self.call(
                    "download-url",
                    json!({ "url": url, "suggestedName": req.default_name }),
                    INTERACTIVE_TIMEOUT,
                )?;
                Ok(outcome_from_value(&data))
            }
            // 桌面「先选路径、稍后渲染再写」的旧流程；Android 用 save_image 一步落盘。
            SaveSource::PickOnly => Ok(SaveOutcome::unsupported()),
        }
    }

    fn save_image(&self, req: SaveImageRequest) -> Result<SaveOutcome, HostError> {
        let Some(png) = req.png else {
            return Ok(SaveOutcome::unsupported());
        };
        self.save_bytes(&req.default_name, png, "image/png", req.title)
    }

    fn share_image(&self, req: ShareImageRequest) -> Result<ShareOutcome, HostError> {
        let payload = json!({
            "base64Data": B64.encode(&req.png),
            "filename": req.filename,
        });
        let data = self.call("share-image", payload, INTERACTIVE_TIMEOUT)?;
        Ok(ShareOutcome {
            shared: data.get("shared").and_then(Value::as_bool).unwrap_or(true),
        })
    }

    // ---- 剪贴板 / 外链 / 通知 ----

    fn clipboard_write_text(&self, text: &str) -> Result<(), HostError> {
        self.call_ok("clipboard-write-text", json!({ "text": text }), NORMAL_TIMEOUT)
    }

    fn clipboard_write_image(&self, png: &[u8]) -> Result<(), HostError> {
        self.call_ok(
            "clipboard-write-image",
            json!({ "base64Data": B64.encode(png) }),
            NORMAL_TIMEOUT,
        )
    }

    fn open_external(&self, url: &str) -> Result<(), HostError> {
        self.call_ok("open-external", json!({ "url": url }), NORMAL_TIMEOUT)
    }

    fn notify(&self, payload: Value) -> Result<(), HostError> {
        self.call_ok("notify", payload, NORMAL_TIMEOUT)
    }

    // ---- 主窗 ----

    fn window_state(&self) -> Value {
        self.call("get-window-state", json!({}), NORMAL_TIMEOUT)
            .unwrap_or_else(|err| json!({ "visible": true, "focused": true, "minimized": false, "error": err.message }))
    }

    fn window_minimize(&self) -> Result<(), HostError> {
        self.call_ok("window-minimize", json!({}), NORMAL_TIMEOUT)
    }

    fn window_maximize(&self) -> Result<bool, HostError> {
        let data = self.call("window-maximize", json!({}), NORMAL_TIMEOUT)?;
        Ok(data
            .get("maximized")
            .and_then(Value::as_bool)
            .or_else(|| data.as_bool())
            .unwrap_or(false))
    }

    fn window_close(&self) -> Result<(), HostError> {
        self.call_ok("window-close", json!({}), NORMAL_TIMEOUT)
    }

    fn quit_app(&self) -> Result<(), HostError> {
        // Android：结束 Activity 即退出；进程由系统回收（前台服务已在退出前 stop）。
        self.call_ok("window-close", json!({}), NORMAL_TIMEOUT)
    }

    fn window_is_maximized(&self) -> bool {
        // Android 窗口由系统管理，无最大化语义（与 Kotlin windowMaximize 一致）。
        false
    }

    // ---- 工具宿主窗 ----

    fn open_tool_window(&self, req: ToolWindowRequest) -> Result<Value, HostError> {
        self.call("open-tool-window", req.payload, INTERACTIVE_TIMEOUT)
    }

    fn close_tool_window(&self, tool_id: &str) -> Result<Value, HostError> {
        self.call("close-tool-window", json!({ "toolId": tool_id }), NORMAL_TIMEOUT)
    }

    fn set_tool_window_title(&self, tool_id: &str, title: &str) -> Result<(), HostError> {
        self.call_ok(
            "set-tool-window-title",
            json!({ "toolId": tool_id, "title": title }),
            NORMAL_TIMEOUT,
        )
    }

    fn set_tool_window_dirty(&self, tool_id: &str, dirty: bool) -> Result<(), HostError> {
        self.call_ok(
            "set-tool-window-dirty",
            json!({ "toolId": tool_id, "dirty": dirty }),
            NORMAL_TIMEOUT,
        )
    }

    fn confirm_tool_window_close(&self, tool_id: &str, allow: bool) -> Result<Value, HostError> {
        self.call(
            "confirm-tool-window-close",
            json!({ "toolId": tool_id, "allow": allow }),
            NORMAL_TIMEOUT,
        )
    }

    fn send_tool_image(&self, payload: Value) -> Result<Value, HostError> {
        self.call("send-tool-image", payload, NORMAL_TIMEOUT)
    }

    fn request_tool_users(&self) -> Result<Value, HostError> {
        self.call("request-tool-users", json!({}), NORMAL_TIMEOUT)
    }

    fn resolve_tool_users(&self, args: Value) -> Result<Value, HostError> {
        self.call("resolve-tool-users", args, NORMAL_TIMEOUT)
    }

    fn get_tool_window_init(&self, args: Value) -> Result<Value, HostError> {
        self.call("get-tool-window-init", args, NORMAL_TIMEOUT)
    }

    fn stop_background_tool(&self, _tool_id: &str) -> Result<Value, HostError> {
        // Android 工具窗口是独立 Activity，退出即停，无后台工具概念。
        Ok(json!({ "success": true, "stopped": false }))
    }

    fn list_background_tools(&self) -> Result<Value, HostError> {
        Ok(json!({ "tools": [] }))
    }

    // ---- 更新 ----

    fn check_update(&self) -> Result<Value, HostError> {
        self.call("check-update", json!({}), INTERACTIVE_TIMEOUT)
    }

    fn download_update(&self, url: &str) -> Result<String, HostError> {
        let data = self.call("download-update", json!({ "url": url }), INTERACTIVE_TIMEOUT)?;
        data.get("path")
            .or_else(|| data.get("filePath"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| HostError::internal("download-update 未返回 APK 路径"))
    }

    fn install_update(&self, path: &str) -> Result<(), HostError> {
        self.call_ok("install-update", json!({ "path": path }), INTERACTIVE_TIMEOUT)
    }

    fn update_status(&self) -> Value {
        self.call("update-status", json!({}), NORMAL_TIMEOUT)
            .unwrap_or_else(|err| json!({ "status": "error", "error": err.message }))
    }

    fn is_packaged(&self) -> bool {
        true
    }

    // ---- 相机 / 角标 / 应用信息 ----

    fn launch_camera(&self, req: CameraRequest) -> Result<Option<PickedFile>, HostError> {
        let data = self.call("launch-camera", json!({ "title": req.title }), INTERACTIVE_TIMEOUT)?;
        if is_canceled(&data) {
            return Ok(None);
        }
        let mut file = picked_from_value(&data)
            .ok_or_else(|| HostError::internal("launch-camera 返回格式异常"))?;
        file.source = Some(PickedSource::Camera);
        Ok(Some(file))
    }

    fn cancel_camera(&self) -> Result<(), HostError> {
        self.call_ok("cancel-camera", json!({}), NORMAL_TIMEOUT)
    }

    fn set_badge_count(&self, n: i64) -> Result<(), HostError> {
        self.call_ok("set-badge-count", json!({ "count": n }), NORMAL_TIMEOUT)
    }

    fn app_info(&self) -> Value {
        self.call("app-info", json!({}), NORMAL_TIMEOUT)
            .unwrap_or_else(|err| json!({ "platform": "android", "error": err.message }))
    }
}

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

impl AndroidShell {
    fn save_bytes(
        &self,
        default_name: &str,
        bytes: Vec<u8>,
        mime: &str,
        title: Option<String>,
    ) -> Result<SaveOutcome, HostError> {
        let data = self.call(
            "save-file-to",
            json!({
                "base64Data": B64.encode(bytes),
                "suggestedName": default_name,
                "mime": mime,
                "title": title,
            }),
            INTERACTIVE_TIMEOUT,
        )?;
        if is_canceled(&data) {
            return Err(HostError::canceled());
        }
        Ok(outcome_from_value(&data))
    }
}

fn call_blocking(vm: &JavaVM, name: &str, payload: &str) -> Result<Value, HostError> {
    let mut env = vm
        .attach_current_thread()
        .map_err(|err| HostError::internal(format!("attach JNI 线程失败: {err}")))?;
    let name_js = env
        .new_string(name)
        .map_err(|err| HostError::internal(format!("构造 method 字符串失败: {err}")))?;
    let payload_js = env
        .new_string(payload)
        .map_err(|err| HostError::internal(format!("构造 payload 字符串失败: {err}")))?;

    // 必须用 JNI_OnLoad 缓存的全局引用调静态方法：本线程没有 Java 栈帧，
    // 若传类名字符串（FindClass）会走 bootstrap classloader 找不到 App 的类。
    let class = crate::bridge_class().ok_or_else(|| {
        HostError::internal("NativeBridge 类未缓存（JNI_OnLoad 未找到 class）")
    })?;

    let output = env
        .call_static_method(
            class,
            "shellCall",
            "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
            &[JValue::Object(&name_js), JValue::Object(&payload_js)],
        )
        .map_err(|err| {
            // 清掉 pending 异常，避免 attach 线程 detach 时被 JVM 判为未捕获异常杀进程。
            let _ = env.exception_clear();
            HostError::internal(format!("JNI 调用 shellCall({name}) 失败: {err}"))
        })?;

    let object = output
        .l()
        .map_err(|err| HostError::internal(format!("shellCall 返回对象异常: {err}")))?;
    if object.is_null() {
        return Err(HostError::new(
            "unavailable",
            format!("Kotlin 壳返回 null（Activity 未 attach？name={name}）"),
        ));
    }
    let raw: String = env
        .get_string(&JString::from(object))
        .map_err(|err| {
            let _ = env.exception_clear();
            HostError::internal(format!("读取 shellCall 返回字符串失败: {err}"))
        })?
        .into();
    parse_envelope(&raw)
}

fn parse_envelope(raw: &str) -> Result<Value, HostError> {
    let value: Value = serde_json::from_str(raw).map_err(|err| {
        HostError::internal(format!("Kotlin 壳返回非法 JSON: {err}（{}）", truncate(raw, 200)))
    })?;
    if value.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(value.get("data").cloned().unwrap_or(Value::Null))
    } else {
        let error = value.get("error");
        let code = error
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("internal");
        let message = error
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("壳调用失败")
            .to_string();
        Err(host_error(code, message))
    }
}

fn host_error(code: &str, message: String) -> HostError {
    match code {
        "canceled" => HostError {
            code: "canceled",
            message,
            canceled: true,
        },
        "unsupported" => HostError::new("unsupported", message),
        "denied" => HostError::new("denied", message),
        "invalid_args" => HostError::new("invalid_args", message),
        "not_found" => HostError::new("not_found", message),
        "timeout" => HostError::new("timeout", message),
        "unavailable" => HostError::new("unavailable", message),
        _ => HostError::internal(message),
    }
}

fn is_canceled(data: &Value) -> bool {
    data.get("canceled").and_then(Value::as_bool) == Some(true)
}

fn picked_from_value(value: &Value) -> Option<PickedFile> {
    let obj = value.as_object()?;
    let name = obj.get("name").and_then(Value::as_str).unwrap_or("");
    let path = obj.get("path").and_then(Value::as_str).unwrap_or("");
    if name.is_empty() && path.is_empty() {
        return None;
    }
    Some(PickedFile {
        name: name.to_string(),
        path: path.to_string(),
        size: obj
            .get("size")
            .and_then(Value::as_u64)
            .or_else(|| obj.get("size").and_then(Value::as_i64).map(|n| n.max(0) as u64))
            .unwrap_or(0),
        data_base64: obj
            .get("data_base64")
            .or_else(|| obj.get("dataBase64"))
            .or_else(|| obj.get("data"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        mime: obj.get("mime").and_then(Value::as_str).unwrap_or("").to_string(),
        source: Some(PickedSource::Picker),
    })
}

fn outcome_from_value(value: &Value) -> SaveOutcome {
    let saved = value
        .get("saved")
        .and_then(Value::as_bool)
        .or_else(|| value.get("success").and_then(Value::as_bool))
        .unwrap_or(false);
    let path = value
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_string);
    let unsupported = value
        .get("unsupported")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let size = value.get("size").and_then(Value::as_u64);
    SaveOutcome {
        saved,
        path,
        unsupported,
        size,
    }
}

fn truncate(raw: &str, max: usize) -> String {
    if raw.len() <= max {
        raw.to_string()
    } else {
        let mut cut = max;
        while !raw.is_char_boundary(cut) {
            cut -= 1;
        }
        format!("{}…", &raw[..cut])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ok_envelope() {
        let value = parse_envelope(r#"{"ok":true,"data":{"a":1}}"#).unwrap();
        assert_eq!(value["a"], json!(1));
    }

    #[test]
    fn parse_canceled_envelope() {
        let err = parse_envelope(r#"{"ok":false,"error":{"code":"canceled","message":"用户取消"}}"#)
            .unwrap_err();
        assert!(err.canceled);
        assert_eq!(err.code, "canceled");
    }

    #[test]
    fn parse_invalid_json_is_internal() {
        let err = parse_envelope("not-json").unwrap_err();
        assert_eq!(err.code, "internal");
    }

    #[test]
    fn picked_file_alias_mapping() {
        let value = json!({
            "name": "a.png",
            "path": "content://x/a.png",
            "size": 12,
            "dataBase64": "aGVsbG8=",
            "mime": "image/png"
        });
        let file = picked_from_value(&value).unwrap();
        assert_eq!(file.name, "a.png");
        assert_eq!(file.size, 12);
        assert_eq!(file.data_base64, "aGVsbG8=");
        assert_eq!(file.source, Some(PickedSource::Picker));
    }

    #[test]
    fn save_outcome_mapping() {
        let value = json!({ "saved": true, "path": "/x/y", "size": 3 });
        let outcome = outcome_from_value(&value);
        assert!(outcome.saved);
        assert_eq!(outcome.path.as_deref(), Some("/x/y"));
        assert_eq!(outcome.size, Some(3));
    }
}
