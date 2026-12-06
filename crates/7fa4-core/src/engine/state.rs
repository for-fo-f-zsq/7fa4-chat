//! 引擎内部状态：轮询基线（lastSendTimes）、回补队列、token / 通知缓存、seq 分配。
//!
//! 与渲染层 `composables/chat/usePollingSync.js` 的模块级状态一一对应；引擎线程独占，
//! 因此这里不需要锁（RPC 线程只能经命令通道读写）。

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::status::ConnStatus;
use crate::oj::send::TokenInfo;

/// 默认轮询间隔（渲染层 `pollInterval || 1000`）。
pub(super) const DEFAULT_POLL_MS: u64 = 1000;
/// 隐藏窗口时轮询间隔下限（docs §1.3 / 渲染层 `Math.max(ms, 10000)`）。
pub(super) const HIDDEN_POLL_MS: u64 = 10_000;
/// 连续失败后的慢轮询间隔。
pub(super) const FAILED_POLL_MS: u64 = 10_000;
/// token 恢复周期（秒）兜底：info.limit.time_limit 缺失时用渲染层默认 2400。
pub(super) const DEFAULT_TIME_LIMIT: i64 = 2400;
/// 每轮回补的会话数上限（渲染层 `backfillKeys` 预算 3）。
pub(super) const BACKFILL_BUDGET: usize = 3;
/// info 刷新周期（毫秒）：轮询 1s 一轮时不再按「每 N 轮」，改为按时间 due。
pub(super) const INFO_INTERVAL_MS: i64 = 60_000;
/// token 续期检查周期（毫秒）。
pub(super) const TOKEN_INTERVAL_MS: i64 = 15_000;
/// 通知刷新周期（毫秒）。
pub(super) const NOTICES_INTERVAL_MS: i64 = 60_000;

/// 距上次刷新是否已到期（`last == 0` 表示从未刷新过，视为到期）。
pub(super) fn is_due(last: i64, interval: i64, now: i64) -> bool {
    last == 0 || now.saturating_sub(last) >= interval
}

/// 引擎主循环与并发快通道命令共享的轻量原子/锁状态。
pub(super) struct FastShared {
    pub(super) seq: AtomicU64,
    pub(super) time_limit: AtomicI64,
    pub(super) ranklist_loaded: AtomicBool,
    pub(super) ranklist_seen_first_uids: Mutex<HashSet<i64>>,
}

impl FastShared {
    pub(super) fn new() -> Self {
        Self {
            seq: AtomicU64::new(0),
            time_limit: AtomicI64::new(DEFAULT_TIME_LIMIT),
            ranklist_loaded: AtomicBool::new(false),
            ranklist_seen_first_uids: Mutex::new(HashSet::new()),
        }
    }

    pub(super) fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::Relaxed) + 1
    }
}

