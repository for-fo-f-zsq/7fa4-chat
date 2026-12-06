//! OJ HTTP 客户端：base URL、连接池、超时、UA、持久化 cookie jar 注入与响应语义。
//!
//! 语义与渲染层 `utils/chatSync.js` 的 `safeFetch` 对齐：
//! - `text/html` 响应 = 会话失效（被重定向回登录页 / 登录页 HTML），**不是** JSON 错误，映射
//!   `OjError::SessionInvalid`；`<` 开头的响应体同样按 HTML 处理（OJ 某些错误页不带 content-type）。
//! - 非 2xx 但响应体是 JSON 时仍按响应体交给调用方判定（渲染层同样如此，错误码在 body 里）。
//! - 网络错误按 `is_timeout` / `is_connect` 分类后包成 `OjError::Http`。

use std::sync::{Arc, RwLock};
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT_LANGUAGE, CONTENT_TYPE};
use reqwest::StatusCode;
use serde_json::Value;
use url::Url;

use super::cookie::CookieJar;
use super::OjError;

/// 桌面端 UA（与旧 Electron 壳的渲染层同源标识；OJ 不校验 UA，保持请求特征一致即可）。
pub const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) 7fa4-chat/4.0 Safari/537.36";
/// 与渲染层一致的默认请求语言。
pub const ACCEPT_LANGUAGE_VALUE: &str = "zh-CN,zh;q=0.9";
/// 建连超时：独立于总超时，避免半开连接把 10s 总超时耗完仍无法失败。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// 空闲连接池上限（轮询只有一个上游主机，4 条足够覆盖登录/信息/消息并发）。
const POOL_MAX_IDLE_PER_HOST: usize = 4;

/// 无状态 HTTP 客户端（jar 通过 `cookie_provider` 注入，会话状态在 `CookieJar` 里）。
#[derive(Debug)]
pub struct ApiClient {
    client: reqwest::Client,
    base: RwLock<Url>,
    jar: Arc<CookieJar>,
    timeout: Duration,
}

impl ApiClient {
    /// `upstream` 形如 `https://jx.7fa4.cn:8888`（见 `proxy::upstream_from_api_url`）；
    /// 允许省略 scheme（补 `https://`）与端口（补 `:8888`）。
    pub fn new(upstream: &str, timeout: Duration, jar: Arc<CookieJar>) -> Result<Self, OjError> {
        let base = normalize_upstream(upstream)?;
        let defaults = default_headers()?;
        let client = reqwest::Client::builder()
            .cookie_provider(Arc::clone(&jar))
            .user_agent(USER_AGENT)
            .default_headers(defaults)
            .connect_timeout(CONNECT_TIMEOUT)
            .pool_max_idle_per_host(POOL_MAX_IDLE_PER_HOST)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .gzip(true)
            .build()
            .map_err(|err| OjError::Http(format!("初始化 OJ HTTP 客户端失败：{err}")))?;
        Ok(Self {
            client,
            base: RwLock::new(base),
            jar,
            timeout,
        })
    }

    /// base URL（带尾斜杠的标准形式，如 `https://jx.7fa4.cn:8888/`）。
    pub fn base(&self) -> String {
        match self.base.read() {
            Ok(guard) => guard.as_str().to_owned(),
            Err(poisoned) => poisoned.into_inner().as_str().to_owned(),
        }
    }

    /// 运行期切换 base URL（设置页修改 `apiUrl` 时调用）。
    pub fn set_base(&self, upstream: &str) -> Result<String, OjError> {
        let next = normalize_upstream(upstream)?;
        let out = next.as_str().to_owned();
        match self.base.write() {
            Ok(mut guard) => *guard = next,
            Err(poisoned) => *poisoned.into_inner() = next,
        }
        Ok(out)
    }

    /// 共享 cookie 罐。
    pub fn jar(&self) -> &Arc<CookieJar> {
        &self.jar
    }

    /// 默认单请求总超时。
    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    /// 是否持有可发往当前 base 的未过期 cookie（未登录快速判定）。
    pub fn has_session(&self) -> bool {
        let base = match self.base.read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        self.jar.has_cookies_for(&base)
    }

    /// 清空会话（内存 + 落盘）。
    pub fn clear_session(&self) -> Result<(), OjError> {
        self.jar.clear()
    }

