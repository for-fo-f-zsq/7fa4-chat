//! 群管理操作：`POST /chat/group`（与渲染层 `useGroupActions.js` 的 `postGroup` 对齐）。
//!
//! 渲染层语义：请求体就是操作对象（`{type, group_id, target_id, ...}`），
//! 响应形如 `{success, err?}`，失败由调用方按 `err.message` 提示。

use serde_json::Value;

use super::client::ApiClient;
use super::OjError;

/// 提交一次群操作，返回 OJ 原始响应对象（`success`/`err` 语义保持原样）。
pub async fn post_group(client: &ApiClient, body: &Value) -> Result<Value, OjError> {
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    client.post_json("/chat/group", body).await
}
