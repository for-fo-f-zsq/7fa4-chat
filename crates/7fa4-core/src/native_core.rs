//! 平台无关的「原生行为」纯逻辑：RPC 参数归一、文件 MIME、外链/工具 URL 白名单、
//! 通知内容策略、开机自启 desktop entry、启动参数判断。
//!
//! 从 `src-tauri/src/native.rs` 抽出；真正碰窗口/剪贴板/通知/更新器的部分留在壳侧
//! （桌面 `TauriShell` / Android `AndroidShell`），两端共用这里的判定逻辑，避免行为漂移。

use std::path::Path;

use serde_json::{json, Value};

use crate::rpc::RpcResult;

// ---------------------------------------------------------------------------
// RPC 参数归一（与旧 native.rs 完全一致）
// ---------------------------------------------------------------------------

/// 取参数：命名对象优先（`{key: …}` 或别名），否则当位置参数数组取第 `index` 个。
///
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

fn aliases(key: &str) -> &'static [&'static str] {
    match key {
        "base64Data" => &["dataB64", "data", "base64"],
        "filePath" => &["path"],
        "text" => &["payload"],
        _ => &[],
    }
}

pub fn arg_str(args: &Value, key: &str, index: usize) -> Option<String> {
    arg(args, key, index).and_then(Value::as_str).map(str::to_string)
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
// 编码 / MIME
// ---------------------------------------------------------------------------

/// 解析 base64：容忍 data URL 前缀与换行，先按标准 padding 解、再按无 padding 解。
pub fn decode_base64(raw: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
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

/// 按扩展名推断 MIME（旧桌面壳 `select-file` 的同一张表）。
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

/// 图片选择时 MIME 兜底（扩展名不认识就按 PNG）。
pub fn image_mime_for_path(path: &Path) -> &'static str {
    let detected = mime_for_path(path);
    if detected == "application/octet-stream" {
        "image/png"
    } else {
        detected
    }
}

// ---------------------------------------------------------------------------
// URL 白名单
// ---------------------------------------------------------------------------

/// 只放行 http/https/mailto（对齐旧桌面壳 `SAFE_URL_PROTOCOLS`）。
pub fn is_allowed_external_url(url: &str) -> bool {
    url::Url::parse(url)
        .map(|parsed| matches!(parsed.scheme(), "http" | "https" | "mailto"))
        .unwrap_or(false)
}

/// 工具窗 URL 校验：`tool:` 协议、WebView2 的 `https://tool.localhost/…`，
/// 以及本地 HTTP 工具页 `http://127.0.0.1/__tools/…`（WebView2 自定义协议不能加载 iframe 子资源）。
pub fn is_valid_tool_url(raw: &str) -> bool {
    url::Url::parse(raw)
        .map(|parsed| {
            let is_tool_scheme = parsed.scheme() == "tool"
                && (parsed.host_str().is_some_and(|host| !host.is_empty())
                    || !parsed.path().is_empty());
            let is_webview2_tool = parsed.scheme() == "https"
                && parsed.host_str() == Some("tool.localhost")
                && !parsed.path().trim_start_matches('/').is_empty();
            let is_local_http_tool = parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"))
                && parsed.path().starts_with("/__tools/");
            is_tool_scheme || is_webview2_tool || is_local_http_tool
        })
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// 通知内容策略（点击回推 notif-click 的负载字段）
// ---------------------------------------------------------------------------

/// 通知展示计划：`Skip` 表示设置里关了桌面通知。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotifyDecision {
    Skip,
    Show(NotifyContent),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotifyContent {
    pub title: String,
    pub body: String,
    pub chat_type: String,
    pub target_id: String,
}

/// 通知应用名（Windows AUMID 显示名 + 兜底标题）。
pub const NOTIF_APP_NAME: &str = "7FA4 Chat";

/// 按设置与负载决定「跳过 / 显示什么」；纯函数，桌面与 Android 共用。
pub fn notify_decision(payload: &Value, settings: &Value) -> NotifyDecision {
    let enabled = settings
        .get("notifDesktop")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        return NotifyDecision::Skip;
    }
    if !payload.is_object() {
        // 调用方负责把非对象当「内容无效」处理；这里给一个安全默认。
        return NotifyDecision::Show(NotifyContent {
            title: NOTIF_APP_NAME.to_string(),
            body: payload.as_str().unwrap_or_default().to_string(),
            chat_type: String::new(),
            target_id: String::new(),
        });
    }
    let text = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let title = ["title", "sender"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(Value::as_str))
        .filter(|text| !text.is_empty())
        .unwrap_or(NOTIF_APP_NAME)
        .to_string();
    let body = ["body", "content"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(Value::as_str))
        .unwrap_or_default()
        .to_string();
    NotifyDecision::Show(NotifyContent {
        title,
        body,
        chat_type: text("chatType"),
        target_id: text("targetId"),
    })
}

// ---------------------------------------------------------------------------
// 开机自启（desktop entry 文本；Windows 注册表由壳侧写）
// ---------------------------------------------------------------------------

/// Linux：`$XDG_CONFIG_HOME/autostart/7fa4-chat.desktop`。
/// 非 Linux：不走文件（Windows 由 HKCU Run 注册表承担）。
#[cfg(target_os = "linux")]
pub fn autostart_path() -> Option<std::path::PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .or_else(|| std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".config")))?;
    Some(base.join("autostart").join("7fa4-chat.desktop"))
}

