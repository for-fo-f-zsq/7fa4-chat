//! 本地反代：把 7 条前缀原样转发到 `${apiUrl}:8888`，语义对齐 旧桌面壳 的
//! `http-proxy-middleware`（`src/main/index.js:321-348`）。同时负责把上游 Set-Cookie
//! 改写成 127.0.0.1 可用的形态，并记录 cookie 名供“清除登录态”使用。
//!
//! 设计依据：`tmp/tauri-migration/RUST-DESIGN.md` §4.3、`ARCH-CONTRACT.md` §4。

use std::collections::{BTreeSet, HashMap};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use futures_util::stream;
use tracing::warn;
use url::Url;

/// 反代前缀：顺序与 旧桌面壳 `src/main/index.js:321-348` 一致。
pub const PROXY_PREFIXES: [&str; 7] = [
    "/api", "/logout", "/chat", "/user", "/ranklist", "/notices", "/notice",
];
/// 默认 OJ 站点；旧桌面壳 `defaultApiUrl = 'https://jx.7fa4.cn'`。
pub const DEFAULT_API_URL: &str = "https://jx.7fa4.cn";
/// OJ 反代端口：旧桌面壳 固定拼接 `:8888`。
pub const UPSTREAM_PORT: u16 = 8888;

/// cookie 名持久化文件（与 旧桌面壳 的 cookie store 无关，仅记录名字）。
const COOKIE_NAMES_FILE: &str = "cookie-names.json";
/// 默认上游超时：与 旧桌面壳 `proxyTimeout: 60_000` 一致。
const DEFAULT_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(60);
/// 建连超时：上游不可达时尽快回 502，而不是等满 60s。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 请求体缓冲上限：渲染层只发 JSON，超限回 413，避免把 192MB 上限吃进 2GB 内存。
const MAX_REQUEST_BODY: usize = 32 * 1024 * 1024;
/// 远程图片兜底代理：单张上限 16MB、超时 20s（与旧桌面壳 `image-proxy` 语义一致）。
const IMAGE_PROXY_MAX_BYTES: usize = 16 * 1024 * 1024;
const IMAGE_PROXY_TIMEOUT: Duration = Duration::from_secs(20);

/// 反代共享状态；由 `main.rs` 构造并放进 `AppState`。
pub struct ProxyState {
    /// 完整上游 base，如 `https://jx.7fa4.cn:8888`（测试可为 `http://127.0.0.1:<port>`）。
    upstream: RwLock<String>,
    client: reqwest::Client,
    cookies: Mutex<CookieNames>,
    /// 本地监听端口；守卫用它校验 Host/Origin。0 表示尚未接线（仅校验回环主机名）。
    local_port: AtomicU16,
    timeout: Duration,
    /// 引擎 cookie 罐（P4 起桌面端渲染层不再持有 OJ cookie，反代统一从这里取）。
    cookie_provider: RwLock<Option<Arc<CookieProvider>>>,
}

/// 从上游 URL 取引擎会话 Cookie 的提供者（由 `main.rs` 用 OJ jar 构造，避免 proxy 反向依赖 oj）。
pub type CookieProvider = dyn Fn(&Url) -> Option<HeaderValue> + Send + Sync;

/// `clear_cookies()` 的结果：名字 + 对应的过期 Set-Cookie 头。
pub struct ClearedCookies {
    pub names: Vec<String>,
    pub set_cookie: Vec<HeaderValue>,
}

/// 已见过的上游 cookie 名（只存名字，不存值/路径；用于登录态清理）。
struct CookieNames {
    path: PathBuf,
    names: BTreeSet<String>,
}

impl CookieNames {
    fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(COOKIE_NAMES_FILE);
        let names = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Vec<String>>(&bytes).ok())
            .map(|list| list.into_iter().filter(|name| is_cookie_token(name)).collect())
            .unwrap_or_default();
        Self { path, names }
    }

    /// 记录名字；首次出现才落盘（登录只发生一次，写放大可忽略）。
    fn record(&mut self, name: &str) {
        if !is_cookie_token(name) {
            return;
        }
        if self.names.insert(name.to_string()) {
            self.persist();
        }
    }

    fn persist(&self) {
        let list: Vec<&String> = self.names.iter().collect();
        let Ok(json) = serde_json::to_vec_pretty(&list) else {
            return;
        };
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let temp = self.path.with_extension("json.tmp");
        if let Err(err) = std::fs::write(&temp, &json).and_then(|_| std::fs::rename(&temp, &self.path)) {
            warn!(error = %err, "写 cookie-names.json 失败（不影响本次反代）");
        }
    }
}

impl ProxyState {
    /// 构造：`upstream_base` 是完整上游地址（含 `:8888`），尾部 `/` 会被去掉。
    pub fn new(data_dir: impl Into<PathBuf>, upstream_base: impl Into<String>) -> Self {
        let data_dir = data_dir.into();
        let upstream = upstream_base.into().trim().trim_end_matches('/').to_string();
        Self {
            upstream: RwLock::new(upstream),
            client: build_client(),
            cookies: Mutex::new(CookieNames::load(&data_dir)),
            local_port: AtomicU16::new(0),
            timeout: DEFAULT_UPSTREAM_TIMEOUT,
            cookie_provider: RwLock::new(None),
        }
    }

