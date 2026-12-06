//! axum HTTP 服务（契约 §2/§5/§6/§7）：
//!
//! - 监听 `127.0.0.1:<app_port>`，Host/Origin/Sec-Fetch-Site 守卫；
//! - `POST /__rpc`：`X-7FA4-Token` 鉴权 + `{method,args}` 分发；
//! - `GET /__rpc/state`：窗口状态等快照（bridge 重连后回填）；
//! - `GET /__events`：SSE 事件流（`event:<channel>` + `data:<json>`），连上先补 sticky；
//! - 其余路径：`dist_dir` 静态文件 + SPA 兜底 + 穿越防护 + MIME/cache。
//!
//! 骨架阶段不实现 7 个业务前缀的反代（归 proxy 任务），也不实现 tool 端口静态
//! （tool 端口只提供 `/__health` 与 404，避免阻塞启动）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::{stream, StreamExt};
use serde_json::{json, Value};

use crate::state::{AppState, BusEvent};

/// `/__rpc` 请求体上限（工具安装/文件安装的上传参数可能很大，对齐契约 192MB）。
const MAX_RPC_BODY_BYTES: usize = 192 * 1024 * 1024;

/// H4：`exportMarkdownPng` 在 Tauri 版改为「webview 页面自绘 canvas」——shim 动态
/// `import('/__shim/export-png.js?token=...')` 后调用 `renderMarkdownPng(html)`。
/// 该文件由 `build.rs` 编译期内嵌（禁止装到用户机器后从源码路径读），这里按静态资源直出。
const EXPORT_PNG_JS: &str = include_str!(concat!(env!("OUT_DIR"), "/export-png.js"));
/// 渲染层 `window.api` shim（桌面走 Tauri IPC，安卓走本地 HTTP 传输）。
/// 安卓 WebView 没有 Tauri `initialization_script`，只能由本服务在 index.html 里注入。
/// 构建脚本 `crates/7fa4-core/build.rs` 会把 `src-tauri/shim/api-shim.js` 复制到 OUT_DIR。
const API_SHIM_JS: &str = include_str!(concat!(env!("OUT_DIR"), "/api-shim.js"));

// ---------------------------------------------------------------------------
// dev 模式（`CHAT7FA4_DEV_URL` → Vite dev server + HMR）
// ---------------------------------------------------------------------------

/// 设置该环境变量（例如 `http://127.0.0.1:5173`）时主窗加载 Vite dev server 页面；
/// 默认（未设置）仍从本地 HTTP origin 加载构建产物。
pub const DEV_URL_ENV: &str = "CHAT7FA4_DEV_URL";

/// 把 dev URL 规范化成 origin（`scheme://host[:port]`）。空值/非 http(s)/无 host → None。
pub fn dev_origin_for(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    let mut origin = format!("{}://{}", parsed.scheme(), host);
    if let Some(port) = parsed.port() {
        origin.push_str(&format!(":{port}"));
    }
    Some(origin)
}

/// 解析一次 env（进程内缓存）：`(dev URL, dev origin)`；未设置/非法 → None。
fn dev_config() -> Option<&'static (String, String)> {
    static DEV_CONFIG: OnceLock<Option<(String, String)>> = OnceLock::new();
    DEV_CONFIG
        .get_or_init(|| {
            let raw = std::env::var(DEV_URL_ENV).ok()?;
            let url = raw.trim().to_string();
            match dev_origin_for(&url) {
                Some(origin) => {
                    tracing::info!(url = %url, origin = %origin, "dev 模式：主窗将加载 Vite dev server 页面");
                    Some((url, origin))
                }
                None => {
                    tracing::warn!(
                        value = %url,
                        "CHAT7FA4_DEV_URL 不是合法的 http(s) URL，已忽略（回到本地 dist 页面）"
                    );
                    None
                }
            }
        })
        .as_ref()
}

/// dev 模式的目标页面 URL（含 path），未启用 → None。
pub fn dev_url() -> Option<&'static str> {
    dev_config().map(|(url, _)| url.as_str())
}

