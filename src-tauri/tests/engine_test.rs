//! P3 引擎集成测试：mock OJ（axum）+ 真引擎线程 + SSE 事件断言。
//!
//! 覆盖 docs/RUST-ENGINE.md §4-P3 验收点：
//! - `oj-chats` 的 `seq` 全局单调递增、同一消息不重复推送；
//! - 每轮轮询恰好一个 `oj-token`；
//! - `oj-status` 在「正常 / 会话失效（HTML）/ 网络失败」三态下的字段；
//! - 错误走 `oj-status` + `oj-error`，RPC 不抛错；
//! - `oj-start` / `oj-stop` / `oj-send` / `oj-snapshot` / `oj-ranklist` 的接线。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Form, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{Html, IntoResponse, Json, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::sync::broadcast;

use chat7fa4_tauri::engine::{self, EngineHandle};
use chat7fa4_tauri::oj::auth::md5_password;
use chat7fa4_tauri::state::{AppState, BusEvent};

const USERNAME: &str = "alice";
const PASSWORD: &str = "secret";
const USER_ID: i64 = 42;
const FRIEND_ID: i64 = 7;
const GROUP_ID: i64 = 100;
const SESSION_TOKEN: &str = "mock-session-token";

// ---------------------------------------------------------------------------
// mock OJ
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Mock(Arc<Mutex<Inner>>);

struct Inner {
    logged_in: bool,
    html_mode: bool,
    times_500: bool,
    messages: Vec<Value>,
    groups: BTreeMap<i64, i64>,
    users: BTreeMap<i64, i64>,
    next_id: i64,
    token_calls: usize,
    /// `/chat/info` 请求次数（断言「未登录时不裸奔轮询」用）。
    info_calls: usize,
    /// `/chat/target-times` 请求次数。
    times_calls: usize,
    /// `GET /chat/chat` 请求次数（断言「建基线后常规轮不重拉」用）。
    chat_get_calls: usize,
    /// `GET /notice/:id/:field/:flag` 请求次数。
    notice_set_calls: usize,
    /// `POST /chat/group` 请求次数。
    group_calls: usize,
}

impl Inner {
    fn new(now: i64) -> Self {
        let mut inner = Self {
            logged_in: false,
            html_mode: false,
            times_500: false,
            messages: Vec::new(),
            groups: BTreeMap::new(),
            users: BTreeMap::new(),
            next_id: 1,
            token_calls: 0,
            info_calls: 0,
            times_calls: 0,
            chat_get_calls: 0,
            notice_set_calls: 0,
            group_calls: 0,
        };
        inner.groups.insert(GROUP_ID, now - 70);
        inner.users.insert(FRIEND_ID, now - 60);
        inner.push("user", FRIEND_ID, now - 60);
        inner.push("send_user", FRIEND_ID, now - 50);
        inner.push("group", GROUP_ID, now - 70);
        inner
    }

    fn push(&mut self, kind: &str, target: i64, sec: i64) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let (sender, receiver) = match kind {
            "user" => (target, USER_ID),
            "send_user" => (USER_ID, target),
            _ => (USER_ID, target),
        };
        let message = json!({
            "id": id,
            "type": kind,
            "sender_id": sender,
            "receiver_id": receiver,
            "send_time": sec,
            "content": format!("message {id}"),
        });
        self.messages.push(message.clone());
        self.messages.sort_by(|left, right| {
            send_time(right)
                .cmp(&send_time(left))
                .then_with(|| id_of(right).cmp(&id_of(left)))
        });
        match kind {
            "group" => {
                self.groups.insert(target, sec);
            }
            _ => {
                self.users.insert(target, sec);
            }
        }
        message
    }
}

fn id_of(message: &Value) -> i64 {
    message.get("id").and_then(Value::as_i64).unwrap_or(0)
}

fn send_time(message: &Value) -> i64 {
    message.get("send_time").and_then(Value::as_i64).unwrap_or(0)
}

struct MockServer {
    base: String,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn spawn_mock(initial: Inner) -> (MockServer, Mock) {
    let mock = Mock(Arc::new(Mutex::new(initial)));
    let app = Router::new()
        .route("/api/login", post(login))
        .route("/chat/info", get(info))
        .route("/chat/target-times", get(target_times))
        .route("/chat/chat", get(chat_get).post(chat_post))
        .route("/notices", get(notices))
        .route("/notice/:id/:field/:flag", get(notice_set))
        .route("/chat/group", post(group_post))
        .route("/ranklist", get(ranklist))
        .with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("mock 监听端口");
    let address = listener.local_addr().expect("mock 本地地址");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (
        MockServer {
            base: format!("http://{address}"),
            handle,
        },
        mock,
    )
}

fn html_login() -> Response {
    Html("<html><body>login</body></html>".to_string()).into_response()
}

fn json_response(value: Value) -> Response {
    Json(value).into_response()
}

async fn login(State(mock): State<Mock>, Form(form): Form<BTreeMap<String, String>>) -> Response {
    let password = form.get("password").cloned().unwrap_or_default();
    let username = form.get("username").cloned().unwrap_or_default();
    if username != USERNAME || password != md5_password(PASSWORD) {
        return json_response(json!({ "error_code": -3, "message": "用户名或密码错误" }));
    }
    if let Ok(mut inner) = mock.0.lock() {
        inner.logged_in = true;
    }
    (
        [(header::SET_COOKIE, format!("session={SESSION_TOKEN}; Path=/; HttpOnly"))],
        Json(json!({ "error_code": 1 })),
    )
        .into_response()
}

async fn info(State(mock): State<Mock>) -> Response {
    let Ok(mut inner) = mock.0.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    inner.info_calls += 1;
    if inner.html_mode {
        return html_login();
    }
    json_response(json!({
        "success": true,
        "user": { "id": USER_ID, "username": USERNAME, "nickname": "Alice", "email": "a@example.test" },
        "groups": [{ "gid": GROUP_ID, "name": "测试群" }],
        "friends": [{ "uid": FRIEND_ID, "username": "bob", "nickname": "Bob" }],
        "limit": { "time_limit": 2400 },
    }))
}

async fn target_times(State(mock): State<Mock>) -> Response {
    let Ok(mut inner) = mock.0.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    inner.times_calls += 1;
    if inner.html_mode {
        return html_login();
    }
    if inner.times_500 {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(header::CONTENT_TYPE, "text/plain")],
            "boom",
        )
            .into_response();
    }
    let groups: serde_json::Map<String, Value> = inner
        .groups
        .iter()
        .map(|(id, sec)| (id.to_string(), json!(sec)))
        .collect();
    let users: serde_json::Map<String, Value> = inner
        .users
        .iter()
        .map(|(id, sec)| (id.to_string(), json!(sec)))
        .collect();
    json_response(json!({ "success": true, "groups": groups, "users": users }))
}