    /// GET 并解析 JSON 响应。
    pub async fn get_json(&self, path: &str, query: &[(&str, String)]) -> Result<Value, OjError> {
        let started = std::time::Instant::now();
        let mut url = self.url(path)?;
        if !query.is_empty() {
            url.query_pairs_mut()
                .extend_pairs(query.iter().map(|(key, value)| (*key, value.as_str())));
        }
        let request = self.client.get(url.clone()).timeout(self.timeout);
        let response = request.send().await.map_err(map_reqwest_error)?;
        let send_ms = started.elapsed().as_millis() as u64;
        let result = self.finish_json(response).await;
        let total_ms = started.elapsed().as_millis() as u64;
        if total_ms >= 1500 {
            tracing::warn!(path = %path, url = %url, send_ms, total_ms, "oj: 慢请求（GET）");
        }
        result
    }

    /// GET 并返回原始文本（`/ranklist` 是 HTML 页面，不能按 JSON 解析）。
    ///
    /// 非 2xx 视为网络失败；200 的登录错误页由调用方（ranklist）识别。
    pub async fn get_text(&self, path: &str, query: &[(&str, String)]) -> Result<String, OjError> {
        let url = self.url(path)?;
        let mut request = self.client.get(url.clone()).timeout(self.timeout);
        if !query.is_empty() {
            request = request.query(query);
        }
        let response = request.send().await.map_err(map_reqwest_error)?;
        let status = response.status();
        let body = response.text().await.map_err(map_reqwest_error)?;
        // 本响应可能更新了 jar（Set-Cookie），按需落盘。
        self.save_cookies();
        if !status.is_success() {
            return Err(OjError::Http(format!(
                "拉取页面失败：HTTP {}",
                status.as_u16()
            )));
        }
        Ok(body)
    }

    /// POST `application/x-www-form-urlencoded` 并解析 JSON 响应（`/api/login`）。
    pub async fn post_form(&self, path: &str, form: &[(&str, &str)]) -> Result<Value, OjError> {
        let url = self.url(path)?;
        self.finish_json(
            self.client
                .post(url)
                .timeout(self.timeout)
                .form(form)
                .send()
                .await
                .map_err(map_reqwest_error)?,
        )
        .await
    }

    /// POST JSON（默认超时）并解析 JSON 响应。
    pub async fn post_json(&self, path: &str, body: &Value) -> Result<Value, OjError> {
        self.post_json_timeout(path, body, self.timeout).await
    }

    /// POST JSON 并指定超时（发送消息用 60s，见 docs §1.3）。
    pub async fn post_json_timeout(
        &self,
        path: &str,
        body: &Value,
        timeout: Duration,
    ) -> Result<Value, OjError> {
        let url = self.url(path)?;
        // reqwest 的 `.json()` 需要 `json` feature；本 crate 未启用该 feature（避免为两处
        // POST 扩大依赖特性），因此手动序列化 + 设置 Content-Type。
        let payload = serde_json::to_string(body)
            .map_err(|err| OjError::Json(format!("序列化 OJ 请求体失败：{err}")))?;
        let started = std::time::Instant::now();
        let result = self
            .finish_json(
                self.client
                    .post(url)
                    .timeout(timeout)
                    .header(CONTENT_TYPE, "application/json")
                    .body(payload)
                    .send()
                    .await
                    .map_err(map_reqwest_error)?,
            )
            .await;
        let ms = started.elapsed().as_millis() as u64;
        if ms >= 1500 {
            tracing::warn!(path = %path, ms, "oj: 慢请求（POST）");
        }
        result
    }

    /// POST `path` 并丢弃响应体（`/logout`：只要请求送达即可，返回的是登录页也接受）。
    pub async fn post_ignore_body(&self, path: &str) -> Result<(), OjError> {
        let url = self.url(path)?;
        let response = self
            .client
            .post(url)
            .timeout(self.timeout)
            .send()
            .await
            .map_err(map_reqwest_error)?;
        // 必须把 body 读完/丢完，连接才能回连接池。
        let _ = response.bytes().await;
        self.save_cookies();
        Ok(())
    }

