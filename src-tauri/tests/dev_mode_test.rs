//! dev 模式（`CHAT7FA4_DEV_URL`）跨源桥接的端到端 HTTP 测试。
//!
//! 独立测试进程：`server::dev_origin()` 用 `OnceLock` 缓存环境变量，必须和
//! `server_static_test.rs`（断言生产 origin 白名单）隔离，避免 env 语义互相污染。
//!
//! 验证什么：主窗加载 Vite dev server 页面（`http://127.0.0.1:5173`）时，渲染层打向
//! Vite origin 的 `/__rpc` 经 `main.rs` 注入的 fetch 桥接改写到本地 Rust origin 后，
//! 本地服务接受该跨源请求（guard 放行 + CORS 头齐全），RPC 真实返回 `ok:true`。

use std::net::TcpListener;
use std::sync::Arc;
use std::time::Duration;

use chat7fa4_tauri::server::app_router;
use chat7fa4_tauri::state::AppState;

/// 与 `vite.config.mjs` 的 `server.port` 一致。
const DEV_ORIGIN: &str = "http://127.0.0.1:5173";

/// 本地 Rust 服务（真实 TcpListener + axum，取随机端口）。
struct LocalServer {
    origin: String,
    state: Arc<AppState>,
}

fn spawn_local_server() -> LocalServer {
    let root = std::env::temp_dir().join(format!("7fa4-dev-mode-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&root);
    let state = Arc::new(AppState::new(root.clone(), root, Arc::new(chat7fa4_tauri::NullShell)));

    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("绑定本地端口");
    listener.set_nonblocking(true).expect("listener 设为非阻塞");
    let port = listener.local_addr().expect("读端口").port();
    // guard 用 state.app_port() 校验 Host/Origin，必须和真实监听端口一致。
    state.set_ports(port, None);

    let app = app_router(state.clone());
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .worker_threads(2)
            .build()
            .expect("建立 tokio runtime");
        runtime.block_on(async move {
            let listener = tokio::net::TcpListener::from_std(listener).expect("转换 TcpListener");
            let _ = axum::serve(listener, app).await;
        });
    });

    LocalServer {
        origin: format!("http://127.0.0.1:{port}"),
        state,
    }
}

fn client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .expect("建 reqwest client")
}

/// `dev_origin()` 是进程级 OnceLock：每个测试先设同一个值再发请求。
fn enable_dev_mode() {
    std::env::set_var("CHAT7FA4_DEV_URL", DEV_ORIGIN);
}

fn header<'a>(response: &'a reqwest::blocking::Response, name: &str) -> &'a str {
    response
        .headers()
        .get(name)
        .unwrap_or_else(|| panic!("响应缺少 {name} 头"))
        .to_str()
        .expect("头部是合法字符串")
}

#[test]
fn preflight_from_vite_origin_is_allowed() {
    enable_dev_mode();
    let server = spawn_local_server();

    let response = client()
        .request(reqwest::Method::OPTIONS, format!("{}/__rpc", server.origin))
        .header("Origin", DEV_ORIGIN)
        .header("Access-Control-Request-Method", "POST")
        .header("Access-Control-Request-Headers", "content-type,x-7fa4-token")
        .send()
        .expect("preflight 请求失败");

    assert_eq!(response.status().as_u16(), 204, "preflight 应为 204");
    assert_eq!(header(&response, "access-control-allow-origin"), DEV_ORIGIN);
    assert!(header(&response, "access-control-allow-methods").contains("POST"));
    assert!(header(&response, "access-control-allow-headers").contains("x-7fa4-token"));
}

#[test]
fn rpc_from_vite_origin_reaches_local_server() {
    enable_dev_mode();
    let server = spawn_local_server();
    // dev 模式下 `window.__7FA4_RPC__.token` 由 boot_script 注入，这里等同页面里的 token。
    let token = server.state.token.clone();

    let response = client()
        .post(format!("{}/__rpc", server.origin))
        .header("Origin", DEV_ORIGIN)
        .header("X-7FA4-Token", token)
        // reqwest 未启用 `json` feature，直接发序列化后的 body。
        .header("content-type", "application/json")
        .body(
            serde_json::to_vec(&serde_json::json!({ "method": "get-window-state", "args": {} }))
                .expect("序列化 RPC body"),
        )
        .send()
        .expect("RPC 请求失败");

    assert_eq!(response.status().as_u16(), 200, "dev origin 的 RPC 应被接受");
    assert_eq!(header(&response, "access-control-allow-origin"), DEV_ORIGIN);
    // reqwest 未启用 `json` feature：先取文本再解析。
    let text = response.text().expect("读取 RPC 响应文本");
    let body: serde_json::Value = serde_json::from_str(&text).expect("RPC 响应应为 JSON");
    assert_eq!(body["ok"], serde_json::json!(true), "RPC 应真实执行: {body}");
    assert!(body["data"].is_object(), "get-window-state 应返回对象: {body}");
}

#[test]
fn foreign_origin_is_still_rejected_in_dev_mode() {
    enable_dev_mode();
    let server = spawn_local_server();

    // 非 Vite origin 仍必须被 guard 拒掉（dev 模式不放宽第三方来源）。
    let response = client()
        .get(format!("{}/__health", server.origin))
        .header("Origin", "https://evil.example")
        .send()
        .expect("health 请求失败");
    assert_eq!(response.status().as_u16(), 403);

    // 合法 dev origin 的普通 GET 放行并带回 CORS 头（SSE 也是走这条路径）。
    let response = client()
        .get(format!("{}/__health", server.origin))
        .header("Origin", DEV_ORIGIN)
        .send()
        .expect("health 请求失败");
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(header(&response, "access-control-allow-origin"), DEV_ORIGIN);
}
