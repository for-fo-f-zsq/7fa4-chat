//! task-17 原生能力：纯函数级集成测试（不启动 Tauri / 不碰真实桌面）。
//!
//! 覆盖：外链协议白名单、工具 URL 校验、Linux autostart .desktop 内容、
//! 辅助窗状态快照的默认形状。窗口/对话框/通知的真实行为在 VM 上用 smoke.sh 验证。

use serde_json::json;

use chat7fa4_tauri::native;
use chat7fa4_tauri::windows;

#[test]
fn external_url_only_http_https_mailto() {
    assert!(native::is_allowed_external_url("https://example.com/a?b=1"));
    assert!(native::is_allowed_external_url("http://127.0.0.1:20000/"));
    assert!(native::is_allowed_external_url("mailto:user@example.com"));
    // Electron `SAFE_URL_PROTOCOLS` 之外的协议一律拒绝。
    assert!(!native::is_allowed_external_url("file:///etc/passwd"));
    assert!(!native::is_allowed_external_url("javascript:alert(1)"));
    assert!(!native::is_allowed_external_url("data:text/html,x"));
    assert!(!native::is_allowed_external_url("tool://image/index.html"));
    assert!(!native::is_allowed_external_url(""));
}

#[test]
fn tool_url_requires_tool_scheme() {
    assert!(native::is_valid_tool_url("tool://image/index.html"));
    assert!(!native::is_valid_tool_url("https://example.com/"));
    assert!(!native::is_valid_tool_url("tool:"));
}

#[test]
fn autostart_entry_is_linux_desktop_file() {
    let entry = native::autostart_entry("/home/u/Applications/7FA4 Chat.AppImage");
    assert!(entry.starts_with("[Desktop Entry]\n"));
    for expected in [
        "Type=Application\n",
        "Version=1.0\n",
        "Name=7FA4 Chat\n",
        "Comment=7FA4 Chat Desktop Client\n",
        "Exec=\"/home/u/Applications/7FA4 Chat.AppImage\" --autostart\n",
        "StartupNotify=false\n",
        "Terminal=false\n",
        "X-GNOME-Autostart-enabled=true\n",
    ] {
        assert!(entry.contains(expected), "缺少 {expected:?} in {entry}");
    }
    assert!(entry.ends_with("\n\n"));
}

#[test]
fn site_notice_state_snapshot_shape_is_stable() {
    // 计时器删除后，辅助窗内存态只剩站内通知与工具窗；这里锁住公开快照结构。
    let snapshot = windows::site_notice_state_json();
    let object = snapshot.as_object().expect("snapshot 是对象");
    assert!(object.contains_key("state"));
}

#[test]
fn site_notice_state_snapshot_defaults_to_empty_object() {
    let snapshot = windows::site_notice_state_json();
    let object = snapshot.as_object().expect("snapshot 是对象");
    assert_eq!(object.get("state"), Some(&json!({})));
}