/// 引擎可变状态。字段 `pub(super)` 供 scheduler / sync 直接读写（同模块树内）。
pub(super) struct Engine {
    /// 是否处于轮询中（`oj-start` / `oj-stop`）。
    pub(super) running: bool,
    /// 正常轮询间隔。
    pub(super) poll_interval: Duration,
    /// 窗口是否隐藏（隐藏时轮询间隔抬到 10s）。
    pub(super) hidden: bool,
    /// 下一轮是否需要跑「初始同步」（启动/重登成功后）。
    pub(super) pending_initial: bool,
    /// 命令处理完后立即补一轮（start/visibilitychange/reconnect）。
    pub(super) force_tick: bool,
    /// 正常轮询轮次（初始同步不计）。
    pub(super) round: u64,
    /// 连接状态（对外 `oj-status` 的快照来源）。
    pub(super) status: ConnStatus,
    /// 轮询基线：`"g:<gid>"` / `"u:<uid>"` → 最近消息秒。
    pub(super) last_send_times: BTreeMap<String, i64>,
    /// 同秒去重：`key` → 已处理过的「同秒」时间戳。
    pub(super) same_second: BTreeMap<String, i64>,
    /// 需要回补（增量没追上最新）的会话 key。
    pub(super) backfill: BTreeSet<String>,
    /// target-times 的群 id 列表（来自最近一次 info 的 `groups`）。
    pub(super) target_groups: Vec<i64>,
    /// target-times 的用户 id 列表（来自最近一次 info 的 `friends`）。
    pub(super) target_users: Vec<i64>,
    /// 最近一次 `/chat/info` 原始对象。
    pub(super) info_raw: Option<Value>,
    /// 最近一次 info 刷新时间（毫秒，0 = 从未刷新）。
    pub(super) last_info_at: i64,
    /// 最近一次 token 续期检查时间（毫秒）。
    pub(super) last_token_at: i64,
    /// 最近一次通知刷新时间（毫秒）。
    pub(super) last_notices_at: i64,
    /// 最近一次 tick 的变更数 / 实际拉取数（诊断用）。
    pub(super) tick_changes: usize,
    pub(super) last_phase_times_ms: u64,
    pub(super) last_phase_apply_ms: u64,
    pub(super) last_phase_info_ms: u64,
    pub(super) tick_pulled: usize,
    /// 最近一次 info 的 `user` 对象（`oj-snapshot.self`）。
    pub(super) self_info: Option<Value>,
    /// 最近一次 token 续期结果 `(remain, total)`。
    pub(super) token: Option<(i64, i64)>,
    /// token 恢复周期（秒），来自 `info.limit.time_limit`。
    pub(super) time_limit: i64,
    /// 最近一次通知列表（`oj-notices` 事件与 RPC 返回值）。
    pub(super) notices: Vec<Value>,
    /// 通知列表指纹（用于「仅在变更时」发事件）。
    pub(super) notices_fingerprint: Option<String>,
    /// ranklist 是否已加载（成功拉到过非空页后置 true，供 `oj-snapshot` 回填）。
    pub(super) ranklist_loaded: bool,
    /// 已见过的排行榜首 uid 集合：任一页首 uid 重复出现说明服务端已钳制到末页或发生循环，
    /// 比单值比较更能防止并发/乱序翻页时的死循环。
    pub(super) ranklist_seen_first_uids: std::collections::HashSet<i64>,
    /// 初始同步是否已完成（三类会话全量爬取或增量补齐结束）。
    pub(super) initial_done: bool,
    /// 本轮初始同步已拉取的消息条数（流式递增，供 UI 显示「已爬取 X 条」）。
    pub(super) initial_fetch_count: usize,
    /// `oj-chats` 事件单调递增序号。
    pub(super) seq: u64,
    /// 与并发快通道共享的原子/锁状态（seq / time_limit / ranklist）。
    pub(super) shared: Arc<FastShared>,
    /// 已推送过的消息 id（自动轮询路径去重；渲染层仍会按 id 再兜底一次）。
    pub(super) delivered: std::collections::HashSet<i64>,
}

impl Engine {
    pub(super) fn new(shared: Arc<FastShared>) -> Self {
        Self {
            running: false,
            poll_interval: Duration::from_millis(DEFAULT_POLL_MS),
            hidden: false,
            pending_initial: false,
            force_tick: false,
            round: 0,
            status: ConnStatus::default(),
            last_send_times: BTreeMap::new(),
            same_second: BTreeMap::new(),
            backfill: BTreeSet::new(),
            target_groups: Vec::new(),
            target_users: Vec::new(),
            info_raw: None,
            last_info_at: 0,
            last_token_at: 0,
            last_notices_at: 0,
            tick_changes: 0,
            last_phase_times_ms: 0,
            last_phase_apply_ms: 0,
            last_phase_info_ms: 0,
            tick_pulled: 0,
            self_info: None,
            token: None,
            time_limit: DEFAULT_TIME_LIMIT,
            notices: Vec::new(),
            notices_fingerprint: None,
            ranklist_loaded: false,
            ranklist_seen_first_uids: std::collections::HashSet::new(),
            initial_done: false,
            initial_fetch_count: 0,
            seq: 0,
            shared,
            delivered: std::collections::HashSet::new(),
        }
    }

    /// `oj-start`：重置轮询基线（相当于渲染层重新 mount 后的首轮）。
    pub(super) fn reset_for_start(&mut self) {
        self.round = 0;
        self.last_send_times.clear();
        self.same_second.clear();
        self.backfill.clear();
        self.delivered.clear();
        self.pending_initial = true;
        self.force_tick = true;
        self.ranklist_seen_first_uids.clear();
        if let Ok(mut guard) = self.shared.ranklist_seen_first_uids.lock() {
            guard.clear();
        }
        self.initial_done = false;
        self.initial_fetch_count = 0;
        self.status.on_start();
    }

    /// 下一轮 tick 的等待时长。
    pub(super) fn next_delay(&self) -> Duration {
        if !self.running {
            return Duration::from_secs(0);
        }
        let base = if self.status.fail_count >= super::status::FAIL_COUNT_THRESHOLD {
            Duration::from_millis(FAILED_POLL_MS)
        } else if self.hidden {
            self.poll_interval.max(Duration::from_millis(HIDDEN_POLL_MS))
        } else {
            self.poll_interval
        };
        base.max(Duration::from_millis(1))
    }

    /// `oj-status` 事件负载。
    pub(super) fn status_json(&self) -> Value {
        self.status.to_json()
    }

