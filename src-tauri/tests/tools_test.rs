//! `src-tauri/src/tools.rs` 的离线单测（不依赖真实 OJ/GitLab）。
//!
//! 覆盖：
//! 1. `normalizeToolMeta` 等纯校验函数与 Electron 规则一致；
//! 2. `tools-*` 的 RPC 返回形状（空目录、非法参数、版本门槛）；
//! 3. `tool_router` 在真实 TCP 上的静态服务行为（MIME/Cache-Control/nosniff/404/路径穿越）；
//! 4. `installed.json` 读取与入口回退；
//! 5. `stage_tool_file`/`sha256_hex`。
//!
//! 网络相关 channel（fetch-manifest / install 的下载段）只在「不可达但快速失败」的
//! `127.0.0.1:1` 上验证失败形状，不做真实下载。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chat7fa4_tauri::state::AppState;
use chat7fa4_tauri::tools::{
    compare_tool_version, dispatch, encode_uri_component, gitlab_web_base, is_safe_tool_rel_path,
    mime_for_path, normalize_tool_meta, pick_tool_entry, read_installed_meta, sha256_hex,
    stage_tool_file, tool_router, tools_root, InstalledInfo, ToolFile,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const TOOL_ID: &str = "image";
const TOOL_VERSION: &str = "1.2.0";
const SHA_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------

fn temp_root(name: &str) -> PathBuf {
    let mut path = std::env::temp_dir();
    path.push(format!(
        "7fa4-tools-test-{name}-{}-{:04x}",
        std::process::id(),
        rand::random::<u16>()
    ));
    fs::create_dir_all(&path).expect("创建测试临时目录");
    path
}

fn test_state(root: &Path) -> Arc<AppState> {
    Arc::new(AppState::new(root.to_path_buf(), root.to_path_buf(), Arc::new(chat7fa4_tauri::NullShell)))
}

fn sha_of(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

fn valid_meta_json() -> Value {
    json!({
        "id": TOOL_ID,
        "version": TOOL_VERSION,
        "name": "图片工具",
        "desc": "图片处理",
        "icon": "fa-image",
        "entry": "index.html",
        "minAppVersion": "4.0.0",
        "files": [
            { "path": "index.html", "size": 10, "sha256": SHA_A },
            { "path": "assets/app.js", "size": 20, "sha256": SHA_B },
        ],
    })
}

/// 在 `<data_dir>/tools/<id>/<version>/` 下落三个文件并写 `installed.json`。
fn install_fixture(data_dir: &Path) -> InstalledInfo {
    let id_dir = tools_root(data_dir).join(TOOL_ID);
    let version_dir = id_dir.join(TOOL_VERSION);
    fs::create_dir_all(version_dir.join("assets")).expect("创建工具版本目录");
    fs::create_dir_all(version_dir.join("deep")).expect("创建工具子目录");

    let index_html: &[u8] = b"<html><body>tool-ui</body></html>";
    let app_js: &[u8] = b"console.log('tool');";
    let nested_js: &[u8] = b"export default 1;";
    fs::write(version_dir.join("index.html"), index_html).expect("写 index.html");
    fs::write(version_dir.join("assets/app.js"), app_js).expect("写 app.js");
    fs::write(version_dir.join("deep/nested.js"), nested_js).expect("写 nested.js");
    // 不在清单里的文件（不应被静态服务暴露）。
    fs::write(version_dir.join("secret.txt"), b"top-secret").expect("写 secret.txt");

    let files = vec![
        ToolFile {
            path: "index.html".to_string(),
            size: index_html.len() as u64,
            sha256: sha_of(index_html),
        },
        ToolFile {
            path: "assets/app.js".to_string(),
            size: app_js.len() as u64,
            sha256: sha_of(app_js),
        },
        ToolFile {
            path: "deep/nested.js".to_string(),
            size: nested_js.len() as u64,
            sha256: sha_of(nested_js),
        },
    ];
    let installed = InstalledInfo {
        version: TOOL_VERSION.to_string(),
        installed_at: "2026-01-01T00:00:00.000Z".to_string(),
        size: files.iter().map(|file| file.size).sum(),
        files,
    };
    let manifest = json!({
        "version": installed.version,
        "installedAt": installed.installed_at,
        "size": installed.size,
        "files": installed.files.iter().map(|file| {
            json!({ "path": file.path, "size": file.size, "sha256": file.sha256 })
        }).collect::<Vec<_>>(),
    });
    let text = serde_json::to_string_pretty(&manifest).expect("序列化 installed.json");
    fs::write(id_dir.join("installed.json"), text).expect("写 installed.json");
    installed
}

/// 起一个只挂 `tool_router` 的真实 HTTP 服务，返回基址。
async fn spawn_tool_server(state: Arc<AppState>) -> String {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("绑定测试端口");
    let port = listener.local_addr().expect("读取测试端口").port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, tool_router(state).into_make_service()).await;
    });
    format!("http://127.0.0.1:{port}")
}

fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("创建测试 HTTP 客户端")
}

// ---------------------------------------------------------------------------
// 1. 纯函数 / 规范化
// ---------------------------------------------------------------------------

#[test]
fn normalizes_valid_tool_meta() {
    let meta = normalize_tool_meta(&valid_meta_json()).expect("合法工具元数据应通过");
    assert_eq!(meta.id, TOOL_ID);
    assert_eq!(meta.version, TOOL_VERSION);
    assert_eq!(meta.dir, format!("{TOOL_ID}/{TOOL_VERSION}"));
    assert_eq!(meta.entry, "index.html");
    assert_eq!(meta.size, 30);
    assert_eq!(meta.min_app_version, "4.0.0");
    assert_eq!(meta.files.len(), 2);
}

#[test]
fn rejects_invalid_tool_meta() {
    // id 大写（对齐 Electron `^[a-z0-9][a-z0-9_-]*$`）
    let mut raw = valid_meta_json();
    raw["id"] = json!("Image");
    assert!(normalize_tool_meta(&raw).is_none());

    // 版本号非法
    let mut raw = valid_meta_json();
    raw["version"] = json!(".1");
    assert!(normalize_tool_meta(&raw).is_none());

    // dir 与 id/version 不一致
    let mut raw = valid_meta_json();
    raw["dir"] = json!("image/9.9.9");
    assert!(normalize_tool_meta(&raw).is_none());

    // entry 不在 files 中
    let mut raw = valid_meta_json();
    raw["entry"] = json!("missing.html");
    assert!(normalize_tool_meta(&raw).is_none());

    // entry 路径穿越
    let mut raw = valid_meta_json();
    raw["entry"] = json!("../index.html");
    assert!(normalize_tool_meta(&raw).is_none());

    // 重复文件路径
    let mut raw = valid_meta_json();
    raw["files"] = json!([
        { "path": "index.html", "size": 1, "sha256": SHA_A },
        { "path": "index.html", "size": 2, "sha256": SHA_B },
    ]);
    assert!(normalize_tool_meta(&raw).is_none());

    // 非法 sha256
    let mut raw = valid_meta_json();
    raw["files"] = json!([{ "path": "index.html", "size": 1, "sha256": "xyz" }]);
    assert!(normalize_tool_meta(&raw).is_none());

    // files 为空
    let mut raw = valid_meta_json();
    raw["files"] = json!([]);
    assert!(normalize_tool_meta(&raw).is_none());

    // 非对象
    assert!(normalize_tool_meta(&json!("image")).is_none());
}

#[test]
fn icon_falls_back_to_default() {
    let mut raw = valid_meta_json();
    raw["icon"] = json!("😀 非法图标");
    let meta = normalize_tool_meta(&raw).expect("应通过");
    assert_eq!(meta.icon, "fas fa-puzzle-piece");

    let mut raw = valid_meta_json();
    raw["icon"] = json!("");
    let meta = normalize_tool_meta(&raw).expect("应通过");
    assert_eq!(meta.icon, "fas fa-puzzle-piece");
}