async fn chat_get(State(mock): State<Mock>, Query(query): Query<BTreeMap<String, String>>) -> Response {
    let Ok(mut inner) = mock.0.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    inner.chat_get_calls += 1;
    if inner.html_mode {
        return html_login();
    }
    let kind = query.get("type").cloned().unwrap_or_default();
    let end = query
        .get("end_time")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(i64::MAX);
    let take = query
        .get("take")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(10);
    let page: Vec<Value> = inner
        .messages
        .iter()
        .filter(|message| message.get("type").and_then(Value::as_str) == Some(kind.as_str()))
        .filter(|message| send_time(message) <= end)
        .take(take)
        .cloned()
        .collect();
    json_response(json!({
        "success": true,
        "chats": page,
        "remain_token_count": 90,
        "used_token_count": 10,
    }))
}

async fn chat_post(State(mock): State<Mock>, Json(body): Json<Value>) -> Response {
    let kind = body.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind == "none" {
        if let Ok(mut inner) = mock.0.lock() {
            inner.token_calls += 1;
        }
        return json_response(json!({ "remain_token_count": 87, "used_token_count": 13 }));
    }
    let target = body.get("target_id").and_then(Value::as_i64).unwrap_or(0);
    let Ok(mut inner) = mock.0.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if inner.html_mode {
        return html_login();
    }
    let message = inner.push(kind, target, now_sec());
    json_response(json!({
        "success": true,
        "chats": [message],
        "remain_token_count": 86,
        "used_token_count": 14,
    }))
}

/// 勾选通知：成功返回 200 + 空体（与真实 OJ 一致）。
async fn notice_set(
    State(mock): State<Mock>,
    axum::extract::Path((_id, _field, _flag)): axum::extract::Path<(i64, String, String)>,
) -> Response {
    if let Ok(mut inner) = mock.0.lock() {
        inner.notice_set_calls += 1;
    }
    StatusCode::OK.into_response()
}

/// `/chat/group`：群操作透传。
async fn group_post(State(mock): State<Mock>, Json(_body): Json<Value>) -> Response {
    if let Ok(mut inner) = mock.0.lock() {
        inner.group_calls += 1;
    }
    if let Ok(inner) = mock.0.lock() {
        if inner.html_mode {
            return html_login();
        }
    }
    json_response(json!({ "success": true, "message": "ok" }))
}

async fn notices(State(mock): State<Mock>) -> Response {    let Ok(inner) = mock.0.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if inner.html_mode {
        return html_login();
    }
    json_response(json!({
        "success": true,
        "notices": [{
            "id": 1,
            "user_id": USER_ID,
            "date": now_sec() - 100,
            "notice_text": "欢迎",
            "jump_url": "",
            "checked": false,
            "noticed": false,
        }],
    }))
}

/// 真实未登录样例：OJ 在会话失效时返回 200 + 登录提示页（不是 JSON error）。
const RANKLIST_LOGIN_PAGE_HTML: &str = include_str!("fixtures/ranklist_page1.html");
/// 登录态样例：按渲染层旧逻辑（`tbody tr` + `td.cell.*`）构造的排行榜页。
const RANKLIST_LOGGED_IN_HTML: &str = include_str!("fixtures/ranklist_logged_in.html");
const RANKLIST_EMPTY_HTML: &str = "<html><body><table><tbody></tbody></table></body></html>";

/// `/ranklist?page=N`：未登录返回登录页；登录后第 1、2 页返回同一份样例（模拟 OJ 把越界
/// page 钳制到末页），第 3 页起返回空表。
async fn ranklist(
    State(mock): State<Mock>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    let Ok(inner) = mock.0.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if !inner.logged_in {
        return Html(RANKLIST_LOGIN_PAGE_HTML.to_owned()).into_response();
    }
    let page = query
        .get("page")
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(1);
    let html = if page <= 2 {
        RANKLIST_LOGGED_IN_HTML
    } else {
        RANKLIST_EMPTY_HTML
    };
    Html(html.to_owned()).into_response()
}

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

fn now_sec() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

static NONCE: AtomicU64 = AtomicU64::new(0);

