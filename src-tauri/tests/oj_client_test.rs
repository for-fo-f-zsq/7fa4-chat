//! P1 OJ 网络层集成测试：用 axum 起本地 mock OJ（127.0.0.1:0），验证 docs §4-P1 验收项：
//! 登录成功/失败码、HTML→会话失效、cookie 往返（含重启加载）、`end_time` 秒 +1、
//! take/自动翻页、`type:"none"` token 续期、>102400 体积拒绝、连接失败/超时。
//!
//! 注意：本机（Windows 工作区内）测试进程创建临时目录会被 ACL 拒绝，因此构建/运行需设置
//! `CARGO_TARGET_DIR` 到工作区外（见任务说明）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Form, Json, Router};
use serde_json::{json, Value};

use chat7fa4_tauri::oj::auth::{md5_password, LoginResponse};
use chat7fa4_tauri::oj::messages::{end_time_seconds, ChatKind, ChatsResponse, PAGE_TAKE};
use chat7fa4_tauri::oj::{OjError, OjState};

const USERNAME: &str = "alice";
const PASSWORD: &str = "secret";
const SESSION_TOKEN: &str = "mock-session-token";
const LOGIN_HTML: &str = "<!DOCTYPE html><html><body>请先登录</body></html>";
const MESSAGE_FIXTURE_COUNT: usize = 120;

// ---------------------------------------------------------------------------
// mock OJ
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct Mock {
    inner: Mutex<MockInner>,
}

#[derive(Debug)]
struct MockInner {
    /// 期望的 md5 口令（服务端只收 md5）。
    expected_password: String,
    /// 登录失败时返回的错误码。
    fail_login_code: i64,
    /// 为真时所有 /chat/* 返回登录页 HTML（模拟会话失效）。
    html_mode: bool,
    /// 为真时 /chat/* 校验 Cookie 是否带正确 session（cookie 往返测试用）。
    require_cookie: bool,
    /// /chat/info 人为延迟（毫秒，超时测试用）。
    slow_info_ms: u64,
    /// 消息 fixture（新 → 旧由 handler 排序）。
    messages: Vec<Value>,
    login_calls: usize,
    logout_calls: usize,
    token_calls: usize,
    /// 记录 GET /chat/chat 的 query（顺序即请求顺序）。
    chat_gets: Vec<HashMap<String, String>>,
    /// 记录 POST /chat/chat 的 JSON body。
    chat_posts: Vec<Value>,
    /// 记录 /chat/info 收到的 Cookie 头。
    info_cookies: Vec<Option<String>>,
}

impl Mock {
    fn new(expected_password: String, messages: Vec<Value>) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(MockInner {
                expected_password,
                fail_login_code: 1001,
                html_mode: false,
                require_cookie: false,
                slow_info_ms: 0,
                messages,
                login_calls: 0,
                logout_calls: 0,
                token_calls: 0,
                chat_gets: Vec::new(),
                chat_posts: Vec::new(),
                info_cookies: Vec::new(),
            }),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, MockInner> {
        match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn set(&self, update: impl FnOnce(&mut MockInner)) {
        update(&mut self.lock());
    }

    fn snapshot(&self) -> std::sync::MutexGuard<'_, MockInner> {
        self.lock()
    }
}

fn has_session_cookie(headers: &HeaderMap) -> bool {
    headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|cookies| cookies.contains(&format!("session={SESSION_TOKEN}")))
}

async fn login_handler(
    State(mock): State<Arc<Mock>>,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    let (calls, expected_password, fail_code) = {
        let mut inner = mock.lock();
        inner.login_calls += 1;
        (inner.login_calls, inner.expected_password.clone(), inner.fail_login_code)
    };
    let username = form.get("username").cloned().unwrap_or_default();
    let password = form.get("password").cloned().unwrap_or_default();
    assert_eq!(username, USERNAME, "mock 应收到用户名表单字段");
    if password != expected_password {
        return Json(json!({"error_code": fail_code, "message": "用户名或密码错误"})).into_response();
    }
    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&format!("session={SESSION_TOKEN}; Path=/; HttpOnly"))
            .expect("测试 cookie 头应合法"),
    );
    let _ = calls;
    (headers, Json(json!({"error_code": 1}))).into_response()
}

