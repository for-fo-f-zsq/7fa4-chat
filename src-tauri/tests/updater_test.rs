//! `src-tauri/src/updater.rs` 的离线单测。
//!
//! 覆盖：`latest.json` / `latest-linux.yml` / 赞助名单解析、版本比较、GitLab 基址、
//! pending 目录、`not-packaged` 分支与「不可达上游」的失败形状。
//!
//! 不做真实下载/真实安装（避免测试进程被安排退出）。

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use chat7fa4_tauri::state::AppState;
use chat7fa4_tauri::updater::{
    compare_version, dispatch, fetch_changelog, fetch_sponsors, gitlab_api_base, is_packaged,
    latest_package_base, official_site_url, parse_latest_json, parse_latest_yml_version,
    parse_sponsors, pending_dir, UPDATE_CHECK_INTERVAL_MS, UPDATE_FIRST_CHECK_DELAY_MS,
};
use serde_json::json;

// ---------------------------------------------------------------------------
// 脚手架
// ---------------------------------------------------------------------------

fn temp_root(name: &str) -> PathBuf {
    let mut path = std::env::temp_dir();
    path.push(format!(
        "7fa4-updater-test-{name}-{}-{:04x}",
        std::process::id(),
        rand::random::<u16>()
    ));
    fs::create_dir_all(&path).expect("创建测试临时目录");
    path
}