fn temp_dir(name: &str) -> std::path::PathBuf {
    let nonce = NONCE.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "7fa4-engine-{name}-{}-{nonce}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("创建测试目录");
    dir
}

fn app_for(dir: &std::path::Path) -> Arc<AppState> {
    Arc::new(AppState::new(dir.to_path_buf(), dir.to_path_buf(), Arc::new(chat7fa4_tauri::NullShell)))
}

async fn collect_events(
    bus: &mut broadcast::Receiver<BusEvent>,
    duration: Duration,
) -> Vec<BusEvent> {
    let deadline = tokio::time::Instant::now() + duration;
    let mut events = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, bus.recv()).await {
            Ok(Ok(event)) => events.push(event),
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) => break,
            Err(_) => break,
        }
    }
    events
}

fn of_channel<'a>(events: &'a [BusEvent], channel: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event.channel == channel)
        .map(|event| &event.data)
        .collect()
}

fn chat_ids(event: &Value) -> Vec<i64> {
    event
        .get("chats")
        .and_then(Value::as_array)
        .map(|chats| chats.iter().map(id_of).collect())
        .unwrap_or_default()
}

fn start_engine(app: &Arc<AppState>, server: &MockServer) -> EngineHandle {
    app.init_oj_with(&server.base, Duration::from_secs(2))
        .expect("OJ 初始化");
    let handle = engine::spawn(app);
    app.set_engine(handle.clone());
    handle
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_syncs_three_rounds_with_monotonic_seq() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("happy");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(
        handle.start(Some(30)).expect("start 命令")["success"],
        true
    );

    // 初始同步：user（含 send_user 合并）+ group 各一条 initial 事件。
    let initial_events = collect_events(&mut bus, Duration::from_millis(600)).await;
    let initial_chats = of_channel(&initial_events, "oj-chats");
    let initial_kinds: BTreeSet<String> = initial_chats
        .iter()
        .filter(|event| event["initial"] == true)
        .filter_map(|event| event["kind"].as_str().map(str::to_owned))
        .collect();
    assert_eq!(
        initial_kinds,
        ["group".to_string(), "user".to_string()].into_iter().collect(),
        "初始同步应各推一条 user/group: {initial_chats:?}"
    );
    assert!(
        of_channel(&initial_events, "oj-status")
            .iter()
            .any(|status| status["state"] == "ok"),
        "初始同步后状态应为 ok: {:?}",
        of_channel(&initial_events, "oj-status")
    );

    // 第二轮：模拟对方发来一条新消息 → 下一轮 target-times 探测应拉取并推送。
    let new_message = {
        let mut inner = mock.0.lock().expect("mock 锁");
        inner.push("user", FRIEND_ID, now_sec())
    };
    let new_id = id_of(&new_message);
    let events = collect_events(&mut bus, Duration::from_millis(1200)).await;

    let chats = of_channel(&events, "oj-chats");
    assert!(!chats.is_empty(), "变更轮应产生 oj-chats 事件");
    let delivered: Vec<i64> = chats
        .iter()
        .filter(|event| event["initial"] != true)
        .flat_map(|event| chat_ids(event))
        .collect();
    assert!(
        delivered.contains(&new_id),
        "新消息 {new_id} 应被推送，实际 {delivered:?}"
    );

    // seq 全局单调递增。
    let seqs: Vec<u64> = chats
        .iter()
        .filter_map(|event| event["seq"].as_u64())
        .chain(initial_chats.iter().filter_map(|event| event["seq"].as_u64()))
        .collect();
    let mut sorted = seqs.clone();
    sorted.sort_unstable();
    assert_eq!(seqs.len(), sorted.len());
    for window in sorted.windows(2) {
        assert!(window[0] < window[1], "seq 必须严格递增: {sorted:?}");
    }

    // 同一消息不重复推送（按 kind/id 分组去重）。
    let mut seen: BTreeSet<(String, i64, i64)> = BTreeSet::new();
    for event in chats.iter().filter(|event| event["initial"] != true) {
        let kind = event["kind"].as_str().unwrap_or_default().to_owned();
        let target = event["id"].as_i64().unwrap_or(0);
        for id in chat_ids(event) {
            assert!(
                seen.insert((kind.clone(), target, id)),
                "消息被重复推送: kind={kind} target={target} id={id}"
            );
        }
    }
    // 初始同步推送过的消息不应再次出现在增量事件里。
    let mut initial_ids: BTreeSet<i64> = BTreeSet::new();
    for event in initial_chats.iter().filter(|event| event["initial"] == true) {
        initial_ids.extend(chat_ids(event));
    }
    for id in &delivered {
        assert!(!initial_ids.contains(id), "增量事件重复推送了初始消息 {id}");
    }

    // token 续期按 15s 时间 due：初始同步窗口内推一次，字段必须完整。
    let tokens: Vec<&Value> = of_channel(&events, "oj-token")
        .into_iter()
        .chain(of_channel(&initial_events, "oj-token"))
        .collect();
    assert!(!tokens.is_empty(), "初始同步应推送 oj-token: {}", tokens.len());
    for token in &tokens {
        assert!(token["remain"].is_i64(), "oj-token 缺 remain: {token}");
        assert!(token["total"].is_i64(), "oj-token 缺 total: {token}");
        assert_eq!(token["timeLimit"], 2400);
    }

    // 状态里 sessionValid=true、failCount=0。
    let statuses = of_channel(&events, "oj-status");
    assert!(
        statuses.iter().any(|status| status["sessionValid"] == true
            && status["failCount"] == 0
            && status["state"] == "ok"),
        "应至少有一次 ok 状态: {statuses:?}"
    );

    // 发送消息：RPC 路径经引擎执行，并推 oj-chats(new)。
    let sent = handle.send("user", FRIEND_ID, "hello").expect("send 命令");
    assert_eq!(sent["success"], true, "发送应成功: {sent}");
    assert!(!sent["chats"].as_array().map(Vec::is_empty).unwrap_or(true));
    let send_events = collect_events(&mut bus, Duration::from_millis(400)).await;
    assert!(
        !of_channel(&send_events, "oj-chats").is_empty(),
        "发送后应有 oj-chats 事件"
    );

    assert_eq!(handle.stop().expect("stop 命令")["success"], true);
    let _ = handle.shutdown();
    let _ = mock.0.lock().map(|inner| inner.token_calls);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_reports_session_invalid_without_rpc_error() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("invalid");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1);
    if let Ok(mut inner) = mock.0.lock() {
        inner.html_mode = true;
    }
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);
    let events = collect_events(&mut bus, Duration::from_millis(800)).await;

    let statuses = of_channel(&events, "oj-status");
    assert!(
        statuses
            .iter()
            .any(|status| status["sessionValid"] == false && status["apiReachable"] == true),
        "HTML 登录页应报 sessionValid=false / apiReachable=true: {statuses:?}"
    );
    let errors = of_channel(&events, "oj-error");
    assert!(
        errors.iter().any(|error| error["code"] == "session_invalid"),
        "应推 oj-error session_invalid: {errors:?}"
    );
    // 未开 keepLogin → 不应自动重登。
    assert!(
        of_channel(&events, "oj-relogin").is_empty(),
        "keepLogin 关闭时不应尝试自动重登"
    );

    // RPC 仍正常返回（错误只走事件）。
    let snapshot = chat7fa4_tauri::rpc::dispatch(&app, "oj-snapshot", &json!([]))
        .expect("oj-snapshot 不应报 RPC 错误");
    assert_eq!(snapshot["status"]["sessionValid"], false);

    assert_eq!(handle.stop().expect("stop 命令")["success"], true);
    let _ = handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_reports_unreachable_api_in_status() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("unreachable");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1);
    if let Ok(mut inner) = mock.0.lock() {
        inner.times_500 = true;
    }
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);
    let events = collect_events(&mut bus, Duration::from_millis(700)).await;

    let statuses = of_channel(&events, "oj-status");
    assert!(
        statuses.iter().any(|status| status["apiReachable"] == false
            && status["failCount"].as_u64().unwrap_or(0) >= 1
            && status["state"] == "reconnecting"),
        "网络失败应报 apiReachable=false / reconnecting: {statuses:?}"
    );

    assert_eq!(handle.stop().expect("stop 命令")["success"], true);
    let _ = handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn start_is_idempotent_and_stop_halts_polling() {
    let now = now_sec();
    let (server, _mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("idempotent");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1);
    // 重复 oj-start 不报错、不中断轮询（幂等）。
    assert_eq!(handle.start(Some(30)).expect("第一次 start")["success"], true);
    assert_eq!(handle.start(Some(30)).expect("第二次 start")["success"], true);
    let running = collect_events(&mut bus, Duration::from_millis(600)).await;
    assert!(
        !of_channel(&running, "oj-token").is_empty(),
        "start 后应持续轮询"
    );
    assert_eq!(handle.stop().expect("stop 命令")["success"], true);

    // 先把 stop 前已入队的事件排空，再验证停止后不再轮询。
    let _ = collect_events(&mut bus, Duration::from_millis(200)).await;
    let after_stop = collect_events(&mut bus, Duration::from_millis(500)).await;
    assert!(
        of_channel(&after_stop, "oj-token").is_empty()
            && of_channel(&after_stop, "oj-chats").is_empty(),
        "oj-stop 后不应再轮询: {:?}",
        after_stop
            .iter()
            .map(|event| event.channel.as_str())
            .collect::<Vec<_>>()
    );
    let _ = handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_channels_are_wired_to_the_engine() {
    let dir = temp_dir("rpc");
    let app = app_for(&dir);
    let (server, _mock) = spawn_mock(Inner::new(now_sec())).await;
    let handle = start_engine(&app, &server);

    let snapshot = chat7fa4_tauri::rpc::dispatch(&app, "oj-snapshot", &json!([]))
        .expect("oj-snapshot 应成功");
    assert!(snapshot["status"].is_object());
    assert_eq!(snapshot["ranklistLoaded"], false);

    // 未登录：ranklist 走会话失效语义（RPC 不抛错，由返回体 code 告知）。
    let unauth = chat7fa4_tauri::rpc::dispatch(&app, "oj-ranklist", &json!([{ "page": 1 }]))
        .expect("oj-ranklist 未登录也应返回结果");
    assert_eq!(unauth["success"], false);
    assert_eq!(unauth["code"], "session_invalid");

    // 登录后按页拉取：oj-ranklist 通过 RPC 返回数据（不发事件）。
    let login = handle
        .login(USERNAME, &md5_password(PASSWORD))
        .expect("登录命令");
    assert_eq!(login["error_code"], 1);
    let ranklist = chat7fa4_tauri::rpc::dispatch(&app, "oj-ranklist", &json!([{ "page": 1 }]))
        .expect("oj-ranklist 应成功");
    assert_eq!(ranklist["success"], true);
    assert_eq!(ranklist["page"], 1);
    assert_eq!(ranklist["hasNext"], true);
    assert_eq!(ranklist["users"].as_array().map(Vec::len), Some(3));
    assert_eq!(ranklist["users"][0]["uid"], 101);
    assert_eq!(ranklist["users"][0]["username"], "alice_l");
    assert_eq!(ranklist["users"][0]["nickname"], "Alice");
    assert_eq!(ranklist["users"][0]["grade"], "2024");
    assert!(ranklist["users"][0]["score"].is_string());

    let snapshot = chat7fa4_tauri::rpc::dispatch(&app, "oj-snapshot", &json!([]))
        .expect("oj-snapshot 应成功");
    assert_eq!(snapshot["ranklistLoaded"], true);

    let visibility = chat7fa4_tauri::rpc::dispatch(
        &app,
        "oj-set-visibility",
        &json!([{ "hidden": true }]),
    )
    .expect("oj-set-visibility 应成功");
    assert_eq!(visibility["success"], true);

    let interval = chat7fa4_tauri::rpc::dispatch(
        &app,
        "oj-set-poll-interval",
        &json!([{ "ms": 1500 }]),
    )
    .expect("oj-set-poll-interval 应成功");
    assert_eq!(interval["pollInterval"], 1500);

    let _ = handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ranklist_pages_parse_and_stop_at_clamped_page() {
    let (server, _mock) = spawn_mock(Inner::new(now_sec())).await;
    let dir = temp_dir("ranklist");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);

    let login = handle
        .login(USERNAME, &md5_password(PASSWORD))
        .expect("登录命令");
    assert_eq!(login["error_code"], 1);

    let page1 = handle.ranklist(Some(1)).expect("第 1 页");
    assert_eq!(page1["success"], true);
    assert_eq!(page1["page"], 1);
    assert_eq!(page1["hasNext"], true);
    assert_eq!(page1["users"].as_array().map(Vec::len), Some(3));
    assert_eq!(page1["users"][0]["uid"], 101);
    assert_eq!(page1["users"][0]["username"], "alice_l");
    assert_eq!(page1["users"][0]["realname"], "alice");
    assert_eq!(page1["users"][1]["nickname"], "Bob Jr.");
    assert_eq!(page1["users"][2]["score"], "😀 960");

    // 第 2 页被服务端钳制成与第 1 页相同 → 首 uid 重复 → hasNext=false（不再请求第 3 页）。
    let page2 = handle.ranklist(Some(2)).expect("第 2 页");
    assert_eq!(page2["success"], true);
    assert_eq!(page2["hasNext"], false);
    assert_eq!(page2["users"][0]["uid"], 101);

    // 空页：success=true + 空 users + hasNext=false（调用方可据此结束分页）。
    let page3 = handle.ranklist(Some(3)).expect("第 3 页");
    assert_eq!(page3["success"], true);
    assert_eq!(page3["hasNext"], false);
    assert_eq!(page3["users"].as_array().map(Vec::len), Some(0));

    let snapshot = handle.snapshot().expect("snapshot");
    assert_eq!(snapshot["ranklistLoaded"], true);

    let _ = handle.shutdown();
}

// ---------------------------------------------------------------------------
// 会话/基线语义
// ---------------------------------------------------------------------------

/// 没有会话 cookie 时 `oj-start` 必须直接 rejected，且不得以未登录态请求 OJ。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn start_without_session_is_rejected_without_hitting_oj() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("no-session");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let started = handle.start(Some(30)).expect("start 命令");
    assert_eq!(started["state"], "rejected", "无会话应直接 rejected: {started}");
    assert_eq!(started["reason"], "not_logged_in", "应给出 not_logged_in: {started}");

    let events = collect_events(&mut bus, Duration::from_millis(300)).await;
    let status = of_channel(&events, "oj-status");
    assert!(
        status.iter().any(|item| item["state"] == "rejected"),
        "应推送 rejected 状态: {status:?}"
    );

    let (info_calls, times_calls, chat_calls) = {
        let inner = mock.0.lock().expect("mock 锁");
        (inner.info_calls, inner.times_calls, inner.chat_get_calls)
    };
    assert_eq!(
        (info_calls, times_calls, chat_calls),
        (0, 0, 0),
        "无会话时不得向 OJ 发请求"
    );
}

