//! 原生能力：主窗控制 / 剪贴板 / 通知 / 文件对话框 / 外链 / 摄像头降级 / 拖出降级 /
//! 单实例 / 自启 / 辅助窗与工具窗的 RPC 入口。
//!
//! 入口是 `dispatch`：`rpc.rs` 的 `fallback()` 在自带 channel 与 tools/updater 之后调用本模块，
//! 返回 `Some` 表示本模块处理（`None` 表示不认识、继续走「未实现/未知」逻辑）。
//!
//! 约束：
//! - 不碰 GTK 主线程：RPC 在 axum 的 `spawn_blocking` 线程里跑；窗口操作走 Tauri 的线程安全方法，
//!   文件对话框用 `tauri::api::dialog::blocking`（Linux 上它自己把 rfd 调用 invote 到 glib 主上下文）。
//! - 不开 tray（v1 tray 静态链接 libayatana-appindicator3，学生机可能缺 .so）：关闭主窗 = 隐藏。
//! - 降级：start-file-drag no-op、摄像头仅返回旧桌面壳 Linux 的提示文案、站内通知窗无「全工作区」。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Window};

use crate::rpc::RpcResult;
use crate::state::{AppState, WindowState};

const NOTIF_APP_NAME: &str = "7FA4 Chat";

static APP: OnceLock<AppHandle> = OnceLock::new();
/// 以 `--autostart` 启动且开启「最小化到托盘」时，主窗初始不显示（main.rs 的延迟显示线程读它）。
static START_HIDDEN: AtomicBool = AtomicBool::new(false);

/// 设置全局 AppHandle（main.rs 在 `setup` 里最先调用）。
pub fn init(app: AppHandle) {
    #[cfg(target_os = "windows")]
    ensure_notification_identity();
    let _ = APP.set(app);
}

/// Windows 未打包应用的 Toast 必须先在 `HKCU\Software\Classes\AppUserModelId\<id>` 注册身份，
/// 否则 `ToastNotificationManager::Show()` 返回成功但通知不显示（本安装包不依赖 NSIS 写快捷方式
/// AUMID，每次启动幂等补齐；与 `main.rs` 的 `SetCurrentProcessExplicitAppUserModelID` 搭配）。
#[cfg(target_os = "windows")]
pub fn ensure_notification_identity() {
    const APP_ID: &str = "com.forfof.chat7fa4";
    let hkcu = winreg::HKCU;
    let Ok((key, _)) = hkcu.create_subkey(format!(r"Software\Classes\AppUserModelId\{APP_ID}")) else {
        return;
    };
    let _ = key.set_value("DisplayName", &NOTIF_APP_NAME);
    let _ = key.set_value("IconBackgroundColor", &"0");
    if let Ok(exe) = std::env::current_exe() {
        let _ = key.set_value("IconUri", &exe.to_string_lossy().into_owned());
    }
}

pub fn app_handle() -> Option<AppHandle> {
    APP.get().cloned()
}

pub fn shared() -> Option<Arc<AppState>> {
    let app = APP.get()?;
    app.try_state::<Arc<AppState>>().map(|state| state.inner().clone())
}

pub fn set_start_hidden(hidden: bool) {
    START_HIDDEN.store(hidden, Ordering::Relaxed);
}

pub fn start_hidden() -> bool {
    START_HIDDEN.load(Ordering::Relaxed)
}

// ---------------------------------------------------------------------------
// 参数与响应工具
// ---------------------------------------------------------------------------

/// 取命名参数：shim 发 `{ paramName: value }`；兼容位置参数数组与直接传值。
///
/// 真实调用方有两类：
/// * bridge（渲染层）总是发**位置参数数组**，如 `openExternal(url)` → `args=[url]`；
/// * shim / 兼容脚本 / curl 可能发命名对象，如 `{ "cfg": {...} }`。
///
/// 数组里若元素本身是命名对象（`[{"cfg":{...}}]`，smoke.sh 常用），也一并展开。
pub fn arg<'a>(args: &'a Value, key: &str, index: usize) -> Option<&'a Value> {
    if let Some(value) = named(args, key) {
        return Some(value);
    }
    let item = args.as_array()?.get(index)?;
    named(item, key).or(Some(item))
}

/// 在对象里按 key / 旧桌面壳式别名取值。
pub fn named<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    let object = value.as_object()?;
    if let Some(found) = object.get(key) {
        return Some(found);
    }
    for alias in aliases(key) {
        if let Some(found) = object.get(*alias) {
            return Some(found);
        }
    }
    None
}

pub fn aliases(key: &str) -> &'static [&'static str] {
    match key {
        "base64Data" => &["dataB64", "data", "base64"],
        "filePath" => &["path"],
        "text" => &["payload"],
        _ => &[],
    }
}

pub fn arg_str(args: &Value, key: &str, index: usize) -> Option<String> {
    let value = arg(args, key, index)?;
    value.as_str().map(str::to_string)
}

pub fn arg_bool(args: &Value, key: &str, index: usize) -> Option<bool> {
    arg(args, key, index).and_then(Value::as_bool)
}

pub fn arg_f64(args: &Value, key: &str, index: usize) -> Option<f64> {
    let value = arg(args, key, index)?;
    value
        .as_f64()
        .or_else(|| value.as_i64().map(|number| number as f64))
}

pub fn success(value: Value) -> RpcResult {
    Ok(value)
}

pub fn failure(message: impl Into<String>) -> RpcResult {
    Ok(json!({ "success": false, "error": message.into() }))
}

// ---------------------------------------------------------------------------
// 主窗控制
// ---------------------------------------------------------------------------

pub fn main_window() -> Option<Window> {
    APP.get()?.get_window("main")
}

pub fn refresh_main_state(state: &AppState) {
    let Some(window) = main_window() else {
        return;
    };
    state.set_window_state(WindowState {
        visible: window.is_visible().unwrap_or(false),
        focused: window.is_focused().unwrap_or(false),
        minimized: window.is_minimized().unwrap_or(false),
    });
}