/// dev 模式的页面 origin（用于 CORS/守卫放行），未启用 → None。
pub fn dev_origin() -> Option<&'static str> {
    dev_config().map(|(_, origin)| origin.as_str())
}


// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

/// 主 origin 的 router。
pub fn app_router(state: Arc<AppState>) -> Router {
    // 反代 router 自带同语义 guard（Axum 0.7 的 layer 只包裹当时已存在的路由，故单独 merge）。
    let proxy_router = crate::proxy::router(state.proxy.clone());
    Router::new()
        .route("/__health", get(health))
        .route("/__rpc", post(rpc_handler))
        .route("/__rpc/state", get(rpc_state))
        .route("/__events", get(events))
        // H4：导出 PNG 的 canvas 渲染器（编译期内嵌的 ES module 静态资源，无 token）。
        .route("/__shim/export-png.js", get(shim_export_png))
        // 安卓壳：WebView 里注入 window.api shim（HTTP 传输版）
        .route("/__shim/api-shim.js", get(shim_api_js))
        .fallback(static_handler)
        .layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES))
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
        .merge(proxy_router)
        // dev 模式跨源 CORS：必须包住 app + proxy 全部路由（preflight 也在守卫之前结束）；
        // env 未设置时纯透传，生产行为完全不变。
        .layer(middleware::from_fn(dev_cors))
}

/// dev 模式的 CORS 中间件：仅当 `CHAT7FA4_DEV_URL` 生效、且请求 Origin 等于该 dev origin 时，
/// 放行 preflight 并补 `Access-Control-Allow-*`（覆盖 RPC / SSE / 反代 / 静态全部响应）。
async fn dev_cors(request: Request<Body>, next: Next) -> Response {
    let Some(dev) = dev_origin() else {
        return next.run(request).await;
    };
    let request_origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let from_dev = request_origin.as_deref() == Some(dev);

    if from_dev && request.method() == Method::OPTIONS {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NO_CONTENT;
        let headers = response.headers_mut();
        if let Ok(value) = HeaderValue::from_str(dev) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        }
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("content-type, x-7fa4-token"),
        );
        headers.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("600"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
        return response;
    }

    let mut response = next.run(request).await;
    if from_dev {
        let headers = response.headers_mut();
        if let Ok(value) = HeaderValue::from_str(dev) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        }
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
    }
    response
}

/// tool origin 的 router：工具静态资源（`/__tools/:id/...`）+ health，其余一律 404
/// （不暴露主页面/RPC）。
fn tool_router(state: Arc<AppState>) -> Router {
    crate::tools::tool_router(state)
        .route("/__health", get(health))
        .fallback(tool_not_found)
}

async fn health() -> &'static str {
    "ok"
}

async fn tool_not_found() -> Response {
    text_status(StatusCode::NOT_FOUND, "not found (tool origin, skeleton)")
}

/// 起主/工具两个监听器。`ready` 在监听器完成转换、即将 enter accept loop 前触发。
pub async fn serve(
    state: Arc<AppState>,
    app_listener: std::net::TcpListener,
    tool_listener: Option<std::net::TcpListener>,
    ready: Option<std::sync::mpsc::Sender<()>>,
) -> anyhow::Result<()> {
    let app_listener = tokio::net::TcpListener::from_std(app_listener)
        .map_err(|err| anyhow::anyhow!("主端口转 tokio 监听器失败: {err}"))?;
    let app = app_router(state.clone());

    let tool_task = match tool_listener {
        Some(listener) => {
            let listener = tokio::net::TcpListener::from_std(listener)
                .map_err(|err| anyhow::anyhow!("tool 端口转 tokio 监听器失败: {err}"))?;
            let tool_state = state.clone();
            Some(tokio::spawn(async move {
                let router = tool_router(tool_state);
                if let Err(err) = axum::serve(listener, router).await {
                    tracing::error!(error = %err, "tool 端口 HTTP 服务异常退出");
                }
            }))
        }
        None => None,
    };

    if let Some(sender) = ready {
        let _ = sender.send(());
    }
    tracing::info!(
        app_port = state.app_port(),
        tool_port = ?state.tool_port(),
        dist = %state.dist_dir.display(),
        "本地 HTTP 服务已监听（主 origin {}/）",
        state.origin()
    );

    let result = axum::serve(app_listener, app).await;
    if let Some(task) = tool_task {
        task.abort();
    }
    result.map_err(|err| anyhow::anyhow!("主 HTTP 服务异常退出: {err}"))
}