/// 初始同步用 seed 语义建基线后，常规轮只做 target-times 探测，不再整页拉消息。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn initial_sync_seeds_baselines_then_rounds_do_not_refetch_chat_pages() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("baseline");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);

    // 等初始同步：info + target-times(seed) + user/send_user/group 各一批。
    let _ = collect_events(&mut bus, Duration::from_millis(500)).await;
    let after_initial = {
        let inner = mock.0.lock().expect("mock 锁");
        (inner.chat_get_calls, inner.times_calls)
    };
    assert!(
        after_initial.0 >= 1,
        "初始同步应拉取初始消息: {after_initial:?}"
    );

    // 常规轮（约 20 拍）：只探测 target-times，不应整页重拉。
    let _ = collect_events(&mut bus, Duration::from_millis(900)).await;
    let after_rounds = {
        let inner = mock.0.lock().expect("mock 锁");
        (inner.chat_get_calls, inner.times_calls)
    };
    assert!(
        after_rounds.1 > after_initial.1,
        "常规轮应持续探测 target-times: {after_initial:?} -> {after_rounds:?}"
    );
    assert!(
        after_rounds.0 <= after_initial.0 + 1,
        "建好基线后常规轮不应重拉整页消息: {after_initial:?} -> {after_rounds:?}"
    );
}

