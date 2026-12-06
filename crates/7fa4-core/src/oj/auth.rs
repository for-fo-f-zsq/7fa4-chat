//! 登录 / 退出登录 / 自动重登状态机的「冷却字段」（P1 只留接口，状态机本体 P3 接入）。
//!
//! 与渲染层一致：口令在本地先做 `md5(password + "syzoj2_xxx")`
//! （见 `src/views/LoginView.vue:114`），服务端只收 md5。
//! `/api/login` 的失败码原样透传给渲染层（`-1` 未知、`-2` 网络、`-3` 带 message），
//! 与 `utils/chatSync.js` 的 `tryLogin` 语义一致。

use md5::{Digest, Md5};
use serde_json::Value;

use super::client::ApiClient;
use super::OjError;

/// 服务端约定的口令盐（syzoj2 接口契约）。
pub const PASSWORD_SALT: &str = "syzoj2_xxx";

/// `/api/login`：成功码。
pub const LOGIN_SUCCESS: i64 = 1;
/// `/api/login`：未知失败（响应缺 `error_code` 时）。
pub const LOGIN_ERR_UNKNOWN: i64 = -1;
/// `/api/login`：网络失败（渲染层构造，服务端不会返回）。
pub const LOGIN_ERR_NETWORK: i64 = -2;
/// `/api/login`：服务端带 message 的业务失败。
pub const LOGIN_ERR_MESSAGE: i64 = -3;

/// 自动重登冷却：网络失败后 10 分钟内不再尝试（docs §1.3 `AUTO_RELOGIN_COOLDOWN_MS`）。
pub const AUTO_RELOGIN_COOLDOWN_MS: i64 = 10 * 60 * 1000;
/// 自动重登被服务端拒绝后 30 分钟内不再尝试（docs §1.3 `AUTO_RELOGIN_REJECT_COOLDOWN_MS`）。
pub const AUTO_RELOGIN_REJECT_COOLDOWN_MS: i64 = 30 * 60 * 1000;

/// 渲染层发往服务端的登录口令：`md5(password + PASSWORD_SALT)` 的小写十六进制。
pub fn md5_password(password: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(password.as_bytes());
    hasher.update(PASSWORD_SALT.as_bytes());
    hex::encode(hasher.finalize())
}

/// `/api/login` 响应：`{error_code, message?}`。失败码不转 `Err`，交由调用方透传。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginResponse {
    pub error_code: i64,
    pub message: Option<String>,
}

impl LoginResponse {
    /// 从任意 JSON 构造：缺/非法 `error_code` 记为 [`LOGIN_ERR_UNKNOWN`]。
    pub fn from_value(value: &Value) -> Self {
        Self {
            error_code: value
                .get("error_code")
                .and_then(Value::as_i64)
                .unwrap_or(LOGIN_ERR_UNKNOWN),
            message: value
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .map(str::to_owned),
        }
    }

    pub fn is_success(&self) -> bool {
        self.error_code == LOGIN_SUCCESS
    }

    /// 失败码 → 用户可读文案（`message` 优先，否则给通用提示）。
    pub fn display_message(&self) -> String {
        if let Some(message) = &self.message {
            return message.clone();
        }
        match self.error_code {
            LOGIN_SUCCESS => "登录成功".to_string(),
            LOGIN_ERR_NETWORK => "网络错误，无法连接 OJ 服务器".to_string(),
            LOGIN_ERR_MESSAGE => "登录失败".to_string(),
            code => format!("登录失败（error_code={code}）"),
        }
    }
}

/// 当前登录用户（登录成功后由 `/chat/info` 回填给调用方，P3 用于 `store.self`）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SelfInfo {
    pub user_id: i64,
    pub username: String,
    pub nickname: String,
    pub email: String,
}

impl SelfInfo {
    /// 从 `/chat/info` 的 `user` 对象解析（OJ 用 `id`，兼容 `user_id`）。
    pub fn from_value(value: &Value) -> Option<Self> {
        if !value.is_object() {
            return None;
        }
        let user_id = value
            .get("id")
            .or_else(|| value.get("user_id"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let username = value
            .get("username")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if user_id == 0 && username.is_empty() {
            return None;
        }
        Some(Self {
            user_id,
            username,
            nickname: value
                .get("nickname")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            email: value.get("email").and_then(Value::as_str).unwrap_or("").to_string(),
        })
    }

    pub fn is_empty(&self) -> bool {
        self.user_id == 0 && self.username.is_empty()
    }
}

/// 自动重登状态机的冷却字段。P1 只记录时间戳与失败计数；P3 的轮询循环据此决定是否尝试
/// 重新登录（网络失败 10 分钟、被拒绝 30 分钟）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReloginState {
    /// 最近一次自动重登尝试时间（毫秒时间戳）。
    pub last_attempt_at_ms: Option<i64>,
    /// 最近一次自动重登被服务端拒绝的时间（毫秒时间戳）。
    pub last_rejected_at_ms: Option<i64>,
    /// 连续失败次数（成功或拒绝后清零）。
    pub failures: u32,
}

impl ReloginState {
    fn within(since: Option<i64>, now_ms: i64, window_ms: i64) -> bool {
        since.is_some_and(|since| now_ms.saturating_sub(since) < window_ms)
    }