/// 只起工具端口（主窗走 Tauri IPC，不需要 app origin；工具页仍需要真实 http origin
/// 才能让 iframe 里的相对路径子资源加载）。
pub async fn serve_tool(
    state: Arc<AppState>,
    tool_listener: std::net::TcpListener,
) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::from_std(tool_listener)
        .map_err(|err| anyhow::anyhow!("tool 端口转 tokio 监听器失败: {err}"))?;
    tracing::info!(
        tool_port = ?state.tool_port(),
        "tool 端口 HTTP 服务已监听（工具页 origin）"
    );
    axum::serve(listener, tool_router(state))
        .await
        .map_err(|err| anyhow::anyhow!("tool HTTP 服务异常退出: {err}"))
}

// ---------------------------------------------------------------------------
// 守卫（Host / Origin / Sec-Fetch-Site）
// ---------------------------------------------------------------------------

/// 本地 origin 防 DNS rebinding / CSRF：必须是本进程端口上的 127.0.0.1/localhost。
async fn guard(State(state): State<Arc<AppState>>, request: Request<Body>, next: Next) -> Response {
    let port = state.app_port();
    let allowed_hosts = [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ];
    let host_ok = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(|host| allowed_hosts.iter().any(|allowed| allowed == host))
        .unwrap_or(false);
    if !host_ok {
        return text_status(StatusCode::FORBIDDEN, "forbidden: invalid host");
    }

    // dev 模式：Vite dev server 页面是另一个 origin，允许它访问本地 origin（仅 env 设置时）。
    let dev_origin = dev_origin();
    let request_origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    if let Some(origin) = request_origin.as_deref() {
        let allowed_origin = format!("http://127.0.0.1:{port}");
        let allowed_origin_localhost = format!("http://localhost:{port}");
        let origin_ok = origin == allowed_origin
            || origin == allowed_origin_localhost
            || dev_origin == Some(origin);
        if !origin_ok {
            return text_status(StatusCode::FORBIDDEN, "forbidden: invalid origin");
        }
    }

    if let Some(site) = request
        .headers()
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
    {
        // dev 页面与本地 origin 端口不同，浏览器会标 same-site/cross-site；来自 dev origin 的放行。
        let from_dev = dev_origin.is_some() && request_origin.as_deref() == dev_origin;
        if site.eq_ignore_ascii_case("cross-site") && !from_dev {
            return text_status(StatusCode::FORBIDDEN, "forbidden: cross-site request");
        }
    }

    next.run(request).await
}

// ---------------------------------------------------------------------------
// RPC
// ---------------------------------------------------------------------------