    /// 接入引擎会话：反代请求用引擎 cookie 替换浏览器 Cookie（桌面端渲染层不再持有登录态）。
    pub fn set_cookie_provider(&self, provider: Arc<CookieProvider>) {
        if let Ok(mut guard) = self.cookie_provider.write() {
            *guard = Some(provider);
        }
    }

    /// 覆盖上游超时（测试用；默认 60s）。
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// 设置本地监听端口（须在绑定端口后调用；守卫据此校验 Host/Origin）。
    pub fn with_local_port(self, port: u16) -> Self {
        self.local_port.store(port, Ordering::Relaxed);
        self
    }

    pub fn set_local_port(&self, port: u16) {
        self.local_port.store(port, Ordering::Relaxed);
    }

    pub fn local_port(&self) -> u16 {
        self.local_port.load(Ordering::Relaxed)
    }

    pub fn upstream(&self) -> String {
        self.upstream.read().map(|base| base.clone()).unwrap_or_default()
    }

    /// 直接用完整 base 切换上游（测试/内部用）。
    pub fn set_upstream_base(&self, base: &str) {
        let base = base.trim().trim_end_matches('/').to_string();
        if let Ok(mut guard) = self.upstream.write() {
            *guard = base;
        }
    }

    /// 按设置里的 apiUrl 切换上游，返回生效的 base（对应 旧桌面壳 `currentApiUrl` 变化）。
    pub fn set_upstream(&self, api_url: &str) -> String {
        let base = upstream_from_api_url(api_url);
        self.set_upstream_base(&base);
        tracing::info!(upstream = %base, "反代上游已切换");
        base
    }

    /// 供 `image-proxy` RPC 使用的同步拉取：校验目标地址、附带同源 cookie、限制体积，返回 `data:<mime>;base64,<b64>`。
    pub fn fetch_image_data_url(&self, raw_url: &str) -> Result<String, String> {
        use base64::Engine as _;

        let target = Url::parse(raw_url.trim()).map_err(|_| "bad url".to_string())?;
        if !matches!(target.scheme(), "http" | "https") || is_private_target(&target) {
            return Err("forbidden target".to_string());
        }
        let client = reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(5))
            .timeout(IMAGE_PROXY_TIMEOUT)
            .build()
            .map_err(|err| format!("client error: {err}"))?;
        let mut request = client
            .get(target.clone())
            .header(header::ACCEPT, "image/*,*/*;q=0.8");
        if let Some(provider) = self
            .cookie_provider
            .read()
            .ok()
            .and_then(|guard| guard.clone())
        {
            if let Some(value) = provider(&target) {
                request = request.header(header::COOKIE, value);
            }
        }
        let response = request
            .send()
            .map_err(|err| format!("upstream error: {err}"))?;
        if !response.status().is_success() {
            return Err(format!("HTTP {}", response.status().as_u16()));
        }
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|raw| raw.split(';').next())
            .map(str::trim)
            .filter(|mime| !mime.is_empty())
            .unwrap_or("image/png")
            .to_ascii_lowercase();
        let bytes = response
            .bytes()
            .map_err(|err| format!("upstream read error: {err}"))?;
        if bytes.len() > IMAGE_PROXY_MAX_BYTES {
            return Err("image too large".to_string());
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(format!("data:{content_type};base64,{b64}"))
    }

    pub fn cookie_names(&self) -> Vec<String> {
        self.cookies
            .lock()
            .map(|names| names.names.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// 生成“清除登录态”所需的 Set-Cookie 过期头（HttpOnly cookie 也能删）。
    pub fn clear_cookies(&self) -> ClearedCookies {
        let names = self.cookie_names();
        let set_cookie = names
            .iter()
            .filter_map(|name| HeaderValue::from_str(&format!("{name}=; Max-Age=0; Path=/")).ok())
            .collect();
        ClearedCookies { names, set_cookie }
    }

    /// 把过期 Set-Cookie 挂到 RPC 响应上，返回清除个数（供 `clear-session-cookies` 使用）。
    pub fn apply_clear_cookies(&self, response: &mut Response) -> usize {
        let cleared = self.clear_cookies();
        let count = cleared.names.len();
        for value in cleared.set_cookie {
            response.headers_mut().append(header::SET_COOKIE, value);
        }
        count
    }

    fn record_cookie(&self, name: &str) {
        if let Ok(mut cookies) = self.cookies.lock() {
            cookies.record(name);
        }
    }

}

/// 由设置里的 apiUrl 得到上游 base：强制 https、去尾部 `/`、固定拼 `:8888`。
pub fn upstream_from_api_url(api_url: &str) -> String {
    let mut base = api_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        base = DEFAULT_API_URL.to_string();
    }
    if let Some(rest) = base.strip_prefix("http://") {
        base = format!("https://{rest}");
    }
    let suffix = format!(":{UPSTREAM_PORT}");
    if !base.ends_with(&suffix) {
        base.push_str(&suffix);
    }
    base
}

