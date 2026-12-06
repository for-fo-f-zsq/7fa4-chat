//! OJ 网络层（P1）：reqwest 客户端 + 持久化 cookie jar + 登录 / 信息 / 消息 / 发送 / token。
//!
//! 设计依据 `docs/RUST-ENGINE.md`：
//! - §2.1 模块树与本目录一一对应；
//! - §1.2/§3 端点与 RPC wire 形状；
//! - §4-P1 验收（登录失败码、HTML 判未登录、cookie 往返、`end_time` 秒 +1、分页、
//!   `type:'none'` token 续期、102400 体积上限、连接失败/超时）。
//!
//! 本层只做网络语义，不含轮询状态机与 DB 写入（P3/P2 接线）；所有 HTTP 语义与渲染层
//! `src/utils/chatSync.js`、`src/composables/chat/usePollingSync.js`
//! 对齐（例如登录直接发 `md5(pwd + "syzoj2_xxx")`，见 `LoginView.vue:114`）。

pub mod auth;
pub mod client;
pub mod cookie;
pub mod group;
pub mod info;
pub mod messages;
pub mod notices;
pub mod ranklist;
pub mod send;
pub mod targets;

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub use auth::{LoginResponse, ReloginState, SelfInfo};
pub use client::{normalize_upstream, ApiClient, USER_AGENT};
pub use cookie::{CookieJar, COOKIE_FILE};
pub use info::InfoResponse;
pub use messages::{ChatKind, ChatsResponse};
pub(crate) use messages::chat_send_time;
pub use notices::{fetch_notices, set_notice_field, NOTICE_FIELDS};
pub use ranklist::{
    fetch_ranklist_page, looks_like_login_page, parse_ranklist_html, RanklistPage, RanklistUser,
    RANKLIST_PATH,
};
pub use send::SendResponse;
pub use targets::{fetch as fetch_target_times, TargetTimes, TARGET_TIMES_BATCH};

/// 单条消息 content 上限（字符数，按 `chars().count()` 计），与渲染层
/// `utils/media.js` 的 `MAX_MSG_LENGTH = 102400` 一致。
pub const MAX_MSG_LENGTH: usize = 102400;

/// OJ 网络层错误。`Display` 文案可直接用于渲染层错误提示，不含 cookie / 口令等敏感值。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OjError {
    /// 响应是 HTML（登录页/重定向）：会话失效，需要重新登录。
    SessionInvalid,
    /// 网络层失败（连接、超时、非预期状态码等）。
    Http(String),
    /// 响应不是预期的 JSON 结构。
    Json(String),
    /// 本地 IO 失败（cookie 持久化等）。
    Io(String),
    /// 消息体超过 [`MAX_MSG_LENGTH`]。
    TooLarge,
    /// 本地没有会话 cookie，需要先登录。
    NotLoggedIn,
}

impl OjError {
    /// 是否需要触发重新登录（P3 自动重登状态机的输入）。
    pub fn needs_relogin(&self) -> bool {
        matches!(self, Self::SessionInvalid | Self::NotLoggedIn)
    }
}

impl fmt::Display for OjError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SessionInvalid => write!(formatter, "OJ 会话已失效，请重新登录"),
            Self::Http(message) => write!(formatter, "{message}"),
            Self::Json(message) => write!(formatter, "{message}"),
            Self::Io(message) => write!(formatter, "{message}"),
            Self::TooLarge => write!(
                formatter,
                "消息过长（超过 {MAX_MSG_LENGTH} 字符），请删减后再发送"
            ),
            Self::NotLoggedIn => write!(formatter, "尚未登录 OJ，请先登录"),
        }
    }
}

impl std::error::Error for OjError {}

/// OJ 网络层聚合状态：HTTP 客户端 + 持久化 jar + 自动重登冷却状态。
///
/// P2 会把它放进 `AppState`（`Arc<OjState>`）；`data_dir` 与其它持久化文件同目录，
/// jar 固定为 `data_dir/oj-cookies.json`。
#[derive(Debug)]
pub struct OjState {
    /// 共享 HTTP 客户端（内部持 jar 的 cookie_provider）。
    pub client: Arc<ApiClient>,
    /// 持久化 cookie 罐（`client` 内部使用同一份）。
    pub jar: Arc<CookieJar>,
    /// 自动重登冷却状态（P1 只提供字段与判定接口，P3 实现状态机）。
    pub relogin: Mutex<ReloginState>,
    data_dir: PathBuf,
}

