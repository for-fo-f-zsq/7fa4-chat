//! `/chat/info`：登录态探测 + 用户/好友/群/限额快照。
//!
//! 与渲染层一致：响应 HTML（被重定向回登录页）即会话失效；`success:false` 的 JSON
//! 不视为网络错误，原样透传给调用方（`store` 更新前本来就会检查 `info.success`）。
//! `raw` 保留完整 JSON 供 RPC 层透传（docs §3.2 `oj-fetch-info`）。

use serde_json::Value;

use super::auth::SelfInfo;
use super::client::ApiClient;
use super::OjError;

/// `/chat/info` 响应（raw JSON + 常用访问器）。
#[derive(Debug, Clone, PartialEq)]
pub struct InfoResponse {
    /// 原始 JSON（透传给渲染层）。
    pub raw: Value,
}

impl InfoResponse {
    /// 用原始 JSON 构造（RPC 透传 / 单测用）。
    pub fn from_value(raw: Value) -> Self {
        Self { raw }
    }

    /// OJ 的 `success` 字段；缺失按 `false`（与渲染层 `if (info.success)` 一致）。
    pub fn success(&self) -> bool {
        self.raw.get("success").and_then(Value::as_bool).unwrap_or(false)
    }

    /// `user` 对象（登录用户）→ [`SelfInfo`]。
    pub fn self_user(&self) -> Option<SelfInfo> {
        self.raw.get("user").and_then(SelfInfo::from_value)
    }

    /// 发送限额对象（`limit`），透传给渲染层。
    pub fn limit(&self) -> Option<&Value> {
        self.raw.get("limit")
    }

    /// 任意字段（`friends` / `groups` / `notices` 等）。
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.raw.get(key)
    }

    pub fn raw(&self) -> &Value {
        &self.raw
    }

    pub fn into_raw(self) -> Value {
        self.raw
    }
}

/// GET `/chat/info`。未持有会话 cookie 时直接 [`OjError::NotLoggedIn`]（避免无意义请求）；
/// HTML 响应映射 [`OjError::SessionInvalid`]；网络失败映射 [`OjError::Http`]。
pub async fn fetch_info(client: &ApiClient) -> Result<InfoResponse, OjError> {
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let raw = client.get_json("/chat/info", &[]).await?;
    Ok(InfoResponse::from_value(raw))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_info_payload() {
        let info = InfoResponse::from_value(serde_json::json!({
            "success": true,
            "user": {"id": 42, "username": "bob", "nickname": "Bob", "email": ""},
            "friends": [{"id": 1, "username": "a"}],
            "groups": [],
            "limit": {"chat": 10}
        }));
        assert!(info.success());
        assert_eq!(info.self_user().map(|user| user.user_id), Some(42));
        assert_eq!(info.get("friends").and_then(Value::as_array).map(Vec::len), Some(1));
        assert_eq!(info.limit().and_then(|limit| limit.get("chat")).and_then(Value::as_i64), Some(10));
        assert!(info.raw().get("groups").is_some());
    }

    #[test]
    fn missing_success_is_false() {
        let info = InfoResponse::from_value(serde_json::json!({"user": {"id": 1}}));
        assert!(!info.success());
        assert!(info.self_user().is_some());
        assert!(info.limit().is_none());
    }
}
