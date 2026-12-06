//! 连接状态机（docs/RUST-ENGINE.md §1.3 / §3.2 `oj-status`）。
//!
//! 状态取值与渲染层一致：`ok` / `connecting` / `reconnecting` / `offline` / `rejected`。
//! 与渲染层的唯一差异：桌面端没有 `navigator.onLine`，因此不会进入 `offline`（网络失败时
//! 用 `reconnecting` + `online:false` 表达），详见交付说明里的 payload 差异表。

use serde_json::{json, Value};

use crate::oj::OjError;

/// 失败达到该次数后视为「离线」并放慢轮询（渲染层 `failCount >= 3`）。
pub const FAIL_COUNT_THRESHOLD: u32 = 3;

/// `oj-status` 负载 + 引擎内部连接状态。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnStatus {
    /// ok / connecting / reconnecting / offline / rejected。
    pub state: &'static str,
    /// 网络是否可用（桌面端 = apiReachable 且未连续失败）。
    pub online: bool,
    /// 最近一次探测是否连上了 OJ（HTML 登录页也算连上）。
    pub api_reachable: bool,
    /// 会话是否有效（HTML 登录页 → false）。
    pub session_valid: bool,
    /// 最近一次 probe 的往返耗时（毫秒；失败为 0）。
    pub latency_ms: i64,
    /// 连续失败次数（probe 成功清零）。
    pub fail_count: u32,
    /// 最近一次错误文案（成功时清空）。
    pub last_error: String,
    /// 最近一次数据同步成功的毫秒时间戳（成功 probe 时刷新）。
    pub last_sync_at: i64,
}

impl Default for ConnStatus {
    fn default() -> Self {
        Self {
            state: "connecting",
            online: false,
            api_reachable: false,
            session_valid: false,
            latency_ms: 0,
            fail_count: 0,
            last_error: String::new(),
            last_sync_at: 0,
        }
    }
}

impl ConnStatus {
    /// 转 `oj-status` / `oj-snapshot.status` 的 wire 形状（字段名与 docs §3.2 一致）。
    pub fn to_json(&self) -> Value {
        json!({
            "state": self.state,
            "online": self.online,
            "apiReachable": self.api_reachable,
            "sessionValid": self.session_valid,
            "latencyMs": self.latency_ms,
            "failCount": self.fail_count,
            "lastError": self.last_error,
            "lastSyncAt": self.last_sync_at,
        })
    }

    /// probe 成功：清空失败计数并回到 `ok`。
    pub fn on_success(&mut self, latency_ms: i64, now_ms: i64) {
        self.state = "ok";
        self.online = true;
        self.api_reachable = true;
        self.session_valid = true;
        self.latency_ms = latency_ms;
        self.fail_count = 0;
        self.last_error.clear();
        self.last_sync_at = now_ms;
    }

    /// 网络层失败（超时/连不上/服务端 5xx）：累加失败计数，3 次后判离线。
    pub fn on_network_error(&mut self, message: &str) {
        self.fail_count = self.fail_count.saturating_add(1);
        self.online = self.fail_count < FAIL_COUNT_THRESHOLD;
        self.api_reachable = false;
        self.session_valid = false;
        self.latency_ms = 0;
        self.last_error = message.to_string();
        self.state = if self.online { "reconnecting" } else { "offline" };
    }

    /// 会话失效（OJ 返回登录页 HTML）：API 可达但会话无效；被拒绝过则保持 `rejected`。
    pub fn on_session_invalid(&mut self) {
        self.api_reachable = true;
        self.session_valid = false;
        self.latency_ms = 0;
        self.last_error = "会话已失效".to_string();
        if self.state != "rejected" {
            self.state = "reconnecting";
        }
    }

    /// 自动重登被服务端拒绝（账号/口令错误）：30 分钟内不再尝试，等待人工登录。
    pub fn on_rejected(&mut self, message: &str) {
        self.api_reachable = true;
        self.session_valid = false;
        self.last_error = message.to_string();
        self.state = "rejected";
        self.online = false;
    }

    /// 自动重登成功：会话恢复，等待下一轮 probe 回到 `ok`。
    pub fn on_relogin_ok(&mut self) {
        self.state = "connecting";
        self.session_valid = true;
        self.api_reachable = true;
        self.fail_count = 0;
        self.last_error.clear();
        self.online = true;
    }

    /// 引擎启动/重连：进入 connecting（保留 lastSyncAt，便于前端显示上次同步时间）。
    pub fn on_start(&mut self) {
        self.state = "connecting";
        self.fail_count = 0;
        self.last_error.clear();
    }

    /// 手动 `oj-reconnect`：重置失败计数并回到 connecting。
    pub fn on_reconnect(&mut self) {
        self.state = "connecting";
        self.fail_count = 0;
        self.online = false;
        self.last_error.clear();
    }
}

/// `OjError` → `(code, message)`，用于 `oj-error` 事件与 `oj-status.lastError`。
pub fn error_code_and_message(err: &OjError) -> (&'static str, String) {
    match err {
        OjError::SessionInvalid => ("session_invalid", "会话已失效".to_string()),
        OjError::NotLoggedIn => ("not_logged_in", "尚未登录".to_string()),
        OjError::TooLarge => ("too_large", err.to_string()),
        OjError::Http(_) => ("network", err.to_string()),
        OjError::Json(_) => ("bad_response", err.to_string()),
        OjError::Io(_) => ("io", err.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn success_resets_failures() {
        let mut status = ConnStatus::default();
        status.on_network_error("boom");
        status.on_network_error("boom");
        assert_eq!(status.fail_count, 2);
        assert!(status.online);
        status.on_success(12, 1234);
        assert_eq!(status.fail_count, 0);
        assert_eq!(status.state, "ok");
        assert_eq!(status.latency_ms, 12);
        assert_eq!(status.last_sync_at, 1234);
    }

    #[test]
    fn three_failures_go_offline() {
        let mut status = ConnStatus::default();
        status.on_network_error("a");
        status.on_network_error("b");
        assert_eq!(status.state, "reconnecting");
        status.on_network_error("c");
        assert_eq!(status.fail_count, 3);
        assert!(!status.online);
        assert_eq!(status.state, "offline");
    }

    #[test]
    fn rejected_sticks_until_relogin() {
        let mut status = ConnStatus::default();
        status.on_rejected("密码错误");
        assert_eq!(status.state, "rejected");
        status.on_session_invalid();
        assert_eq!(status.state, "rejected");
        status.on_relogin_ok();
        assert_ne!(status.state, "rejected");
        assert!(status.session_valid);
    }

    #[test]
    fn status_json_uses_documented_keys() {
        let value = ConnStatus::default().to_json();
        for key in [
            "state",
            "online",
            "apiReachable",
            "sessionValid",
            "latencyMs",
            "failCount",
            "lastError",
            "lastSyncAt",
        ] {
            assert!(value.get(key).is_some(), "oj-status 缺少字段 {key}");
        }
    }
}
