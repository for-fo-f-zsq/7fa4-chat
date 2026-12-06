//! 数据同步语义（docs/RUST-ENGINE.md §1.3「target-times / 变更拉取 / 回补」）。
//!
//! 这里只放纯逻辑 + 网络调用，不碰 [`crate::state::AppState`]（事件发射与状态机在
//! `scheduler.rs`），便于单测。

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::now_ms;
use crate::oj::messages::{fetch_chats, fetch_page};
use crate::oj::{chat_send_time, ApiClient, ChatKind, OjError, TargetTimes};

/// 增量拉取起始页大小（渲染层 `INCR_TAKE_START = 5`）。
const INCR_TAKE_START: i64 = 5;
/// 增量拉取单页上限（渲染层 `INCR_TAKE_MAX = 16`）。
const INCR_TAKE_MAX: i64 = 16;
/// 增量拉取最多翻页数（渲染层 `INCR_MAX_PAGES = 4`）。
const INCR_MAX_PAGES: usize = 4;
/// 新会话（没有基线）首次拉取条数，对齐 Electron `usePollingSync.js:572`（`take=100, allowPage=true`）。
const FRESH_TAKE: i64 = 100;
/// 服务端单页上限，`nextEnd >= end` 时用来自加倍重试。
const PAGE_TAKE_MAX: i64 = 100;

/// target-times 探测出的一个「有新消息」的会话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Change {
    pub kind: ChatKind,
    pub id: i64,
    pub fresh: bool,
    pub key: String,
    pub sec: i64,
}

/// 一次拉取的结果。
#[derive(Debug, Clone, Default)]
pub(super) struct Pulled {
    pub chats: Vec<Value>,
    pub done: bool,
    pub max_seen: Option<i64>,
}

/// 从 `/chat/info` 原始对象提取轮询目标：`groups[].gid` 与 `friends[].uid`。
///
/// 渲染层用 `store.groups`（排除已退出）与 `store.users`（`isConversationUser`），
/// 这里退化为 `/chat/info` 给出的全量 id（服务端 target-times 对未知 id 无副作用）。
pub(super) fn extract_target_ids(info: &Value) -> (Vec<i64>, Vec<i64>) {
    let groups = collect_ids(info.get("groups"), "gid");
    let users = collect_ids(
        info.get("friends").or_else(|| info.get("users")),
        "uid",
    );
    (groups, users)
}

fn collect_ids(value: Option<&Value>, field: &str) -> Vec<i64> {
    let mut ids: Vec<i64> = value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| id_of(item, field))
                .filter(|id| *id > 0)
                .collect()
        })
        .unwrap_or_default();
    ids.sort_unstable();
    ids.dedup();
    ids
}

/// 目标对象里的 id：`gid` / `uid`，兼容 `id` 字段。
fn id_of(item: &Value, field: &str) -> Option<i64> {
    item.get(field)
        .and_then(Value::as_i64)
        .or_else(|| item.get("id").and_then(Value::as_i64))
}

/// 解析 target-times 响应，得到「有新消息」的会话列表。
///
/// 语义与渲染层 `probeTargetTimes` 完全一致（见 docs §1.3）：
/// - `sec <= 0` 的 id 忽略；
/// - `sec < prev` 视为过期响应忽略；
/// - `sec == prev` 只在「同秒补拉」窗口内补一次；
/// - `sec > prev`：`seed` 只建基线不拉取；否则 `prev == 0` 用大页（fresh）。
pub(super) fn collect_changes(
    last: &mut BTreeMap<String, i64>,
    same_second: &mut BTreeMap<String, i64>,
    times: &TargetTimes,
    seed: bool,
) -> Vec<Change> {
    let mut changes = Vec::new();
    for (id, sec) in &times.groups {
        collect_one("g", ChatKind::Group, *id, *sec, seed, last, same_second, &mut changes);
    }
    for (id, sec) in &times.users {
        collect_one("u", ChatKind::User, *id, *sec, seed, last, same_second, &mut changes);
    }
    changes
}

#[allow(clippy::too_many_arguments)]
fn collect_one(
    prefix: &str,
    kind: ChatKind,
    id: i64,
    sec: i64,
    seed: bool,
    last: &mut BTreeMap<String, i64>,
    same_second: &mut BTreeMap<String, i64>,
    changes: &mut Vec<Change>,
) {
    if id <= 0 || sec <= 0 {
        return;
    }
    let key = format!("{prefix}:{id}");
    let previous = last.get(&key).copied().unwrap_or(0);
    if sec < previous {
        return;
    }
    if sec == previous {
        if seed || previous == 0 || same_second.get(&key) == Some(&sec) {
            return;
        }
        same_second.insert(key.clone(), sec);
        changes.push(Change {
            kind,
            id,
            fresh: false,
            key,
            sec,
        });
        return;
    }
    if seed {
        last.insert(key.clone(), sec);
        same_second.insert(key, sec);
        return;
    }
    changes.push(Change {
        kind,
        id,
        fresh: previous == 0,
        key,
        sec,
    });
}