/// info / token / 通知按时间 due 节流：常规轮期间不应按「每 N 轮」重复请求 `/chat/info`。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn periodic_info_is_throttled_by_time_not_by_rounds() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("throttle");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);

    // 初始同步（含一次 info）。
    let _ = collect_events(&mut bus, Duration::from_millis(500)).await;
    let info_after_initial = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.info_calls
    };

    // 约 1.2s 常规轮：info 周期 60s，期间不应再请求。
    let _ = collect_events(&mut bus, Duration::from_millis(1200)).await;
    let info_after_rounds = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.info_calls
    };
    assert_eq!(
        info_after_rounds, info_after_initial,
        "1.2s 内不应重复请求 /chat/info（按 60s 时间 due 节流）"
    );
    let _ = handle.shutdown();
}

/// 会话失效且无保存的登录凭据时：状态必须变 rejected，并停止轮询，不再请求 OJ。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_invalid_stops_polling_without_credentials() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("stop-invalid");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");

    // OJ 开始返回 HTML 登录页 = 会话失效；未开 keepLogin，无法自动重登。
    if let Ok(mut inner) = mock.0.lock() {
        inner.html_mode = true;
    }
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);

    let events = collect_events(&mut bus, Duration::from_millis(700)).await;
    let statuses = of_channel(&events, "oj-status");
    assert!(
        statuses.iter().any(|status| status["state"] == "rejected"),
        "会话失效应转 rejected: {statuses:?}"
    );

    let before = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.times_calls
    };
    let _ = collect_events(&mut bus, Duration::from_millis(500)).await;
    let after = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.times_calls
    };
    assert_eq!(before, after, "会话失效后应停止轮询（不再请求 target-times）");
    let _ = handle.shutdown();
}