async fn logout_handler(State(mock): State<Arc<Mock>>) -> Response {
    mock.lock().logout_calls += 1;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::SET_COOKIE,
        HeaderValue::from_static("session=; Path=/; Max-Age=0"),
    );
    (headers, Json(json!({"success": true}))).into_response()
}

async fn info_handler(State(mock): State<Arc<Mock>>, headers: HeaderMap) -> Response {
    let (html_mode, require_cookie, slow_ms, cookie) = {
        let mut inner = mock.lock();
        inner.info_cookies.push(
            headers
                .get(header::COOKIE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string),
        );
        (inner.html_mode, inner.require_cookie, inner.slow_info_ms, has_session_cookie(&headers))
    };
    if slow_ms > 0 {
        tokio::time::sleep(Duration::from_millis(slow_ms)).await;
    }
    if html_mode || (require_cookie && !cookie) {
        return Html(LOGIN_HTML).into_response();
    }
    Json(json!({
        "success": true,
        "user": {"id": 42, "username": USERNAME, "nickname": "Alice", "email": "a@b.c"},
        "friends": [],
        "groups": [],
        "limit": {"chat": 10}
    }))
    .into_response()
}

async fn chats_get_handler(
    State(mock): State<Arc<Mock>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let (html_mode, require_cookie, messages) = {
        let mut inner = mock.lock();
        inner.chat_gets.push(query.clone());
        (inner.html_mode, inner.require_cookie, inner.messages.clone())
    };
    if html_mode || (require_cookie && !has_session_cookie(&headers)) {
        return Html(LOGIN_HTML).into_response();
    }
    let end: i64 = query
        .get("end_time")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let take: usize = query
        .get("take")
        .and_then(|value| value.parse().ok())
        .unwrap_or(10);
    let mut page: Vec<Value> = messages
        .iter()
        .filter(|message| {
            message.get("send_time").and_then(Value::as_i64).unwrap_or(0) <= end
        })
        .cloned()
        .collect();
    page.sort_by_key(|message| -message.get("send_time").and_then(Value::as_i64).unwrap_or(0));
    page.truncate(take);
    Json(json!({
        "success": true,
        "chats": page,
        "remain_token_count": 90,
        "used_token_count": 15
    }))
    .into_response()
}

async fn chats_post_handler(
    State(mock): State<Arc<Mock>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (is_token, html_mode, require_cookie) = {
        let mut inner = mock.lock();
        inner.chat_posts.push(body.clone());
        let is_token = body.get("type").and_then(Value::as_str) == Some("none");
        if is_token {
            inner.token_calls += 1;
        }
        (is_token, inner.html_mode, inner.require_cookie)
    };
    // 会话失效时 OJ 对 POST 同样返回登录页 HTML。
    if html_mode || (require_cookie && !has_session_cookie(&headers)) {
        return Html(LOGIN_HTML).into_response();
    }
    if is_token {
        return Json(json!({
            "success": true,
            "remain_token_count": 100,
            "used_token_count": 5
        }))
        .into_response();
    }
    Json(json!({
        "success": true,
        "message": "ok",
        "remain_token_count": 50,
        "used_token_count": 2
    }))
    .into_response()
}

struct MockServer {
    base: String,
    handle: tokio::task::JoinHandle<()>,
    mock: Arc<Mock>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn spawn_mock(initial: MockInner) -> MockServer {
    let mock = Arc::new(Mock { inner: Mutex::new(initial) });
    let app = Router::new()
        .route("/api/login", post(login_handler))
        .route("/logout", post(logout_handler))
        .route("/chat/info", get(info_handler))
        .route("/chat/chat", get(chats_get_handler).post(chats_post_handler))
        .with_state(Arc::clone(&mock));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("绑定 mock OJ 端口");
    let port = listener.local_addr().expect("读取 mock 端口").port();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app.into_make_service()).await;
    });
    MockServer { base: format!("http://127.0.0.1:{port}"), handle, mock }
}

impl MockServer {
    fn mock(&self) -> &Arc<Mock> {
        &self.mock
    }
}

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "7fa4-oj-test-{name}-{}-{:04x}",
        std::process::id(),
        rand::random::<u16>()
    ));
    std::fs::create_dir_all(&dir).expect("创建测试数据目录");
    dir
}