fn test_state(root: &std::path::Path) -> Arc<AppState> {
    Arc::new(AppState::new(root.to_path_buf(), root.to_path_buf(), Arc::new(chat7fa4_tauri::NullShell)))
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

#[test]
fn parses_latest_json() {
    let sha = "a".repeat(64);
    let value = json!({
        "version": "4.0.4",
        "sha256": sha,
        "size": 12_345,
        "url": "7fa4-chat-linux-x64.tar.gz",
        "notesUrl": "https://jx.7fa4.cn/notes",
    });
    let info = parse_latest_json(&value).expect("合法 latest.json");
    assert_eq!(info.version, "4.0.4");
    assert_eq!(info.sha256.as_deref(), Some(sha.as_str()));
    assert_eq!(info.size, Some(12_345));
    assert_eq!(info.url.as_deref(), Some("7fa4-chat-linux-x64.tar.gz"));
    assert_eq!(info.notes_url.as_deref(), Some("https://jx.7fa4.cn/notes"));

    // 非法 sha256 被丢弃（而不是整体失败）
    let value = json!({ "version": "4.0.4", "sha256": "xyz" });
    let info = parse_latest_json(&value).expect("无 sha 也应可用");
    assert!(info.sha256.is_none());
    assert!(info.size.is_none());
    assert!(info.url.is_none());

    // 版本非法 / 缺版本 / 非对象
    assert!(parse_latest_json(&json!({ "version": "bad version" })).is_none());
    assert!(parse_latest_json(&json!({ "sha256": "a".repeat(64) })).is_none());
    assert!(parse_latest_json(&json!([1, 2, 3])).is_none());
    assert!(parse_latest_json(&json!("4.0.4")).is_none());
}

#[test]
fn parses_latest_linux_yml() {
    assert_eq!(
        parse_latest_yml_version("version: 4.0.3\nfiles:\n  - url: x\n"),
        Some("4.0.3".to_string())
    );
    assert_eq!(
        parse_latest_yml_version("  version: \"4.1.0\"\n"),
        Some("4.1.0".to_string())
    );
    assert_eq!(parse_latest_yml_version("files: []"), None);
    assert_eq!(parse_latest_yml_version("version: bad version"), None);
    assert_eq!(parse_latest_yml_version(""), None);
}

#[test]
fn parses_sponsors() {
    let array = json!([{ "name": "a" }, { "name": "b" }]);
    assert_eq!(parse_sponsors(&array).map(|list| list.len()), Some(2));

    let wrapped = json!({ "list": [1, 2, 3] });
    assert_eq!(parse_sponsors(&wrapped).map(|list| list.len()), Some(3));

    assert!(parse_sponsors(&json!("x")).is_none());
    assert!(parse_sponsors(&json!({ "items": [] })).is_none());
    assert!(parse_sponsors(&json!(null)).is_none());
}

#[test]
fn compares_versions() {
    assert_eq!(compare_version("4.0.3", "4.0.4"), -1);
    assert_eq!(compare_version("4.0.3", "4.0.3"), 0);
    assert_eq!(compare_version("4.1.0", "4.0.9"), 1);
    assert_eq!(compare_version("4.0", "4.0.0"), 0);
    assert_eq!(compare_version("10.0.0", "9.9.9"), 1);
    assert_eq!(compare_version("4.0.3.1", "4.0.3"), 1);
}

// ---------------------------------------------------------------------------
// 基址 / 缓存目录 / 常量
// ---------------------------------------------------------------------------

#[test]
fn base_urls_follow_settings() {
    let root = temp_root("base");
    let state = test_state(&root);

    // http 强制升级为 https、去尾 `/`，避免出现 `https://host:8888:8888`
    assert!(state.settings.save(&json!({ "apiUrl": "http://jx.7fa4.cn/" })));
    assert_eq!(official_site_url(&state), "https://jx.7fa4.cn:8888/7fa4-chat/");
    assert_eq!(
        gitlab_api_base(&state),
        "https://jx.7fa4.cn:9080/api/v4/projects/886"
    );
    assert_eq!(
        latest_package_base(&state),
        "https://jx.7fa4.cn:9080/api/v4/projects/886/packages/generic/7FA4-Chat/latest"
    );

    // apiUrl 自带 :8888 时不能重复拼接
    assert!(state.settings.save(&json!({ "apiUrl": "https://example.org:8888" })));
    assert_eq!(official_site_url(&state), "https://example.org:8888/7fa4-chat/");
    assert_eq!(
        latest_package_base(&state),
        "https://example.org:9080/api/v4/projects/886/packages/generic/7FA4-Chat/latest"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn pending_dir_is_under_updater_cache() {
    let dir = pending_dir();
    assert_eq!(
        dir.file_name().and_then(|name| name.to_str()),
        Some("pending")
    );
    assert_eq!(
        dir.parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str()),
        Some("7fa4-chat-updater")
    );
}

#[test]
fn scheduling_constants_match_electron() {
    assert_eq!(UPDATE_FIRST_CHECK_DELAY_MS, 30_000);
    assert_eq!(UPDATE_CHECK_INTERVAL_MS, 4 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// dispatch / 失败形状
// ---------------------------------------------------------------------------

#[test]
fn dispatch_owns_only_updater_channels() {
    let root = temp_root("dispatch");
    let state = test_state(&root);
    let args = json!([]);

    // 其它模块的 channel 返回 None
    assert!(dispatch(&state, "get-version", &args).is_none());
    assert!(dispatch(&state, "tools-list-installed", &args).is_none());

    // debug 构建默认「未打包」：check/download 立即返回 not-packaged，不触网
    if !is_packaged() {
        let value = dispatch(&state, "check-for-update", &args)
            .expect("check-for-update 应被处理")
            .expect("不应报错");
        assert_eq!(value["status"], json!("not-packaged"));

        let value = dispatch(&state, "download-update", &args)
            .expect("download-update 应被处理")
            .expect("不应报错");
        assert_eq!(value["status"], json!("not-packaged"));
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn packaged_flag_defaults_to_debug() {
    if std::env::var("CHAT7FA4_PACKAGED").is_err() && cfg!(debug_assertions) {
        assert!(!is_packaged());
    }
}

#[test]
fn network_failures_return_failure_shapes() {
    let root = temp_root("network");
    let state = test_state(&root);
    // 不可达但立即拒绝的上游，避免依赖外网。
    assert!(state.settings.save(&json!({ "apiUrl": "http://127.0.0.1:1" })));

    let value = fetch_changelog(&state).expect("fetch-changelog 不应抛错");
    assert_eq!(value["success"], json!(false));
    assert!(value["error"]
        .as_str()
        .map(|error| !error.is_empty())
        .unwrap_or(false));

    let value = fetch_sponsors(&state).expect("fetch-sponsors 不应抛错");
    assert_eq!(value["success"], json!(false));
    assert_eq!(value["list"], json!([]));
    assert!(value["error"]
        .as_str()
        .map(|error| !error.is_empty())
        .unwrap_or(false));

    let _ = fs::remove_dir_all(&root);
}