    /// 当前是否允许触发自动重登（两个冷却窗口都需冷却结束）。
    pub fn can_attempt(&self, now_ms: i64) -> bool {
        !Self::within(self.last_attempt_at_ms, now_ms, AUTO_RELOGIN_COOLDOWN_MS)
            && !Self::within(self.last_rejected_at_ms, now_ms, AUTO_RELOGIN_REJECT_COOLDOWN_MS)
    }

    /// 记录一次自动重登尝试。
    pub fn note_attempt(&mut self, now_ms: i64) {
        self.last_attempt_at_ms = Some(now_ms);
    }

    /// 记录一次网络失败（尝试过但没连上）。
    pub fn note_failure(&mut self, now_ms: i64) {
        self.failures = self.failures.saturating_add(1);
        self.last_attempt_at_ms = Some(now_ms);
    }

    /// 记录一次被服务端拒绝（口令/账号错误）：进入 30 分钟长冷却。
    pub fn note_rejected(&mut self, now_ms: i64) {
        self.last_rejected_at_ms = Some(now_ms);
        self.failures = 0;
    }

    /// 登录成功：清空冷却与失败计数。
    pub fn note_success(&mut self) {
        self.last_attempt_at_ms = None;
        self.last_rejected_at_ms = None;
        self.failures = 0;
    }
}

/// 登录并（成功时）落盘 jar。失败码不转 `Err`，由调用方透传 `{error_code, message?}`。
pub async fn login(
    client: &ApiClient,
    username: &str,
    md5pwd: &str,
) -> Result<LoginResponse, OjError> {
    let value = client
        .post_form("/api/login", &[("username", username), ("password", md5pwd)])
        .await?;
    let response = LoginResponse::from_value(&value);
    if response.is_success() {
        // 磁盘失败只 warn：登录在服务端已成功，内存 jar 仍可用。
        client.save_cookies();
    }
    Ok(response)
}

/// 退出登录：尽力通知服务端，随后清空本地 jar（网络失败不影响本地退出）。
pub async fn logout(client: &ApiClient) -> Result<(), OjError> {
    if let Err(err) = client.post_ignore_body("/logout").await {
        tracing::warn!(error = %err, "oj: 通知服务端退出登录失败，仍清空本地会话");
    }
    client.clear_session()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn md5_password_matches_renderer_salt() {
        // 期望值由独立实现（PowerShell/.NET MD5，按 UTF-8 字节哈希）算出，防止自证；
        // 渲染层 md5() 对 JS 字符串同样按 UTF-8 字节计算，非 ASCII 口令必须用 UTF-8 向量。
        assert_eq!(md5_password(""), "59cb65ba6f9ad18de0dcd12d5ae11bd2");
        assert_eq!(md5_password("123456"), "eb609125d2af2d2c36a46f339ea0cc55");
        assert_eq!(md5_password("p@ss中文"), "aef626a86957bc785d75fd2b0b60c90d");
        assert_eq!(md5_password("x").len(), 32, "应为 32 位十六进制");
    }

    #[test]
    fn login_response_parses_error_code() {
        let ok = LoginResponse::from_value(&serde_json::json!({"error_code": 1}));
        assert!(ok.is_success());
        assert_eq!(ok.message, None);

        let rejected = LoginResponse::from_value(&serde_json::json!({"error_code": 2, "message": "密码错误"}));
        assert!(!rejected.is_success());
        assert_eq!(rejected.display_message(), "密码错误");

        let broken = LoginResponse::from_value(&serde_json::json!({"foo": "bar"}));
        assert_eq!(broken.error_code, LOGIN_ERR_UNKNOWN);
        assert_eq!(broken.display_message(), "登录失败（error_code=-1）");
    }

    #[test]
    fn self_info_parses_info_user_object() {
        let info = SelfInfo::from_value(&serde_json::json!({
            "id": 7, "username": "alice", "nickname": "Alice", "email": "a@b.c"
        }))
        .expect("应能解析");
        assert_eq!(info.user_id, 7);
        assert_eq!(info.username, "alice");
        assert_eq!(info.nickname, "Alice");
        assert!(!info.is_empty());

        assert!(SelfInfo::from_value(&serde_json::json!({})).is_none());
        assert!(SelfInfo::from_value(&serde_json::json!("not object")).is_none());
    }

    #[test]
    fn relogin_cooldown_windows() {
        let t0 = 1_000_000;
        let mut state = ReloginState::default();
        assert!(state.can_attempt(t0), "初始应可尝试");

        state.note_failure(t0);
        assert!(!state.can_attempt(t0 + AUTO_RELOGIN_COOLDOWN_MS - 1), "10 分钟内不应再试");
        assert!(state.can_attempt(t0 + AUTO_RELOGIN_COOLDOWN_MS), "冷却结束应可再试");
        assert_eq!(state.failures, 1);

        state.note_rejected(t0 + 20 * 60 * 1000);
        assert_eq!(state.failures, 0, "被拒绝后失败计数清零");
        assert!(!state.can_attempt(t0 + 20 * 60 * 1000 + AUTO_RELOGIN_REJECT_COOLDOWN_MS - 1));
        assert!(state.can_attempt(t0 + 20 * 60 * 1000 + AUTO_RELOGIN_REJECT_COOLDOWN_MS));

        state.note_success();
        assert!(state.can_attempt(t0), "成功后清空冷却");
    }
}