/// 拉取一个会话（user 的 `send_user` 由调用方合并，见 scheduler）。
///
/// `since = Some(sec)` 时丢弃 `send_time < sec` 的旧消息，避免增量重复推给渲染层。
pub(super) async fn pull_one(
    client: &ApiClient,
    kind: ChatKind,
    cid: i64,
    fresh: bool,
    since: Option<i64>,
) -> Result<Pulled, OjError> {
    if fresh || since.is_none() {
        // 正常轮询中发现新会话时只拉 1 页最新消息（避免 tick 被单会话 200 页翻页拖慢 40s+）；
        // 全量历史由 run_initial_sync 与用户上滑 oj-fetch-chats 负责。
        let response = fetch_chats(client, kind, Some(cid), now_ms(), FRESH_TAKE, false).await?;
        let chats = filter_since(response.chats, since);
        let max_seen = max_send_time(&chats);
        return Ok(Pulled {
            chats,
            done: !response.has_more,
            max_seen,
        });
    }
    let mut end = now_ms();
    let mut take = INCR_TAKE_START;
    let mut pages = 0usize;
    let mut done = false;
    let mut chats: Vec<Value> = Vec::new();
    while pages < INCR_MAX_PAGES {
        let response = fetch_page(client, kind, Some(cid), end, take).await?;
        pages += 1;
        let count = response.chats.len() as i64;
        let oldest = response.oldest_send_time;
        chats.extend(filter_since(response.chats, since));
        if count < take || oldest.is_none() {
            done = true;
            break;
        }
        let Some(oldest) = oldest else { break };
        let next_end = oldest.saturating_mul(1000);
        if next_end >= end {
            // 同一秒内塞满一页：放大 take 重试当前页（渲染层 take*4，最多 100）。
            if count >= take && take < PAGE_TAKE_MAX {
                take = (take * 4).min(PAGE_TAKE_MAX);
                continue;
            }
            break;
        }
        end = next_end;
        take = (take * 2).min(INCR_TAKE_MAX);
    }
    let max_seen = max_send_time(&chats);
    Ok(Pulled {
        chats,
        done,
        max_seen,
    })
}

/// 合并两组消息并按 `id` 去重（user + send_user 合并成一条 `oj-chats`）。
pub(super) fn merge_chats(first: Vec<Value>, second: Vec<Value>) -> Vec<Value> {
    let mut seen: BTreeSet<i64> = BTreeSet::new();
    let mut merged: Vec<Value> = Vec::with_capacity(first.len() + second.len());
    for chat in first.into_iter().chain(second) {
        let id = chat.get("id").and_then(Value::as_i64);
        match id {
            Some(id) if !seen.insert(id) => continue,
            _ => merged.push(chat),
        }
    }
    merged.sort_by_key(chat_send_time);
    merged
}

/// 丢弃已推送过的更旧消息。
fn filter_since(chats: Vec<Value>, since: Option<i64>) -> Vec<Value> {
    let Some(since) = since else {
        return chats;
    };
    chats
        .into_iter()
        .filter(|chat| chat_send_time(chat).is_none_or(|sec| sec >= since))
        .collect()
}

/// 一批消息里最大的 `send_time`（秒）。
pub(super) fn max_send_time(chats: &[Value]) -> Option<i64> {
    chats.iter().filter_map(chat_send_time).max()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn times(groups: &[(i64, i64)], users: &[(i64, i64)]) -> TargetTimes {
        TargetTimes {
            groups: groups.iter().copied().collect(),
            users: users.iter().copied().collect(),
        }
    }

    #[test]
    fn seed_only_records_baseline() {
        let mut last = BTreeMap::new();
        let mut same = BTreeMap::new();
        let changes = collect_changes(&mut last, &mut same, &times(&[(7, 100)], &[(42, 200)]), true);
        assert!(changes.is_empty());
        assert_eq!(last.get("g:7"), Some(&100));
        assert_eq!(last.get("u:42"), Some(&200));
    }

    #[test]
    fn detects_newer_and_ignores_older() {
        let mut last: BTreeMap<String, i64> = BTreeMap::new();
        let mut same = BTreeMap::new();
        last.insert("g:7".into(), 100);
        last.insert("u:42".into(), 200);
        // 初始同步会把基线秒同时记进 same_second（渲染层 seed 语义）。
        same.insert("u:42".into(), 200);
        let changes = collect_changes(&mut last, &mut same, &times(&[(7, 90), (8, 300)], &[(42, 200), (43, 0)]), false);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].id, 8);
        assert!(changes[0].fresh);
        // 同秒第一次不算变更（基线本身），第二次才补拉。
        let changes = collect_changes(&mut last, &mut same, &times(&[], &[(42, 201)]), false);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].sec, 201);
        assert!(!changes[0].fresh);
        // 同一秒被标记后不再重复补拉（模拟上层把基线推进到 201）。
        last.insert("u:42".into(), 201);
        same.insert("u:42".into(), 201);
        let changes = collect_changes(&mut last, &mut same, &times(&[], &[(42, 201)]), false);
        assert!(changes.is_empty());
    }

    #[test]
    fn extract_ids_from_info() {
        let info = json!({
            "groups": [{"gid": 7}, {"gid": 0}, {"gid": 8}],
            "friends": [{"uid": 42}, {"uid": "bad"}, {"id": 43}],
        });
        let (groups, users) = extract_target_ids(&info);
        assert_eq!(groups, vec![7, 8]);
        assert_eq!(users, vec![42, 43]);
    }

    #[test]
    fn merge_dedupes_and_sorts() {
        let first = vec![json!({"id": 2, "send_time": 20}), json!({"id": 1, "send_time": 10})];
        let second = vec![json!({"id": 1, "send_time": 10}), json!({"id": 3, "send_time": 30})];
        let merged = merge_chats(first, second);
        let ids: Vec<i64> = merged.iter().filter_map(|chat| chat.get("id").and_then(Value::as_i64)).collect();
        assert_eq!(ids, vec![1, 2, 3]);
        assert_eq!(max_send_time(&merged), Some(30));
    }
}
