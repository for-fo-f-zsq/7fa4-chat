//! OJ 轮询引擎（P3）：独立线程 + `current_thread` tokio runtime。
//!
//! 设计依据 `docs/RUST-ENGINE.md` §1.3/§2/§3：
//! - 引擎不跑在 axum runtime 上，RPC 线程（`spawn_blocking`）只通过命令通道请求，
//!   不 `block_on`；
//! - 引擎不写 `data.db`，所有对外通知都走 `AppState::publish`（SSE）；
//! - 会话失效等错误不抛 RPC 错误，而是走 `oj-status` / `oj-error` 事件。
//!
//! 线程生命周期：`spawn` 启动后一直存活；空闲（未 `oj-start`）时阻塞在命令通道上，
//! 每轮 tick 的等待用 `tokio::select!` 与命令接收同时进行。

mod events;
mod scheduler;
mod state;
mod status;
mod sync;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::sync::mpsc::{self as tokio_mpsc, UnboundedReceiver, UnboundedSender};

use crate::oj::{fetch_notices, fetch_ranklist_page, set_notice_field, ChatKind, InfoResponse};
use crate::state::AppState;
use state::{Engine, FastShared};

/// `oj-send` 的服务端超时是 60s，命令超时留出余量。
const CALL_TIMEOUT: Duration = Duration::from_secs(90);

/// 引擎线程名（日志与排障用）。
const THREAD_NAME: &str = "7fa4-oj-engine";

/// 单次循环里最多连续处理多少条命令，超过就让出一轮 tick。
///
/// 否则渲染层短时间连发命令（例如排行榜逐页抓取）会因 `select!` 的 `biased`
/// 永远抢占 tick 分支，导致轮询停摆、`oj-status.lastSyncAt` 不再推进。
const MAX_COMMANDS_PER_ITER: usize = 24;

/// 快通道补拉 `/chat/info` 的去抖时间戳（毫秒）：多成员群操作连续成功时只补一次。
static LAST_INFO_REFRESH_MS: AtomicI64 = AtomicI64::new(0);

/// RPC 线程 → 引擎线程的命令。
pub enum Command {
    Start { poll_interval_ms: Option<u64> },
    Stop,
    SetVisibility { hidden: bool },
    SetPollInterval { ms: u64 },
    Login { username: String, md5pwd: String },
    Logout,
    Snapshot,
    /// 主动拉一次 `/chat/info`（首屏 / 重连时用，返回 OJ 原始 info 对象）。
    Info,
    FetchChats {
        kind: String,
        cid: Option<i64>,
        end_ms: Option<i64>,
        take: Option<i64>,
        allow_page: bool,
    },
    Send { kind: String, cid: i64, content: String },
    RefreshToken,
    NoticeSet { id: i64, field: String, value: bool },
    NoticesFetch { silent: bool },
    Reconnect,
    /// 按页拉取 `/ranklist`（`page` 从 1 开始，缺省 1）。
    Ranklist { page: Option<u32> },
    /// 群管理操作：透传 `POST /chat/group` 的请求体。
    GroupAction { body: Value },
    /// 好友操作：`POST /user/:uid/friend/json`。
    Friends { uid: i64, q: String },
    /// 并发快通道拿到 `/chat/info` 后异步同步进 Engine 状态。
    SyncInfo(InfoResponse),
    /// 并发快通道遇到会话失效时通知 Engine 触发状态机与自动重登。
    SessionInvalid { scope: String, message: String },
    /// 仅测试 / 退出用：引擎回复后退出线程。
    Shutdown,
}

/// 一条命令 + 回复通道。
struct Envelope {
    command: Command,
    reply: mpsc::Sender<Result<Value, String>>,
}

/// 引擎句柄：可克隆，RPC 线程用它同步取结果（带超时的阻塞等待）。
#[derive(Clone)]
pub struct EngineHandle {
    tx: UnboundedSender<Envelope>,
    /// 交互式命令快通道：在独立 tokio 任务上并发执行，不被 `tick()` / `run_initial_sync()` 阻塞。
    fast_tx: UnboundedSender<Envelope>,
}