fn fixture_messages(count: usize, base_sec: i64) -> Vec<Value> {
    (0..count)
        .map(|index| {
            json!({
                "id": 10_000 + index as i64,
                "sender_id": 42,
                "receiver_id": 7,
                "send_time": base_sec - index as i64,
                "content": format!("message-{index}"),
                "type": "text"
            })
        })
        .collect()
}

fn mock_for(name: &str) -> impl std::future::Future<Output = MockServer> {
    let initial = MockInner {
        expected_password: md5_password(PASSWORD),
        fail_login_code: 1001,
        html_mode: false,
        require_cookie: false,
        slow_info_ms: 0,
        messages: fixture_messages(MESSAGE_FIXTURE_COUNT, 1_700_000_000),
        login_calls: 0,
        logout_calls: 0,
        token_calls: 0,
        chat_gets: Vec::new(),
        chat_posts: Vec::new(),
        info_cookies: Vec::new(),
    };
    let _ = name;
    spawn_mock(initial)
}

fn state_for(base: &str, name: &str, timeout: Duration) -> OjState {
    OjState::new(base.to_string(), temp_dir(name), timeout).expect("OjState 应能构造")
}

async fn logged_in(server: &MockServer, name: &str) -> OjState {
    let state = state_for(&server.base, name, Duration::from_secs(2));
    let response = state
        .login(USERNAME, &md5_password(PASSWORD))
        .await
        .expect("登录请求应成功");
    assert_eq!(response.error_code, 1, "mock 登录应成功");
    assert!(state.has_session(), "登录成功后 jar 应持有会话 cookie");
    state
}