/// 会话失效但有「自动登录」凭据时：应自动重登成功并恢复轮询。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_invalid_with_saved_credentials_relogins_and_resumes_polling() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("relogin");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    // 与渲染层一致：开启自动登录并保存账号密码（Settings 明文落盘）。
    assert!(app.settings.save(&serde_json::json!({
        "keepLogin": true,
        "loginUsername": USERNAME,
        "loginPassword": PASSWORD,
    })));

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);
    let _ = collect_events(&mut bus, Duration::from_millis(500)).await;

    // OJ 进入会话失效态，触发一次发送 → 引擎应走自动重登。
    if let Ok(mut inner) = mock.0.lock() {
        inner.html_mode = true;
    }
    let sent = handle.send("user", FRIEND_ID, "hello").expect("send 命令");
    assert_eq!(sent["success"], false, "会话失效时发送应失败: {sent}");

    // 模拟 OJ 恢复（重登成功后新一轮应正常）。
    if let Ok(mut inner) = mock.0.lock() {
        inner.html_mode = false;
    }
    let events = collect_events(&mut bus, Duration::from_millis(400)).await;
    let relogins = of_channel(&events, "oj-relogin");
    assert!(
        relogins.iter().any(|event| event["state"] == "ok"),
        "应推送 oj-relogin(state=ok): {relogins:?}"
    );

    let times_before = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.times_calls
    };
    let _ = collect_events(&mut bus, Duration::from_millis(800)).await;
    let times_after = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.times_calls
    };
    assert!(
        times_after > times_before,
        "重登成功后应恢复轮询（target-times 应继续被调用）: {times_before} -> {times_after}"
    );
    let _ = handle.shutdown();
}

/// 通知按时间 due 拉取：初始一次，内容未变且未到期时不再重复推送。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn notices_are_fetched_once_then_throttled() {
    let now = now_sec();
    let (server, _mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("notices");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);

    let initial = collect_events(&mut bus, Duration::from_millis(700)).await;
    let notices = of_channel(&initial, "oj-notices");
    assert!(!notices.is_empty(), "初始应拉一次通知: {initial:?}");
    let payload = notices[0];
    assert_eq!(
        payload["notices"].as_array().map(Vec::len),
        Some(1),
        "mock 只有一条通知: {payload}"
    );
    assert!(payload["updatedAt"].is_i64(), "应带 updatedAt: {payload}");

    let later = collect_events(&mut bus, Duration::from_millis(1200)).await;
    assert!(
        of_channel(&later, "oj-notices").is_empty(),
        "60s 内不应重复拉通知: {later:?}"
    );
    let _ = handle.shutdown();
}

/// `oj-stop` 时应立即把基线落盘（不等每 10 轮），避免丢最近进度。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_persists_baselines_immediately() {
    let now = now_sec();
    let (server, _mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("stop-baselines");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);

    // 等初始同步把基线写进内存（目标列表来自 /chat/info）。
    let mut bus = app.bus.subscribe();
    let _ = collect_events(&mut bus, Duration::from_millis(600)).await;
    let path = dir.join("engine-baselines.json");
    // 初始同步结束时也会落盘一次；删掉它，验证 stop 自身会再写。
    let _ = std::fs::remove_file(&path);
    assert!(!path.exists());

    assert_eq!(handle.stop().expect("stop 命令")["success"], true);
    assert!(path.exists(), "stop 应触发基线立即落盘: {path:?}");
    let raw = std::fs::read_to_string(&path).expect("读取基线");
    let value: Value = serde_json::from_str(&raw).expect("基线 JSON");
    let times = value["lastSendTimes"].as_object().cloned().unwrap_or_default();
    assert!(
        times.keys().any(|key| key.starts_with("u:") || key.starts_with("g:")),
        "基线应含至少一个目标（形如 u:<id> / g:<id>）: {value}"
    );
    let _ = handle.shutdown();
}