impl EngineHandle {
    fn request_on(sender: &UnboundedSender<Envelope>, command: Command) -> Result<Value, String> {
        let (reply, receiver) = mpsc::channel();
        sender
            .send(Envelope { command, reply })
            .map_err(|_| "OJ 引擎线程已退出".to_owned())?;
        match receiver.recv_timeout(CALL_TIMEOUT) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => Err("OJ 引擎响应超时".to_owned()),
            Err(RecvTimeoutError::Disconnected) => Err("OJ 引擎线程已退出".to_owned()),
        }
    }

    fn request(&self, command: Command) -> Result<Value, String> {
        Self::request_on(&self.tx, command)
    }

    fn request_fast(&self, command: Command) -> Result<Value, String> {
        Self::request_on(&self.fast_tx, command)
    }

    pub fn start(&self, poll_interval_ms: Option<u64>) -> Result<Value, String> {
        self.request(Command::Start { poll_interval_ms })
    }

    pub fn stop(&self) -> Result<Value, String> {
        self.request(Command::Stop)
    }

    pub fn set_visibility(&self, hidden: bool) -> Result<Value, String> {
        self.request(Command::SetVisibility { hidden })
    }

    pub fn set_poll_interval(&self, ms: u64) -> Result<Value, String> {
        self.request(Command::SetPollInterval { ms })
    }

    pub fn login(&self, username: &str, md5pwd: &str) -> Result<Value, String> {
        self.request(Command::Login {
            username: username.to_owned(),
            md5pwd: md5pwd.to_owned(),
        })
    }

    pub fn logout(&self) -> Result<Value, String> {
        self.request(Command::Logout)
    }

    pub fn snapshot(&self) -> Result<Value, String> {
        self.request(Command::Snapshot)
    }

    /// 主动请求一次 `/chat/info`（首屏用），返回 OJ 原始 info 对象。
    pub fn info(&self) -> Result<Value, String> {
        self.request_fast(Command::Info)
    }

    pub fn fetch_chats(
        &self,
        kind: &str,
        cid: Option<i64>,
        end_ms: Option<i64>,
        take: Option<i64>,
        allow_page: bool,
    ) -> Result<Value, String> {
        self.request_fast(Command::FetchChats {
            kind: kind.to_owned(),
            cid,
            end_ms,
            take,
            allow_page,
        })
    }

    pub fn send(&self, kind: &str, cid: i64, content: &str) -> Result<Value, String> {
        self.request_fast(Command::Send {
            kind: kind.to_owned(),
            cid,
            content: content.to_owned(),
        })
    }

    pub fn refresh_token(&self) -> Result<Value, String> {
        self.request_fast(Command::RefreshToken)
    }

    pub fn notice_set(&self, id: i64, field: &str, value: bool) -> Result<Value, String> {
        self.request_fast(Command::NoticeSet {
            id,
            field: field.to_owned(),
            value,
        })
    }

    pub fn notices_fetch(&self, silent: bool) -> Result<Value, String> {
        self.request_fast(Command::NoticesFetch { silent })
    }

    pub fn reconnect(&self) -> Result<Value, String> {
        self.request(Command::Reconnect)
    }

    /// `oj-ranklist {page?}`：拉取并解析一页排行榜（RPC 返回数据，不发事件）。
    pub fn ranklist(&self, page: Option<u32>) -> Result<Value, String> {
        self.request_fast(Command::Ranklist { page })
    }

    /// `oj-group-action {body}`：透传一次群管理操作。
    pub fn group_action(&self, body: Value) -> Result<Value, String> {
        self.request_fast(Command::GroupAction { body })
    }

    /// `oj-friends {uid, q}`：好友操作（`POST /user/:uid/friend/json`）。
    pub fn friends(&self, uid: i64, q: &str) -> Result<Value, String> {
        self.request_fast(Command::Friends {
            uid,
            q: q.to_owned(),
        })
    }

    /// 测试 / 退出：让引擎线程处理完回复后退出。
    pub fn shutdown(&self) -> Result<Value, String> {
        self.request(Command::Shutdown)
    }
}