pub(crate) async fn rpc_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(token) = header_token(&headers) else {
        return rpc_error(
            StatusCode::UNAUTHORIZED,
            "denied",
            "缺少 X-7FA4-Token 请求头",
        );
    };
    if !constant_time_eq(token, &state.token) {
        return rpc_error(StatusCode::UNAUTHORIZED, "denied", "token 不匹配");
    }

    let request: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return rpc_error(
                StatusCode::BAD_REQUEST,
                "invalid_args",
                "请求体必须是 JSON 对象 {method,args}",
            )
        }
    };
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        return rpc_error(StatusCode::BAD_REQUEST, "invalid_args", "缺少 method");
    };
    if !valid_method_name(method) {
        return rpc_error(StatusCode::BAD_REQUEST, "invalid_args", "非法 method 名");
    }
    let args = request.get("args").cloned().unwrap_or(Value::Null);

    let started = Instant::now();
    let dispatch_state = state.clone();
    let method_owned = method.to_string();
    // dispatch 内部会碰文件系统（设置/缓存统计），放到阻塞线程池，避免卡住 HTTP reactor。
    let outcome =
        tokio::task::spawn_blocking(move || crate::rpc::dispatch(&dispatch_state, &method_owned, &args))
            .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;

    match outcome {
        Ok(Ok(data)) => {
            tracing::info!(method, role = "main", ok = true, elapsed_ms, "rpc");
            let mut response = rpc_ok(StatusCode::OK, json!({ "ok": true, "data": data }));
            // `clear-session-cookies`：把 HttpOnly cookie 也一并清掉的唯一办法是让浏览器
            // 自己处理响应上的 Set-Cookie（Max-Age=0），这里挂在同源 127.0.0.1 响应上。
            if method == "clear-session-cookies" {
                let cleared = state.proxy.apply_clear_cookies(&mut response);
                tracing::info!(cleared, "clear-session-cookies 已附带过期 Set-Cookie");
            }
            response
        }
        Ok(Err(err)) => {
            tracing::info!(
                method,
                role = "main",
                ok = false,
                code = err.code,
                elapsed_ms,
                "rpc"
            );
            rpc_ok(
                StatusCode::OK,
                json!({ "ok": false, "error": { "code": err.code, "message": err.message } }),
            )
        }
        Err(join_err) => {
            tracing::error!(method, error = %join_err, "rpc 阻塞任务失败");
            rpc_ok(
                StatusCode::OK,
                json!({
                    "ok": false,
                    "error": { "code": "internal", "message": format!("RPC 任务执行失败: {join_err}") }
                }),
            )
        }
    }
}

/// `GET /__rpc/state`：bridge 连上 SSE 后拉一次快照回填 windowState 等。
/// token 可选（携带则校验；bridge 会带），便于 smoke/调试直接 curl。
pub(crate) async fn rpc_state(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(token) = header_token(&headers) {
        if !constant_time_eq(token, &state.token) {
            return rpc_error(StatusCode::UNAUTHORIZED, "denied", "token 不匹配");
        }
    }
    rpc_ok(StatusCode::OK, json!({ "ok": true, "data": state.state_json() }))
}

/// H4：`exportMarkdownPng` 的 canvas 渲染器。
///
/// bridge shim 用 `import(origin + "/__shim/export-png.js?token=...")` 动态加载它（ES module），
/// 再调用 `renderMarkdownPng(html)` 得到 PNG dataURL，最后走 `/__rpc` 的 `save-file-to` 落盘。
///
/// 契约/实现约定（H4，2026-11-30 用户拍板）：
/// - **无 token**：这是静态资源（与 `/assets/*` 同级），只受 Host/Origin 守卫保护；
/// - 文件由 `build.rs` 编译期内嵌进二进制（禁止安装后从源码/资源路径找文件）。
async fn shim_export_png() -> Response {
    body_response(
        EXPORT_PNG_JS.as_bytes().to_vec(),
        "text/javascript; charset=utf-8",
        "no-store",
        false,
    )
}

/// `GET /__shim/api-shim.js`：安卓壳的 `window.api` 实现（HTTP 传输）。
///
/// 与 export-png.js 一样是静态资源、不带 token 校验；页面由本地 origin 提供，
/// 外部站点无法跨源拿到它（同源脚本可被嵌入，但 shim 本身不含数据）。
pub(crate) async fn shim_api_js() -> Response {
    body_response(
        API_SHIM_JS.as_bytes().to_vec(),
        "text/javascript; charset=utf-8",
        "no-store",
        false,
    )
}

fn header_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-7fa4-token")
        .and_then(|value| value.to_str().ok())
        .filter(|token| !token.is_empty())
}

