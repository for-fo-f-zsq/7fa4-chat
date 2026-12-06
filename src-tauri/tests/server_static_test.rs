//! 静态资源映射 / SPA 兜底 / 穿越防护 / MIME / cache / index.html 注入 测试。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use chat7fa4_tauri::server::{
    boot_script, cache_control_for, dev_init_script, dev_origin_for, has_extension, inject_boot,
    mime_for, percent_decode, resolve_static, window_role_for_path, StaticResolution,
};
use chat7fa4_tauri::state::AppState;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dist() -> PathBuf {
    let index = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "7fa4-tauri-dist-{}-{index}",
        std::process::id()
    ));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(dir.join("index.html"), "<html><head></head><body></body></html>").unwrap();
    std::fs::write(dir.join("assets").join("app.js"), "console.log(1)").unwrap();
    std::fs::create_dir_all(dir.join("qqface")).unwrap();
    std::fs::write(dir.join("qqface").join("face-1.webp"), b"webp").unwrap();
    std::fs::write(dir.join("tool-window.html"), "<html></html>").unwrap();
    dir
}

#[test]
fn path_traversal_is_rejected() {
    let dist = temp_dist();
    for bad in [
        "/../etc/passwd",
        "/%2e%2e/etc/passwd",
        "/%2E%2E/%2E%2E/etc/passwd",
        "/a/../../b",
        "//etc/passwd",
        "/a\\b.js",
        "/a%2fb",
        "/%ZZ",
        "/%2",
    ] {
        let expected = if bad == "/a%2fb" {
            // 解码成 a/b 后是普通相对路径，无扩展名 → SPA；不是穿越
            StaticResolution::SpaIndex
        } else {
            StaticResolution::BadRequest
        };
        assert_eq!(resolve_static(&dist, bad), expected, "路径 {bad}");
    }
    let _ = std::fs::remove_dir_all(&dist);
}

#[test]
fn absolute_like_paths_do_not_escape_dist() {
    let dist = temp_dist();
    // 绝对路径（解码后 `/etc/passwd` 仍是相对 trim 后的普通段）不应解析到 dist 之外
    assert_eq!(
        resolve_static(&dist, "/etc/passwd"),
        StaticResolution::SpaIndex,
        "无扩展名的绝对路径在 SPA 规则下回落 index，但绝不是一个可读的 dist 外文件"
    );
    assert_eq!(
        resolve_static(&dist, "/etc/passwd%00.png"),
        StaticResolution::BadRequest
    );
    let _ = std::fs::remove_dir_all(&dist);
}

#[test]
fn spa_and_extension_rules() {
    let dist = temp_dist();
    // 无扩展名 → SPA（index.html）
    assert_eq!(resolve_static(&dist, "/"), StaticResolution::SpaIndex);
    assert_eq!(resolve_static(&dist, "/chat"), StaticResolution::SpaIndex);
    assert_eq!(resolve_static(&dist, "/user/123"), StaticResolution::SpaIndex);
    // 带扩展名且存在 → 文件
    assert_eq!(
        resolve_static(&dist, "/assets/app.js"),
        StaticResolution::File(dist.join("assets").join("app.js"))
    );
    assert_eq!(
        resolve_static(&dist, "/qqface/face-1.webp"),
        StaticResolution::File(dist.join("qqface").join("face-1.webp"))
    );
    assert_eq!(
        resolve_static(&dist, "/index.html"),
        StaticResolution::File(dist.join("index.html"))
    );
    // 带扩展名但不存在 → 404（不许回落 index.html）
    assert_eq!(
        resolve_static(&dist, "/assets/missing.js"),
        StaticResolution::NotFound
    );
    // 点段：`.` 忽略
    assert_eq!(
        resolve_static(&dist, "/./assets/app.js"),
        StaticResolution::File(dist.join("assets").join("app.js"))
    );
    let _ = std::fs::remove_dir_all(&dist);
}

#[test]
fn extension_and_percent_helpers() {
    assert!(has_extension("app.js"));
    assert!(has_extension("a.webp"));
    assert!(!has_extension("chat"));
    assert!(!has_extension(".env"));
    assert!(!has_extension("a."));

    assert_eq!(percent_decode("%2e%2e").as_deref(), Some(".."));
    assert_eq!(percent_decode("abc%20def").as_deref(), Some("abc def"));
    assert_eq!(percent_decode("%2"), None);
    assert_eq!(percent_decode("%ZZ"), None);
}

#[test]
fn mime_and_cache_policy() {
    assert_eq!(mime_for("assets/app.js"), "text/javascript; charset=utf-8");
    assert_eq!(mime_for("index.html"), "text/html; charset=utf-8");
    assert_eq!(mime_for("qqface/face-1.webp"), "image/webp");
    assert_eq!(mime_for("fonts/x.woff2"), "font/woff2");
    assert_eq!(mime_for("icon.svg"), "image/svg+xml");
    assert_eq!(mime_for("noext"), "application/octet-stream");

    assert_eq!(cache_control_for("index.html"), "no-store");
    assert_eq!(
        cache_control_for("assets/app.js"),
        "public, max-age=31536000, immutable"
    );
    assert_eq!(
        cache_control_for("qqface/face-1.webp"),
        "public, max-age=31536000, immutable"
    );
    assert_eq!(
        cache_control_for("fonts/x.woff2"),
        "public, max-age=31536000, immutable"
    );
    assert_eq!(cache_control_for("other/a.txt"), "no-cache");
}