/// 启动引擎线程（幂等调用请由 `AppState::init_engine` 保证）。
pub fn spawn(app: &Arc<AppState>) -> EngineHandle {
    let (tx, rx) = tokio_mpsc::unbounded_channel();
    let (fast_tx, fast_rx) = tokio_mpsc::unbounded_channel();
    let weak: Weak<AppState> = Arc::downgrade(app);
    let main_tx = tx.clone();
    let builder = std::thread::Builder::new().name(THREAD_NAME.to_owned());
    match builder.spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(err) => {
                tracing::error!(error = %err, "OJ 引擎 runtime 创建失败");
                return;
            }
        };
        let shared = Arc::new(FastShared::new());
        runtime.block_on(async move {
            tokio::spawn(run_fast_commands(
                weak.clone(),
                fast_rx,
                main_tx,
                Arc::clone(&shared),
            ));
            run(weak, rx, shared).await;
        });
    }) {
        Ok(_) => tracing::info!("OJ 引擎线程已启动"),
        Err(err) => tracing::error!(error = %err, "OJ 引擎线程启动失败"),
    }
    EngineHandle { tx, fast_tx }
}

async fn run_fast_commands(
    app: Weak<AppState>,
    mut fast_rx: UnboundedReceiver<Envelope>,
    main_tx: UnboundedSender<Envelope>,
    shared: Arc<FastShared>,
) {
    while let Some(envelope) = fast_rx.recv().await {
        let app = app.clone();
        let main_tx = main_tx.clone();
        let shared = Arc::clone(&shared);
        tokio::spawn(async move {
            let result = match app.upgrade() {
                Some(app) => execute_fast(&app, &main_tx, &shared, envelope.command).await,
                None => Err("应用状态已释放".to_owned()),
            };
            let _ = envelope.reply.send(result);
        });
    }
}