/// channel 名只允许 `[a-zA-Z0-9-.]`，长度 ≤ 64（防日志/路由注入）。
fn valid_method_name(method: &str) -> bool {
    !method.is_empty()
        && method.len() <= 64
        && method
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.')
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right) {
        diff |= a ^ b;
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct EventsQuery {
    token: Option<String>,
}

pub(crate) async fn events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<EventsQuery>,
) -> Response {
    // 契约：SSE token 走 query；bridge 用 `?token=`。为兼容调试，header 亦接受。
    let provided = query
        .token
        .as_deref()
        .or_else(|| header_token(&headers));
    if let Some(token) = provided {
        if !constant_time_eq(token, &state.token) {
            return rpc_error(StatusCode::UNAUTHORIZED, "denied", "token 不匹配");
        }
    }

    let receiver = state.bus.subscribe();
    // 新连接先补 sticky（window-state 等初值），再转直播。
    let initial = stream::iter(
        state
            .bus
            .sticky_snapshot()
            .into_iter()
            .map(|event| Ok::<Event, std::io::Error>(sse_event(&event))),
    );
    let live = stream::unfold(receiver, |mut receiver| async move {
        loop {
            match receiver.recv().await {
                Ok(event) => return Some((Ok::<Event, std::io::Error>(sse_event(&event)), receiver)),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(skipped, "SSE 客户端消费过慢，丢弃了部分事件");
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            }
        }
    });

    let mut response = Sse::new(initial.chain(live))
        .keep_alive(KeepAlive::default())
        .into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    // 明确禁止中间层缓冲（对本地 WebKit 影响不大，但便于 curl/代理调试）。
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    response
}

fn sse_event(event: &BusEvent) -> Event {
    let data = serde_json::to_string(&event.data).unwrap_or_else(|_| "null".to_string());
    Event::default()
        .event(event.channel.as_str())
        .data(data)
}

// ---------------------------------------------------------------------------
// 静态资源 + SPA
// ---------------------------------------------------------------------------

async fn static_handler(State(state): State<Arc<AppState>>, request: Request<Body>) -> Response {
    let method = request.method().clone();
    if method != axum::http::Method::GET && method != axum::http::Method::HEAD {
        return text_status(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }
    let head_only = method == axum::http::Method::HEAD;

    match resolve_static(&state.dist_dir, request.uri().path()) {
        StaticResolution::BadRequest => text_status(StatusCode::BAD_REQUEST, "bad request"),
        StaticResolution::NotFound => text_status(StatusCode::NOT_FOUND, "not found"),
        StaticResolution::SpaIndex => {
            serve_html(&state, &state.dist_dir.join("index.html"), "main", head_only).await
        }
        StaticResolution::File(path) => {
            let relative = relative_slash_path(&state.dist_dir, &path);
            if is_html_path(&relative) {
                // 三个入口 html（index/site-notice/tool-window）都要注入启动块，
                // 否则辅助窗拿不到 token/窗口 label（契约 §3.1）。
                let role = window_role_for_path(&relative);
                return serve_html(&state, &path, role, head_only).await;
            }
            match tokio::fs::read(&path).await {
                Ok(bytes) => {
                    let mime = mime_for(&relative);
                    let cache = cache_control_for(&relative);
                    body_response(bytes, mime, cache, head_only)
                }
                Err(_) => text_status(StatusCode::NOT_FOUND, "not found"),
            }
        }
    }
}

/// 入口 html → 窗口 label（role）。`__7FA4_WIN__` 由它决定，不能硬编码 "main"。
pub fn window_role_for_path(relative_path: &str) -> &'static str {
    let file = relative_path
        .rsplit('/')
        .next()
        .unwrap_or(relative_path)
        .to_ascii_lowercase();
    match file.as_str() {
        "site-notice.html" => "site-notice",
        "tool-window.html" => "tool",
        _ => "main",
    }
}

fn is_html_path(relative_path: &str) -> bool {
    matches!(
        relative_path
            .rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "html" | "htm"
    )
}

