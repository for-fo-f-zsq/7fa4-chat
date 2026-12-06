//! `/chat/target-times`：批量取「各会话最近一条消息时间」，供 P3 轮询引擎做变更检测。
//!
//! 与渲染层 `composables/chat/usePollingSync.js` 的 `probeTargetTimes` 对齐：
//! - 一批最多 [`TARGET_TIMES_BATCH`] 个 id，group_ids 与 user_ids **各自**按 200 切片；
//! - 请求形如 `GET /chat/target-times?group_ids=1,2&user_ids=3&scope=`；
//! - 响应 `{success:true, groups:{"<gid>": <秒>}, users:{"<uid>": <秒>}}`；
//! - `success:false` 视为失败（引擎按网络失败处理），`success` 缺失按成功（OJ 兼容）。

use std::collections::BTreeMap;

use futures_util::stream::{self, StreamExt};
use serde_json::Value;

use super::client::ApiClient;
use super::OjError;

/// 单批最多 id 数（渲染层 `BATCH = 200`）。
pub const TARGET_TIMES_BATCH: usize = 200;

/// 并发批数：1196 个会话 = 6 批，串行约 2~3s/轮，4 路并发压到 ~1s 内。
const TARGET_TIMES_CONCURRENCY: usize = 4;

/// 会话 id → 最近消息时间（秒）。
pub type TimeMap = BTreeMap<i64, i64>;

/// 一批 target-times 的结果。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TargetTimes {
    pub groups: TimeMap,
    pub users: TimeMap,
}

impl TargetTimes {
    pub fn is_empty(&self) -> bool {
        self.groups.is_empty() && self.users.is_empty()
    }
}

impl TargetTimes {
    fn merge(&mut self, other: TargetTimes) {
        self.groups.extend(other.groups);
        self.users.extend(other.users);
    }
}

/// 按 200 分批拉取 target-times，合并所有批次。
///
/// 两个列表都为空时不发请求（引擎此时没有会话可轮询，直接返回空结果）。
pub async fn fetch(
    client: &ApiClient,
    group_ids: &[i64],
    user_ids: &[i64],
) -> Result<TargetTimes, OjError> {
    let batches = group_ids
        .len()
        .div_ceil(TARGET_TIMES_BATCH)
        .max(user_ids.len().div_ceil(TARGET_TIMES_BATCH));
    if batches == 0 {
        return Ok(TargetTimes::default());
    }
    let mut merged = TargetTimes::default();
    // 无状态 GET 请求，批次之间没有依赖：受控并发（4 路）比串行快，同时不至于把 OJ 打满。
    let results: Vec<Result<TargetTimes, OjError>> = stream::iter(0..batches)
        .map(|index| {
            let from = index * TARGET_TIMES_BATCH;
            let to = from + TARGET_TIMES_BATCH;
            let groups = group_ids.get(from..to.min(group_ids.len())).unwrap_or(&[]);
            let users = user_ids.get(from..to.min(user_ids.len())).unwrap_or(&[]);
            async move { fetch_batch(client, groups, users).await }
        })
        .buffer_unordered(TARGET_TIMES_CONCURRENCY)
        .collect()
        .await;
    for result in results {
        merged.merge(result?);
    }
    Ok(merged)
}

/// 拉一批 target-times（调用方保证 `group_ids`/`user_ids` 均不超过 200 个）。
pub async fn fetch_batch(
    client: &ApiClient,
    group_ids: &[i64],
    user_ids: &[i64],
) -> Result<TargetTimes, OjError> {
    if !client.has_session() {
        return Err(OjError::NotLoggedIn);
    }
    let group_ids = join_ids(group_ids);
    let user_ids = join_ids(user_ids);
    let value = client
        .get_json(
            "/chat/target-times",
            &[
                ("group_ids", group_ids),
                ("user_ids", user_ids),
                ("scope", String::new()),
            ],
        )
        .await?;
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        let message = value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("服务端返回 success=false");
        return Err(OjError::Http(format!("拉取会话时间失败：{message}")));
    }
    Ok(TargetTimes {
        groups: parse_time_map(value.get("groups")),
        users: parse_time_map(value.get("users")),
    })
}

fn join_ids(ids: &[i64]) -> String {
    let mut text = String::new();
    for (index, id) in ids.iter().enumerate() {
        if index > 0 {
            text.push(',');
        }
        text.push_str(&id.to_string());
    }
    text
}

/// 把 `{"<id>": <秒>}` 解析成 `id → 秒`；非法键/值跳过（不因单个脏数据整批失败）。
fn parse_time_map(value: Option<&Value>) -> TimeMap {
    let Some(Value::Object(map)) = value else {
        return TimeMap::new();
    };
    let mut times = TimeMap::new();
    for (key, time) in map {
        let Ok(id) = key.parse::<i64>() else {
            continue;
        };
        let seconds = time
            .as_i64()
            .or_else(|| time.as_f64().map(|seconds| seconds as i64));
        if let Some(seconds) = seconds {
            times.insert(id, seconds);
        }
    }
    times
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_time_map_skips_bad_entries() {
        let value = serde_json::json!({"1": 100, "2": "bad", "x": 3, "4": 4.9});
        let map = parse_time_map(Some(&value));
        assert_eq!(map.get(&1), Some(&100));
        assert_eq!(map.get(&4), Some(&4));
        assert_eq!(map.len(), 2);
        assert!(parse_time_map(None).is_empty());
        assert!(parse_time_map(Some(&serde_json::json!([]))).is_empty());
    }

    #[test]
    fn join_ids_produces_csv() {
        assert_eq!(join_ids(&[]), "");
        assert_eq!(join_ids(&[1, 2, 3]), "1,2,3");
    }

    #[test]
    fn batch_count_covers_both_lists() {
        // 纯函数口径校验：两组各 450 个 id → 3 批。
        let groups = vec![1i64; 450];
        let users = vec![2i64; 450];
        let batches = groups
            .len()
            .div_ceil(TARGET_TIMES_BATCH)
            .max(users.len().div_ceil(TARGET_TIMES_BATCH));
        assert_eq!(batches, 3);
    }
}