    /// GET 并丢弃响应体（通知勾选 `/notice/:id/:field/:flag` 成功时返回空体）。
    ///
    /// 与 [`Self::finish_json`] 的区别：空 body 属正常成功；HTML 仍按会话失效处理；
    /// JSON `{success:false, message}` 视为失败（与渲染层 `setNoticeField` 一致）。
    pub async fn get_ignore_body(&self, path: &str) -> Result<(), OjError> {
        let url = self.url(path)?;
        let response = self
            .client
            .get(url)
            .timeout(self.timeout)
            .send()
            .await
            .map_err(map_reqwest_error)?;
        let status = response.status();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let body = response.text().await.map_err(map_reqwest_error)?;
        // 本响应可能更新了 jar（Set-Cookie），按需落盘。
        self.save_cookies();
        let trimmed = body.trim();
        if content_type.contains("text/html") || trimmed.starts_with('<') {
            return Err(OjError::SessionInvalid);
        }
        if trimmed.is_empty() {
            return Ok(());
        }
        // 空体之外：若是 JSON 且显式 success:false 则视为业务失败，否则按成功处理。
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            if value.get("success").and_then(Value::as_bool) == Some(false) {
                let message = value
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("服务端返回 success=false");
                return Err(OjError::Http(format!("OJ 请求失败：{message}")));
            }
        }
        if !status.is_success() {
            tracing::debug!(status = status.as_u16(), "oj: 非 2xx 且无 success:false，按成功处理");
        }
        Ok(())
    }

    /// 主动落盘 jar（登录成功时调用；失败仅 warn，不让磁盘问题阻断登录）。
    pub fn save_cookies(&self) {
        if let Err(err) = self.jar.save_if_dirty() {
            tracing::warn!(error = %err, "oj:cookie 保存失败");
        }
    }

    /// 好友操作：`POST /user/:uid/friend/json`（`{ q }`）。
    pub async fn post_friend(&self, uid: i64, q: &str) -> Result<Value, OjError> {
        if !self.has_session() {
            return Err(OjError::NotLoggedIn);
        }
        self.post_json(&format!("/user/{uid}/friend/json"), &serde_json::json!({ "q": q }))
            .await
    }

    fn url(&self, path: &str) -> Result<Url, OjError> {
        let base = match self.base.read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        base.join(path.trim_start_matches('/'))
            .map_err(|err| OjError::Http(format!("拼接 OJ 请求地址失败：{err}")))
    }

    async fn finish_json(&self, response: reqwest::Response) -> Result<Value, OjError> {
        let status = response.status();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let body = response.text().await.map_err(map_reqwest_error)?;
        // 本响应可能更新了 jar（Set-Cookie），按需落盘。
        self.save_cookies();
        parse_json_body(status, &content_type, &body)
    }
}

/// 构造默认请求头（UA 由 builder 单独设置）。
fn default_headers() -> Result<HeaderMap, OjError> {
    let mut headers = HeaderMap::new();
    headers.insert(
        ACCEPT_LANGUAGE,
        HeaderValue::from_static(ACCEPT_LANGUAGE_VALUE),
    );
    headers.insert(
        reqwest::header::ACCEPT,
        HeaderValue::from_static("application/json, text/plain, */*"),
    );
    Ok(headers)
}