pub fn publish_main_window_state(state: &AppState) {
    refresh_main_state(state);
    state.publish_window_state();
}

pub fn show_main_window() {
    if let Some(window) = main_window() {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(state) = shared() {
            publish_main_window_state(&state);
        }
    }
}

pub fn hide_main_window(state: &AppState) {
    // 旧桌面壳 语义：关闭 = 隐藏（没有托盘，隐藏后靠单实例唤起/通知点击找回）。
    state.publish("app-flush-before-close", json!({}));
    if let Some(window) = main_window() {
        let _ = window.hide();
    }
    state.set_window_state(WindowState {
        visible: false,
        focused: false,
        minimized: false,
    });
    state.publish_window_state();
}

pub fn window_minimize(state: &AppState) -> RpcResult {
    if let Some(window) = main_window() {
        let _ = window.minimize();
        std::thread::sleep(Duration::from_millis(20));
    }
    publish_main_window_state(state);
    success(Value::Bool(true))
}

/// frameless 窗口的标题栏拖拽：WebKitGTK 不支持 `-webkit-app-region: drag`
/// （旧桌面壳 Chromium 支持），改由 shim 监听拖拽区后调这里，走 Tauri 的原生拖动。
pub fn window_start_dragging(args: &Value) -> RpcResult {
    let label = args
        .get("win")
        .and_then(|value| value.as_str())
        .unwrap_or("main");
    let Some(app) = app_handle() else {
        return failure("窗口未就绪");
    };
    let Some(window) = app
        .get_window(label)
        .or_else(|| app.get_window("main"))
    else {
        return failure("窗口未就绪");
    };
    match window.start_dragging() {
        Ok(()) => success(Value::Bool(true)),
        Err(error) => failure(format!("开始拖动失败: {error}")),
    }
}

/// frameless 窗口的边缘缩放：shim 捕获边缘 mousedown 后调这里，交给系统缩放循环。
/// 最大化时退化为拖动 —— 主流桌面习惯是「从最大化窗口顶部拖动 = 还原并移动」，
/// 这时还按缩放处理会让窗口弹回还原尺寸并卡住。
pub fn window_start_resize(args: &Value) -> RpcResult {
    let dir = args
        .get("dir")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let label = args
        .get("win")
        .and_then(|value| value.as_str())
        .unwrap_or("main");
    let Some(app) = app_handle() else {
        return failure("窗口未就绪");
    };
    let Some(window) = app.get_window(label).or_else(|| app.get_window("main")) else {
        return failure("窗口未就绪");
    };
    // 方向先校验，避免把 "north" 这类拼写错误当成"不支持"。
    if !crate::interaction::is_valid_dir(&dir) {
        return failure(format!("未知缩放方向: {dir}"));
    }
    if window.is_maximized().unwrap_or(false) && dir.starts_with('n') {
        return match window.start_dragging() {
            Ok(()) => success(Value::Bool(true)),
            Err(error) => failure(format!("开始拖动失败: {error}")),
        };
    }
    match crate::interaction::start_resize(&window, &dir) {
        Ok(()) => success(Value::Bool(true)),
        Err(error) => failure(format!("开始缩放失败: {error}")),
    }
}

pub fn window_maximize(state: &AppState) -> RpcResult {
    let Some(window) = main_window() else {
        return failure("主窗口未就绪");
    };
    let maximized = window.is_maximized().unwrap_or(false);
    let _ = if maximized {
        window.unmaximize()
    } else {
        window.maximize()
    };
    std::thread::sleep(Duration::from_millis(20));
    let now = window.is_maximized().unwrap_or(!maximized);
    if state.set_maximized(now) {
        state.publish("window-maximized", json!(now));
    }
    publish_main_window_state(state);
    success(Value::Bool(now))
}

pub fn window_close(state: &AppState) -> RpcResult {
    if should_minimize_to_tray(state) {
        hide_main_window(state);
    } else {
        quit_app();
    }
    success(Value::Bool(true))
}

pub fn window_is_maximized(state: &AppState) -> RpcResult {
    let value = match main_window() {
        Some(window) => window.is_maximized().unwrap_or_else(|_| state.is_maximized()),
        None => state.is_maximized(),
    };
    success(Value::Bool(value))
}

pub fn get_window_state(state: &AppState) -> RpcResult {
    if let Some(window) = main_window() {
        state.set_window_state(WindowState {
            visible: window.is_visible().unwrap_or(false),
            focused: window.is_focused().unwrap_or(false),
            minimized: window.is_minimized().unwrap_or(false),
        });
    }
    success(state.window_state().to_json())
}

// ---------------------------------------------------------------------------
// 剪贴板
// ---------------------------------------------------------------------------

pub fn clipboard_write_text(args: &Value) -> RpcResult {
    let text = arg_str(args, "text", 0).unwrap_or_default();
    let mut clipboard = match arboard::Clipboard::new() {
        Ok(clipboard) => clipboard,
        Err(err) => return failure(format!("剪贴板不可用: {err}")),
    };
    match clipboard.set_text(text) {
        Ok(()) => success(json!({ "success": true })),
        Err(err) => failure(format!("写入剪贴板失败: {err}")),
    }
}

pub fn clipboard_write_image(args: &Value) -> RpcResult {
    let raw = arg_str(args, "base64Data", 0).unwrap_or_default();
    let bytes = match decode_base64(&raw) {
        Some(bytes) if !bytes.is_empty() => bytes,
        Some(_) => return success(json!({ "success": false })),
        None => return failure("图片数据无效"),
    };
    let (width, height, rgba) = match decode_png_rgba(&bytes) {
        Ok(value) => value,
        Err(err) => return failure(err),
    };
    let mut clipboard = match arboard::Clipboard::new() {
        Ok(clipboard) => clipboard,
        Err(err) => return failure(format!("剪贴板不可用: {err}")),
    };
    let image = arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: std::borrow::Cow::Owned(rgba),
    };
    match clipboard.set_image(image) {
        Ok(()) => success(json!({ "success": true })),
        Err(err) => failure(format!("写入剪贴板图片失败: {err}")),
    }
}

