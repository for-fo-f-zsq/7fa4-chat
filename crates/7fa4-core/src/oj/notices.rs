//! 站内通知（`/notices`、`/notice/:id/:field/:flag`），与渲染层 `utils/notices.js` 对齐。
//!
//! 渲染层语义：
//! - `GET /notices` 返回数组，或 `{notices:[...], success?}`；`success:false` 视为失败；
//! - 勾选：`GET /notice/<id>/<checked|noticed>/<1|空>`，成功返回空体；
//! - 非正数 id 是本地临时通知，不发网络（由调用方过滤）。

use serde_json::Value;

use super::client::ApiClient;
use super::OjError;

/// 允许修改的通知字段（渲染层 `setNoticeField` 只用到这两个）。
pub const NOTICE_FIELDS: [&str; 2] = ["checked", "noticed"];

/// 拉取通知列表。返回原始对象数组（字段归一化由渲染层负责）。
pub async fn fetch_notices(client: &ApiClient) -> Result<Vec<Value>, OjError> {
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let value = client.get_json("/notices", &[]).await?;
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        let message = value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("服务端返回 success=false");
        return Err(OjError::Http(format!("拉取通知失败：{message}")));
    }
    match value {
        Value::Array(notices) => Ok(notices),
        Value::Object(map) => match map.get("notices") {
            None | Some(Value::Null) => Ok(Vec::new()),
            Some(Value::Array(notices)) => Ok(notices.clone()),
            Some(other) => Err(OjError::Json(format!(
                "OJ /notices 的 notices 字段应为数组，实际为 {other}"
            ))),
        },
        other => Err(OjError::Json(format!("OJ /notices 响应应为数组或对象，实际为 {other}"))),
    }
}

/// 修改通知字段（勾选已读 / 标红）。成功时服务端返回空体。
pub async fn set_notice_field(
    client: &ApiClient,
    id: i64,
    field: &str,
    value: bool,
) -> Result<(), OjError> {
    if id <= 0 {
        return Err(OjError::Http(format!("通知 id 非法：{id}")));
    }
    if !NOTICE_FIELDS.contains(&field) {
        return Err(OjError::Http(format!(
            "未知的通知字段 {field:?}（应为 checked/noticed）"
        )));
    }
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let flag = if value { "1" } else { "" };
    client
        .get_ignore_body(&format!("/notice/{id}/{field}/{flag}"))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_field() {
        let err = NOTICE_FIELDS.contains(&"nope");
        assert!(!err);
    }
}