/// 入口 html：读取 + 注入 `window.__7FA4_*` 启动信息（含该窗口 label），`no-store`。
async fn serve_html(
    state: &AppState,
    path: &Path,
    window_label: &str,
    head_only: bool,
) -> Response {
    match tokio::fs::read_to_string(path).await {
        Ok(html) => {
            let injected = inject_boot(&html, state, window_label);
            body_response(
                injected.into_bytes(),
                "text/html; charset=utf-8",
                "no-store",
                head_only,
            )
        }
        Err(err) => {
            tracing::warn!(error = %err, path = %path.display(), "dist 缺少入口 html");
            text_status(StatusCode::NOT_FOUND, "entry html not found in dist")
        }
    }
}

/// 静态路径解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StaticResolution {
    /// 已存在的静态文件（绝对路径，已确认在 dist_dir 内）。
    File(PathBuf),
    /// 无扩展名的路由 → 返回 index.html（SPA）。
    SpaIndex,
    /// 带扩展名但文件不存在 → 404（不回落 index.html）。
    NotFound,
    /// 可疑路径（穿越、绝对路径、非法百分号编码、反斜杠等）→ 400。
    BadRequest,
}

/// 契约 §7 的静态映射规则（纯函数，便于单测）。
pub fn resolve_static(dist_dir: &Path, raw_path: &str) -> StaticResolution {
    if raw_path.is_empty() || raw_path == "/" {
        return StaticResolution::SpaIndex;
    }
    let Some(decoded) = percent_decode(raw_path) else {
        return StaticResolution::BadRequest;
    };
    if decoded.contains('\0') || decoded.contains('\\') {
        return StaticResolution::BadRequest;
    }
    // `//etc/passwd` 这类“双斜杠绝对路径”直接拒绝。
    if decoded.starts_with("//") {
        return StaticResolution::BadRequest;
    }
    let relative = decoded.trim_start_matches('/');
    if relative.is_empty() {
        return StaticResolution::SpaIndex;
    }

    let mut segments: Vec<&str> = Vec::new();
    for segment in relative.split('/') {
        match segment {
            "" => return StaticResolution::BadRequest,
            "." => continue,
            ".." => return StaticResolution::BadRequest,
            _ => {
                // Windows 盘符 / NTFS 流 / 控制字符一律拒绝（Linux 上也保持同样严格）。
                if segment.contains(':') || segment.chars().any(|ch| ch.is_control()) {
                    return StaticResolution::BadRequest;
                }
                segments.push(segment);
            }
        }
    }
    if segments.is_empty() {
        return StaticResolution::SpaIndex;
    }

    let relative_path = segments.join("/");
    let joined = dist_dir.join(&relative_path);
    if !joined.starts_with(dist_dir) {
        return StaticResolution::BadRequest;
    }
    let last = segments.last().copied().unwrap_or("");
    if !has_extension(last) {
        return StaticResolution::SpaIndex;
    }
    if joined.is_file() {
        StaticResolution::File(joined)
    } else {
        StaticResolution::NotFound
    }
}

/// 最后一段是否带扩展名（`app.js` / `x.webp`；`.env` / `a.` 不算）。
pub fn has_extension(segment: &str) -> bool {
    match segment.rfind('.') {
        Some(index) => index > 0 && index + 1 < segment.len(),
        None => false,
    }
}

/// 宽松 percent-decode：只为判定路径安全性，非 UTF-8 视为非法。
pub fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let high = hex_value(bytes[index + 1])?;
                let low = hex_value(bytes[index + 2])?;
                decoded.push(high * 16 + low);
                index += 3;
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(decoded).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn relative_slash_path(dist_dir: &Path, path: &Path) -> String {
    path.strip_prefix(dist_dir)
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.to_string_lossy().replace('\\', "/"))
}

/// 扩展名 → MIME（覆盖契约要求 + 常见 Web 资源）。
pub fn mime_for(path: &str) -> &'static str {
    let extension = match path.rfind('.') {
        Some(index) => path[index + 1..].to_ascii_lowercase(),
        None => String::new(),
    };
    match extension.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "eot" => "application/vnd.ms-fontobject",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "pdf" => "application/pdf",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