pub fn decode_png_rgba(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    let mut reader = decoder.read_info().map_err(|err| format!("PNG 解析失败: {err}"))?;
    let mut buffer = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buffer)
        .map_err(|err| format!("PNG 解码失败: {err}"))?;
    let data = &buffer[..info.buffer_size()];
    let rgba = match info.color_type {
        png::ColorType::Rgba => data.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((info.width * info.height * 4) as usize);
            for pixel in data.as_chunks::<3>().0 {
                out.extend_from_slice(pixel);
                out.push(0xff);
            }
            out
        }
        other => return Err(format!("不支持的 PNG 颜色类型: {other:?}")),
    };
    Ok((info.width, info.height, rgba))
}

pub fn decode_base64(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim();
    let payload = if let Some(index) = trimmed.find(";base64,") {
        &trimmed[index + ";base64,".len()..]
    } else if let Some(index) = trimmed.find(',').filter(|_| trimmed.starts_with("data:")) {
        &trimmed[index + 1..]
    } else {
        trimmed
    };
    let cleaned: String = payload.chars().filter(|ch| !ch.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned.as_bytes()))
        .ok()
}

// ---------------------------------------------------------------------------
// 系统通知（notify-click 回推）
// ---------------------------------------------------------------------------
//
// 后端按平台在 Cargo.toml 的 target 段里选：Linux=zbus（feature "z"），Windows=crate 内置
// winrt(tauri-winrt-notification) 后端。notify-rust 4.x 的 `appname/summary/body/timeout/show`
// 与 `NotificationHandle::wait_for_action(self, FnOnce(&str))` 在三平台都有，因此本函数无需 cfg：
// - Linux：点击 action → 回传 action 字符串；关闭 → "__closed"；
// - Windows：点击正文 → "default"，按钮 → action 标识；关闭/超时 → "__closed"。
// 故 Windows 也能回推 notif-click（不需要额外 winrt 激活 API 接线）。