/// 反代路由：7 条前缀 + 守卫中间件；无 fallback，供 `app_router.merge()` 挂载。
pub fn router(state: Arc<ProxyState>) -> Router {
    let mut router = Router::new();
    for prefix in PROXY_PREFIXES {
        router = router.route(prefix, any(proxy_handler));
        router = router.route(&format!("{prefix}/*rest"), any(proxy_handler));
    }
    router
        .route("/image-proxy", get(image_proxy_handler))
        .layer(axum::middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
}

/// 本地来源守卫（与 `server.rs` 同语义，独立测试时兜底）。
pub async fn guard(State(state): State<Arc<ProxyState>>, request: Request<Body>, next: Next) -> Response {
    let local_port = state.local_port();
    // dev 模式：Vite dev server 页面是另一个 origin（CORS 由 server.rs 的 dev_cors 补头）。
    let from_dev = crate::server::dev_origin().is_some_and(|dev| {
        request
            .headers()
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
            == Some(dev)
    });
    let allowed = is_local_host(request.headers(), local_port)
        && (from_dev || (is_allowed_origin(request.headers(), local_port) && !is_cross_site(request.headers())));
    if !allowed {
        return forbidden();
    }
    next.run(request).await
}

/// 远程图片兜底代理：`/image-proxy?url=<encoded>`，渲染层跨域 fetch 被 CORS 拦时使用。
pub async fn image_proxy_handler(
    State(state): State<Arc<ProxyState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Some(raw) = params.get("url").map(String::as_str) else {
        return error_response(StatusCode::BAD_REQUEST, "missing url");
    };
    let Ok(target) = Url::parse(raw) else {
        return error_response(StatusCode::BAD_REQUEST, "bad url");
    };
    if !matches!(target.scheme(), "http" | "https") || is_private_target(&target) {
        return error_response(StatusCode::FORBIDDEN, "forbidden target");
    }
    let mut request = state
        .client
        .get(target.clone())
        .timeout(IMAGE_PROXY_TIMEOUT)
        .header(header::ACCEPT, "image/*,*/*;q=0.8");
    if let Some(provider) = state.cookie_provider.read().ok().and_then(|guard| guard.clone()) {
        if let Some(value) = provider(&target) {
            request = request.header(header::COOKIE, value);
        }
    }
    let upstream = match request.send().await {
        Ok(response) => response,
        Err(err) => {
            warn!(error = %err, "图片代理上游失败");
            return error_response(StatusCode::BAD_GATEWAY, "upstream error");
        }
    };
    let status = upstream.status();
    let mut headers = HeaderMap::new();
    for name in [header::CONTENT_TYPE, header::CACHE_CONTROL, header::ETAG, header::LAST_MODIFIED] {
        if let Some(value) = upstream.headers().get(&name) {
            headers.insert(name, value.clone());
        }
    }
    let body = match upstream.bytes().await {
        Ok(bytes) if bytes.len() <= IMAGE_PROXY_MAX_BYTES => bytes,
        Ok(_) => return error_response(StatusCode::PAYLOAD_TOO_LARGE, "image too large"),
        Err(err) => {
            warn!(error = %err, "读取图片响应失败");
            return error_response(StatusCode::BAD_GATEWAY, "upstream read error");
        }
    };
    if let Ok(value) = HeaderValue::from_str(&body.len().to_string()) {
        headers.insert(header::CONTENT_LENGTH, value);
    }
    (status, headers, body).into_response()
}

/// 拒绝回环/内网地址，避免 `/image-proxy` 成为 SSRF 探针。
fn is_private_target(target: &Url) -> bool {
    let Some(host) = target.host_str() else {
        return true;
    };
    let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".local") || host == "0.0.0.0" || host == "::1" {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified() || ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])
        }
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback() || ip.is_unspecified() || (ip.segments()[0] & 0xfe00) == 0xfc00 || (ip.segments()[0] & 0xffc0) == 0xfe80,
        Err(_) => false,
    }
}