/// 缓存策略（契约 §7）：index.html no-store；`/assets/*`、`/qqface/*`、字体长缓存；其余 no-cache。
pub fn cache_control_for(relative_path: &str) -> &'static str {
    if relative_path == "index.html" || relative_path.is_empty() {
        return "no-store";
    }
    let immutable = relative_path.starts_with("assets/")
        || relative_path.starts_with("qqface/")
        || is_font(relative_path);
    if immutable {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

fn is_font(path: &str) -> bool {
    matches!(
        path.rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "woff" | "woff2" | "ttf" | "otf" | "eot"
    )
}

// ---------------------------------------------------------------------------
// index.html 启动注入
// ---------------------------------------------------------------------------

/// `window.__7FA4_*` 启动信息（纯 JS 片段，不含 `<script>` 标签）。
///
/// 供两种场景复用：① server 把构建产物 index.html 注入后返回；② dev 模式（页面由 Vite
/// dev server 提供，拿不到①的注入）由 `initialization_script` 先行执行。
/// `window_label` 决定 `window.__7FA4_WIN__`（main / site-notice / tool）。
pub fn boot_script(state: &AppState, window_label: &str) -> String {
    // 契约 §3.1 要求 __7FA4_WIN_STATE__ 带 maximized（Electron 的 window-state 事件没有该字段，
    // 这里只在启动快照补上，避免与 RPC snapshot 的 windowState 语义混淆）。
    let window_state = state.window_state().to_json();
    let boot_state = match window_state {
        Value::Object(mut map) => {
            map.insert("maximized".to_string(), json!(state.is_maximized()));
            Value::Object(map)
        }
        other => other,
    };
    let rpc_config = json!({
        "base": "",
        "token": state.token,
        "platform": state.platform,
        "version": state.version,
        "windowState": state.window_state().to_json(),
    });
    let label = Value::String(window_label.to_string());
    format!(
        "window.__7FA4_RPC__={rpc};window.__7FA4_WIN_STATE__={ws};window.__7FA4_WIN__={label};",
        rpc = rpc_config,
        ws = boot_state
    )
}

/// dev 模式的 `initialization_script` 前缀：启动信息 + 把发往 Vite origin 的 RPC/SSE/API
/// 请求改写到本地 Rust origin。
///
/// 为什么需要改写：bridge shim 的 `readShimEnv` 优先使用 `location.origin`，dev 页面在 Vite
/// origin 上，直接把请求发回 Vite dev server 会 404；这里在 shim 之前包一层 fetch/EventSource。
/// 已知限制：ESM 动态 `import()` 无法拦截（`exportMarkdownPng` 在 dev 模式下降级）。
pub fn dev_init_script(state: &AppState, window_label: &str) -> String {
    let rust_origin = state.origin();
    let dev_origin = dev_origin().unwrap_or_default();
    let bridge = DEV_BRIDGE_JS
        .replace("__RUST_ORIGIN__", &json!(&rust_origin).to_string())
        .replace("__DEV_ORIGIN__", &json!(&dev_origin).to_string());
    // 双保险：production 的 boot_script 里 `base` 是 ""（同源），dev 页面在 Vite origin 上，
    // 这里显式钉到本地 Rust origin——即使将来 shim 改成优先 `rpc.base` 也仍然正确。
    let pin_base = format!("window.__7FA4_RPC__.base={};", json!(&rust_origin));
    format!(
        "{}\n{}\n{}",
        boot_script(state, window_label),
        pin_base,
        bridge
    )
}

/// dev 模式下把渲染层请求桥接回本地 origin 的 JS（`__RUST_ORIGIN__`/`__DEV_ORIGIN__` 由 Rust 填）。
const DEV_BRIDGE_JS: &str = r#"(function () {
  var RUST_ORIGIN = __RUST_ORIGIN__;
  var DEV_ORIGIN = __DEV_ORIGIN__;
  // 与 src/platform/web-api.js 的 API_PREFIXES 保持一致（反代前缀）。
  var API_PREFIXES = ["/api/", "/chat", "/user", "/ranklist", "/logout", "/notices", "/notice"];
  function rewrite(url) {
    if (typeof url !== "string" || url === "") {
      return url;
    }
    // 绝对 URL 指向 Vite origin 的桥接端点（/__rpc、/__events、/__shim/...）。
    if (url.indexOf(DEV_ORIGIN + "/__") === 0) {
      return RUST_ORIGIN + url.slice(DEV_ORIGIN.length);
    }
    // 渲染层的相对 API 请求（Vite dev server 没有这些路由）。
    if (url.charAt(0) === "/") {
      for (var i = 0; i < API_PREFIXES.length; i += 1) {
        var prefix = API_PREFIXES[i];
        if (url === prefix || url.indexOf(prefix) === 0) {
          return RUST_ORIGIN + url;
        }
      }
    }
    return url;
  }
  var nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function (input, init) {
      var url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : "");
      var rewritten = rewrite(url);
      if (rewritten !== url) {
        if (typeof input === "string") {
          input = rewritten;
        } else {
          try {
            input = new Request(rewritten, input);
          } catch (err) {
            return nativeFetch.call(window, input, init);
          }
        }
      }
      return nativeFetch.call(window, input, init);
    };
  }
  var NativeEventSource = window.EventSource;
  if (typeof NativeEventSource === "function") {
    var DevEventSource = function (url, config) {
      return new NativeEventSource(rewrite(String(url)), config);
    };
    DevEventSource.prototype = NativeEventSource.prototype;
    window.EventSource = DevEventSource;
  }
})();
"#;