#[cfg(not(target_os = "linux"))]
pub fn autostart_path() -> Option<std::path::PathBuf> {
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

/// 写入自启项时用的可执行文件路径（AppImage 优先，其次当前进程）。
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

// ---------------------------------------------------------------------------
// 启动期语义
// ---------------------------------------------------------------------------

/// 关闭主窗时是否最小化到托盘（对齐旧桌面壳：默认 true，仅显式 `minimizeToTray === false` 时直接退出）。
pub fn should_minimize_to_tray(settings: &Value) -> bool {
    settings
        .get("minimizeToTray")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// 主窗是否需要初始隐藏（托盘/自启语义，对齐 Electron `isAutostartLaunch && minimizeToTray !== false`）。
pub fn should_start_hidden(settings: &Value) -> bool {
    let autostart = std::env::args().any(|arg| arg == "--autostart");
    autostart && should_minimize_to_tray(settings)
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
        assert!(is_valid_tool_url("http://127.0.0.1:20020/__tools/image/index.html"));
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
        assert_eq!(
            mime_for_path(Path::new("a.unknownext")),
            "application/octet-stream"
        );
        assert_eq!(image_mime_for_path(Path::new("a.unknownext")), "image/png");
    }

    #[test]
    fn arg_helpers_prefer_named_then_positional() {
        let named_args = json!({ "url": "https://a.b", "count": 3 });
        assert_eq!(arg_str(&named_args, "url", 0).as_deref(), Some("https://a.b"));
        let positional = json!(["https://c.d"]);
        assert_eq!(arg_str(&positional, "url", 0).as_deref(), Some("https://c.d"));
        let wrapped = json!([{ "filePath": "/tmp/a.zip" }]);
        assert_eq!(arg_str(&wrapped, "filePath", 0).as_deref(), Some("/tmp/a.zip"));
        assert_eq!(arg_bool(&json!([true]), "enabled", 0), Some(true));
        assert_eq!(arg_f64(&json!([168]), "height", 0), Some(168.0));
    }

    #[test]
    fn notify_decision_respects_settings_and_falls_back() {
        let payload = json!({ "title": "张三", "body": "在吗", "chatType": "friend", "targetId": "u1" });
        match notify_decision(&payload, &json!({})) {
            NotifyDecision::Show(content) => {
                assert_eq!(content.title, "张三");
                assert_eq!(content.body, "在吗");
                assert_eq!(content.chat_type, "friend");
                assert_eq!(content.target_id, "u1");
            }
            other => panic!("expected Show, got {other:?}"),
        }
        assert_eq!(
            notify_decision(&payload, &json!({ "notifDesktop": false })),
            NotifyDecision::Skip
        );
        match notify_decision(&json!({ "content": "hi" }), &json!({})) {
            NotifyDecision::Show(content) => {
                assert_eq!(content.title, NOTIF_APP_NAME);
                assert_eq!(content.body, "hi");
            }
            other => panic!("expected Show, got {other:?}"),
        }
    }

    #[test]
    fn tray_and_hidden_start_policy() {
        assert!(should_minimize_to_tray(&json!({})));
        assert!(!should_minimize_to_tray(&json!({ "minimizeToTray": false })));
        // 非 --autostart 启动永远不隐藏（测试进程本身不带该参数）。
        assert!(!should_start_hidden(&json!({})));
    }
}