async fn execute_fast(
    app: &Arc<AppState>,
    main_tx: &UnboundedSender<Envelope>,
    shared: &FastShared,
    command: Command,
) -> Result<Value, String> {
    let Some(oj) = app.oj() else {
        return Ok(json!({
            "success": false,
            "reason": "oj_not_initialized",
            "message": "OJ 状态未初始化",
        }));
    };
    let sync_info_to_engine = |info: InfoResponse| {
        let (reply, _rx) = mpsc::channel();
        let _ = main_tx.send(Envelope {
            command: Command::SyncInfo(info),
            reply,
        });
    };
    let notify_session_invalid = |scope: &str, message: &str| {
        let (reply, _rx) = mpsc::channel();
        let _ = main_tx.send(Envelope {
            command: Command::SessionInvalid {
                scope: scope.to_owned(),
                message: message.to_owned(),
            },
            reply,
        });
    };
    let spawn_info_refresh = || {
        // 多成员群操作会连续成功触发，按 600ms 去抖：只补一次 /chat/info，
        // 避免「一次操作 N 个成员」变成 N 次 info 请求打爆 OJ。
        let now = now_ms();
        if now - LAST_INFO_REFRESH_MS.load(Ordering::Relaxed) < 600 {
            return;
        }
        LAST_INFO_REFRESH_MS.store(now, Ordering::Relaxed);
        let app = Arc::clone(app);
        let client = Arc::clone(&oj.client);
        let main_tx = main_tx.clone();
        tokio::spawn(async move {
            if let Ok(info) = crate::oj::info::fetch_info(client.as_ref()).await {
                events::info(&app, info.raw());
                let (reply, _rx) = mpsc::channel();
                let _ = main_tx.send(Envelope {
                    command: Command::SyncInfo(info),
                    reply,
                });
            }
        });
    };
    match command {
        Command::GroupAction { body } => {
            match crate::oj::group::post_group(oj.client.as_ref(), &body).await {
                Ok(value) => {
                    if value.get("success").and_then(Value::as_bool) == Some(true) {
                        spawn_info_refresh();
                    }
                    Ok(value)
                }
                Err(err) if err.needs_relogin() => {
                    notify_session_invalid("group", &err.to_string());
                    Ok(json!({ "success": false, "err": { "message": err.to_string() } }))
                }
                Err(err) => Ok(json!({ "success": false, "err": { "message": err.to_string() } })),
            }
        }
        Command::Friends { uid, q } => match oj.client.post_friend(uid, &q).await {
            Ok(value) => {
                if value.get("success").and_then(Value::as_bool) == Some(true) {
                    spawn_info_refresh();
                }
                Ok(value)
            }
            Err(err) if err.needs_relogin() => {
                notify_session_invalid("friends", &err.to_string());
                Ok(json!({ "success": false, "err": { "message": err.to_string() } }))
            }
            Err(err) => Ok(json!({ "success": false, "err": { "message": err.to_string() } })),
        },
        Command::Info => match crate::oj::info::fetch_info(oj.client.as_ref()).await {
            Ok(info) => {
                events::info(app, info.raw());
                let raw = info.raw().clone();
                sync_info_to_engine(info);
                Ok(raw)
            }
            Err(err) if err.needs_relogin() => {
                notify_session_invalid("info", &err.to_string());
                Ok(json!({ "success": false, "message": err.to_string() }))
            }
            Err(err) => Ok(json!({ "success": false, "message": err.to_string() })),
        },
        Command::Send { kind, cid, content } => {
            let kind = match ChatKind::parse(&kind) {
                Ok(k) => k,
                Err(err) => return Ok(json!({ "success": false, "message": err.to_string() })),
            };
            if cid <= 0 {
                return Ok(json!({ "success": false, "message": "会话 id 无效" }));
            }
            match oj.send_chat(kind, cid, &content).await {
                Ok(response) => {
                    if !response.success() {
                        return Ok(json!({
                            "success": false,
                            "message": response.message().unwrap_or("发送失败").to_owned(),
                        }));
                    }
                    let chats: Vec<Value> = response
                        .raw()
                        .get("chats")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let seq = shared.next_seq();
                    events::chats(app, seq, kind.as_str(), cid, &chats, "new", false, None);
                    let time_limit = shared.time_limit.load(Ordering::Relaxed);
                    let token = response.token();
                    if let Some(token) = &token {
                        events::token(app, token.remain, token.total, time_limit);
                    }
                    Ok(json!({
                        "success": true,
                        "chats": chats,
                        "token": token.map(|t| state::token_json(t.remain, t.total, time_limit)),
                    }))
                }
                Err(err) => {
                    if err.needs_relogin() {
                        notify_session_invalid("send", &err.to_string());
                    }
                    Ok(json!({ "success": false, "message": err.to_string() }))
                }
            }
        }
        Command::RefreshToken => {
            let time_limit = shared.time_limit.load(Ordering::Relaxed);
            match oj.refresh_token().await {
                Ok(token) => {
                    events::token(app, token.remain, token.total, time_limit);
                    Ok(state::token_json(token.remain, token.total, time_limit))
                }
                Err(err) => {
                    if err.needs_relogin() {
                        notify_session_invalid("send", &err.to_string());
                    }
                    Ok(json!({ "success": false, "message": err.to_string() }))
                }
            }
        }
        Command::FetchChats {
            kind,
            cid,
            end_ms,
            take,
            allow_page,
        } => {
            let kind = match ChatKind::parse(&kind) {
                Ok(k) => k,
                Err(err) => return Ok(json!({ "success": false, "message": err.to_string() })),
            };
            let cid_number = cid.unwrap_or(0);
            let cid_option = (cid_number > 0).then_some(cid_number);
            let end = end_ms.filter(|ms| *ms > 0).unwrap_or_else(now_ms);
            let take = take.filter(|value| *value > 0).unwrap_or(10).min(100);
            match oj.fetch_chats(kind, cid_option, end, take, allow_page).await {
                Ok(response) => {
                    let seq = shared.next_seq();
                    events::chats(app, seq, kind.as_str(), cid_number, &response.chats, "older", false, None);
                    Ok(json!({
                        "success": true,
                        "chats": response.chats,
                        "oldestSendTime": response.oldest_send_time,
                        "hasMore": response.has_more,
                    }))
                }
                Err(err) => {
                    if err.needs_relogin() {
                        notify_session_invalid("chats", &err.to_string());
                    }
                    Ok(json!({ "success": false, "message": err.to_string() }))
                }
            }
        }
        Command::NoticeSet { id, field, value } => {
            match set_notice_field(oj.client.as_ref(), id, &field, value).await {
                Ok(()) => {
                    events::notice_updated(app, id, &field, value);
                    Ok(json!({ "success": true }))
                }
                Err(err) => {
                    if err.needs_relogin() {
                        notify_session_invalid("notices", &err.to_string());
                    }
                    Ok(json!({ "success": false, "message": err.to_string() }))
                }
            }
        }
        Command::NoticesFetch { silent: _ } => match fetch_notices(oj.client.as_ref()).await {
            Ok(notices) => Ok(json!({ "success": true, "notices": notices })),
            Err(err) => Ok(json!({
                "success": false,
                "notices": [],
                "message": err.to_string(),
            })),
        },
        Command::Ranklist { page } => {
            const MAX_RANKLIST_PAGES: u32 = 200;
            let page = page.unwrap_or(1).max(1);
            if page > MAX_RANKLIST_PAGES {
                return Ok(json!({
                    "success": true,
                    "users": [],
                    "page": page,
                    "hasNext": false,
                }));
            }
            if page == 1 {
                if let Ok(mut seen) = shared.ranklist_seen_first_uids.lock() {
                    seen.clear();
                }
            }
            match fetch_ranklist_page(oj.client.as_ref(), page).await {
                Ok(result) => {
                    let first_uid = result.users.first().map(|u| u.uid);
                    let duplicated = match first_uid {
                        Some(uid) => shared
                            .ranklist_seen_first_uids
                            .lock()
                            .map(|mut seen| {
                                let inserted = seen.insert(uid);
                                page > 1 && !inserted
                            })
                            .unwrap_or(false),
                        None => false,
                    };
                    if page == 1 && !result.users.is_empty() {
                        shared.ranklist_loaded.store(true, Ordering::Relaxed);
                        let mut snap = app.engine_snapshot();
                        if let Some(obj) = snap.as_object_mut() {
                            obj.insert("ranklistLoaded".to_string(), json!(true));
                            app.set_engine_snapshot(snap);
                        }
                    }
                    let has_next = !duplicated
                        && !result.users.is_empty()
                        && page < MAX_RANKLIST_PAGES
                        && result.page >= page;
                    let users: Vec<Value> = result.users.iter().map(|u| u.to_json()).collect();
                    Ok(json!({
                        "success": true,
                        "users": users,
                        "page": result.page,
                        "hasNext": has_next,
                    }))
                }
                Err(err) if err.needs_relogin() => {
                    notify_session_invalid("ranklist", &err.to_string());
                    Ok(json!({
                        "success": false,
                        "code": "session_invalid",
                        "message": err.to_string(),
                    }))
                }
                Err(err) => Ok(json!({
                    "success": false,
                    "code": "bad_response",
                    "message": err.to_string(),
                })),
            }
        }
        _ => Err("不支持的并发命令".to_owned()),
    }
}