    /// `oj-snapshot`：`{self,status,token,lastSendTimes,ranklistLoaded}`。
    pub(super) fn snapshot(&self) -> Value {
        let (users, groups) = self.last_send_times_json();
        json!({
            "self": self.self_info.clone().unwrap_or(Value::Null),
            "status": self.status.to_json(),
            "token": self.token.map(|(remain, total)| json!({
                "remain": remain,
                "total": total,
                "timeLimit": self.time_limit,
            })),
            "lastSendTimes": { "user": users, "group": groups },
            "ranklistLoaded": self.ranklist_loaded || self.shared.ranklist_loaded.load(Ordering::Relaxed),
            "initialDone": self.initial_done,
            "initialFetchCount": self.initial_fetch_count,
            "seq": self.shared.seq.load(Ordering::Relaxed),
        })
    }

    /// `lastSendTimes` 按 user/group 拆成 `{"<id>": 秒}` 两个对象。
    fn last_send_times_json(&self) -> (Value, Value) {
        let mut users = serde_json::Map::new();
        let mut groups = serde_json::Map::new();
        for (key, seconds) in &self.last_send_times {
            let (target, id) = match key.split_once(':') {
                Some(("u", id)) => (&mut users, id),
                Some(("g", id)) => (&mut groups, id),
                _ => continue,
            };
            target.insert(id.to_string(), json!(seconds));
        }
        (Value::Object(users), Value::Object(groups))
    }

    /// 分配下一个 `oj-chats` 序号。
    pub(super) fn next_seq(&mut self) -> u64 {
        let next = self.shared.next_seq();
        self.seq = next;
        next
    }

    /// 过滤出还没推送过的消息（自动轮询路径去重）；返回顺序保持不变。
    pub(super) fn take_new_chats(&mut self, chats: &[Value]) -> Vec<Value> {
        /// 已推送 id 上限：超过后整体清空（重新按 id 去重比无限增长更安全）。
        const CAPACITY: usize = 50_000;
        if self.delivered.len() > CAPACITY {
            self.delivered.clear();
        }
        let mut fresh = Vec::new();
        for chat in chats {
            match chat.get("id").and_then(Value::as_i64) {
                Some(id) => {
                    if self.delivered.insert(id) {
                        fresh.push(chat.clone());
                    }
                }
                None => fresh.push(chat.clone()),
            }
        }
        fresh
    }
}

/// token 续期结果的 wire 形状（`oj-token` 事件 / RPC 返回）。
pub(super) fn token_json(remain: i64, total: i64, time_limit: i64) -> Value {
    json!({
        "remain": remain,
        "total": total,
        "timeLimit": time_limit,
    })
}

/// 供 scheduler 复用的 token 快照类型别名（避免多处写 `(i64, i64)`）。
pub(super) type TokenPair = (i64, i64);

/// 从 `send::TokenInfo` 转内部结构（保持 `Send`，不泄漏 reqwest 类型）。
pub(super) fn token_pair(token: &TokenInfo) -> TokenPair {
    (token.remain, token.total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_splits_last_send_times() {
        let mut engine = Engine::new(Arc::new(FastShared::new()));
        engine.last_send_times.insert("u:42".into(), 100);
        engine.last_send_times.insert("g:7".into(), 200);
        engine.last_send_times.insert("bad".into(), 1);
        engine.token = Some((90, 100));
        engine.self_info = Some(json!({"id": 42}));
        let snapshot = engine.snapshot();
        assert_eq!(snapshot["lastSendTimes"]["user"]["42"], 100);
        assert_eq!(snapshot["lastSendTimes"]["group"]["7"], 200);
        assert_eq!(snapshot["token"]["remain"], 90);
        assert_eq!(snapshot["status"]["state"], "connecting");
        assert_eq!(snapshot["ranklistLoaded"], false);
    }

    #[test]
    fn next_delay_respects_hidden_and_failures() {
        let mut engine = Engine::new(Arc::new(FastShared::new()));
        engine.running = true;
        engine.poll_interval = Duration::from_millis(500);
        assert_eq!(engine.next_delay(), Duration::from_millis(500));
        engine.hidden = true;
        assert_eq!(engine.next_delay(), Duration::from_millis(HIDDEN_POLL_MS));
        engine.hidden = false;
        engine.status.fail_count = 3;
        assert_eq!(engine.next_delay(), Duration::from_millis(FAILED_POLL_MS));
    }

    #[test]
    fn start_resets_baseline() {
        let mut engine = Engine::new(Arc::new(FastShared::new()));
        engine.last_send_times.insert("u:1".into(), 1);
        engine.backfill.insert("u:1".into());
        engine.round = 9;
        engine.reset_for_start();
        assert!(engine.last_send_times.is_empty());
        assert!(engine.backfill.is_empty());
        assert!(engine.pending_initial);
        assert_eq!(engine.round, 0);
    }
}