/// 把字符串规整为合法 base URL：
/// - 空串报错（调用方应先用 `proxy::upstream_from_api_url` 兜底默认值）；
/// - 无 scheme 补 `https://`；
/// - 无端口补 `:8888`（OJ 反代端口）；
/// - 要求 scheme 为 http/https 且有 host。
pub fn normalize_upstream(upstream: &str) -> Result<Url, OjError> {
    let trimmed = upstream.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(OjError::Http("OJ 地址为空".to_string()));
    }
    let mut text = trimmed.to_string();
    if !text.contains("://") {
        text = format!("https://{text}");
    }
    // 只在「scheme 之后、路径/查询之前」的 authority 里没有冒号时补端口。
    if let Some((scheme, authority)) = text.split_once("://") {
        let authority = authority.split(['/', '?', '#']).next().unwrap_or("");
        let has_port = authority.rsplit_once(':').is_some_and(|(host, port)| {
            !host.is_empty() && port.chars().all(|ch| ch.is_ascii_digit())
        });
        if !authority.is_empty() && !has_port {
            text = format!("{scheme}://{authority}:8888");
        }
    }
    let url = Url::parse(&text).map_err(|err| OjError::Http(format!("无效的 OJ 地址 {upstream:?}：{err}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(OjError::Http(format!("OJ 地址只支持 http/https：{upstream}")));
    }
    if url.host_str().is_none() {
        return Err(OjError::Http(format!("OJ 地址缺少主机名：{upstream}")));
    }
    Ok(url)
}

/// 响应体 → JSON；HTML 视为会话失效。`pub(crate)` 便于单测覆盖边界（非 UTF-8 等）。
pub(crate) fn parse_json_body(
    status: StatusCode,
    content_type: &str,
    body: &str,
) -> Result<Value, OjError> {
    let trimmed = body.trim_start();
    if content_type.contains("text/html") || trimmed.starts_with('<') {
        return Err(OjError::SessionInvalid);
    }
    let value: Value = serde_json::from_str(body.trim())
        .map_err(|err| OjError::Json(format!("OJ 响应不是合法 JSON：{err}")))?;
    if !status.is_success() {
        // 与渲染层一致：非 2xx 的 JSON 仍交给上层按错误码判定（OJ 用 500 包裹业务错误）。
        tracing::debug!(status = status.as_u16(), "oj: HTTP 非 2xx，按 JSON 响应体处理");
    }
    Ok(value)
}

/// reqwest 错误 → `OjError`（超时/连不上分开提示，便于渲染层区分「网络」与「服务端」）。
pub fn map_reqwest_error(err: reqwest::Error) -> OjError {
    if err.is_timeout() {
        OjError::Http(format!("OJ 请求超时：{err}"))
    } else if err.is_connect() {
        OjError::Http(format!("无法连接 OJ 服务器：{err}"))
    } else if err.is_decode() {
        OjError::Json(format!("OJ 响应读取失败：{err}"))
    } else {
        OjError::Http(format!("OJ 请求失败：{err}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn temp_jar(name: &str) -> Arc<CookieJar> {
        Arc::new(CookieJar::load(std::env::temp_dir().join(format!(
            "7fa4-oj-client-{name}-{}.json",
            std::process::id()
        ))))
    }

    #[test]
    fn normalize_upstream_adds_scheme_and_port() {
        assert_eq!(normalize_upstream("jx.7fa4.cn").expect("应能规整").as_str(), "https://jx.7fa4.cn:8888/");
        assert_eq!(normalize_upstream("https://jx.7fa4.cn").expect("应能规整").as_str(), "https://jx.7fa4.cn:8888/");
        assert_eq!(normalize_upstream("https://jx.7fa4.cn:9999").expect("应能规整").as_str(), "https://jx.7fa4.cn:9999/");
        assert_eq!(normalize_upstream("http://127.0.0.1:1234").expect("应能规整").as_str(), "http://127.0.0.1:1234/");
        assert_eq!(normalize_upstream("https://jx.7fa4.cn:8888/").expect("应能规整").as_str(), "https://jx.7fa4.cn:8888/");
    }

    #[test]
    fn normalize_upstream_rejects_invalid() {
        assert!(normalize_upstream("").is_err());
        assert!(normalize_upstream("   ").is_err());
        assert!(normalize_upstream("ftp://jx.7fa4.cn").is_err(), "非 http(s) 应拒绝");
    }

    #[test]
    fn html_body_is_session_invalid() {
        assert_eq!(
            parse_json_body(StatusCode::OK, "text/html; charset=utf-8", "<html></html>"),
            Err(OjError::SessionInvalid)
        );
        assert_eq!(
            parse_json_body(StatusCode::OK, "", "  <!DOCTYPE html><p>login</p>"),
            Err(OjError::SessionInvalid),
            "无 content-type 的 HTML 也要识别"
        );
    }

    #[test]
    fn non_2xx_json_body_is_returned() {
        let value = parse_json_body(StatusCode::INTERNAL_SERVER_ERROR, "application/json", r#"{"success":false}"#)
            .expect("非 2xx 的 JSON 应交给上层判定");
        assert_eq!(value["success"], false);
    }

    #[test]
    fn invalid_json_maps_to_json_error() {
        assert!(matches!(
            parse_json_body(StatusCode::OK, "application/json", "not json"),
            Err(OjError::Json(_))
        ));
    }

    #[test]
    fn new_client_has_no_session_and_accepts_base() {
        let client = ApiClient::new("http://127.0.0.1:1", Duration::from_secs(1), temp_jar("base"))
            .expect("客户端应能构造");
        assert!(!client.has_session(), "空 jar 不应被视为已登录");
        assert_eq!(client.base(), "http://127.0.0.1:1/");
    }

    #[test]
    fn invalid_upstream_maps_to_http_error() {
        assert!(matches!(
            ApiClient::new("", Duration::from_secs(1), temp_jar("invalid")),
            Err(OjError::Http(_))
        ));
    }
}