/// 在 `</head>` 前注入 bridge 启动信息（契约 §3.1）。找不到 head 时退化为 `<body`/文件头。
/// `window_label` 决定 `window.__7FA4_WIN__`（main / site-notice / tool）。
pub fn inject_boot(html: &str, state: &AppState, window_label: &str) -> String {
    // 安卓壳没有 Tauri initialization_script：先写 __7FA4_RPC__（boot_script），
    // 再加载 HTTP 版 window.api shim。顺序不能反，shim 初始化时要读 token/base。
    let shim_tag = if state.platform == "android" {
        "<script src=\"/__shim/api-shim.js\"></script>"
    } else {
        ""
    };
    let script = format!("<script>{}</script>{}", boot_script(state, window_label), shim_tag);

    let position = find_ascii_case_insensitive(html, "</head>")
        .or_else(|| find_ascii_case_insensitive(html, "<body"))
        .unwrap_or(0);
    let mut output = String::with_capacity(html.len() + script.len());
    output.push_str(&html[..position]);
    output.push_str(&script);
    output.push_str(&html[position..]);
    output
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let haystack = haystack.as_bytes();
    let needle = needle.as_bytes();
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    (0..=haystack.len() - needle.len()).find(|&start| {
        haystack[start..start + needle.len()]
            .iter()
            .zip(needle)
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
    })
}

// ---------------------------------------------------------------------------
// 响应构造
// ---------------------------------------------------------------------------

fn rpc_ok(status: StatusCode, value: Value) -> Response {
    json_response(status, value)
}

fn rpc_error(status: StatusCode, code: &'static str, message: impl Into<String>) -> Response {
    json_response(
        status,
        json!({ "ok": false, "error": { "code": code, "message": message.into() } }),
    )
}

fn json_response(status: StatusCode, value: Value) -> Response {
    let bytes = serde_json::to_vec(&value).unwrap_or_else(|_| {
        b"{\"ok\":false,\"error\":{\"code\":\"internal\",\"message\":\"encode failed\"}}".to_vec()
    });
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn body_response(
    bytes: Vec<u8>,
    content_type: &'static str,
    cache_control: &'static str,
    head_only: bool,
) -> Response {
    let length = bytes.len();
    let body = if head_only {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    if let Ok(value) = HeaderValue::from_str(&length.to_string()) {
        headers.insert(header::CONTENT_LENGTH, value);
    }
    response
}

fn text_status(status: StatusCode, message: &'static str) -> Response {
    let mut response = Response::new(Body::from(message));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