pub fn notify(args: &Value) -> RpcResult {
    let Some(state) = shared() else {
        return failure("应用未就绪");
    };
    let payload = arg(args, "payload", 0)
        .cloned()
        .unwrap_or_else(|| args.clone());
    if !payload.is_object() {
        return success(json!({ "success": false, "error": "通知内容无效" }));
    }
    // 用户在设置里关掉了桌面通知。
    let settings = state.settings.load();
    if settings.get("notifDesktop").and_then(Value::as_bool) == Some(false) {
        return success(json!({ "success": true, "skipped": true }));
    }
    let title = payload
        .get("title")
        .and_then(Value::as_str)
        .or_else(|| payload.get("sender").and_then(Value::as_str))
        .filter(|text| !text.is_empty())
        .unwrap_or(NOTIF_APP_NAME)
        .to_string();
    let body = payload
        .get("body")
        .and_then(Value::as_str)
        .or_else(|| payload.get("content").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let chat_type = payload.get("chatType").and_then(Value::as_str).map(str::to_string);
    let target_id = payload.get("targetId").cloned();

    let mut notification = notify_rust::Notification::new();
    // Windows ToastNotificationManager 要求 app_id 与开始菜单快捷方式的 AppUserModelID 一致
    // （NSIS 安装器写入的是 bundle.identifier = "com.forfof.chat7fa4"）；notify-rust 4.x 在
    // Windows 上读 `app_id` 字段（而不是 `appname`，未设 `app_id` 会退回 PowerShell AUMID）。
    #[cfg(target_os = "windows")]
    notification.app_id("com.forfof.chat7fa4");
    notification
        .appname(NOTIF_APP_NAME)
        .summary(&title)
        .body(&body)
        .timeout(notify_rust::Timeout::Never);
    let handle = match notification.show() {
        Ok(handle) => handle,
        Err(err) => return failure(format!("系统通知发送失败: {err}")),
    };

    // wait_for_response / wait_for_action 是阻塞 API：必须在专用线程里等，且 handle 不能提前 drop。
    // 注意：notify-rust 4.19 在 Windows 上把点击通知正文的 `NotificationResponse::Default`
    // 在 `wait_for_action` 里误转成了 `"__closed"`，必须用 `wait_for_response` 才能区分点击与关闭。
    std::thread::Builder::new()
        .name("7fa4-notify".to_string())
        .spawn(move || {
            let on_activated = || {
                if let Some(state) = shared() {
                    if chat_type.is_some() && target_id.is_some() {
                        state.publish(
                            "notif-click",
                            json!({
                                "chatType": chat_type.clone(),
                                "targetId": target_id.clone(),
                            }),
                        );
                    }
                }
                show_main_window();
            };
            #[cfg(target_os = "windows")]
            {
                let _ = handle.wait_for_response(|response: &notify_rust::NotificationResponse| {
                    if matches!(
                        response,
                        notify_rust::NotificationResponse::Default
                            | notify_rust::NotificationResponse::Action(_)
                    ) {
                        on_activated();
                    }
                });
            }
            #[cfg(not(target_os = "windows"))]
            {
                handle.wait_for_action(|action| {
                    // "__closed" 只是通知被关闭（GNOME 也会在没有 action 时发 Closed），不回事件。
                    if action == "__closed" || action.is_empty() {
                        return;
                    }
                    on_activated();
                });
            }
        })
        .ok();

    success(json!({ "success": true }))
}

// ---------------------------------------------------------------------------
// 文件对话框 / 文件收发
// ---------------------------------------------------------------------------

/// 旧桌面壳 只允许写「用户选过的路径」；这里维护同样的白名单。
pub fn writable_paths() -> &'static Mutex<HashSet<PathBuf>> {
    static WRITABLE: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    WRITABLE.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn allow_path(path: &Path) {
    if let Ok(mut guard) = writable_paths().lock() {
        guard.insert(path.to_path_buf());
    }
}

pub fn is_writable(path: &Path) -> bool {
    writable_paths()
        .lock()
        .map(|guard| guard.contains(path))
        .unwrap_or(false)
}

pub fn file_meta(path: &Path) -> Option<(u64, Vec<u8>)> {
    let bytes = std::fs::read(path).ok()?;
    let size = bytes.len() as u64;
    Some((size, bytes))
}

pub fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "rar" => "application/x-rar-compressed",
        "7z" => "application/x-7z-compressed",
        "tar" => "application/x-tar",
        "gz" => "application/gzip",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "avi" => "video/x-msvideo",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "csv" => "text/csv",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

pub fn select_file(kind: &str, title: Option<&str>, extensions: &[String]) -> RpcResult {
    use tauri::api::dialog::blocking::FileDialogBuilder;

    // RPC 在 spawn_blocking 线程里跑；Linux 上阻塞对话框会把 rfd 调用投递到 glib 主上下文。
    let picked = if kind == "image" {
        let mut builder = FileDialogBuilder::new().set_title(title.unwrap_or("选择表情图片"));
        let default_filter = ["jpg", "jpeg", "png", "gif", "bmp", "webp", "ico"];
        let filter: Vec<&str> = if extensions.is_empty() {
            default_filter.to_vec()
        } else {
            extensions.iter().map(String::as_str).collect()
        };
        builder = builder.add_filter("图片", &filter);
        builder.pick_file()
    } else {
        let mut builder = FileDialogBuilder::new().set_title(title.unwrap_or("选择要发送的文件"));
        if !extensions.is_empty() {
            let filter: Vec<&str> = extensions.iter().map(String::as_str).collect();
            builder = builder.add_filter("文件", &filter);
        }
        builder.pick_file()
    };
    let Some(path) = picked else {
        return success(json!({ "success": false, "canceled": true }));
    };
    allow_path(&path);
    let Some((size, bytes)) = file_meta(&path) else {
        return failure("读取文件失败");
    };
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file")
        .to_string();
    let mime = if kind == "image" {
        let detected = mime_for_path(&path);
        if detected == "application/octet-stream" {
            "image/png"
        } else {
            detected
        }
    } else {
        mime_for_path(&path)
    };
    success(json!({
        "success": true,
        "name": name,
        "path": path.to_string_lossy(),
        "size": size,
        "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
        "mime": mime,
    }))
}

pub fn save_file_to(args: &Value) -> RpcResult {
    let path = arg_str(args, "filePath", 0).unwrap_or_default();
    let data = arg_str(args, "base64Data", 1).unwrap_or_default();
    let path = PathBuf::from(path);
    if path.as_os_str().is_empty() || !is_writable(&path) {
        return success(json!({ "success": false, "unsupported": true }));
    }
    let Some(bytes) = decode_base64(&data) else {
        return failure("文件数据无效");
    };
    let Some(parent) = path.parent() else {
        return failure("目标路径无效");
    };
    if !parent.exists() {
        let _ = std::fs::create_dir_all(parent);
    }
    match std::fs::write(&path, bytes) {
        Ok(()) => success(json!({ "success": true, "path": path.to_string_lossy() })),
        Err(err) => failure(format!("写入文件失败: {err}")),
    }
}

pub fn download_file(args: &Value, title: Option<&str>, extensions: &[String]) -> RpcResult {
    use tauri::api::dialog::blocking::FileDialogBuilder;

    let data = arg_str(args, "base64Data", 0).unwrap_or_default();
    let suggested = arg_str(args, "suggestedName", 1).unwrap_or_else(|| "download".to_string());
    let bytes = match decode_base64(&data) {
        Some(bytes) => bytes,
        None => return failure("文件数据无效"),
    };
    let mut builder = FileDialogBuilder::new().set_file_name(&suggested);
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    if !extensions.is_empty() {
        let filter: Vec<&str> = extensions.iter().map(String::as_str).collect();
        builder = builder.add_filter("文件", &filter);
    } else if let Some(extension) = Path::new(&suggested).extension().and_then(|ext| ext.to_str())
    {
        builder = builder.add_filter(extension, &[extension]);
    }
    let Some(path) = builder.save_file() else {
        return success(json!({ "success": false, "canceled": true }));
    };
    allow_path(&path);
    match std::fs::write(&path, bytes) {
        Ok(()) => success(json!({ "success": true, "path": path.to_string_lossy() })),
        Err(err) => failure(format!("保存文件失败: {err}")),
    }
}

pub fn download_url(args: &Value, title: Option<&str>) -> RpcResult {
    use tauri::api::dialog::blocking::FileDialogBuilder;

    let url = arg_str(args, "url", 0).unwrap_or_default();
    let suggested = arg_str(args, "suggestedName", 1).unwrap_or_else(|| "download".to_string());
    let parsed = match url::Url::parse(&url) {
        Ok(parsed) if matches!(parsed.scheme(), "http" | "https") => parsed,
        _ => return failure("地址无效"),
    };
    let mut builder = FileDialogBuilder::new().set_file_name(&suggested);
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    let Some(path) = builder.save_file() else {
        return success(json!({ "success": false, "canceled": true }));
    };
    allow_path(&path);
    let response = match reqwest::blocking::Client::new()
        .get(parsed)
        .timeout(Duration::from_secs(120))
        .send()
    {
        Ok(response) => response,
        Err(err) => return failure(format!("下载失败: {err}")),
    };
    if !response.status().is_success() {
        return failure(format!("HTTP {}", response.status().as_u16()));
    }
    let bytes = match response.bytes() {
        Ok(bytes) => bytes,
        Err(err) => return failure(format!("读取下载内容失败: {err}")),
    };
    let size = bytes.len() as u64;
    match std::fs::write(&path, &bytes) {
        Ok(()) => success(json!({
            "success": true,
            "path": path.to_string_lossy(),
            "size": size,
        })),
        Err(err) => failure(format!("保存文件失败: {err}")),
    }
}

/// bridge 的 `exportMarkdownPng` 先调本通道拿保存路径，再在 webview 里渲染 PNG 并调 save-file-to。
pub fn export_markdown_png(
    args: &Value,
    title: Option<&str>,
    extensions: &[String],
) -> RpcResult {
    use tauri::api::dialog::blocking::FileDialogBuilder;

    let suggested = arg_str(args, "suggestedName", 0).unwrap_or_else(|| "markdown".to_string());
    let file_name = if suggested.to_ascii_lowercase().ends_with(".png") {
        suggested
    } else {
        format!("{suggested}.png")
    };
    let default_filter = ["png"];
    let filter: Vec<&str> = if extensions.is_empty() {
        default_filter.to_vec()
    } else {
        extensions.iter().map(String::as_str).collect()
    };
    let mut builder = FileDialogBuilder::new()
        .set_file_name(&file_name)
        .add_filter("PNG 图片", &filter);
    if let Some(title) = title {
        builder = builder.set_title(title);
    }
    let Some(path) = builder.save_file() else {
        return success(json!({ "success": false, "canceled": true }));
    };
    allow_path(&path);
    success(json!({ "success": true, "path": path.to_string_lossy() }))
}

// ---------------------------------------------------------------------------
// 外链 / 摄像头 / 拖出
// ---------------------------------------------------------------------------

/// 只放行 http/https/mailto（对齐 旧桌面壳 `SAFE_URL_PROTOCOLS`）。
pub fn is_allowed_external_url(url: &str) -> bool {
    url::Url::parse(url)
        .map(|parsed| matches!(parsed.scheme(), "http" | "https" | "mailto"))
        .unwrap_or(false)
}

/// 只放行 http/https/mailto（旧桌面壳 `SAFE_URL_PROTOCOLS`）。
pub fn open_external_url(url: &str) -> bool {
    if !is_allowed_external_url(url) {
        return false;
    }
    let mut command = if cfg!(target_os = "windows") {
        let mut command = std::process::Command::new("rundll32");
        command.arg("url.dll,FileProtocolHandler");
        command
    } else if cfg!(target_os = "macos") {
        
        std::process::Command::new("open")
    } else {
        
        std::process::Command::new("xdg-open")
    };
    command.arg(url);
    command.spawn().is_ok()
}

pub fn open_external(args: &Value) -> RpcResult {
    let url = arg_str(args, "url", 0).unwrap_or_default();
    success(json!({ "success": open_external_url(&url) }))
}

/// 相机「取消」标志：`launch-camera` 会阻塞轮询最多 90s，`cancel-camera` 置位后立刻收尾。
#[cfg(target_os = "windows")]
static CAMERA_CANCELED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn cancel_camera() -> RpcResult {
    #[cfg(target_os = "windows")]
    CAMERA_CANCELED.store(true, std::sync::atomic::Ordering::SeqCst);
    success(json!({ "success": true }))
}

/// 与 Electron 版同语义的拍照：拉起系统相机应用，轮询候选目录等待新图片落盘。
///
/// Windows 11 相机有 AUMID，旧版回退 `microsoft.windows.camera:`；Linux/macOS 无统一
/// 相机应用，保持「请用文件选择」的明确提示（与旧版 Linux 分支一致）。
pub fn launch_camera() -> RpcResult {
    #[cfg(target_os = "windows")]
    {
        windows_camera_capture()
    }
    #[cfg(not(target_os = "windows"))]
    {
        success(json!({
            "success": false,
            "code": "not_supported",
            "error": "当前系统请用「文件」选择图片",
        }))
    }
}

/// 相册根目录：优先注册表（Pictures 可能被重定向到 OneDrive），其次 %USERPROFILE%\Pictures。
#[cfg(target_os = "windows")]
pub fn pictures_folder() -> Option<std::path::PathBuf> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    for key in [
        "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders",
        "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
    ] {
        let Ok(sub) = hkcu.open_subkey(key) else { continue };
        let Ok(raw) = sub.get_value::<String, _>("My Pictures") else { continue };
        let expanded = expand_env_vars(&raw);
        let path = std::path::PathBuf::from(expanded);
        if path.is_dir() {
            return Some(path);
        }
    }
    std::env::var_os("USERPROFILE")
        .map(std::path::PathBuf::from)
        .map(|home| home.join("Pictures"))
        .filter(|path| path.is_dir())
}