fn assert_http_error(err: &OjError, expected_fragment: &str) {
    match err {
        OjError::Http(message) => assert!(
            message.contains(expected_fragment),
            "错误文案应包含 {expected_fragment:?}，实际 {message:?}"
        ),
        other => panic!("应为 Http 错误，实际 {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

#[tokio::test]
async fn login_success_saves_jar_and_marks_session() {
    let server = mock_for("login-ok").await;
    let state = state_for(&server.base, "login-ok", Duration::from_secs(2));
    assert_eq!(server.mock().snapshot().login_calls, 0);

    let response: LoginResponse = state
        .login(USERNAME, &md5_password(PASSWORD))
        .await
        .expect("登录请求应成功");
    assert_eq!(response.error_code, 1);
    assert!(response.is_success());
    assert!(state.has_session());
    assert_eq!(server.mock().snapshot().login_calls, 1);

    // jar 已落盘且可被同一 data_dir 的新实例加载（模拟重启免登录）。
    let jar_path = state.cookie_path().to_path_buf();
    assert!(jar_path.exists(), "登录成功后 jar 文件应存在：{jar_path:?}");
    assert!(std::fs::metadata(&jar_path).expect("jar 元数据").len() > 0, "jar 不应为空文件");
    let reloaded = OjState::new(server.base.clone(), jar_path.parent().expect("jar 父目录").to_path_buf(), Duration::from_secs(2))
        .expect("重启实例应能构造");
    assert!(reloaded.has_session(), "重启后应从 jar 恢复会话");
}

#[tokio::test]
async fn login_failure_code_is_passed_through() {
    let server = mock_for("login-fail").await;
    let state = state_for(&server.base, "login-fail", Duration::from_secs(2));

    let response = state
        .login(USERNAME, &md5_password("wrong-password"))
        .await
        .expect("登录失败码不应变成 Err");
    assert_eq!(response.error_code, 1001);
    assert!(!response.is_success());
    assert_eq!(response.message.as_deref(), Some("用户名或密码错误"));
    assert!(!state.has_session(), "失败登录不应写入会话");
}

#[tokio::test]
async fn html_response_means_session_invalid() {
    let server = mock_for("html").await;
    let state = logged_in(&server, "html").await;
    server.mock().set(|inner| inner.html_mode = true);

    assert_eq!(state.fetch_info().await, Err(OjError::SessionInvalid));
    assert_eq!(
        state
            .fetch_chats(ChatKind::User, None, 1_700_000_000_000, 10, false)
            .await,
        Err(OjError::SessionInvalid)
    );
    assert_eq!(
        state.send_chat(ChatKind::User, 7, "{}").await,
        Err(OjError::SessionInvalid)
    );
}

#[tokio::test]
async fn cookie_roundtrip_through_jar() {
    let server = mock_for("cookie").await;
    let state = logged_in(&server, "cookie").await;
    server.mock().set(|inner| inner.require_cookie = true);

    let info = state.fetch_info().await.expect("带 cookie 应能取信息");
    assert!(info.success());
    let cookies = server.mock().snapshot().info_cookies.clone();
    let last = cookies.last().expect("应记录一次 /chat/info").clone();
    let last = last.expect("请求应携带 Cookie 头");
    assert!(last.contains(&format!("session={SESSION_TOKEN}")), "实际 Cookie：{last}");

    // 新实例从磁盘加载 jar 后，不重新登录也能访问受保护接口。
    let data_dir = state.data_dir().to_path_buf();
    drop(state);
    let reloaded = OjState::new(server.base.clone(), data_dir, Duration::from_secs(2)).expect("构造");
    assert!(reloaded.has_session());
    reloaded.fetch_info().await.expect("磁盘 jar 应仍有效");
}

#[tokio::test]
async fn end_time_is_seconds_plus_one_and_cid_optional() {
    let server = mock_for("end-time").await;
    let state = logged_in(&server, "end-time").await;
    let end_ms = 1_700_000_000_999_i64;
    assert_eq!(end_time_seconds(end_ms), 1_700_000_001);

    let page: ChatsResponse = chat7fa4_tauri::oj::messages::fetch_page(
        &state.client,
        ChatKind::User,
        None,
        end_ms,
        10,
    )
    .await
    .expect("单页拉取应成功");
    assert!(!page.chats.is_empty());

    // 初始全量同步（cid=None）不携带 target_id。
    {
        let gets = server.mock().snapshot().chat_gets.clone();
        let first = gets.first().expect("应记录一次 GET");
        assert_eq!(first.get("type").map(String::as_str), Some("user"));
        assert_eq!(first.get("end_time").map(String::as_str), Some("1700000001"));
        assert_eq!(first.get("take").map(String::as_str), Some("10"));
        assert!(!first.contains_key("target_id"), "cid=None 时不应带 target_id：{first:?}");
    }

    // 指定群会话时携带 target_id。
    chat7fa4_tauri::oj::messages::fetch_page(
        &state.client,
        ChatKind::Group,
        Some(7),
        1_700_000_000_000,
        10,
    )
    .await
    .expect("群消息拉取应成功");
    let gets = server.mock().snapshot().chat_gets.clone();
    let last = gets.last().expect("应记录第二次 GET");
    assert_eq!(last.get("type").map(String::as_str), Some("group"));
    assert_eq!(last.get("target_id").map(String::as_str), Some("7"));
}

#[tokio::test]
async fn pagination_recurses_with_page_take_and_collects_all() {
    let server = mock_for("pagination").await;
    let state = logged_in(&server, "pagination").await;
    let end_ms = 1_700_000_000_000_i64;

    let response = state
        .fetch_chats(ChatKind::User, None, end_ms, 10, true)
        .await
        .expect("自动翻页应成功");

    // fixture 120 条：第一页 take=10，后续 take=100 → 10 + 100 + 10 三页。
    assert_eq!(response.chats.len(), MESSAGE_FIXTURE_COUNT);
    assert_eq!(response.oldest_send_time, Some(1_700_000_000 - (MESSAGE_FIXTURE_COUNT as i64 - 1)));
    assert!(!response.has_more, "取完最早消息后 has_more 应为 false");

    let gets = server.mock().snapshot().chat_gets.clone();
    assert_eq!(gets.len(), 3, "应请求 3 页，实际 {gets:?}");
    assert_eq!(gets[0].get("take").map(String::as_str), Some("10"));
    assert_eq!(gets[0].get("end_time").map(String::as_str), Some("1700000001"));
    assert_eq!(gets[1].get("take").map(String::as_str), Some("100"));
    // 服务端按 `send_time <= end_time` 过滤，故第二页实际从 1699999992 开始、取到 1699999893；
    // 第三页 end 取第二页最早消息 send_time（1699999893）+1 秒。
    assert_eq!(
        gets[1].get("end_time").map(String::as_str),
        Some("1699999992"),
        "第二页应以上一页最早 send_time 秒 +1 作为 end"
    );
    assert_eq!(gets[2].get("take").map(String::as_str), Some("100"));
    assert_eq!(gets[2].get("end_time").map(String::as_str), Some("1699999894"));

    // 消息 id 无重复（翻页边界去重）。
    let mut ids: Vec<i64> = response
        .chats
        .iter()
        .filter_map(|chat| chat.get("id").and_then(Value::as_i64))
        .collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), MESSAGE_FIXTURE_COUNT);
}

#[tokio::test]
async fn pagination_stops_when_same_second_cannot_advance() {
    // 300 条消息同一秒：单页容量（100）放不下，end_time 无法再前进 → 停止并置 has_more。
    let same_second: Vec<Value> = (0..300)
        .map(|index| {
            json!({
                "id": 20_000 + index as i64,
                "sender_id": 42, "receiver_id": 7,
                "send_time": 1_700_000_000_i64,
                "content": format!("burst-{index}")
            })
        })
        .collect();
    let mock = Mock::new(md5_password(PASSWORD), same_second);
    let messages = mock.snapshot().messages.clone();
    let server = spawn_mock(MockInner {
        expected_password: md5_password(PASSWORD),
        fail_login_code: 1001,
        html_mode: false,
        require_cookie: false,
        slow_info_ms: 0,
        messages,
        login_calls: 0,
        logout_calls: 0,
        token_calls: 0,
        chat_gets: Vec::new(),
        chat_posts: Vec::new(),
        info_cookies: Vec::new(),
    })
    .await;
    let state = logged_in(&server, "same-second").await;

    let response = state
        .fetch_chats(ChatKind::Group, Some(7), 1_700_000_000_000, PAGE_TAKE, true)
        .await
        .expect("同一秒翻页应安全终止");
    assert_eq!(response.chats.len(), PAGE_TAKE as usize);
    assert!(response.has_more, "同一秒内被截断时应告知上层还有更多");
    assert_eq!(server.mock().snapshot().chat_gets.len(), 1, "同一秒无法推进时不应继续请求");
}

#[tokio::test]
async fn token_refresh_uses_type_none() {
    let server = mock_for("token").await;
    let state = logged_in(&server, "token").await;

    let token = state.refresh_token().await.expect("token 续期应成功");
    assert_eq!(token.remain, 100);
    assert_eq!(token.total, 105);

    let posts = server.mock().snapshot().chat_posts.clone();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0], json!({"type": "none"}));
    assert_eq!(server.mock().snapshot().token_calls, 1);
}