async fn run(app: Weak<AppState>, mut rx: UnboundedReceiver<Envelope>, shared: Arc<FastShared>) {
    let mut engine = Engine::new(shared);
    let mut next_tick: Option<Instant> = None;
    // 本轮（自上次 tick 以来）已连续处理的命令数：达到上限就强行让出一轮 tick，
    // 避免 `biased` 的 select 被命令通道长期抢占（见 MAX_COMMANDS_PER_ITER）。
    let mut commands_since_tick: usize = 0;
    loop {
        let Some(deadline) = next_tick else {
            // 空闲：没有轮询任务时阻塞等命令。
            let Some(envelope) = rx.recv().await else {
                return;
            };
            if dispatch(&mut engine, &app, envelope).await {
                return;
            }
            refresh_snapshot(&app, &engine);
            if engine.running {
                next_tick = Some(Instant::now());
            }
            continue;
        };
        let budget_exhausted = commands_since_tick >= MAX_COMMANDS_PER_ITER;
        let tick_at = if budget_exhausted {
            Instant::now()
        } else {
            deadline
        };
        tokio::select! {
            biased;
            envelope = rx.recv(), if !budget_exhausted => {
                let Some(envelope) = envelope else {
                    return;
                };
                commands_since_tick += 1;
                if dispatch(&mut engine, &app, envelope).await {
                    return;
                }
                refresh_snapshot(&app, &engine);
                if !engine.running {
                    next_tick = None;
                } else if engine.force_tick {
                    engine.force_tick = false;
                    next_tick = Some(Instant::now());
                }
            }
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(tick_at)) => {
                let Some(app) = app.upgrade() else {
                    return;
                };
                commands_since_tick = 0;
                if engine.running {
                    let tick_started = Instant::now();
                    engine.tick(&app).await;
                    let tick_ms = tick_started.elapsed().as_millis() as u64;
                    if tick_ms >= 1500 {
                        tracing::warn!(
                            tick_ms,
                            changes = engine.tick_changes,
                            pulled = engine.tick_pulled,
                            "engine tick 偏慢（会拖慢排队命令）"
                        );
                    }
                    app.set_engine_snapshot(engine.snapshot());
                }
                next_tick = if engine.running {
                    Some(Instant::now() + engine.next_delay())
                } else {
                    None
                };
            }
        }
    }
}