impl OjState {
    /// 构造 OJ 网络层。`upstream` 是反代上游（如 `https://jx.7fa4.cn:8888`），
    /// `timeout` 是普通请求总超时（轮询/信息 10s，docs §1.3）。
    pub fn new(upstream: String, data_dir: PathBuf, timeout: Duration) -> Result<Self, OjError> {
        let jar = Arc::new(CookieJar::load(data_dir.join(COOKIE_FILE)));
        let client = Arc::new(ApiClient::new(&upstream, timeout, Arc::clone(&jar))?);
        Ok(Self { client, jar, relogin: Mutex::new(ReloginState::default()), data_dir })
    }

    /// 数据目录（jar 所在的父目录）。
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// cookie jar 落盘路径（`data_dir/oj-cookies.json`）。
    pub fn cookie_path(&self) -> &Path {
        self.jar.path()
    }

    /// 上游 base URL（已规整）。
    pub fn upstream(&self) -> String {
        self.client.base()
    }

    /// 是否持有会话 cookie。
    pub fn has_session(&self) -> bool {
        self.client.has_session()
    }

    /// 登录：`error_code == 1` 为成功。成功时保存 jar 并返回响应（`error_code != 1` 也返回
    /// `Ok`，让调用方把失败码透传给渲染层，与 `chatSync.tryLogin` 一致）。
    pub async fn login(&self, username: &str, md5pwd: &str) -> Result<LoginResponse, OjError> {
        auth::login(&self.client, username, md5pwd).await
    }

    /// 退出登录：尽力通知服务端，然后清空本地 jar（失败也清本地）。
    pub async fn logout(&self) -> Result<(), OjError> {
        auth::logout(&self.client).await
    }

    /// 拉取 `/chat/info`（保留 raw JSON 供透传）。
    pub async fn fetch_info(&self) -> Result<InfoResponse, OjError> {
        info::fetch_info(&self.client).await
    }

    /// 拉取聊天记录（含可选自动翻页，见 [`messages::fetch_chats`]）。
    pub async fn fetch_chats(
        &self,
        kind: ChatKind,
        cid: Option<i64>,
        end_ms: i64,
        take: i64,
        allow_page: bool,
    ) -> Result<ChatsResponse, OjError> {
        messages::fetch_chats(&self.client, kind, cid, end_ms, take, allow_page).await
    }

    /// 发送消息。
    pub async fn send_chat(
        &self,
        kind: ChatKind,
        cid: i64,
        content: &str,
    ) -> Result<SendResponse, OjError> {
        send::send_chat(&self.client, kind, cid, content).await
    }

    /// 续期 token（`POST /chat/chat {"type":"none"}`）。
    pub async fn refresh_token(&self) -> Result<send::TokenInfo, OjError> {
        send::refresh_token(&self.client).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_display_is_user_facing() {
        assert_eq!(OjError::SessionInvalid.to_string(), "OJ 会话已失效，请重新登录");
        assert_eq!(OjError::NotLoggedIn.to_string(), "尚未登录 OJ，请先登录");
        assert_eq!(OjError::TooLarge.to_string(), format!("消息过长（超过 {MAX_MSG_LENGTH} 字符），请删减后再发送"));
        assert!(OjError::SessionInvalid.needs_relogin());
        assert!(OjError::NotLoggedIn.needs_relogin());
        assert!(!OjError::TooLarge.needs_relogin());
        assert!(!OjError::Http("x".to_string()).needs_relogin());
    }

    #[test]
    fn state_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<OjState>();
        assert_send_sync::<OjError>();
    }

    #[test]
    fn new_state_uses_data_dir_cookie_path() {
        let dir = std::env::temp_dir().join(format!("7fa4-oj-state-{}", std::process::id()));
        let state = OjState::new(
            "https://jx.7fa4.cn".to_string(),
            dir.clone(),
            Duration::from_secs(10),
        )
        .expect("OjState 应能构造");
        assert_eq!(state.cookie_path(), dir.join(COOKIE_FILE).as_path());
        assert_eq!(state.upstream(), "https://jx.7fa4.cn:8888/");
        assert!(!state.has_session());
    }
}