/// 反代处理：转发请求 → 改写字 Cookie → 流式回传响应体。
pub async fn proxy_handler(State(state): State<Arc<ProxyState>>, request: Request<Body>) -> Response {
    let (parts, body) = request.into_parts();
    let method = parts.method.clone();
    let uri = parts.uri.clone();
    let path_and_query = uri.path_and_query().map(|value| value.as_str()).unwrap_or("/");

    let target = match Url::parse(&format!("{}{path_and_query}", state.upstream())) {
        Ok(target) => target,
        Err(err) => {
            warn!(error = %err, "反代上游地址非法");
            return error_response(StatusCode::BAD_GATEWAY, "bad upstream");
        }
    };

    // 请求头：剥 hop-by-hop；Host 改上游（changeOrigin），Content-Length 按缓冲后的体重算。
    let had_content_length = parts.headers.contains_key(header::CONTENT_LENGTH);
    let mut headers = HeaderMap::new();
    for (name, value) in parts.headers.iter() {
        if is_hop_by_hop(name) || name == header::HOST || name == header::CONTENT_LENGTH {
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    if let Ok(authority) = upstream_authority(&target) {
        if let Ok(value) = HeaderValue::from_str(&authority) {
            headers.insert(header::HOST, value);
        }
    }

    // 引擎会话优先：桌面端登录态只存在 Rust jar 里，浏览器侧 Cookie 一律以引擎为准。
    if let Some(provider) = state.cookie_provider.read().ok().and_then(|guard| guard.clone()) {
        match provider(&target) {
            Some(value) => {
                headers.insert(header::COOKIE, value);
            }
            None => {
                headers.remove(header::COOKIE);
            }
        }
    }

    // 请求体：渲染层只发 JSON，统一缓冲（超限 413），响应体才走流式。
    let payload = match axum::body::to_bytes(body, MAX_REQUEST_BODY).await {
        Ok(payload) => payload,
        Err(_) => return error_response(StatusCode::PAYLOAD_TOO_LARGE, "request body too large"),
    };
    let has_body = !payload.is_empty() || had_content_length;
    if has_body {
        if let Ok(value) = HeaderValue::from_str(&payload.len().to_string()) {
            headers.insert(header::CONTENT_LENGTH, value);
        }
    }

    let mut builder = state.client.request(method.clone(), target);
    builder = builder.headers(headers);
    if has_body {
        builder = builder.body(payload);
    }

    // 超时只包“响应头阶段”，响应体流不限时（长下载 / SSE 不被 60s 截断）。
    let upstream = match tokio::time::timeout(state.timeout, builder.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(err)) => {
            let status = if err.is_timeout() {
                StatusCode::GATEWAY_TIMEOUT
            } else {
                StatusCode::BAD_GATEWAY
            };
            warn!(status = %status, path = %uri.path(), error = %err, "反代上游请求失败");
            let message = if err.is_timeout() { "upstream timeout" } else { "upstream unavailable" };
            return error_response(status, message);
        }
        Err(_) => {
            warn!(path = %uri.path(), "反代上游响应头超时");
            return error_response(StatusCode::GATEWAY_TIMEOUT, "upstream timeout");
        }
    };

    let status = upstream.status();
    let bodyless = matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED) || method == Method::HEAD;
    let mut response_headers = HeaderMap::new();
    for (name, value) in upstream.headers().iter() {
        if is_hop_by_hop(name) {
            continue;
        }
        // 流式回传由 hyper 重新分帧，Content-Length 不再可靠；无体响应保留原值。
        if !bodyless && name == header::CONTENT_LENGTH {
            continue;
        }
        if name == header::SET_COOKIE {
            match rewrite_set_cookie(value) {
                Some((cookie_name, rewritten)) => {
                    if let Some(cookie_name) = cookie_name {
                        state.record_cookie(&cookie_name);
                    }
                    response_headers.append(header::SET_COOKIE, rewritten);
                }
                None => {
                    response_headers.append(header::SET_COOKIE, value.clone());
                }
            }
            continue;
        }
        response_headers.append(name.clone(), value.clone());
    }
    let body = if bodyless { Body::empty() } else { upstream_body(upstream) };
    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = response_headers;
    response
}

/// 上游响应体 → axum 流式 body：逐 chunk 转发，不做整体缓冲。
fn upstream_body(upstream: reqwest::Response) -> Body {
    let stream = stream::unfold(Some(upstream), |state| async move {
        let mut response = state?;
        match response.chunk().await {
            Ok(Some(chunk)) => Some((Ok::<_, io::Error>(chunk), Some(response))),
            Ok(None) => None,
            Err(err) => {
                warn!(error = %err, "反代上游响应体读取失败");
                Some((Err(io::Error::other(err.to_string())), None))
            }
        }
    });
    Body::from_stream(stream)
}

fn build_client() -> reqwest::Client {
    // gzip(false)：自行透传 Content-Encoding，不做解压（否则与浏览器重复解压）。
    // http1_only：对齐 Node/http-proxy 行为，避免 h2 的 :authority 与 Host 冲突。
    match reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .http1_only()
        .gzip(false)
        .build()
    {
        Ok(client) => client,
        Err(err) => {
            warn!(error = %err, "构造反代 HTTP 客户端失败，退回默认客户端");
            reqwest::Client::new()
        }
    }
}

/// 改一条 Set-Cookie：剥 Domain/Secure、SameSite=None→Lax、缺 Path 补 `/`。
/// 返回 `(cookie 名, 改写后的头)`；无法解析 UTF-8 时返回 `None`（调用方原样转发）。
fn rewrite_set_cookie(value: &HeaderValue) -> Option<(Option<String>, HeaderValue)> {
    let raw = value.to_str().ok()?;
    let mut segments = raw.split(';');
    let pair = segments.next().unwrap_or("").trim();
    if pair.is_empty() {
        return None;
    }
    let name = pair.split('=').next().unwrap_or("").trim().to_string();
    let mut attributes: Vec<String> = Vec::new();
    let mut has_path = false;
    for segment in segments {
        let segment = segment.trim();
        if segment.is_empty() {
            continue;
        }
        let (key, attribute_value) = match segment.split_once('=') {
            Some((key, attribute_value)) => (key.trim(), Some(attribute_value.trim())),
            None => (segment, None),
        };
        match key.to_ascii_lowercase().as_str() {
            // 本地页面是 127.0.0.1，Domain 会让 WebKit 直接丢弃 cookie。
            "domain" => continue,
            // 本地是 http，Secure 会让 WebKit 直接丢弃 cookie。
            "secure" => continue,
            "path" => {
                has_path = true;
                attributes.push(format!("Path={}", attribute_value.unwrap_or("/")));
            }
            "samesite" => {
                let site = match attribute_value {
                    Some(value) if value.eq_ignore_ascii_case("none") => "Lax",
                    Some(value) => value,
                    None => "Lax",
                };
                attributes.push(format!("SameSite={site}"));
            }
            _ => attributes.push(match attribute_value {
                Some(value) => format!("{key}={value}"),
                None => key.to_string(),
            }),
        }
    }
    if !has_path {
        attributes.push("Path=/".to_string());
    }
    let rewritten = if attributes.is_empty() {
        pair.to_string()
    } else {
        format!("{pair}; {}", attributes.join("; "))
    };
    let value = HeaderValue::from_str(&rewritten).ok()?;
    let cookie_name = if is_cookie_token(&name) { Some(name) } else { None };
    Some((cookie_name, value))
}

