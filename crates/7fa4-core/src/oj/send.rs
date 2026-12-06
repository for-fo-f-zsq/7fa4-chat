//! `POST /chat/chat`：发送消息与 token 续期。
//!
//! 与渲染层 `utils/chatSync.js` 的 `sendChatMessage` 对齐：
//! - 请求体 `{type, target_id, content}`，`content` 由上层序列化后的消息 JSON 字符串；
//! - 超时 60s（docs §1.3），明显长于普通请求的 10s；
//! - `content.chars().count() > 102400` 在发请求前拒绝（对应 `MAX_MSG_LENGTH`），不 panic。
//!
//! token 续期：`POST /chat/chat {"type":"none"}`，响应里的
//! `remain_token_count` / `used_token_count` 换算成 `{remain, total}`（`usePollingSync.js:930`）。

use std::time::Duration;

use serde_json::{json, Value};

use super::client::ApiClient;
use super::messages::ChatKind;
use super::{OjError, MAX_MSG_LENGTH};

/// 发送消息请求超时（渲染层 60s）。
pub const SEND_TIMEOUT: Duration = Duration::from_secs(60);

/// `/chat/chat` 发送响应（保留 raw 供 RPC 透传，与渲染层直接返回原始 JSON 一致）。
#[derive(Debug, Clone, PartialEq)]
pub struct SendResponse {
    pub raw: Value,
}

impl SendResponse {
    pub fn from_value(raw: Value) -> Self {
        Self { raw }
    }

    pub fn success(&self) -> bool {
        self.raw.get("success").and_then(Value::as_bool).unwrap_or(false)
    }

    /// 业务错误码（OJ 在 `success:false` 时可能带 `error_code`）。
    pub fn error_code(&self) -> Option<i64> {
        self.raw.get("error_code").and_then(Value::as_i64)
    }

    pub fn message(&self) -> Option<&str> {
        self.raw.get("message").and_then(Value::as_str)
    }

    pub fn raw(&self) -> &Value {
        &self.raw
    }

    pub fn into_raw(self) -> Value {
        self.raw
    }

    /// 响应里若带余量 token，顺带解析（发送后 OJ 会扣 token）。
    pub fn token(&self) -> Option<TokenInfo> {
        TokenInfo::from_value(&self.raw)
    }
}

/// token 余量快照：`remain` 剩余、`total` 本周期总量（remain + used）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenInfo {
    pub remain: i64,
    pub total: i64,
}

impl TokenInfo {
    /// 从含 `remain_token_count` / `used_token_count` 的响应解析；缺 `remain` 返回 `None`。
    pub fn from_value(value: &Value) -> Option<Self> {
        let remain = value.get("remain_token_count").and_then(Value::as_i64)?;
        let used = value.get("used_token_count").and_then(Value::as_i64).unwrap_or(0);
        Some(Self { remain, total: remain.saturating_add(used) })
    }
}

/// 发送一条消息。`content` 是上层序列化后的消息 JSON 字符串，按字符数计长。
pub async fn send_chat(
    client: &ApiClient,
    kind: ChatKind,
    cid: i64,
    content: &str,
) -> Result<SendResponse, OjError> {
    // 先判体积：超长与登录态无关，调用方应先拿到明确错误。
    if content.chars().count() > MAX_MSG_LENGTH {
        return Err(OjError::TooLarge);
    }
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let body = json!({
        "type": kind.as_str(),
        "target_id": cid,
        "content": content,
    });
    let value = client.post_json_timeout("/chat/chat", &body, SEND_TIMEOUT).await?;
    Ok(SendResponse::from_value(value))
}

/// token 续期：`POST /chat/chat {"type":"none"}`。
pub async fn refresh_token(client: &ApiClient) -> Result<TokenInfo, OjError> {
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let value = client.post_json("/chat/chat", &json!({"type": "none"})).await?;
    TokenInfo::from_value(&value)
        .ok_or_else(|| OjError::Json("token 续期响应缺少 remain_token_count".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use crate::oj::cookie::CookieJar;

    fn offline_client(name: &str) -> ApiClient {
        let path = std::env::temp_dir().join(format!(
            "7fa4-oj-send-{name}-{}.json",
            std::process::id()
        ));
        ApiClient::new(
            "http://127.0.0.1:1",
            Duration::from_millis(200),
            Arc::new(CookieJar::load(path)),
        )
        .expect("测试客户端应能构造")
    }

    #[tokio::test]
    async fn oversized_content_is_rejected_before_network() {
        let client = offline_client("oversized");
        let content = "a".repeat(MAX_MSG_LENGTH + 1);
        let result = send_chat(&client, ChatKind::User, 1, &content).await;
        assert_eq!(result, Err(OjError::TooLarge), "应返回 TooLarge 而非网络错误");
        // 恰好等于上限时不因体积被拒（这里会因未登录失败，证明体积检查通过）。
        let exact = "a".repeat(MAX_MSG_LENGTH);
        assert_eq!(
            send_chat(&client, ChatKind::User, 1, &exact).await,
            Err(OjError::NotLoggedIn)
        );
    }

    #[test]
    fn token_info_parses_counts() {
        let token = TokenInfo::from_value(&serde_json::json!({
            "remain_token_count": 100, "used_token_count": 5
        }))
        .expect("应能解析");
        assert_eq!(token, TokenInfo { remain: 100, total: 105 });
        assert!(TokenInfo::from_value(&serde_json::json!({})).is_none());
    }

    #[test]
    fn send_response_exposes_business_fields() {
        let response = SendResponse::from_value(serde_json::json!({
            "success": false, "error_code": 12, "message": "token 不足",
            "remain_token_count": 0, "used_token_count": 105
        }));
        assert!(!response.success());
        assert_eq!(response.error_code(), Some(12));
        assert_eq!(response.message(), Some("token 不足"));
        assert_eq!(response.token().map(|token| token.remain), Some(0));
    }
}