/// 展开 `%VAR%` 形式的环境变量（注册表 User Shell Folders 里常见）。
#[cfg(target_os = "windows")]
pub fn expand_env_vars(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else {
            out.push('%');
            rest = after;
            continue;
        };
        let name = &after[..end];
        match std::env::var(name) {
            Ok(value) => out.push_str(&value),
            Err(_) => {
                out.push('%');
                out.push_str(name);
                out.push('%');
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// 候选目录：相机实际落盘位置（含 OneDrive 重定向、Camera Roll）、桌面。
#[cfg(target_os = "windows")]
pub fn camera_dirs() -> Vec<std::path::PathBuf> {
    let home = std::env::var_os("USERPROFILE")
        .map(std::path::PathBuf::from)
        .unwrap_or_default();
    let mut dirs = Vec::new();
    if let Some(pictures) = pictures_folder() {
        dirs.push(pictures.clone());
        dirs.push(pictures.join("Camera Roll"));
    }
    for rel in [
        "Pictures",
        "Pictures\\Camera Roll",
        "OneDrive\\Pictures",
        "OneDrive\\Pictures\\Camera Roll",
        "Desktop",
    ] {
        dirs.push(home.join(rel));
    }
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|path| path.is_dir() && seen.insert(path.clone()));
    dirs
}

#[cfg(target_os = "windows")]
pub fn list_camera_images() -> std::collections::HashMap<std::path::PathBuf, std::time::SystemTime> {
    let mut out = std::collections::HashMap::new();
    for dir in camera_dirs() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(ext) = path.extension().and_then(|value| value.to_str()) else { continue };
            let ext = ext.to_ascii_lowercase();
            if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "heic" | "webp" | "bmp") {
                continue;
            }
            let Ok(metadata) = entry.metadata() else { continue };
            if !metadata.is_file() {
                continue;
            }
            let Ok(modified) = metadata.modified() else { continue };
            out.insert(path, modified);
        }
    }
    out
}