#[test]
fn boot_injection_lands_before_head_close() {
    let dir = temp_dist();
    let state = AppState::new(dir.clone(), dir.clone(), Arc::new(chat7fa4_tauri::NullShell));
    let html = "<html><head><title>x</title></head><body>hi</body></html>";
    let injected = inject_boot(html, &state, "main");

    assert!(injected.contains("window.__7FA4_RPC__"));
    assert!(injected.contains("window.__7FA4_WIN_STATE__"));
    assert!(injected.contains("window.__7FA4_WIN__=\"main\""));
    assert!(injected.contains("\"maximized\":false"));
    assert!(injected.contains(&state.token));
    assert!(injected.contains("\"platform\":\""));
    assert!(injected.contains("\"version\":\""));

    let script_pos = injected.find("window.__7FA4_RPC__").unwrap();
    let head_close = injected.find("</head>").unwrap();
    assert!(
        script_pos < head_close,
        "启动注入必须在 </head> 之前（保证页面脚本执行前可用）"
    );
    // 注入不应破坏原文档
    assert!(injected.contains("<title>x</title>"));
    assert!(injected.ends_with("</html>"));

    // 大写 </HEAD> 也要能命中
    let upper = inject_boot("<HTML><HEAD></HEAD><BODY></BODY></HTML>", &state, "main");
    assert!(upper.find("window.__7FA4_RPC__").unwrap() < upper.find("</HEAD>").unwrap());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn window_role_for_path_matches_entry_htmls() {
    assert_eq!(window_role_for_path("index.html"), "main");
    assert_eq!(window_role_for_path("site-notice.html"), "site-notice");
    assert_eq!(window_role_for_path("tool-window.html"), "tool");
    // 子目录/大小写/未知 html 兜底到 main
    assert_eq!(window_role_for_path("aux/Site-Notice.html"), "site-notice");
    assert_eq!(window_role_for_path("other.html"), "main");
}

#[test]
fn inject_boot_uses_requested_window_label() {
    let dir = temp_dist();
    let state = AppState::new(dir.clone(), dir.clone(), Arc::new(chat7fa4_tauri::NullShell));
    let injected = inject_boot("<html><head></head></html>", &state, "site-notice");
    assert!(injected.contains("window.__7FA4_WIN__=\"site-notice\""));
    assert!(!injected.contains("window.__7FA4_WIN__=\"main\""));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn inject_boot_reuses_boot_script() {
    let dir = temp_dist();
    let state = AppState::new(dir.clone(), dir.clone(), Arc::new(chat7fa4_tauri::NullShell));
    let boot = boot_script(&state, "main");
    assert!(boot.contains("window.__7FA4_RPC__="));
    assert!(boot.contains("window.__7FA4_WIN_STATE__="));
    assert!(boot.contains("window.__7FA4_WIN__=\"main\""));
    // inject_boot 只是把同一段启动信息包进 <script>，两者不能漂移。
    let injected = inject_boot("<html><head></head></html>", &state, "main");
    assert!(injected.contains(&format!("<script>{boot}</script>")));
    // 纯 JS 片段本身不能带标签（dev 模式会直接拼进 initialization_script）。
    assert!(!boot.contains("<script"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dev_origin_for_normalizes_and_rejects_bad_values() {
    assert_eq!(
        dev_origin_for("http://127.0.0.1:5173/").as_deref(),
        Some("http://127.0.0.1:5173")
    );
    assert_eq!(
        dev_origin_for("  http://localhost:5173/renderer/  ").as_deref(),
        Some("http://localhost:5173")
    );
    assert_eq!(
        dev_origin_for("https://dev.example.com").as_deref(),
        Some("https://dev.example.com")
    );
    // 空值 / 非法 URL / 非 http(s) 一律 None（主窗回落到本地 dist 页面）。
    assert_eq!(dev_origin_for(""), None);
    assert_eq!(dev_origin_for("   "), None);
    assert_eq!(dev_origin_for("not a url"), None);
    assert_eq!(dev_origin_for("file:///tmp/index.html"), None);
}

#[test]
fn dev_init_script_bridges_rpc_and_events() {
    let dir = temp_dist();
    let state = AppState::new(dir.clone(), dir.clone(), Arc::new(chat7fa4_tauri::NullShell));
    state.set_ports(23456, None);
    let script = dev_init_script(&state, "main");

    // 启动信息必须在桥接脚本之前（shim 依赖 window.__7FA4_RPC__）。
    let boot_pos = script.find("window.__7FA4_RPC__=").unwrap();
    let bridge_pos = script.find("var RUST_ORIGIN =").unwrap();
    assert!(boot_pos < bridge_pos);
    assert!(script.contains("\"http://127.0.0.1:23456\""));
    // dev 把 `rpc.base` 钉到本地 Rust origin（生产注入的是空串=同源）。
    assert!(script.contains("window.__7FA4_RPC__.base=\"http://127.0.0.1:23456\";"));
    // 桥接只改写 /__ 端点与渲染层 API 前缀，不能把 dev server 的资源请求也劫持走。
    assert!(script.contains("DEV_ORIGIN + \"/__\""));
    assert!(script.contains("\"/api/\""));
    assert!(script.contains("window.fetch = function"));
    assert!(script.contains("window.EventSource = DevEventSource"));
    assert!(script.contains(&state.token));
    assert!(!script.contains("<script"));

    let _ = std::fs::remove_dir_all(&dir);
}