//! `/chat/chat` 拉取聊天记录。
//!
//! 与渲染层 `composables/chat/usePollingSync.js:377` 的 `fetchMessages` 对齐：
//! - `end_time = floor(end_ms / 1000) + 1`（毫秒 → 秒再 +1；整数除法，`end_ms<=0` 按 0 处理）；
//! - `type` 直接是 `user` / `group` / `send_user`（不做二次映射）；
//! - `target_id` 仅在有对端 id 时携带（初始全量同步不传，见 `usePollingSync.js:381`）；
//! - 自动翻页：用本页最早 `send_time * 1000` 作为下一页 `end`，后续页 `take=100`。

use std::collections::HashSet;

use serde_json::Value;

use super::client::ApiClient;
use super::OjError;

/// 普通轮询单页条数（渲染层默认 `take=10`）。
pub const DEFAULT_TAKE: i64 = 10;
/// 自动翻页时后续页条数（渲染层 `fetchMessages(type, end, 100, true, ...)`）。
pub const PAGE_TAKE: i64 = 100;
/// 自动翻页深度上限（渲染层 `depth < 200`；超出后置 `has_more=true` 交上层决定）。
pub const MAX_PAGES: usize = 200;

/// 会话类型，与 OJ `/chat/chat` 的 `type` 参数一一对应。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ChatKind {
    /// 单聊收件箱（消息里对端是 `sender_id`）。
    User,
    /// 群聊（消息里对端是 `receiver_id`）。
    Group,
    /// 单聊发件箱（`send_user`，对端是 `receiver_id`）。
    SendUser,
}

impl ChatKind {
    /// wire 上的 `type` 参数值。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Group => "group",
            Self::SendUser => "send_user",
        }
    }

    /// 渲染层/RPC 传来的字符串 → 枚举（未知值明确报错，不静默降级）。
    pub fn parse(value: &str) -> Result<Self, OjError> {
        match value {
            "user" => Ok(Self::User),
            "group" => Ok(Self::Group),
            "send_user" => Ok(Self::SendUser),
            other => Err(OjError::Http(format!(
                "未知的会话类型 {other:?}（应为 user/group/send_user）"
            ))),
        }
    }

    /// 消息 JSON 中标识「对端」的字段：`user` 用 `sender_id`，其余用 `receiver_id`。
    pub const fn peer_field(self) -> &'static str {
        match self {
            Self::User => "sender_id",
            Self::Group | Self::SendUser => "receiver_id",
        }
    }
}

/// 一页（或自动翻页合并后）的聊天记录。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChatsResponse {
    /// 原始消息对象（按服务端返回顺序：新 → 旧；自动翻页时多页按时间倒序拼接）。
    pub chats: Vec<Value>,
    /// 是否可能还有更旧的消息没取回（被 `take` / 翻页上限截断）。
    pub has_more: bool,
    /// 已取回消息里最早的 `send_time`（秒）；无消息为 `None`。
    pub oldest_send_time: Option<i64>,
}

impl ChatsResponse {
    pub fn count(&self) -> usize {
        self.chats.len()
    }

    pub fn is_empty(&self) -> bool {
        self.chats.is_empty()
    }
}

/// 毫秒时间戳 → `/chat/chat` 的 `end_time` 秒参数（`floor(ms/1000)+1`）。
///
/// 渲染层用 `Math.floor(end / 1000) + 1`；服务端按「<= end_time 秒」过滤，+1 的作用是
/// 保证当前秒内的消息也能被查到。负数/0 视为 0（服务端不会收到负时间）。
pub fn end_time_seconds(end_ms: i64) -> i64 {
    end_ms.max(0) / 1000 + 1
}