#[cfg(target_os = "windows")]
pub fn camera_mime(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|value| value.to_str()).map(|value| value.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("bmp") => "image/bmp",
        Some("webp") => "image/webp",
        Some("heic") => "image/heic",
        _ => "image/jpeg",
    }
}

#[cfg(target_os = "windows")]
pub fn windows_camera_capture() -> RpcResult {
    use std::os::windows::process::CommandExt;
    CAMERA_CANCELED.store(false, std::sync::atomic::Ordering::SeqCst);
    let before = list_camera_images();
    // `start "" microsoft.windows.camera:` 拉起系统相机（Windows 11 有 AUMID，旧版回退协议）。
    let spawned = std::process::Command::new("cmd")
        .args(["/c", "start", "", "microsoft.windows.camera:"])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .spawn();
    if spawned.is_err() {
        return success(json!({
            "success": false,
            "code": "spawn_failed",
            "error": "打开相机失败，请用「文件」选择图片",
        }));
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(180);
    let trace = std::env::var_os("CHAT7FA4_CAMERA_TRACE").is_some();
    if trace {
        eprintln!(
            "[camera] start dirs={:?} before={}",
            camera_dirs(),
            before.len()
        );
    }
    loop {
        if CAMERA_CANCELED.load(std::sync::atomic::Ordering::SeqCst) {
            return success(json!({ "success": false, "canceled": true }));
        }
        if std::time::Instant::now() >= deadline {
            return success(json!({
                "success": false,
                "code": "timeout",
                "error": "等待拍照超时，请用「文件」选择图片",
            }));
        }
        std::thread::sleep(Duration::from_millis(600));
        let now = list_camera_images();
        let newest = now
            .iter()
            .filter(|(path, _)| !before.contains_key(*path))
            .max_by_key(|(_, modified)| **modified)
            .map(|(path, _)| path.clone());
        if trace {
            eprintln!("[camera] tick now={} newest={:?}", now.len(), newest);
        }
        if let Some(path) = newest {
            // 相机可能还在写盘：等一拍再读，读失败则继续等下一轮。
            std::thread::sleep(Duration::from_millis(600));
            if let Ok(bytes) = std::fs::read(&path) {
                // 拍照完成后把主窗拉回前台，否则用户停在相机应用里看不到已回填的图片。
                show_main_window();
                let name = path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default()
                    .to_string();
                return success(json!({
                    "success": true,
                    "name": name,
                    "path": path.to_string_lossy(),
                    "size": bytes.len(),
                    "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
                    "mime": camera_mime(&path),
                }));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 单实例（文件锁 + 回连主实例）
//
// 锁用 `std::fs::File::try_lock`：Linux 落到 flock，Windows 落到 LockFileEx 独占锁，
// 语义一致（持有句柄活到进程结束；第二实例拿不到锁 → 经 loopback 唤起主实例）。
// 因此 Windows 无需命名 mutex/CreateMutexW（本 crate `#![forbid(unsafe_code)]` 也用不了）。
// ---------------------------------------------------------------------------

pub mod single_instance {
    use std::fs::File;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::path::Path;
    use std::time::Duration;

    use crate::port;

    const LOCK_FILE: &str = "single-instance.lock";
    const RUNTIME_TOKEN_FILE: &str = "runtime-token";

    /// 进程级持有者：锁文件句柄必须活到进程结束。
    static LOCK_HANDLE: std::sync::OnceLock<File> = std::sync::OnceLock::new();

    /// 尝试拿单实例锁。`Ok(true)` = 本进程是主实例；`Ok(false)` = 已有实例。
    pub fn try_acquire(data_dir: &Path) -> Result<bool, String> {
        if LOCK_HANDLE.get().is_some() {
            return Ok(true);
        }
        let path = data_dir.join(LOCK_FILE);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|err| format!("打开单实例锁失败: {err}"))?;
        match file.try_lock() {
            Ok(()) => {
                let _ = LOCK_HANDLE.set(file);
                Ok(true)
            }
            Err(std::fs::TryLockError::WouldBlock) => Ok(false),
            Err(std::fs::TryLockError::Error(err)) => Err(format!("单实例锁失败: {err}")),
        }
    }

    /// 写运行时 token（供第二实例经 loopback 唤起主实例；0600，不写日志）。
    pub fn write_runtime_token(data_dir: &Path, token: &str) -> Result<(), String> {
        let path = data_dir.join(RUNTIME_TOKEN_FILE);
        std::fs::write(&path, format!("{token}\n"))
            .map_err(|err| format!("写 runtime-token 失败: {err}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn read_trimmed(path: &Path) -> Option<String> {
        let text = std::fs::read_to_string(path).ok()?;
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }

    const WAKE_PORT_FILE: &str = "wake-port";

    /// 主实例启动本地唤醒监听（无 HTTP 服务时仍可接受第二实例唤起）。
    pub fn start_wake_listener(data_dir: std::path::PathBuf, token: String) {
        let Ok(listener) = std::net::TcpListener::bind("127.0.0.1:0") else {
            return;
        };
        let Ok(addr) = listener.local_addr() else {
            return;
        };
        let port_path = data_dir.join(WAKE_PORT_FILE);
        let _ = std::fs::write(&port_path, format!("{}\n", addr.port()));
        let _ = std::thread::Builder::new()
            .name("7fa4-wake".to_string())
            .spawn(move || {
                use std::io::BufRead;
                let expected = format!("WAKE {token}");
                for stream in listener.incoming().flatten() {
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                    let mut reader = std::io::BufReader::new(stream);
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_ok() && line.trim() == expected {
                        super::show_main_window();
                    }
                }
            });
    }

    /// 第二实例：优先走 `wake-port` 唤醒，回退到旧 HTTP `/__rpc` `__internal-show`。
    pub fn activate_running(data_dir: &Path) -> bool {
        let Some(token) = read_trimmed(&data_dir.join(RUNTIME_TOKEN_FILE)) else {
            return false;
        };
        if let Some(wake_port) =
            read_trimmed(&data_dir.join(WAKE_PORT_FILE)).and_then(|text| text.parse::<u16>().ok())
        {
            let address = SocketAddr::from(([127, 0, 0, 1], wake_port));
            if let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(800)) {
                let payload = format!("WAKE {token}\n");
                if stream.write_all(payload.as_bytes()).is_ok() {
                    return true;
                }
            }
        }
        let Some(port) =
            read_trimmed(&data_dir.join(port::APP_PORT_FILE)).and_then(|text| text.parse::<u16>().ok())
        else {
            return false;
        };
        let address = SocketAddr::from(([127, 0, 0, 1], port));
        let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(800)) else {
            return false;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
        let body = b"{\"method\":\"__internal-show\",\"args\":{}}";
        let request = format!(
            "POST /__rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-7FA4-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        if stream.write_all(request.as_bytes()).is_err() {
            return false;
        }
        if stream.write_all(body).is_err() {
            return false;
        }
        let mut response = [0u8; 64];
        let _ = stream.read(&mut response);
        true
    }
}

// ---------------------------------------------------------------------------
// 自启（Linux autostart .desktop；Windows HKCU\...\Run 注册表；对齐 旧桌面壳 index.js:219-256）
// ---------------------------------------------------------------------------

/// Linux：`$XDG_CONFIG_HOME/autostart/7fa4-chat.desktop`。
/// 非 Linux：不走文件（Windows 由 HKCU Run 注册表承担，见 `sync_autostart_windows`）。
#[cfg(target_os = "linux")]
pub fn autostart_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    Some(base.join("autostart").join("7fa4-chat.desktop"))
}

#[cfg(not(target_os = "linux"))]
pub fn autostart_path() -> Option<PathBuf> {
    None
}

/// 生成 desktop entry 文本（纯函数，单测覆盖；Linux 用，其它平台保留同形状便于单测跨平台编译）。
pub fn autostart_entry(exec_path: &str) -> String {
    format!(
        "[Desktop Entry]\n\
Type=Application\n\
Version=1.0\n\
Name=7FA4 Chat\n\
Comment=7FA4 Chat Desktop Client\n\
Exec=\"{exec_path}\" --autostart\n\
StartupNotify=false\n\
Terminal=false\n\
X-GNOME-Autostart-enabled=true\n\n"
    )
}

pub fn autostart_exec_path() -> String {
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
        if !appimage.is_empty() {
            return appimage.to_string_lossy().to_string();
        }
    }
    std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_else(|_| "7fa4-chat".to_string())
}

/// 同步开机自启（旧桌面壳 `applyLaunchAtStartup`）：按平台分发。
pub fn sync_autostart(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        sync_autostart_windows(enabled)
    }
    #[cfg(not(target_os = "windows"))]
    {
        sync_autostart_desktop(enabled)
    }
}

/// Linux（及无注册表的平台）：写/删 `~/.config/autostart/7fa4-chat.desktop`。
#[cfg(not(target_os = "windows"))]
pub fn sync_autostart_desktop(enabled: bool) -> Result<(), String> {
    let Some(path) = autostart_path() else {
        return Ok(());
    };
    if !enabled {
        if path.exists() {
            std::fs::remove_file(&path).map_err(|err| format!("删除自启文件失败: {err}"))?;
        }
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| format!("创建 autostart 目录失败: {err}"))?;
    }
    let entry = autostart_entry(&autostart_exec_path());
    crate::tools::write_atomic(&path, entry.as_bytes()).map_err(|err| format!("写自启文件失败: {err}"))
}

#[cfg(target_os = "windows")]
const WINDOWS_RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// 值名与 旧桌面壳/安装器显示名一致（卸载时按同名清理）。
#[cfg(target_os = "windows")]
const WINDOWS_RUN_VALUE: &str = "7FA4 Chat";

/// Windows：`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下写 `"<exe>" --autostart`；
/// 关闭时删值（值本就不存在视为成功）。用 winreg，避免在本 crate 里写 unsafe。
#[cfg(target_os = "windows")]
pub fn sync_autostart_windows(enabled: bool) -> Result<(), String> {
    use winreg::enums::{KEY_READ, KEY_WRITE};

    // winreg 0.56 起 `HKCU` 本身就是 `&'static RegKey`（旧版是 `RegKey::predef(HKEY)`），
    // 其方法都接收 `&self`，可直接在常量上调用。
    let hkcu = winreg::HKCU;
    if enabled {
        // Run 键恒存在；万一被清理过（企业镜像）则按需创建。
        let key = match hkcu.open_subkey_with_flags(WINDOWS_RUN_KEY, KEY_READ | KEY_WRITE) {
            Ok(key) => key,
            Err(_) => hkcu
                .create_subkey(WINDOWS_RUN_KEY)
                .map(|(key, _disposition)| key)
                .map_err(|err| format!("打开自启注册表项失败: {err}"))?,
        };
        let command = format!("\"{}\" --autostart", autostart_exec_path());
        return key
            .set_value(WINDOWS_RUN_VALUE, &command)
            .map_err(|err| format!("写自启注册表失败: {err}"));
    }
    match hkcu.open_subkey_with_flags(WINDOWS_RUN_KEY, KEY_READ | KEY_WRITE) {
        Ok(key) => match key.delete_value(WINDOWS_RUN_VALUE) {
            Ok(()) => Ok(()),
            // 值不存在 = 已经是关闭状态。
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("删除自启注册表失败: {err}")),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("打开自启注册表项失败: {err}")),
    }
}