#[tokio::test]
async fn send_chat_posts_wire_shape_and_reports_token() {
    let server = mock_for("send").await;
    let state = logged_in(&server, "send").await;
    let content = r#"{"text":"hi","type":"text"}"#;

    let response = state
        .send_chat(ChatKind::SendUser, 7, content)
        .await
        .expect("发送应成功");
    assert!(response.success());
    assert_eq!(response.token().map(|token| (token.remain, token.total)), Some((50, 52)));

    let posts = server.mock().snapshot().chat_posts.clone();
    assert_eq!(posts.len(), 1);
    assert_eq!(
        posts[0],
        json!({"type": "send_user", "target_id": 7, "content": content})
    );
}

#[tokio::test]
async fn oversized_content_is_rejected_without_request() {
    let server = mock_for("oversize").await;
    let state = logged_in(&server, "oversize").await;

    let oversized = "x".repeat(102_401);
    assert_eq!(
        state.send_chat(ChatKind::User, 7, &oversized).await,
        Err(OjError::TooLarge)
    );
    assert!(server.mock().snapshot().chat_posts.is_empty(), "超长消息不应发出请求");

    // 恰好 102400 字符允许发送（服务端返回成功）。
    let exact = "x".repeat(102_400);
    state
        .send_chat(ChatKind::User, 7, &exact)
        .await
        .expect("恰好上限应允许发送");
    assert_eq!(server.mock().snapshot().chat_posts.len(), 1);
}

