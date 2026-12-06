//! 引擎 → 渲染层事件（docs/RUST-ENGINE.md §3.2）。
//!
//! 所有事件都经 [`AppState::publish`] 走同一条 SSE 广播通道（不写 data.db）；
//! 结构体集中在这里，保证 payload 形状只有一处定义，便于和渲染层对齐。

use serde_json::{json, Value};

use super::state::token_json;
use super::status::ConnStatus;
use crate::state::AppState;

/// `oj-status`：连接状态机快照。
pub(super) fn status(app: &AppState, status: &ConnStatus) {
    app.publish("oj-status", status.to_json());
}

/// `oj-info`：`/chat/info` 原始对象（渲染层 `store` 直接消费）。
pub(super) fn info(app: &AppState, raw: &Value) {
    app.publish("oj-info", raw.clone());
}

/// `oj-token`：token 续期结果。
pub(super) fn token(app: &AppState, remain: i64, total: i64, time_limit: i64) {
    app.publish("oj-token", token_json(remain, total, time_limit));
}

/// `oj-chats`：一个会话（或初始同步的一类会话）的新消息。
///
/// - `id` 为 0 表示初始同步的整类消息（渲染层用它替换整表）；
/// - `page = "new"` 新消息 / `"older"` 历史加载；
/// - `initial = true` 表示初始同步事件；
/// - `seq` 全局单调递增（渲染层据此丢弃乱序/重复事件）。
pub(super) fn chats(
    app: &AppState,
    seq: u64,
    kind: &str,
    id: i64,
    chats: &[Value],
    page: &str,
    initial: bool,
    total_fetched: Option<usize>,
) {
    let mut payload = json!({
        "seq": seq,
        "kind": kind,
        "id": id,
        "chats": chats,
        "page": page,
        "initial": initial,
    });
    if let Some(total) = total_fetched {
        payload["totalFetched"] = json!(total);
    }
    app.publish("oj-chats", payload);
}

/// `oj-initial-done`：初始全量爬取/补齐完成（三类会话全部结束时发一次）。
pub(super) fn initial_done(app: &AppState, ok: bool, total_fetched: usize) {
    app.publish(
        "oj-initial-done",
        json!({
            "ok": ok,
            "totalFetched": total_fetched,
        }),
    );
}

/// `oj-notices`：通知列表（仅在内容变化时发送）。
pub(super) fn notices(app: &AppState, notices: &[Value], updated_at: i64) {
    app.publish(
        "oj-notices",
        json!({
            "notices": notices,
            "updatedAt": updated_at,
        }),
    );
}

/// `oj-notice-updated`：单个通知字段已被回写。
pub(super) fn notice_updated(app: &AppState, id: i64, field: &str, value: bool) {
    app.publish(
        "oj-notice-updated",
        json!({
            "id": id,
            "field": field,
            "value": value,
        }),
    );
}

/// `oj-relogin`：自动重登状态（cooldown / rejected / ok）。
pub(super) fn relogin(
    app: &AppState,
    state: &str,
    retry_at: Option<i64>,
    last_error: Option<&str>,
) {
    let mut payload = json!({ "state": state });
    if let Some(retry_at) = retry_at {
        payload["retryAt"] = json!(retry_at);
    }
    if let Some(last_error) = last_error {
        payload["lastError"] = json!(last_error);
    }
    app.publish("oj-relogin", payload);
}

/// `oj-error`：按作用域透传的错误（渲染层用它弹提示；不影响 RPC 返回）。
pub(super) fn error(app: &AppState, scope: &str, code: &str, message: &str) {
    app.publish(
        "oj-error",
        json!({
            "scope": scope,
            "code": code,
            "message": message,
        }),
    );
}