/// 单页拉取（不自动翻页）。`has_more` = 本页满 `take`（可能还有更旧消息）。
pub async fn fetch_page(
    client: &ApiClient,
    kind: ChatKind,
    cid: Option<i64>,
    end_ms: i64,
    take: i64,
) -> Result<ChatsResponse, OjError> {
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let take = take.max(1);
    let mut query: Vec<(&str, String)> = vec![
        ("type", kind.as_str().to_string()),
        ("end_time", end_time_seconds(end_ms).to_string()),
        ("take", take.to_string()),
    ];
    if let Some(cid) = cid {
        query.push(("target_id", cid.to_string()));
    }
    let value = client.get_json("/chat/chat", &query).await?;
    if !value.get("success").and_then(Value::as_bool).unwrap_or(false) {
        let message = value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("服务端返回 success=false");
        return Err(OjError::Http(format!("拉取聊天记录失败：{message}")));
    }
    let chats = extract_chats(&value)?;
    let oldest_send_time = chats.iter().filter_map(chat_send_time).min();
    Ok(ChatsResponse {
        has_more: chats.len() as i64 >= take,
        oldest_send_time,
        chats,
    })
}

/// 拉取聊天记录；`allow_page` 为真时自动向更旧方向翻页（初始/手动同步用）。
///
/// 翻页终止条件（与渲染层等效，但网络层没有本地 store 去重，因此显式防死循环）：
/// 1. 本页不满 `take` → 已到最早；
/// 2. 本页没有带来任何新 `send_time`（或 `end_time` 无法再前进）→ 防同一秒内死循环；
/// 3. 达到 [`MAX_PAGES`] → 置 `has_more=true` 交上层。
pub async fn fetch_chats(
    client: &ApiClient,
    kind: ChatKind,
    cid: Option<i64>,
    end_ms: i64,
    take: i64,
    allow_page: bool,
) -> Result<ChatsResponse, OjError> {
    let mut chats: Vec<Value> = Vec::new();
    let mut response =
        fetch_chats_streaming(client, kind, cid, end_ms, take, allow_page, |page| {
            chats.extend_from_slice(page);
        })
        .await?;
    response.chats = chats;
    Ok(response)
}

/// 流式拉取聊天记录：每拉到一页（最多 100 条去重后的新消息）立即回调 `on_page`，
/// 避免初始全量爬取（如 5000+ 条群消息）把 200 页全部缓存在内存后再一次性推送。
pub async fn fetch_chats_streaming<F>(
    client: &ApiClient,
    kind: ChatKind,
    cid: Option<i64>,
    end_ms: i64,
    take: i64,
    allow_page: bool,
    mut on_page: F,
) -> Result<ChatsResponse, OjError>
where
    F: FnMut(&[Value]),
{
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let first_take = take.max(1);
    if !allow_page {
        let mut response = fetch_page(client, kind, cid, end_ms, first_take).await?;
        if !response.chats.is_empty() {
            on_page(&response.chats);
        }
        response.chats.clear();
        return Ok(response);
    }

    let mut seen_ids: HashSet<i64> = HashSet::new();
    let mut oldest_send_time: Option<i64> = None;
    let mut has_more = false;
    let mut end = end_ms;
    let mut page_take = first_take;

    for page_index in 0..MAX_PAGES {
        let response = fetch_page(client, kind, cid, end, page_take).await?;
        let page_len = response.chats.len();
        let mut page_min_send: Option<i64> = None;
        let mut page_chats: Vec<Value> = Vec::with_capacity(page_len);
        for chat in response.chats {
            let is_new = match chat.get("id").and_then(Value::as_i64) {
                Some(id) => seen_ids.insert(id),
                None => true,
            };
            if !is_new {
                continue;
            }
            if let Some(send_time) = chat_send_time(&chat) {
                page_min_send = Some(page_min_send.map_or(send_time, |min| min.min(send_time)));
            }
            page_chats.push(chat);
        }
        let inserted = page_chats.len();
        if inserted > 0 {
            on_page(&page_chats);
        }
        let Some(page_min_send) = page_min_send else {
            // 没有任何可用 send_time：无法继续向更旧翻页。
            break;
        };
        oldest_send_time = Some(oldest_send_time.map_or(page_min_send, |min| min.min(page_min_send)));

        if (page_len as i64) < page_take {
            break; // 已到最早
        }
        let next_end_ms = page_min_send.saturating_mul(1000);
        let current_end_sec = end_time_seconds(end);
        let next_end_sec = end_time_seconds(next_end_ms);
        if inserted == 0 || next_end_sec >= current_end_sec {
            // 同一秒内消息数超过单页容量，或服务端重复返回同一页：停止并告知上层还有截断。
            // （渲染层此时打 warn 后停止，见 usePollingSync.js:470）
            has_more = true;
            break;
        }
        end = next_end_ms;
        page_take = PAGE_TAKE;
        if page_index + 1 == MAX_PAGES {
            has_more = true; // 还有更多，但已达深度上限
        }
    }

    Ok(ChatsResponse {
        chats: Vec::new(),
        has_more,
        oldest_send_time,
    })
}