#[tokio::test]
async fn not_logged_in_is_reported_without_network() {
    let server = mock_for("not-logged-in").await;
    let state = state_for(&server.base, "not-logged-in", Duration::from_secs(2));

    assert_eq!(state.fetch_info().await, Err(OjError::NotLoggedIn));
    assert_eq!(
        state.fetch_chats(ChatKind::User, None, 0, 10, false).await,
        Err(OjError::NotLoggedIn)
    );
    assert_eq!(
        state.send_chat(ChatKind::User, 7, "{}").await,
        Err(OjError::NotLoggedIn)
    );
    assert_eq!(state.refresh_token().await, Err(OjError::NotLoggedIn));

    let inner = server.mock().snapshot();
    assert!(inner.info_cookies.is_empty(), "未登录不应请求 /chat/info");
    assert!(inner.chat_gets.is_empty(), "未登录不应请求 /chat/chat");
    assert!(inner.chat_posts.is_empty(), "未登录不应 POST /chat/chat");
}

#[tokio::test]
async fn logout_clears_jar_and_file() {
    let server = mock_for("logout").await;
    let state = logged_in(&server, "logout").await;
    let jar_path = state.cookie_path().to_path_buf();
    assert!(jar_path.exists());

    state.logout().await.expect("退出登录应成功");
    assert!(!state.has_session(), "退出后不应再有会话 cookie");
    assert!(!jar_path.exists(), "退出后 jar 文件应被删除");
    assert_eq!(server.mock().snapshot().logout_calls, 1);
}

#[tokio::test]
async fn info_keeps_raw_json_for_passthrough() {
    let server = mock_for("info").await;
    let state = logged_in(&server, "info").await;

    let info = state.fetch_info().await.expect("/chat/info 应成功");
    assert!(info.success());
    assert_eq!(info.self_user().map(|user| user.user_id), Some(42));
    assert_eq!(
        info.self_user().map(|user| user.username),
        Some(USERNAME.to_string())
    );
    assert_eq!(
        info.limit().and_then(|limit| limit.get("chat")).and_then(Value::as_i64),
        Some(10)
    );
    assert_eq!(info.raw()["friends"], json!([]));
}

#[tokio::test]
async fn connection_failure_maps_to_http_error() {
    // 先占一个端口再释放，得到「刚才肯定没人监听」的地址。
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("绑定临时端口");
    let port = listener.local_addr().expect("读取端口").port();
    drop(listener);

    let state = OjState::new(
        format!("http://127.0.0.1:{port}"),
        temp_dir("conn-fail"),
        Duration::from_millis(500),
    )
    .expect("OjState 应能构造");
    let error = state
        .login(USERNAME, &md5_password(PASSWORD))
        .await
        .expect_err("连接失败应返回错误");
    // 本机（Windows 沙箱网络）对「刚释放的 127.0.0.1 端口」的 connect 可能既不立即 RST、
    // 也不报 connect error，而是挂到请求总超时（source=TimedOut）；因此只断言「是 Http
    // 错误且不是成功/未登录」，错误文案允许「超时」或「无法连接」两种真实分类。
    match &error {
        OjError::Http(message) => assert!(
            message.contains("超时") || message.contains("连接"),
            "连接失败的文案应说明网络问题，实际 {message:?}"
        ),
        other => panic!("连接失败应为 Http 错误，实际 {other:?}"),
    }
}

#[tokio::test]
async fn timeout_maps_to_http_error() {
    let server = mock_for("timeout").await;
    let state = state_for(&server.base, "timeout", Duration::from_millis(250));
    let response = state
        .login(USERNAME, &md5_password(PASSWORD))
        .await
        .expect("登录本身应快速成功");
    assert_eq!(response.error_code, 1);

    server.mock().set(|inner| inner.slow_info_ms = 1_000);
    let started = Instant::now();
    let error = state.fetch_info().await.expect_err("慢响应应超时");
    assert_http_error(&error, "超时");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "总超时应生效（实际 {:?}）",
        started.elapsed()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn cookie_file_is_private_on_unix() {
    use chat7fa4_tauri::oj::COOKIE_FILE;
    use std::os::unix::fs::PermissionsExt;
    let server = mock_for("private").await;
    let state = logged_in(&server, "private").await;
    let path = state.cookie_path().to_path_buf();
    assert_eq!(path.file_name().and_then(|name| name.to_str()), Some(COOKIE_FILE));
    let mode = std::fs::metadata(&path).expect("jar 元数据").permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "cookie 文件应为 0600，实际 {mode:o}");
}