/// RFC 6265 cookie-name token 校验（避免把脏数据写进清理列表）。
fn is_cookie_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

fn is_hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "expect"
    )
}

/// 上游 Host（changeOrigin）：hostname[:port]，IPv6 加方括号。
fn upstream_authority(target: &Url) -> Result<String, ()> {
    let host = target.host_str().ok_or(())?;
    let mut authority = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    if let Some(port) = target.port() {
        authority.push_str(&format!(":{port}"));
    }
    Ok(authority)
}

fn is_local_host(headers: &HeaderMap, local_port: u16) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    loopback_authority(host, local_port)
}

fn is_allowed_origin(headers: &HeaderMap, local_port: u16) -> bool {
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    let Ok(url) = Url::parse(origin) else {
        return false;
    };
    if url.scheme() != "http" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return false;
    }
    match local_port {
        0 => true,
        port => url.port_or_known_default() == Some(port),
    }
}

/// 解析 `127.0.0.1:<port>` / `localhost:<port>` / `[::1]:<port>`，端口须与本地端口一致。
fn loopback_authority(authority: &str, local_port: u16) -> bool {
    let Ok(url) = Url::parse(&format!("http://{}/", authority.trim())) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return false;
    }
    match local_port {
        0 => true,
        port => url.port() == Some(port),
    }
}

fn is_cross_site(headers: &HeaderMap) -> bool {
    headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().eq_ignore_ascii_case("cross-site"))
        .unwrap_or(false)
}

fn forbidden() -> Response {
    let mut response = Response::new(Body::from("forbidden"));
    *response.status_mut() = StatusCode::FORBIDDEN;
    response
}