/// 把引擎当前状态写入 `AppState` 缓存，`oj-snapshot` RPC 直接读缓存，
/// 不必排到轮询 tick 后面（真实账号 1196 个会话时单轮同步可达数秒，排队会 RPC 超时）。
fn refresh_snapshot(app: &Weak<AppState>, engine: &Engine) {
    if let Some(app) = app.upgrade() {
        app.set_engine_snapshot(engine.snapshot());
    }
}

/// 处理命令；返回 true 表示引擎应退出。
async fn dispatch(engine: &mut Engine, app: &Weak<AppState>, envelope: Envelope) -> bool {
    if matches!(&envelope.command, Command::Shutdown) {
        // 应用退出前落盘基线（与 `oj-stop` 同语义），避免丢最近 10 轮内的进度。
        if let Some(app) = app.upgrade() {
            engine.save_baselines(&app);
        }
        let _ = envelope.reply.send(Ok(json!({ "success": true })));
        return true;
    }
    let result = match app.upgrade() {
        Some(app) => {
            let result = engine.handle_command(&app, envelope.command).await;
            // 命令返回前先把快照刷进 `AppState` 缓存：RPC 线程拿到回复后立刻再查
            // `oj-snapshot` 时，读到的必须是这条命令生效后的状态（否则 ranklistLoaded
            // 之类的字段会晚一拍）。
            app.set_engine_snapshot(engine.snapshot());
            result
        }
        None => Err("应用状态已释放".to_owned()),
    };
    let _ = envelope.reply.send(result);
    false
}

/// 当前毫秒时间戳。
pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
