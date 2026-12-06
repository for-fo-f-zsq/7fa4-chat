//! core ↔ 壳 的**契约测试**：用 [`MockShell`] 遍历 RPC 表，验证
//!
//! 1. 每条壳通道都能被 `rpc::dispatch` 路由到（不落 `not_found` / `not_implemented`）；
//! 2. 路由确实打到了对应的 `HostShell` 方法（参数归一化 + 返回值形状）；
//! 3. 错误/取消/权限等边界形状与旧桌面壳（`src-tauri/src/native.rs`）逐字一致。
//!
//! 只覆盖「壳方法路由 + 参数校验」这层，不触发真实副作用（对话框/通知/进程退出都由
//! MockShell 代替）。`cargo test --features mock-shell`。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use chat7fa4_core::host_dispatch::HOST_CHANNELS;
use chat7fa4_core::rpc::{self, RpcResult};
use chat7fa4_core::shell::mock::MockShell;
use chat7fa4_core::shell::{PickedFile, SaveOutcome};
use chat7fa4_core::state::AppState;

static COUNTER: AtomicU32 = AtomicU32::new(0);

struct Fixture {
    state: Arc<AppState>,
    shell: Arc<MockShell>,
    dir: PathBuf,
}

impl Fixture {
    fn new(tag: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "7fa4-core-contract-{tag}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建临时目录失败");
        let shell = Arc::new(MockShell::new());
        let state = Arc::new(AppState::new(
            dir.clone(),
            dir.join("dist"),
            shell.clone(),
        ));
        let fixture = Self { state, shell, dir };
        // 通知开关打开，保证 `notify` 走到壳；其余设置保持默认。
        let _ = fixture.dispatch("save-setting", json!({ "notifDesktop": true }));
        fixture
    }

    fn dispatch(&self, method: &str, args: Value) -> RpcResult {
        rpc::dispatch(&self.state, method, &args)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

type Route = (&'static str, Value, Option<&'static str>);

/// 壳通道 → (调用参数, 期望的 HostShell 方法名)。
fn host_routes() -> Vec<Route> {
    vec![
        // ---- 主窗 ----
        ("window-minimize", json!({}), Some("window_minimize")),
        ("window-maximize", json!({}), Some("window_maximize")),
        ("window-close", json!({}), Some("hide_main_window")),
        ("window-is-maximized", json!({}), Some("window_is_maximized")),
        ("get-window-state", json!({}), Some("window_state")),
        // ---- 剪贴板 ----
        (
            "clipboard-write-text",
            json!(["hello"]),
            Some("clipboard_write_text"),
        ),
        (
            "clipboard-write-image",
            json!(["iVBORw0KGgo="]),
            Some("clipboard_write_image"),
        ),
        // ---- 通知 ----
        (
            "notify",
            json!([{ "title": "t", "body": "b", "chatType": "group", "targetId": 1 }]),
            Some("notify"),
        ),
        // ---- 文件 ----
        ("select-file", json!({}), Some("pick_files")),
        ("select-image", json!({}), Some("pick_files")),
        (
            "save-file-to",
            json!(["/mock/out.bin", "aGVsbG8="]),
            Some("save_file"),
        ),
        (
            "download-file",
            json!(["aGVsbG8=", "hello.txt"]),
            Some("save_file"),
        ),
        (
            "download-url",
            json!(["https://example.com/a.txt", "a.txt"]),
            Some("save_file"),
        ),
        (
            "export-markdown-png",
            json!(["chat-export"]),
            Some("save_file"),
        ),
        // ---- 外链 / 相机 / 拖出 / flush ----
        (
            "open-external",
            json!(["https://example.com"]),
            Some("open_external"),
        ),
        ("launch-camera", json!({}), Some("launch_camera")),
        ("cancel-camera", json!({}), Some("cancel_camera")),
        ("start-file-drag", json!({}), None),
        ("app-flush-done", json!({}), Some("app_flush_done")),
        // ---- 工具宿主窗 ----
        (
            "open-tool-window",
            json!([{ "id": "tool-1", "name": "测试工具" }]),
            Some("open_tool_window"),
        ),
        (
            "tool-window-get-init",
            json!([{ "id": "tool-1" }]),
            Some("get_tool_window_init"),
        ),
        (
            "close-tool-window",
            json!(["tool-1"]),
            Some("close_tool_window"),
        ),
        (
            "tools-stop-background",
            json!(["tool-1"]),
            Some("stop_background_tool"),
        ),
        ("tools-list-background", json!({}), Some("list_background_tools")),
        (
            "tool-window-set-dirty",
            json!(["tool-1", true]),
            Some("set_tool_window_dirty"),
        ),
        (
            "tool-window-confirm-close",
            json!(["tool-1", true]),
            Some("confirm_tool_window_close"),
        ),
        (
            "tool-window-set-title",
            json!(["tool-1", "标题"]),
            Some("set_tool_window_title"),
        ),
        (
            "tool-send-image",
            json!([{ "png": "aGVsbG8=" }]),
            Some("send_tool_image"),
        ),
        ("tool-users-req", json!({}), Some("request_tool_users")),
        (
            "tool-users-res",
            json!(["req-1", { "users": [] }]),
            Some("resolve_tool_users"),
        ),
        // ---- 更新三件套（MockShell 不走 host_rpc 快路径）----
        ("check-for-update", json!({}), Some("check_update")),
        ("download-update", json!({}), Some("download_update")),
        ("install-update", json!({}), Some("install_update")),
        // ---- 单实例 / 自启 / 角标 ----
        ("__internal-show", json!({}), Some("show_main_window")),
        ("sync-autostart", json!([true]), Some("sync_autostart")),
        ("set-badge-count", json!([3]), Some("set_badge_count")),
    ]
}

#[test]
fn host_route_table_covers_every_registered_channel() {
    let routes = host_routes();
    let routed: Vec<&str> = routes.iter().map(|(method, _, _)| *method).collect();
    for method in HOST_CHANNELS {
        assert!(
            routed.contains(&method),
            "HOST_CHANNELS 里的 `{method}` 没有对应的契约测试行"
        );
    }
    assert_eq!(
        routed.len(),
        HOST_CHANNELS.len(),
        "契约表与 HOST_CHANNELS 数量不一致"
    );
}

#[test]
fn every_host_channel_routes_through_the_shell() {
    let fixture = Fixture::new("routes");
    for (method, args, expected) in host_routes() {
        fixture.shell.clear_calls();
        let result = fixture.dispatch(method, args);
        match &result {
            Ok(_) => {}
            Err(err) => assert!(
                !matches!(err.code, "not_found" | "not_implemented"),
                "`{method}` 没有被路由（code={}）",
                err.code
            ),
        }
        if let Some(expected) = expected {
            let calls = fixture.shell.calls();
            assert!(
                calls.iter().any(|call| call == expected),
                "`{method}` 期望调用 HostShell::{expected}，实际调用 {calls:?}"
            );
        }
    }
}

#[test]
fn select_file_forwards_picked_file_and_keeps_legacy_shape() {
    let fixture = Fixture::new("pick");
    fixture.shell.set_pick_files(vec![PickedFile {
        name: "photo.png".to_string(),
        path: "/mock/photo.png".to_string(),
        size: 12,
        data_base64: "iVBORw0KGgo=".to_string(),
        mime: String::new(), // 让 core 按路径补 MIME（图片兜底 image/png）
        source: None,
    }]);
    let value = fixture
        .dispatch("select-image", json!({}))
        .expect("select-image 应成功");
    assert_eq!(value["success"], json!(true));
    assert_eq!(value["name"], json!("photo.png"));
    assert_eq!(value["path"], json!("/mock/photo.png"));
    assert_eq!(value["size"], json!(12));
    assert_eq!(value["data"], json!("iVBORw0KGgo="));
    assert_eq!(value["mime"], json!("image/png"));
}

#[test]
fn canceled_pick_returns_canceled_shape() {
    let fixture = Fixture::new("pick-cancel");
    // MockShell 未预置文件 → 视为用户取消。
    let value = fixture
        .dispatch("select-file", json!({}))
        .expect("取消也是成功返回");
    assert_eq!(value["success"], json!(false));
    assert_eq!(value["canceled"], json!(true));
}

#[test]
fn save_file_to_validates_path_and_base64_before_touching_shell() {
    let fixture = Fixture::new("save");
    fixture.shell.clear_calls();

    // 空路径 → 旧行为 {success:false,unsupported:true}，不调壳。
    let value = fixture
        .dispatch("save-file-to", json!({}))
        .expect("空路径应成功返回");
    assert_eq!(value["unsupported"], json!(true));
    assert!(fixture.shell.calls().is_empty());

    // 非法 base64 → 旧桌面壳形状 {success:false,error:"文件数据无效"}，不调壳。
    let value = fixture
        .dispatch("save-file-to", json!(["/mock/out.bin", "不是 base64@@"]))
        .expect("参数错误也是成功返回");
    assert_eq!(value["success"], json!(false));
    assert!(
        value["error"].as_str().unwrap_or_default().contains("文件数据无效"),
        "实际: {value:?}"
    );
    assert!(fixture.shell.calls().is_empty());

    // 正常写入 → 走壳并返回 path。
    fixture.shell.set_save_outcome(SaveOutcome::saved(Some(
        "/mock/out.bin".to_string(),
    )));
    let value = fixture
        .dispatch("save-file-to", json!(["/mock/out.bin", "aGVsbG8="]))
        .expect("正常写入应成功");
    assert_eq!(value["success"], json!(true));
    assert_eq!(value["path"], json!("/mock/out.bin"));
}

#[test]
fn download_url_rejects_non_http_scheme() {
    let fixture = Fixture::new("download-url");
    for url in ["file:///etc/passwd", "javascript:alert(1)", "ftp://host/a"] {
        // 旧桌面壳对非法地址返回 Ok({success:false,error:"地址无效"})。
        let value = fixture
            .dispatch("download-url", json!([url]))
            .expect("地址非法也是成功返回");
        assert_eq!(value["success"], json!(false), "{url}");
        assert!(
            value["error"].as_str().unwrap_or_default().contains("地址无效"),
            "{url} → {value:?}"
        );
    }
}

#[test]
fn notify_respects_desktop_notification_setting() {
    let fixture = Fixture::new("notify");
    let payload = json!([{ "title": "新消息", "body": "hello" }]);
    let shown = fixture.dispatch("notify", payload.clone()).expect("通知应成功");
    assert_eq!(shown["success"], json!(true));
    assert_eq!(fixture.shell.notify_payloads().len(), 1);

    // 关闭桌面通知后应 skipped 且不再调壳。
    let _ = fixture.dispatch("save-setting", json!({ "notifDesktop": false }));
    let before = fixture.shell.notify_payloads().len();
    fixture.shell.clear_calls();
    let skipped = fixture.dispatch("notify", payload).expect("跳过也是成功");
    assert_eq!(skipped["skipped"], json!(true));
    assert_eq!(fixture.shell.notify_payloads().len(), before);
}

#[test]
fn window_maximize_returns_legacy_raw_bool_and_publishes_event() {
    let fixture = Fixture::new("maximize");
    let value = fixture
        .dispatch("window-maximize", json!({}))
        .expect("最大化应成功");
    // 旧桌面壳的返回值就是裸 bool（不是 `{maximized}` 对象），必须保持一致。
    assert_eq!(value, json!(true));
    let sticky = fixture.state.bus.sticky_snapshot();
    assert!(
        sticky.iter().any(|event| event.channel == "window-maximized"),
        "应推送 window-maximized 事件，实际 {:?}",
        sticky.iter().map(|event| &event.channel).collect::<Vec<_>>()
    );
}

#[test]
fn shim_channels_fall_back_to_shell_host_rpc() {
    let fixture = Fixture::new("host-rpc");
    // 壳私有通道（桌面专属）：core 不认识，交给 HostShell::host_rpc。
    let value = fixture
        .dispatch("window-start-dragging", json!(["main"]))
        .expect("host_rpc 认识的通道应成功");
    assert_eq!(value["success"], json!(true));
    let calls = fixture.shell.host_rpc_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0, "window-start-dragging");

    // 壳也不认识的通道 → 已知但未实现（不是 not_found）。
    let err = fixture
        .dispatch("site-notice-action", json!({}))
        .expect_err("未实现的已知通道应报 not_implemented");
    assert_eq!(err.code, "not_implemented");
}

#[test]
fn android_bridge_internal_channels_publish_events() {
    let fixture = Fixture::new("bridge");
    let value = fixture
        .dispatch(
            "__notif-click",
            json!({ "chatType": "group", "targetId": 1, "snippet": "hi" }),
        )
        .expect("__notif-click 应成功");
    assert_eq!(value, json!({ "ok": true }));

    let mut receiver = fixture.state.bus.subscribe();
    let _ = fixture.dispatch("__lifecycle", json!({ "state": "paused" }));
    let event = receiver.try_recv().expect("应收到 lifecycle 事件");
    assert_eq!(event.channel, "lifecycle");
    assert_eq!(event.data["state"], json!("paused"));
}