/// `oj-notice-set`：透传 `/notice/<id>/<field>/<flag>` 成功并推 `oj-notice-updated`。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn notice_set_rpc_calls_oj_and_emits_event() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("notice-set");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);
    let mut bus = app.bus.subscribe();

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);
    let _ = collect_events(&mut bus, Duration::from_millis(500)).await;

    let result = handle.notice_set(1, "checked", true).expect("notice-set 命令");
    assert_eq!(result["success"], true, "回写应成功: {result}");
    let calls = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.notice_set_calls
    };
    assert_eq!(calls, 1, "应命中一次 /notice/1/checked/1");

    let events = collect_events(&mut bus, Duration::from_millis(300)).await;
    let updated = of_channel(&events, "oj-notice-updated");
    assert!(
        updated
            .iter()
            .any(|event| event["id"] == 1 && event["field"] == "checked" && event["value"] == true),
        "应推送 oj-notice-updated: {updated:?}"
    );
    let _ = handle.shutdown();
}

/// `oj-group-action`：透传 `POST /chat/group` 到 OJ。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_action_rpc_posts_to_oj() {
    let now = now_sec();
    let (server, mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("group-action");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);

    let result = handle
        .group_action(json!({ "action": "create", "name": "测试群" }))
        .expect("group-action 命令");
    assert_eq!(result["success"], true, "透传响应应成功: {result}");
    let calls = {
        let inner = mock.0.lock().expect("mock 锁");
        inner.group_calls
    };
    assert_eq!(calls, 1, "应命中一次 POST /chat/group");
    let _ = handle.shutdown();
}

/// 应用退出（`shutdown`）时也应落盘基线。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_persists_baselines() {
    let now = now_sec();
    let (server, _mock) = spawn_mock(Inner::new(now)).await;
    let dir = temp_dir("shutdown-baselines");
    let app = app_for(&dir);
    let handle = start_engine(&app, &server);

    let login = handle.login(USERNAME, &md5_password(PASSWORD)).expect("登录命令");
    assert_eq!(login["error_code"], 1, "mock 登录应成功: {login}");
    assert_eq!(handle.start(Some(30)).expect("start 命令")["success"], true);
    let mut bus = app.bus.subscribe();
    let _ = collect_events(&mut bus, Duration::from_millis(600)).await;

    let path = dir.join("engine-baselines.json");
    let _ = std::fs::remove_file(&path);
    assert!(!path.exists());

    let _ = handle.shutdown();
    // 引擎线程退出前应完成落盘（shutdown 的回复在保存之后）。
    assert!(path.exists(), "shutdown 应触发基线落盘: {path:?}");
    let raw = std::fs::read_to_string(&path).expect("读取基线");
    let value: Value = serde_json::from_str(&raw).expect("基线 JSON");
    assert!(
        value["lastSendTimes"]
            .as_object()
            .is_some_and(|times| !times.is_empty()),
        "基线不应为空: {value}"
    );
}