// ---------------------------------------------------------------------------
// 工具窗 URL 校验（旧桌面壳：必须 tool: 协议）
// ---------------------------------------------------------------------------

pub fn is_valid_tool_url(raw: &str) -> bool {
    // `url` 会把 `tool:` 解析成 scheme=tool、host/path 全空，必须再要求有实际目标，
    // 否则等于把整个 `tool:` 当成合法入口。
    // Windows WebView2 把自定义协议 `tool` 映射到 `https://tool.localhost/...`，两者均放行。
    url::Url::parse(raw)
        .map(|parsed| {
            let is_tool_scheme = parsed.scheme() == "tool"
                && (parsed.host_str().is_some_and(|host| !host.is_empty())
                    || !parsed.path().is_empty());
            let is_webview2_tool = parsed.scheme() == "https"
                && parsed.host_str() == Some("tool.localhost")
                && !parsed.path().trim_start_matches('/').is_empty();
            // 工具页优先走本地 HTTP origin（WebView2 自定义协议不能加载 iframe 子资源）。
            let is_local_http_tool = parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"))
                && parsed.path().starts_with("/__tools/");
            is_tool_scheme || is_webview2_tool || is_local_http_tool
        })
        .unwrap_or(false)
}

/// 供 main.rs 在退出/重启用：关闭所有辅助窗（主窗由 Tauri 退出流程处理）。
pub fn close_aux_windows() {
    crate::windows::close_all_aux();
}