/// 必须是 JSON：渲染层 `safeFetch` 只在 text/html 时误报“未连接”。
fn error_response(status: StatusCode, message: &'static str) -> Response {
    let payload = serde_json::json!({ "error": message }).to_string();
    let mut response = Response::new(Body::from(payload));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State as AxumState;
    use axum::response::IntoResponse;
    use axum::response::Response as AxumResponse;
    use axum::routing::get;
    use axum::Router as AxumRouter;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[derive(Clone, Default)]
    struct Captured(Arc<Mutex<CapturedRequest>>);

    #[derive(Default)]
    struct CapturedRequest {
        method: String,
        uri: String,
        headers: HeaderMap,
        body: Vec<u8>,
    }

    async fn capture(AxumState(captured): AxumState<Captured>, request: Request<Body>) -> AxumResponse {
        let (parts, body) = request.into_parts();
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap_or_default();
        let mut guard = captured.0.lock().unwrap();
        guard.method = parts.method.to_string();
        guard.uri = parts.uri.to_string();
        guard.headers = parts.headers;
        guard.body = bytes.to_vec();
        AxumResponse::new(Body::from("upstream-ok"))
    }

    async fn cookies_handler() -> AxumResponse {
        let cookies = [
            "sid=abc123; Domain=.7fa4.cn; Path=/api; Secure; SameSite=None; HttpOnly; Max-Age=3600",
            "theme=dark; Domain=7fa4.cn; SameSite=None; Secure",
            "keep=1; Path=/chat; HttpOnly",
        ];
        let mut response = AxumResponse::new(Body::from("cookies"));
        for cookie in cookies {
            response
                .headers_mut()
                .append(header::SET_COOKIE, HeaderValue::from_static(cookie));
        }
        response
    }

    async fn stream_handler() -> AxumResponse {
        let body = Body::from_stream(stream::unfold(0u8, |step| async move {
            match step {
                0 => Some((Ok::<Vec<u8>, io::Error>(b"first-chunk".to_vec()), 1u8)),
                1 => {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    Some((Ok::<Vec<u8>, io::Error>(b"second-chunk".to_vec()), 2u8))
                }
                _ => None,
            }
        }));
        AxumResponse::new(body)
    }

    async fn slow_headers_handler() -> AxumResponse {
        tokio::time::sleep(Duration::from_millis(500)).await;
        AxumResponse::new(Body::from("late"))
    }

    async fn missing_handler() -> AxumResponse {
        (StatusCode::NOT_FOUND, "upstream-missing").into_response()
    }

    async fn boom_handler() -> AxumResponse {
        (StatusCode::INTERNAL_SERVER_ERROR, "upstream-boom").into_response()
    }

    /// 起一个 axum 服务，返回监听端口。
    async fn spawn(app: AxumRouter) -> u16 {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        port
    }

    fn temp_dir(tag: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "7fa4-proxy-test-{tag}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 起反代服务，返回 (端口, 状态)。
    async fn spawn_proxy(
        data_dir: PathBuf,
        upstream_base: String,
        timeout: Option<Duration>,
    ) -> (u16, Arc<ProxyState>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut state = ProxyState::new(data_dir, upstream_base).with_local_port(port);
        if let Some(timeout) = timeout {
            state = state.with_timeout(timeout);
        }
        let state = Arc::new(state);
        let app = router(state.clone());
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (port, state)
    }

    fn http_client() -> reqwest::Client {
        reqwest::Client::builder().gzip(false).build().unwrap()
    }

    fn proxy_url(port: u16, path: &str) -> String {
        format!("http://127.0.0.1:{port}{path}")
    }

    async fn raw_request(port: u16, host: &str, path: &str, extra_headers: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n{extra_headers}\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut buffer = Vec::new();
        stream.read_to_end(&mut buffer).await.unwrap();
        String::from_utf8_lossy(&buffer).to_string()
    }

    fn header_text(headers: &HeaderMap, name: header::HeaderName) -> String {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string()
    }

    // 1) 方法 / 头 / 体 / query 透传 + changeOrigin 的 Host 改写
    #[tokio::test]
    async fn forwards_method_headers_body_and_query_to_upstream() {
        let captured = Captured::default();
        let upstream_port = spawn(AxumRouter::new().fallback(capture).with_state(captured.clone())).await;
        let dir = temp_dir("passthrough");
        let (port, _state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;

        let response = http_client()
            .post(proxy_url(port, "/api/login?x=1&y=2"))
            .header("content-type", "application/json")
            .header("x-test", "hello")
            .header("cookie", "sid=abc")
            .body(r#"{"user":"u","pass":"p"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "upstream-ok");

        let captured = captured.0.lock().unwrap();
        assert_eq!(captured.method, "POST");
        assert_eq!(captured.uri, "/api/login?x=1&y=2");
        assert_eq!(header_text(&captured.headers, header::CONTENT_TYPE), "application/json");
        assert_eq!(header_text(&captured.headers, header::HeaderName::from_static("x-test")), "hello");
        assert_eq!(header_text(&captured.headers, header::COOKIE), "sid=abc");
        assert_eq!(captured.body, br#"{"user":"u","pass":"p"}"#);
        assert_eq!(
            header_text(&captured.headers, header::HOST),
            format!("127.0.0.1:{upstream_port}"),
            "changeOrigin 应把 Host 改成上游 authority"
        );
        drop(captured);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 2) 7 条前缀都进反代，而不是落到静态 fallback
    #[tokio::test]
    async fn routes_all_seven_proxy_prefixes_to_upstream() {
        let captured = Captured::default();
        let upstream_port = spawn(AxumRouter::new().fallback(capture).with_state(captured.clone())).await;
        let dir = temp_dir("prefixes");
        let (port, _state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;
        let client = http_client();

        for prefix in PROXY_PREFIXES {
            for path in [prefix.to_string(), format!("{prefix}/ping")] {
                let response = client.get(proxy_url(port, &path)).send().await.unwrap();
                assert_eq!(response.status(), StatusCode::OK, "{path} 应被反代");
                assert_eq!(response.text().await.unwrap(), "upstream-ok");
                assert_eq!(captured.0.lock().unwrap().uri, path, "{path} 应原样转发");
            }
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn strips_hop_by_hop_headers_but_keeps_accept_encoding() {
        let captured = Captured::default();
        let upstream_port = spawn(AxumRouter::new().fallback(capture).with_state(captured.clone())).await;
        let dir = temp_dir("hopbyhop");
        let (port, _state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;

        let response = http_client()
            .get(proxy_url(port, "/api/echo"))
            .header("accept-encoding", "gzip")
            .header("connection", "keep-alive")
            .header("te", "trailers")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        let captured = captured.0.lock().unwrap();
        assert_eq!(header_text(&captured.headers, header::ACCEPT_ENCODING), "gzip");
        assert!(!captured.headers.contains_key("connection"));
        assert!(!captured.headers.contains_key("te"));
        drop(captured);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 3) Set-Cookie 改写：剥 Domain/Secure、SameSite=None→Lax、缺 Path 补 /、多条不合并、记录名字
    #[tokio::test]
    async fn rewrites_set_cookie_for_loopback_origin_and_records_names() {
        let upstream_port = spawn(AxumRouter::new().route("/api/cookies", get(cookies_handler))).await;
        let dir = temp_dir("cookies");
        let (port, state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;

        let response = http_client().get(proxy_url(port, "/api/cookies")).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let cookies: Vec<String> = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|value| value.to_str().unwrap().to_string())
            .collect();
        assert_eq!(cookies.len(), 3, "多条 Set-Cookie 必须分开保留: {cookies:?}");

        let lower = cookies[0].to_ascii_lowercase();
        assert!(cookies[0].starts_with("sid=abc123"));
        assert!(!lower.contains("domain="), "Domain 必须剥掉: {}", cookies[0]);
        assert!(!lower.contains("secure"), "Secure 必须剥掉: {}", cookies[0]);
        assert!(cookies[0].contains("Path=/api"));
        assert!(cookies[0].contains("SameSite=Lax"));
        assert!(cookies[0].contains("HttpOnly"));
        assert!(cookies[0].contains("Max-Age=3600"));
        assert!(cookies[1].contains("Path=/"), "缺 Path 要补 /: {}", cookies[1]);
        assert!(cookies[2].contains("Path=/chat"));

        assert_eq!(state.cookie_names(), vec!["keep", "sid", "theme"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn recorded_cookie_names_survive_proxy_restart() {
        let upstream_port = spawn(AxumRouter::new().route("/api/cookies", get(cookies_handler))).await;
        let dir = temp_dir("cookies-persist");
        let base = format!("http://127.0.0.1:{upstream_port}");
        let (port, _state) = spawn_proxy(dir.clone(), base.clone(), None).await;
        http_client().get(proxy_url(port, "/api/cookies")).send().await.unwrap().text().await.unwrap();

        let restarted = ProxyState::new(dir.clone(), base);
        assert_eq!(restarted.cookie_names(), vec!["keep", "sid", "theme"], "cookie 名要落盘");
        let _ = std::fs::remove_dir_all(dir);
    }

    // 4) 流式响应：首块立刻到、整体不被缓冲
    #[tokio::test]
    async fn streams_response_chunks_without_buffering() {
        let upstream_port = spawn(AxumRouter::new().route("/api/stream", get(stream_handler))).await;
        let dir = temp_dir("stream");
        let (port, _state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;

        let mut response = http_client().get(proxy_url(port, "/api/stream")).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let started = Instant::now();
        let first = response.chunk().await.unwrap().expect("应立刻收到首块");
        let first_at = started.elapsed();
        let mut rest = Vec::new();
        while let Some(chunk) = response.chunk().await.unwrap() {
            rest.extend_from_slice(&chunk);
        }
        let total = started.elapsed();
        assert_eq!(&first[..], b"first-chunk");
        assert_eq!(rest, b"second-chunk");
        assert!(first_at < Duration::from_millis(300), "首块被缓冲了: {first_at:?}");
        assert!(total >= Duration::from_millis(350), "整体应包含上游 400ms 延迟: {total:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    // 5) 上游 404/500 原样透传
    #[tokio::test]
    async fn passes_through_upstream_404_and_500() {
        let upstream_port = spawn(
            AxumRouter::new()
                .route("/api/missing", get(missing_handler))
                .route("/api/boom", get(boom_handler)),
        )
        .await;
        let dir = temp_dir("status");
        let (port, _state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;
        let client = http_client();

        let missing = client.get(proxy_url(port, "/api/missing")).send().await.unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
        assert_eq!(missing.text().await.unwrap(), "upstream-missing");

        let boom = client.get(proxy_url(port, "/api/boom")).send().await.unwrap();
        assert_eq!(boom.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(boom.text().await.unwrap(), "upstream-boom");
        let _ = std::fs::remove_dir_all(dir);
    }

    // 6) 上游响应头超时 → 504 JSON（不能是 text/html）
    #[tokio::test]
    async fn returns_504_json_when_upstream_headers_timeout() {
        let upstream_port = spawn(AxumRouter::new().route("/api/slow", get(slow_headers_handler))).await;
        let dir = temp_dir("timeout");
        let (port, _state) = spawn_proxy(
            dir.clone(),
            format!("http://127.0.0.1:{upstream_port}"),
            Some(Duration::from_millis(100)),
        )
        .await;

        let response = http_client().get(proxy_url(port, "/api/slow")).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert!(header_text(response.headers(), header::CONTENT_TYPE).contains("application/json"));
        let body = response.text().await.unwrap();
        assert!(body.contains("upstream timeout"), "{body}");
        assert!(!body.to_ascii_lowercase().contains("<html"));
        let _ = std::fs::remove_dir_all(dir);
    }

    // 7) 上游不可达 → 502 JSON，且不泄漏上游地址
    #[tokio::test]
    async fn returns_502_json_without_leaking_upstream_address() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let dead_port = listener.local_addr().unwrap().port();
        drop(listener);
        let dir = temp_dir("refused");
        let (port, _state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{dead_port}"), None).await;

        let response = http_client().get(proxy_url(port, "/api/ping")).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert!(header_text(response.headers(), header::CONTENT_TYPE).contains("application/json"));
        let body = response.text().await.unwrap();
        assert!(!body.contains(&dead_port.to_string()), "响应体不得泄漏上游地址: {body}");
        assert!(!body.to_ascii_lowercase().contains("<html"));
        let _ = std::fs::remove_dir_all(dir);
    }

    // 8) 守卫：外来 Host / 外来 Origin / cross-site 一律 403
    #[tokio::test]
    async fn rejects_foreign_host_origin_and_cross_site_requests() {
        let captured = Captured::default();
        let upstream_port = spawn(AxumRouter::new().fallback(capture).with_state(captured.clone())).await;
        let dir = temp_dir("guard");
        let (port, _state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;
        let host = format!("127.0.0.1:{port}");

        let foreign_host = raw_request(port, "evil.example.com:80", "/api/ping", "").await;
        assert!(foreign_host.starts_with("HTTP/1.1 403"), "{foreign_host}");

        let foreign_origin = raw_request(port, &host, "/api/ping", "Origin: http://evil.example.com\r\n").await;
        assert!(foreign_origin.starts_with("HTTP/1.1 403"), "{foreign_origin}");

        let cross_site = raw_request(port, &host, "/api/ping", "Sec-Fetch-Site: cross-site\r\n").await;
        assert!(cross_site.starts_with("HTTP/1.1 403"), "{cross_site}");

        let allowed = raw_request(
            port,
            &host,
            "/api/ping",
            &format!("Origin: http://127.0.0.1:{port}\r\nSec-Fetch-Site: same-origin\r\n"),
        )
        .await;
        assert!(allowed.starts_with("HTTP/1.1 200"), "同源请求应放行: {allowed}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn clear_cookies_emits_expired_headers_for_recorded_names() {
        let upstream_port = spawn(AxumRouter::new().route("/api/cookies", get(cookies_handler))).await;
        let dir = temp_dir("clear");
        let (port, state) = spawn_proxy(dir.clone(), format!("http://127.0.0.1:{upstream_port}"), None).await;
        http_client().get(proxy_url(port, "/api/cookies")).send().await.unwrap().text().await.unwrap();

        let cleared = state.clear_cookies();
        assert_eq!(cleared.names, vec!["keep", "sid", "theme"]);
        assert_eq!(cleared.set_cookie.len(), 3);
        for value in &cleared.set_cookie {
            let text = value.to_str().unwrap();
            assert!(text.contains("Max-Age=0"), "{text}");
            assert!(text.contains("Path=/"), "{text}");
        }

        let mut response = AxumResponse::new(Body::empty());
        assert_eq!(state.apply_clear_cookies(&mut response), 3);
        assert_eq!(response.headers().get_all(header::SET_COOKIE).iter().count(), 3);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 纯函数：apiUrl 归一化 / Host 改写 / Set-Cookie 边界
    #[test]
    fn image_proxy_rejects_loopback_and_private_targets() {
        for raw in [
            "http://127.0.0.1/x.png",
            "http://localhost:8080/a",
            "http://10.1.2.3/a.png",
            "http://192.168.1.5/a.png",
            "http://169.254.1.1/a.png",
            "http://[::1]/a.png",
            "file:///etc/passwd",
        ] {
            let url = Url::parse(raw).unwrap();
            assert!(is_private_target(&url) || !matches!(url.scheme(), "http" | "https"), "{raw}");
        }
        for raw in ["https://jx.7fa4.cn/a.png", "http://example.com/x.png", "https://38.14.197.92/a.png"] {
            let url = Url::parse(raw).unwrap();
            assert!(!is_private_target(&url), "{raw}");
        }
    }

    #[test]
    fn upstream_url_forces_https_and_appends_oj_port() {
        assert_eq!(upstream_from_api_url("https://jx.7fa4.cn"), "https://jx.7fa4.cn:8888");
        assert_eq!(upstream_from_api_url("http://jx.7fa4.cn/"), "https://jx.7fa4.cn:8888");
        assert_eq!(upstream_from_api_url("  https://example.com/  "), "https://example.com:8888");
        assert_eq!(upstream_from_api_url(""), format!("{DEFAULT_API_URL}:{UPSTREAM_PORT}"));
        assert_eq!(upstream_from_api_url("https://jx.7fa4.cn:8888"), "https://jx.7fa4.cn:8888");
    }

    #[test]
    fn set_upstream_switches_target_at_runtime() {
        let dir = temp_dir("switch");
        let state = ProxyState::new(&dir, "https://a.example:8888");
        assert_eq!(state.upstream(), "https://a.example:8888");
        let base = state.set_upstream("http://b.example/");
        assert_eq!(base, "https://b.example:8888");
        assert_eq!(state.upstream(), "https://b.example:8888");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rewrite_set_cookie_handles_expires_and_samesite_none() {
        let value = HeaderValue::from_static(
            "sid=abc; Domain=.7fa4.cn; Path=/; Secure; HttpOnly; Expires=Wed, 21 Oct 2015 07:28:00 GMT; SameSite=None",
        );
        let (name, rewritten) = rewrite_set_cookie(&value).unwrap();
        let text = rewritten.to_str().unwrap();
        assert_eq!(name.as_deref(), Some("sid"));
        assert!(!text.to_ascii_lowercase().contains("domain="), "{text}");
        assert!(!text.to_ascii_lowercase().contains("secure"), "{text}");
        assert!(text.contains("Expires=Wed, 21 Oct 2015 07:28:00 GMT"), "{text}");
        assert!(text.contains("SameSite=Lax"), "{text}");
    }

    #[test]
    fn upstream_authority_keeps_explicit_port_and_omits_default_port() {
        let explicit = Url::parse("https://jx.7fa4.cn:8888/api").unwrap();
        assert_eq!(upstream_authority(&explicit).unwrap(), "jx.7fa4.cn:8888");
        let default_port = Url::parse("https://jx.7fa4.cn/api").unwrap();
        assert_eq!(upstream_authority(&default_port).unwrap(), "jx.7fa4.cn");
    }
}