/// 取 `chats` 数组；缺失/null 按空列表（OJ 空会话返回 `{"success":true}` 的情况）。
fn extract_chats(value: &Value) -> Result<Vec<Value>, OjError> {
    match value.get("chats") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(chats)) => Ok(chats.clone()),
        Some(other) => Err(OjError::Json(format!(
            "OJ /chat/chat 的 chats 字段应为数组，实际为 {other}"
        ))),
    }
}

/// 消息时间戳（秒）：优先 `send_time`，兼容 `time` 与浮点表示。
///
/// P3 轮询引擎需要用它计算「本页最新消息时间」来推进 target-times 基线，故对 crate 公开。
pub(crate) fn chat_send_time(chat: &Value) -> Option<i64> {
    let value = chat.get("send_time").or_else(|| chat.get("time"))?;
    value.as_i64().or_else(|| value.as_f64().map(|seconds| seconds as i64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn end_time_is_seconds_plus_one() {
        assert_eq!(end_time_seconds(0), 1);
        assert_eq!(end_time_seconds(999), 1);
        assert_eq!(end_time_seconds(1000), 2);
        assert_eq!(end_time_seconds(1_700_000_000_000), 1_700_000_001);
        assert_eq!(end_time_seconds(-5), 1, "负数按 0 处理");
    }

    #[test]
    fn chat_kind_roundtrips() {
        for kind in [ChatKind::User, ChatKind::Group, ChatKind::SendUser] {
            assert_eq!(ChatKind::parse(kind.as_str()), Ok(kind));
        }
        assert!(ChatKind::parse("unknown").is_err());
        assert_eq!(ChatKind::User.peer_field(), "sender_id");
        assert_eq!(ChatKind::Group.peer_field(), "receiver_id");
        assert_eq!(ChatKind::SendUser.peer_field(), "receiver_id");
    }

    #[test]
    fn extract_chats_handles_missing_and_invalid() {
        assert!(extract_chats(&serde_json::json!({"success": true})).expect("缺失按空").is_empty());
        assert!(extract_chats(&serde_json::json!({"chats": null})).expect("null 按空").is_empty());
        let chats = extract_chats(&serde_json::json!({"chats": [{"id": 1}]})).expect("数组应可解析");
        assert_eq!(chats.len(), 1);
        assert!(matches!(extract_chats(&serde_json::json!({"chats": "nope"})), Err(OjError::Json(_))));
    }

    #[test]
    fn send_time_supports_fallbacks() {
        assert_eq!(chat_send_time(&serde_json::json!({"send_time": 12})), Some(12));
        assert_eq!(chat_send_time(&serde_json::json!({"time": 13})), Some(13));
        assert_eq!(chat_send_time(&serde_json::json!({"send_time": 14.9})), Some(14));
        assert_eq!(chat_send_time(&serde_json::json!({})), None);
    }
}