/// 关闭主窗时是否最小化到托盘（对齐 Electron：默认 true，仅显式 `minimizeToTray === false` 时直接退出）。
pub fn should_minimize_to_tray(state: &AppState) -> bool {
    state
        .settings
        .load()
        .get("minimizeToTray")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// 主窗是否需要初始隐藏（托盘/自启语义，对齐 Electron `isAutostartLaunch && minimizeToTray !== false`）。
pub fn should_start_hidden(settings: &Value) -> bool {
    let autostart = std::env::args().any(|arg| arg == "--autostart");
    let minimize_to_tray = settings
        .get("minimizeToTray")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    autostart && minimize_to_tray
}

/// `get-window-state` 之外，窗口事件也会调用：刷新并推送主窗状态。
pub fn on_main_window_focus_or_resize(state: &AppState) {
    publish_main_window_state(state);
}

/// 主窗关闭（用户点 ✕ 或 window-close）：隐藏而不是退出。
pub fn hide_main_on_close(state: &AppState) {
    hide_main_window(state);
}

static QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 托盘「退出」触发：通知渲染层刷盘、关闭辅助窗并退出应用。
pub fn quit_app() {
    QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
    if let Some(state) = shared() {
        state.publish("app-flush-before-close", json!({}));
    }
    close_aux_windows();
    // 给渲染层留极短时间响应 app-flush-before-close -> app-flush-done；超时直接退出。
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(350));
        if let Some(app) = app_handle() {
            app.exit(0);
        }
    });
}

/// 主窗销毁（异常/退出路径）：停辅助窗。
/// 前端 flush 完成（旧 `app-flush-done` 通道）：退出流程中真正结束进程。
pub fn flush_done() {
    if QUITTING.load(std::sync::atomic::Ordering::SeqCst) {
        if let Some(app) = app_handle() {
            app.exit(0);
        }
    }
}

pub fn on_main_window_destroyed() {
    crate::windows::close_all_aux();
}

/// 托盘「重启」：与 Electron 版同语义 —— 通知渲染层刷盘、关辅助窗，然后重启进程。
pub fn restart_app() {
    if let Some(state) = shared() {
        state.publish("app-flush-before-close", json!({}));
    }
    close_aux_windows();
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(400));
        if let Some(app) = app_handle() {
            app.restart();
        }
    });
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_accepts_plain_dataurl_and_unpadded() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64("aGVsbG8").unwrap(), b"hello");
        assert_eq!(
            decode_base64("data:image/png;base64,aGVsbG8=").unwrap(),
            b"hello"
        );
        assert!(decode_base64("!!!not-base64!!!").is_none());
    }

    #[test]
    fn external_url_scheme_whitelist() {
        assert!(is_allowed_external_url("https://example.com/x?y=1"));
        assert!(is_allowed_external_url("http://127.0.0.1:20000/"));
        assert!(is_allowed_external_url("mailto:a@b.c"));
        assert!(!is_allowed_external_url("file:///etc/passwd"));
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("tool://x/y"));
        assert!(!is_allowed_external_url("not a url"));
    }

    #[test]
    fn tool_url_requires_tool_scheme() {
        assert!(is_valid_tool_url("tool://image/index.html"));
        assert!(is_valid_tool_url("tool://qqface/"));
        assert!(is_valid_tool_url("https://tool.localhost/image/index.html"));
        assert!(!is_valid_tool_url("https://evil.example/"));
        assert!(!is_valid_tool_url("tool:"));
        assert!(!is_valid_tool_url(""));
    }

    #[test]
    fn autostart_entry_matches_legacy_shape() {
        let entry = autostart_entry("/opt/7fa4-chat/7fa4-chat");
        assert!(entry.starts_with("[Desktop Entry]\n"));
        assert!(entry.contains("Type=Application"));
        assert!(entry.contains("Name=7FA4 Chat"));
        assert!(entry.contains("Exec=\"/opt/7fa4-chat/7fa4-chat\" --autostart"));
        assert!(entry.contains("X-GNOME-Autostart-enabled=true"));
        assert!(entry.ends_with("\n\n"));
    }

    #[test]
    fn mime_map_matches_legacy_extensions() {
        assert_eq!(mime_for_path(Path::new("a.webp")), "image/webp");
        assert_eq!(mime_for_path(Path::new("a.PNG")), "image/png");
        assert_eq!(mime_for_path(Path::new("a.unknownext")), "application/octet-stream");
    }
}