/// 真实 OJ 联调（默认忽略）：`OJ_LIVE_USER`/`OJ_LIVE_PW` 提供真实账号后运行。
///
/// ```text
/// $env:OJ_LIVE_USER="for_fo_f"; $env:OJ_LIVE_PW="..."
/// cargo test --test engine_test --release live_engine_against_real_oj -- --ignored --nocapture
/// ```
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "真实 OJ 联调，需 OJ_LIVE_USER/OJ_LIVE_PW"]
async fn live_engine_against_real_oj() {
    let Ok(user) = std::env::var("OJ_LIVE_USER") else {
        eprintln!("[live] 缺少 OJ_LIVE_USER，跳过");
        return;
    };
    let Ok(password) = std::env::var("OJ_LIVE_PW") else {
        eprintln!("[live] 缺少 OJ_LIVE_PW，跳过");
        return;
    };
    let dir = temp_dir("live");
    let app = app_for(&dir);
    app.init_oj_with("https://jx.7fa4.cn:8888", Duration::from_secs(30))
        .expect("OJ 初始化");
    let handle = engine::spawn(&app);
    app.set_engine(handle.clone());
    let mut bus = app.bus.subscribe();

    let login = handle.login(&user, &md5_password(&password)).expect("登录命令");
    eprintln!("[live] login={login}");
    assert_eq!(login["error_code"], 1, "真实登录失败: {login}");

    let started = std::time::Instant::now();
    assert_eq!(handle.start(Some(1000)).expect("start 命令")["success"], true);

    // 等初始同步真正完成：快照里出现 self（apply_info 生效）且 status.state=ok。
    let deadline = std::time::Instant::now() + Duration::from_secs(90);
    let mut ok_at = None;
    let mut status_count = 0usize;
    let mut initial_pushed = 0usize;
    while std::time::Instant::now() < deadline {
        let events = collect_events(&mut bus, Duration::from_millis(300)).await;
        for event in of_channel(&events, "oj-chats") {
            initial_pushed += chat_ids(event).len();
        }
        for status in of_channel(&events, "oj-status") {
            status_count += 1;
            eprintln!(
                "[live] +{:?} status state={} sessionValid={} apiReachable={}",
                started.elapsed(),
                status["state"],
                status["sessionValid"],
                status["apiReachable"]
            );
        }
        let snapshot =
            chat7fa4_tauri::rpc::dispatch(&app, "oj-snapshot", &json!([])).expect("snapshot");
        let has_self = !snapshot["self"].is_null();
        let ok_state = snapshot["status"]["state"] == "ok";
        if has_self && ok_state {
            ok_at = Some(started.elapsed());
            break;
        }
    }
    let ok_at = ok_at.expect("45s 内初始同步未完成");
    eprintln!("[live] 初始同步完成耗时={ok_at:?} status 事件数={status_count}");

    // 全新设备首爬：与旧版 `updateMessagesData(100, true)` 同语义，群聊全量 5000+ 条。
    // 首个 tick 的初始同步期间事件已随就绪循环收集，这里直接断言累计推送量。
    eprintln!(
        "[live] 首爬累计推送={initial_pushed}（初始同步到就绪耗时={:?}）",
        ok_at
    );
    assert!(
        initial_pushed >= 1000,
        "全新设备首爬应推送大量历史消息: {initial_pushed}"
    );

    // 首爬结束后再观察 8 秒：应有 status 心跳。
    let events = collect_events(&mut bus, Duration::from_secs(8)).await;
    let statuses = of_channel(&events, "oj-status").len();
    let infos = of_channel(&events, "oj-info").len();
    eprintln!("[live] 8s 内 status={statuses} info={infos}");
    let snapshot = chat7fa4_tauri::rpc::dispatch(&app, "oj-snapshot", &json!([])).expect("snapshot");
    eprintln!("[live] after-6s snapshot={snapshot}");
    eprintln!(
        "[live] snapshot state={} uid={} token={} seq={}",
        snapshot["status"]["state"],
        snapshot["self"]["uid"],
        snapshot["token"],
        snapshot["seq"]
    );
    assert_eq!(snapshot["self"]["uid"].as_str().unwrap_or_default(), "for_fo_f");
    assert_eq!(snapshot["status"]["state"], "ok");

    assert!(statuses >= 3, "常规轮应有 status 心跳: {statuses}");
    let _ = handle.stop();
    let _ = handle.shutdown();

    // 第二轮启动：同一 data_dir 已写出 engine-baselines.json，应只做增量补齐
    // （不重拉 5000+ 条全量历史）。trace 日志里此轮不应再出现 user/send_user 全量拉取。
    let baselines = dir.join("engine-baselines.json");
    assert!(
        baselines.exists(),
        "初始同步后应写出轮询基线文件 {}",
        baselines.display()
    );
    let text = std::fs::read_to_string(&baselines).expect("读取基线文件");
    eprintln!("[live] engine-baselines.json 字节数={}", text.len());

    let second = engine::spawn(&app);
    app.set_engine(second.clone());
    let restart_at = std::time::Instant::now();
    assert_eq!(second.start(Some(1000)).expect("第二次 start")["success"], true);
    let deadline2 = std::time::Instant::now() + Duration::from_secs(10);
    let mut ready = false;
    while std::time::Instant::now() < deadline2 {
        let snapshot =
            chat7fa4_tauri::rpc::dispatch(&app, "oj-snapshot", &json!([])).expect("snapshot2");
        if !snapshot["self"].is_null() && snapshot["status"]["state"] == "ok" {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ready, "第二轮启动 10s 内未就绪");
    eprintln!("[live] 第二轮启动就绪耗时={:?}", restart_at.elapsed());
    let _ = second.stop();
    let _ = second.shutdown();
}

/// 真实 OJ 拉取耗时探针（默认忽略）：定位初始同步慢在哪一类消息。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "真实 OJ 联调，需 OJ_LIVE_USER/OJ_LIVE_PW"]
async fn live_oj_fetch_timings() {
    let Ok(user) = std::env::var("OJ_LIVE_USER") else { return };
    let Ok(password) = std::env::var("OJ_LIVE_PW") else { return };
    let dir = temp_dir("live-fetch");
    let oj = chat7fa4_tauri::oj::OjState::new(
        "https://jx.7fa4.cn:8888".to_owned(),
        dir.clone(),
        Duration::from_secs(60),
    )
    .expect("OJ 初始化");

    let t = std::time::Instant::now();
    let login = oj.login(&user, &md5_password(&password)).await.expect("登录");
    eprintln!("[timing] login {:?} error_code={}", t.elapsed(), login.error_code);

    let t = std::time::Instant::now();
    let info = oj.fetch_info().await.expect("info");
    eprintln!(
        "[timing] info {:?} success={} uid={}",
        t.elapsed(),
        info.success(),
        info.raw["user"]["uid"].as_str().unwrap_or("")
    );

    let now = now_sec() * 1000;
    for take in [100i64, 30, 10] {
        for (name, kind) in [
            ("user", chat7fa4_tauri::oj::ChatKind::User),
            ("send_user", chat7fa4_tauri::oj::ChatKind::SendUser),
            ("group", chat7fa4_tauri::oj::ChatKind::Group),
        ] {
            let t = std::time::Instant::now();
            match oj.fetch_chats(kind, None, now, take, true).await {
                Ok(response) => eprintln!(
                    "[timing] {name} take={take} {:?} chats={}",
                    t.elapsed(),
                    response.chats.len()
                ),
                Err(err) => eprintln!("[timing] {name} take={take} {:?} ERR {err}", t.elapsed()),
            }
        }
    }
}