#[test]
fn validators_and_helpers() {
    assert!(is_safe_tool_rel_path("assets/app.js"));
    assert!(is_safe_tool_rel_path("index.html"));
    assert!(!is_safe_tool_rel_path("../etc/passwd"));
    assert!(!is_safe_tool_rel_path("a//b"));
    assert!(!is_safe_tool_rel_path("/abs.js"));
    assert!(!is_safe_tool_rel_path("C:/x.js"));
    assert_eq!(compare_tool_version("1.10.0", "1.9.9"), 1);
    assert_eq!(compare_tool_version("1.0", "1.0.0"), 0);
    assert_eq!(encode_uri_component("a b/中"), "a%20b%2F%E4%B8%AD");
    assert_eq!(mime_for_path("index.html"), "text/html; charset=utf-8");
    assert_eq!(mime_for_path("a/b.css"), "text/css; charset=utf-8");
    assert_eq!(mime_for_path("x.bin"), "application/octet-stream");
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn stages_tool_files_atomically() {
    let root = temp_root("stage");
    let staging = root.join("staging");
    let written = stage_tool_file(&staging, "assets/app.js", b"abc").expect("应写入文件");
    assert_eq!(fs::read(&written).expect("读回文件"), b"abc");
    assert!(stage_tool_file(&staging, "../escape.js", b"x").is_err());
    let _ = fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// 2. RPC 形状
// ---------------------------------------------------------------------------

#[test]
fn dispatch_owns_only_tools_channels() {
    let root = temp_root("dispatch");
    let state = test_state(&root);
    let args = json!([]);

    // 其它模块的 channel 必须返回 None（交给 rpc.rs 继续 fallback）
    assert!(dispatch(&state, "get-version", &args).is_none());
    assert!(dispatch(&state, "check-for-update", &args).is_none());
    assert!(dispatch(&state, "store-load-prefs", &args).is_none());

    for channel in [
        "tools-fetch-manifest",
        "tools-install",
        "tools-remove",
        "tools-list-installed",
        "tools-get-entry-url",
    ] {
        assert!(
            dispatch(&state, channel, &args).is_some(),
            "channel {channel} 应由 tools 模块处理"
        );
    }

    // 空目录：已安装列表为空但成功
    let value = dispatch(&state, "tools-list-installed", &args)
        .expect("list-installed 应被处理")
        .expect("list-installed 不应报错");
    assert_eq!(value["success"], json!(true));
    assert_eq!(value["installed"], json!({}));

    // 非法 id
    let value = dispatch(&state, "tools-remove", &json!(["Bad Id"]))
        .expect("应处理")
        .expect("应返回 Ok");
    assert_eq!(value["success"], json!(false));

    // 未安装工具取入口
    let value = dispatch(&state, "tools-get-entry-url", &json!([TOOL_ID, "index.html"]))
        .expect("应处理")
        .expect("应返回 Ok");
    assert_eq!(value["success"], json!(false));

    // 非法元数据
    let value = dispatch(&state, "tools-install", &json!([{ "id": "BAD" }]))
        .expect("应处理")
        .expect("应返回 Ok");
    assert_eq!(value["success"], json!(false));

    // 版本门槛（Electron：minAppVersion 高于当前版本时拒绝）
    let mut too_new = valid_meta_json();
    too_new["minAppVersion"] = json!("99.0.0");
    let value = dispatch(&state, "tools-install", &json!([too_new]))
        .expect("应处理")
        .expect("应返回 Ok");
    assert_eq!(value["success"], json!(false));
    assert!(value["error"]
        .as_str()
        .unwrap_or_default()
        .contains("请先更新应用"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn manifest_failure_shape_without_network() {
    let root = temp_root("manifest");
    let state = test_state(&root);
    // 不可达但立即失败的上游：验证失败形状，不依赖外网。
    assert!(state.settings.save(&json!({ "apiUrl": "http://127.0.0.1:1" })));

    let value = dispatch(&state, "tools-fetch-manifest", &json!([]))
        .expect("应处理")
        .expect("应返回 Ok");
    assert_eq!(value["success"], json!(false));
    assert_eq!(value["tools"], json!([]));
    assert!(value["error"].as_str().map(|text| !text.is_empty()).unwrap_or(false));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn gitlab_base_follows_settings() {
    let root = temp_root("gitlab");
    let state = test_state(&root);

    assert!(state.settings.save(&json!({ "apiUrl": "http://jx.7fa4.cn/" })));
    assert_eq!(gitlab_web_base(&state), "https://jx.7fa4.cn:9080");

    assert!(state.settings.save(&json!({ "apiUrl": "https://example.org" })));
    assert_eq!(gitlab_web_base(&state), "https://example.org:9080");

    let _ = fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// 3. installed.json 读取 / 入口回退
// ---------------------------------------------------------------------------

#[test]
fn reads_installed_meta_and_picks_entry() {
    let root = temp_root("installed");
    let _ = install_fixture(&root);

    let id_dir = tools_root(&root).join(TOOL_ID);
    let read = read_installed_meta(&id_dir).expect("应读到 installed.json");
    assert_eq!(read.version, TOOL_VERSION);
    assert_eq!(read.files.len(), 3);

    assert_eq!(pick_tool_entry(&read, "").as_deref(), Some("index.html"));
    assert_eq!(pick_tool_entry(&read, "index.html").as_deref(), Some("index.html"));
    assert_eq!(pick_tool_entry(&read, "assets/app.js").as_deref(), Some("assets/app.js"));

    // 未安装（目录不存在）
    assert!(read_installed_meta(&tools_root(&root).join("missing")).is_none());

    // 版本非法视为未安装
    let bad_dir = tools_root(&root).join("broken");
    fs::create_dir_all(&bad_dir).expect("创建目录");
    fs::write(bad_dir.join("installed.json"), r#"{"version":"bad version"}"#).expect("写文件");
    assert!(read_installed_meta(&bad_dir).is_none());

    let _ = fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// 4. tool_router 静态服务（真实 HTTP）
// ---------------------------------------------------------------------------

#[tokio::test]
async fn tool_router_serves_only_manifest_files() {
    let root = temp_root("router");
    let state = test_state(&root);
    install_fixture(&root);
    let base = spawn_tool_server(state).await;
    let client = http_client();

    // 入口（无 rel）
    let response = client
        .get(format!("{base}/__tools/{TOOL_ID}"))
        .send()
        .await
        .expect("请求入口");
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-cache")
    );
    assert_eq!(
        response
            .headers()
            .get("x-content-type-options")
            .and_then(|value| value.to_str().ok()),
        Some("nosniff")
    );
    let body = response.text().await.expect("读取入口内容");
    assert!(body.contains("tool-ui"));

    // 带目录的子资源（MIME 按扩展名）
    let response = client
        .get(format!("{base}/__tools/{TOOL_ID}/assets/app.js"))
        .send()
        .await
        .expect("请求 JS");
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("text/javascript; charset=utf-8")
    );
    let body = response.text().await.expect("读取 JS");
    assert!(body.contains("console.log"));

    let response = client
        .get(format!("{base}/__tools/{TOOL_ID}/deep/nested.js"))
        .send()
        .await
        .expect("请求深层文件");
    assert_eq!(response.status(), reqwest::StatusCode::OK);

    // 清单里没有的文件 → 404（即使磁盘上存在）
    let response = client
        .get(format!("{base}/__tools/{TOOL_ID}/secret.txt"))
        .send()
        .await
        .expect("请求未登记文件");
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);

    // 不存在的文件 → 404
    let response = client
        .get(format!("{base}/__tools/{TOOL_ID}/assets/missing.js"))
        .send()
        .await
        .expect("请求缺失文件");
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);

    // 路径穿越（百分号编码的 ..）
    let response = client
        .get(format!("{base}/__tools/{TOOL_ID}/%2e%2e/%2e%2e/etc/passwd"))
        .send()
        .await
        .expect("请求穿越路径");
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);

    // 非法 id → 404
    let response = client
        .get(format!("{base}/__tools/Bad%20id/index.html"))
        .send()
        .await
        .expect("请求非法 id");
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);

    // 未安装工具 → 404
    let response = client
        .get(format!("{base}/__tools/missing/index.html"))
        .send()
        .await
        .expect("请求未安装工具");
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn tool_router_rejects_unknown_routes() {
    let root = temp_root("router-unknown");
    let state = test_state(&root);
    let base = spawn_tool_server(state).await;
    let client = http_client();

    let response = client.get(format!("{base}/")).send().await.expect("请求根路径");
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);
    let response = client
        .get(format!("{base}/index.html"))
        .send()
        .await
        .expect("请求非 __tools 路径");
    assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);

    let _ = fs::remove_dir_all(&root);
}
