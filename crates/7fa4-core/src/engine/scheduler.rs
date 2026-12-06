//! 轮询调度（docs/RUST-ENGINE.md §1.3）：一轮 tick 的步骤、RPC 命令处理、自动重登。
//!
//! 一轮 tick 的顺序与渲染层 `startInfoLoop` 一致：
//! 1. `target-times` 探测（失败 → 状态机/重登）；
//! 2. 对变更会话做增量拉取，并登记回补；
//! 3. 回补最多 3 个会话；
//! 4. 按时间 due 刷新 `/chat/info`（60s，连续失败立即重试）；
//! 5. `POST /chat/chat {"type":"none"}` 续 token（按时间 due，15s）；
//! 6. 拉通知（按时间 due，60s；失败达阈值后暂停）。
//!
//! 初始同步（`pending_initial`）单独一轮：info → target-times 建基线 → user/send_user/group
//! 各拉 100 条并推 `oj-chats{initial:true}`。

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::events;
use super::state::{self, token_pair, Engine, BACKFILL_BUDGET, DEFAULT_POLL_MS};
use super::status::{self, FAIL_COUNT_THRESHOLD};
use super::sync::{self, Change, Pulled};
use super::{now_ms, Command};
use crate::oj::auth::{
    self, md5_password, AUTO_RELOGIN_COOLDOWN_MS, AUTO_RELOGIN_REJECT_COOLDOWN_MS, LOGIN_ERR_NETWORK,
};
use crate::oj::info::fetch_info;
use crate::oj::messages::{fetch_chats_streaming};
use crate::oj::notices::{fetch_notices, set_notice_field};
use crate::oj::ranklist::fetch_ranklist_page;
use crate::oj::{ChatKind, InfoResponse, OjError, OjState, TargetTimes};
use crate::state::AppState;

/// 初始同步每类会话拉取条数（渲染层 `updateMessagesData(100)`）。
const INITIAL_TAKE: i64 = 100;
/// 单轮 tick 里「无基线会话」最多补拉几个（其余留待下一轮继续补拉，不跳过记基线）。
/// 轮询基线持久化文件名（`<data_dir>/engine-baselines.json`）。
const BASELINES_FILE: &str = "engine-baselines.json";
/// 常规轮里每隔多少轮把基线落一次盘。
const BASELINES_SAVE_EVERY_ROUNDS: u64 = 10;
/// 单个 tick / 启动补齐里最多真正拉取的会话数（其余留给后续轮次），
/// 避免「大量会话同时有新消息」时把一次同步拖到分钟级。
const MAX_PULLS_PER_TICK: usize = 8;
/// `oj-fetch-chats` 未传 `take` 时的默认值。
const FETCH_TAKE_DEFAULT: i64 = 10;
/// 轮询间隔允许范围（毫秒）。
const POLL_MIN_MS: u64 = 200;
const POLL_MAX_MS: u64 = 60_000;

impl Engine {
    /// 处理一条来自 RPC 线程的命令（在引擎线程的 runtime 上执行）。
    pub(super) async fn handle_command(
        &mut self,
        app: &AppState,
        command: Command,
    ) -> Result<Value, String> {
        let Some(oj) = app.oj() else {
            return Ok(json!({
                "success": false,
                "reason": "oj_not_initialized",
                "message": "OJ 状态未初始化",
            }));
        };
        match command {
            Command::Start { poll_interval_ms } => self.command_start(app, poll_interval_ms).await,
            Command::Stop => {
                self.running = false;
                // 退出/停轮询时立即落盘基线，避免丢掉最近 10 轮内的进度。
                self.save_baselines(app);
                Ok(json!({ "success": true }))
            }
            Command::SetVisibility { hidden } => {
                self.hidden = hidden;
                if !hidden {
                    // visibilitychange：立即补一轮（docs §1.3）。
                    self.force_tick = true;
                }
                Ok(json!({ "success": true, "hidden": hidden }))
            }
            Command::SetPollInterval { ms } => {
                self.poll_interval = Duration::from_millis(clamp_poll(ms));
                Ok(json!({ "success": true, "pollInterval": self.poll_interval.as_millis() as u64 }))
            }
            Command::Login { username, md5pwd } => self.command_login(app, &oj, &username, &md5pwd).await,
            Command::Logout => self.command_logout(app, &oj).await,
            Command::Snapshot => Ok(self.snapshot()),
            Command::Info => self.command_info(app, &oj).await,
            Command::FetchChats {
                kind,
                cid,
                end_ms,
                take,
                allow_page,
            } => self.command_fetch_chats(app, &oj, &kind, cid, end_ms, take, allow_page).await,
            Command::Send {
                kind,
                cid,
                content,
            } => self.command_send(app, &oj, &kind, cid, &content).await,
            Command::RefreshToken => self.command_refresh_token(app, &oj).await,
            Command::NoticeSet { id, field, value } => {
                self.command_notice_set(app, &oj, id, &field, value).await
            }
            Command::NoticesFetch { silent } => {
                match self.refresh_notices(app, &oj, silent).await {
                    Ok(notices) => Ok(json!({ "success": true, "notices": notices })),
                    Err(err) => Ok(json!({
                        "success": false,
                        "notices": [],
                        "message": err.to_string(),
                    })),
                }
            }
            Command::Reconnect => {
                self.status.on_reconnect();
                events::status(app, &self.status);
                if !self.status.session_valid {
                    self.try_relogin(app, &oj).await;
                }
                self.force_tick = true;
                Ok(json!({
                    "success": true,
                    "status": self.status_json(),
                }))
            }
            Command::Ranklist { page } => self.command_ranklist(app, &oj, page).await,
            Command::GroupAction { body } => self.command_group_action(app, &oj, &body).await,
            Command::Friends { uid, q } => self.command_friends(app, &oj, uid, &q).await,
            Command::SyncInfo(info) => {
                self.apply_info(app, &info);
                Ok(json!({ "success": true }))
            }
            Command::SessionInvalid { scope, message } => {
                let err = OjError::SessionInvalid;
                let _ = message;
                self.handle_session_invalid(app, &oj, &err, &scope).await;
                Ok(json!({ "success": true }))
            }
            Command::Shutdown => Ok(json!({ "success": true })),
        }
    }

    async fn command_start(
        &mut self,
        app: &AppState,
        poll_interval_ms: Option<u64>,
    ) -> Result<Value, String> {
        let Some(oj) = app.oj() else {
            return Ok(json!({
                "success": false,
                "reason": "oj_not_initialized",
                "message": "OJ 状态未初始化",
            }));
        };
        let poll = poll_interval_ms
            .or_else(|| {
                app.settings
                    .load()
                    .get("pollInterval")
                    .and_then(Value::as_u64)
            })
            .unwrap_or(DEFAULT_POLL_MS);
        self.poll_interval = Duration::from_millis(clamp_poll(poll));
        self.reset_for_start();
        // 没有会话 cookie 时先尝试用保存的凭据自动重登；仍失败就明确置为 rejected 并
        // 不进入轮询——否则每秒以未登录态请求 OJ，UI 也会永远停在 connecting。
        if !oj.has_session() {
            self.status.on_session_invalid();
            events::status(app, &self.status);
            self.try_relogin(app, &oj).await;
            if !oj.has_session() {
                self.running = false;
                self.pending_initial = false;
                // 明确「未登录」：session 失效重试语义（reconnecting）会让界面一直等，
                // 只有 rejected 才表示需要用户重新登录。
                self.status.on_rejected("未登录或会话已失效");
                events::status(app, &self.status);
                return Ok(json!({
                    "success": true,
                    "state": self.status.state,
                    "reason": "not_logged_in",
                }));
            }
        }
        self.running = true;
        events::status(app, &self.status);
        Ok(json!({ "success": true, "state": self.status.state }))
    }

    async fn command_login(
        &mut self,
        app: &AppState,
        oj: &OjState,
        username: &str,
        md5pwd: &str,
    ) -> Result<Value, String> {
        match auth::login(oj.client.as_ref(), username, md5pwd).await {
            Ok(response) => {
                if response.is_success() {
                    self.status.session_valid = true;
                    self.status.api_reachable = true;
                    self.status.fail_count = 0;
                    self.status.last_error.clear();
                    if let Ok(mut relogin) = oj.relogin.lock() {
                        relogin.note_success();
                    }
                    events::status(app, &self.status);
                }
                let mut payload = json!({ "error_code": response.error_code });
                if let Some(message) = response.message {
                    payload["message"] = json!(message);
                }
                Ok(payload)
            }
            Err(err) => Ok(json!({
                "error_code": -1,
                "message": err.to_string(),
            })),
        }
    }

    async fn command_logout(&mut self, app: &AppState, oj: &OjState) -> Result<Value, String> {
        let _ = auth::logout(oj.client.as_ref()).await;
        self.running = false;
        self.round = 0;
        self.pending_initial = false;
        self.last_send_times.clear();
        self.same_second.clear();
        self.backfill.clear();
        self.delivered.clear();
        self.token = None;
        self.info_raw = None;
        self.self_info = None;
        self.ranklist_loaded = false;
        self.ranklist_seen_first_uids.clear();
        self.status = status::ConnStatus::default();
        self.status.session_valid = false;
        events::status(app, &self.status);
        Ok(json!({ "success": true }))
    }

    /// `oj-ranklist {page?}`：按页拉 `/ranklist` 并解析（P5-a）。
    ///
    /// ranklist 是低频、按需调用的数据，因此**只走 RPC 返回**、不发 `oj-ranklist` 事件
    /// （渲染层调用一次拿一页，不需要主进程持续推送；避免与 P4 事件流重复投递）。
    /// `hasNext` 用「相邻页首 uid 是否重复」判定：OJ 对越界 page 会钳制到最后一页，
    /// 与渲染层旧逻辑 `firstUid === lastFirstUid` 的结束判定一致。
    async fn command_ranklist(
        &mut self,
        app: &AppState,
        oj: &OjState,
        page: Option<u32>,
    ) -> Result<Value, String> {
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
            self.ranklist_seen_first_uids.clear();
        }
        match fetch_ranklist_page(oj.client.as_ref(), page).await {
            Ok(result) => {
                let first_uid = result.users.first().map(|user| user.uid);
                let duplicated = match first_uid {
                    Some(uid) => {
                        let inserted = self.ranklist_seen_first_uids.insert(uid);
                        page > 1 && !inserted
                    }
                    None => false,
                };
                if page == 1 && !result.users.is_empty() {
                    self.ranklist_loaded = true;
                }
                let has_next = !duplicated
                    && !result.users.is_empty()
                    && page < MAX_RANKLIST_PAGES
                    && result.page >= page;
                let users: Vec<Value> = result.users.iter().map(|user| user.to_json()).collect();
                Ok(json!({
                    "success": true,
                    "users": users,
                    "page": result.page,
                    "hasNext": has_next,
                }))
            }
            Err(err) if err.needs_relogin() => {
                // 会话失效照旧更新状态并尝试自动重登；错误码通过 RPC 返回，不抛 RPC 错误。
                self.status.on_session_invalid();
                events::status(app, &self.status);
                self.try_relogin(app, oj).await;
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

    #[allow(clippy::too_many_arguments)]
    async fn command_fetch_chats(
        &mut self,
        app: &AppState,
        oj: &OjState,
        kind: &str,
        cid: Option<i64>,
        end_ms: Option<i64>,
        take: Option<i64>,
        allow_page: bool,
    ) -> Result<Value, String> {
        let kind = match ChatKind::parse(kind) {
            Ok(kind) => kind,
            Err(err) => return Ok(json!({ "success": false, "message": err.to_string() })),
        };
        let cid_number = cid.unwrap_or(0);
        let cid_option = (cid_number > 0).then_some(cid_number);
        let end = end_ms.filter(|ms| *ms > 0).unwrap_or_else(now_ms);
        let take = take.filter(|value| *value > 0).unwrap_or(FETCH_TAKE_DEFAULT).min(100);
        match oj
            .fetch_chats(kind, cid_option, end, take, allow_page)
            .await
        {
            Ok(response) => {
                self.emit_chats(app, kind.as_str(), cid_number, &response.chats, "older", false);
                Ok(json!({
                    "success": true,
                    "chats": response.chats,
                    "oldestSendTime": response.oldest_send_time,
                    "hasMore": response.has_more,
                }))
            }
            Err(err) => {
                if err.needs_relogin() {
                    self.handle_session_invalid(app, oj, &err, "chats").await;
                }
                Ok(json!({ "success": false, "message": err.to_string() }))
            }
        }
    }

    async fn command_send(
        &mut self,
        app: &AppState,
        oj: &OjState,
        kind: &str,
        cid: i64,
        content: &str,
    ) -> Result<Value, String> {
        let kind = match ChatKind::parse(kind) {
            Ok(kind) => kind,
            Err(err) => return Ok(json!({ "success": false, "message": err.to_string() })),
        };
        if cid <= 0 {
            return Ok(json!({ "success": false, "message": "会话 id 无效" }));
        }
        match oj.send_chat(kind, cid, content).await {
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
                self.emit_chats(app, kind.as_str(), cid, &chats, "new", false);
                let token = response.token();
                if let Some(token) = &token {
                    self.token = Some(token_pair(token));
                    events::token(app, token.remain, token.total, self.time_limit);
                }
                Ok(json!({
                    "success": true,
                    "chats": chats,
                    "token": token.map(|token| super::state::token_json(token.remain, token.total, self.time_limit)),
                }))
            }
            Err(err) => {
                if err.needs_relogin() {
                    self.handle_session_invalid(app, oj, &err, "send").await;
                }
                Ok(json!({ "success": false, "message": err.to_string() }))
            }
        }
    }

    async fn command_refresh_token(
        &mut self,
        app: &AppState,
        oj: &OjState,
    ) -> Result<Value, String> {
        match oj.refresh_token().await {
            Ok(token) => {
                self.token = Some(token_pair(&token));
                events::token(app, token.remain, token.total, self.time_limit);
                Ok(super::state::token_json(token.remain, token.total, self.time_limit))
            }
            Err(err) => {
                if err.needs_relogin() {
                    self.handle_session_invalid(app, oj, &err, "send").await;
                }
                Ok(json!({ "success": false, "message": err.to_string() }))
            }
        }
    }

    async fn command_notice_set(
        &mut self,
        app: &AppState,
        oj: &OjState,
        id: i64,
        field: &str,
        value: bool,
    ) -> Result<Value, String> {
        match set_notice_field(oj.client.as_ref(), id, field, value).await {
            Ok(()) => {
                if let Some(notice) = self
                    .notices
                    .iter_mut()
                    .find(|notice| notice.get("id").and_then(Value::as_i64) == Some(id))
                {
                    notice[field] = json!(value);
                }
                events::notice_updated(app, id, field, value);
                Ok(json!({ "success": true }))
            }
            Err(err) => {
                if err.needs_relogin() {
                    self.handle_session_invalid(app, oj, &err, "notices").await;
                }
                Ok(json!({ "success": false, "message": err.to_string() }))
            }
        }
    }

    /// 一轮轮询。
    pub(super) async fn tick(&mut self, app: &AppState) {
        let Some(oj) = app.oj() else {
            self.status.on_network_error("OJ 状态未初始化");
            events::status(app, &self.status);
            return;
        };
        if self.pending_initial {
            self.pending_initial = false;
            self.round = 0;
            self.run_initial_sync(app, &oj).await;
            return;
        }
        self.round = self.round.saturating_add(1);
        let tick_started = Instant::now();
        let started = Instant::now();
        match crate::oj::fetch_target_times(
            oj.client.as_ref(),
            &self.target_groups,
            &self.target_users,
        )
        .await
        {
            Ok(times) => {
                let latency = started.elapsed().as_millis() as i64;
                self.status.on_success(latency, now_ms());
                events::status(app, &self.status);
                let apply_started = Instant::now();
                self.apply_times(app, &oj, times).await;
                self.last_phase_times_ms = latency as u64;
                self.last_phase_apply_ms = apply_started.elapsed().as_millis() as u64;
            }
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, &oj, &err, "chats").await;
                return;
            }
            Err(err) => {
                self.status.on_network_error(&err.to_string());
                events::status(app, &self.status);
            }
        }
        // info / token / 通知按时间 due（渲染层旧实现是「每 N 轮」，轮询 1s 一轮时
        // 会产生不必要的请求；这里保持同一份数据的新鲜度，但按秒级周期节流）。
        let now = now_ms();
        let info_due = state::is_due(self.last_info_at, state::INFO_INTERVAL_MS, now);
        let info_started = Instant::now();
        if self.status.fail_count >= FAIL_COUNT_THRESHOLD || self.info_raw.is_none() || info_due {
            self.refresh_info(app, &oj).await;
        }
        self.last_phase_info_ms = info_started.elapsed().as_millis() as u64;
        let mut token_ms = 0u64;
        let mut notices_ms = 0u64;
        if self.status.fail_count < FAIL_COUNT_THRESHOLD {
            if state::is_due(self.last_token_at, state::TOKEN_INTERVAL_MS, now) {
                let s = Instant::now();
                self.refresh_token(app, &oj).await;
                token_ms = s.elapsed().as_millis() as u64;
            }
            if state::is_due(self.last_notices_at, state::NOTICES_INTERVAL_MS, now) {
                let s = Instant::now();
                let _ = self.refresh_notices(app, &oj, true).await;
                notices_ms = s.elapsed().as_millis() as u64;
            }
        }
        let total_ms = tick_started.elapsed().as_millis() as u64;
        if total_ms >= 1500 {
            tracing::warn!(
                total_ms,
                times_ms = self.last_phase_times_ms,
                apply_ms = self.last_phase_apply_ms,
                info_ms = self.last_phase_info_ms,
                token_ms,
                notices_ms,
                "engine tick 分阶段耗时"
            );
        }
    }

    async fn apply_times(&mut self, app: &AppState, oj: &OjState, times: TargetTimes) {
        let changes = sync::collect_changes(
            &mut self.last_send_times,
            &mut self.same_second,
            &times,
            false,
        );
        let mut pulled = 0usize;
        self.tick_changes = changes.len();
        for change in changes {
            // 没有基线的会话（首启未完成共享同步、或本地数据被清）只登记基线、不主动拉历史：
            // 历史消息在本地库里，用户打开会话时由渲染层按需 `oj-fetch-chats` 补拉。
            // 否则每轮会把大量「未知会话」当成 fresh 逐个请求，单个 tick 会被拖到 10s 级，
            // 进而让所有排队命令（info/snapshot…）都等 tick 结束。
            if change.fresh {
                self.last_send_times.insert(change.key.clone(), change.sec);
                continue;
            }
            if pulled >= MAX_PULLS_PER_TICK {
                // 本轮到上限：剩下的留给下一轮（不推进它们的基线，确保不会漏消息）。
                break;
            }
            pulled += 1;
            self.apply_change(app, oj, change).await;
            if !self.status.session_valid {
                return;
            }
        }
        self.tick_pulled = pulled;
        self.backfill_step(app, oj).await;
        if self.round.is_multiple_of(BASELINES_SAVE_EVERY_ROUNDS) {
            self.save_baselines(app);
        }
    }

    async fn apply_change(&mut self, app: &AppState, oj: &OjState, change: Change) {
        let since = if change.fresh {
            None
        } else {
            self.last_send_times.get(&change.key).copied()
        };
        let pulled = match self
            .pull_conversation(oj, change.kind, change.id, change.fresh, since)
            .await
        {
            Ok(pulled) => pulled,
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, oj, &err, "chats").await;
                return;
            }
            Err(err) => {
                self.status.last_error = err.to_string();
                events::status(app, &self.status);
                return;
            }
        };
        if !pulled.chats.is_empty() {
            let event_kind = if change.kind == ChatKind::SendUser {
                ChatKind::User
            } else {
                change.kind
            };
            // 严格大于基线：避免把初始同步/上一轮已推送的消息（尤其同秒窗口内）重复推给渲染层；
            // 同秒补拉（change.sec == 基线）例外，允许 >= 基线以收下同秒新消息。
            let baseline = self.last_send_times.get(&change.key).copied();
            let mut chats = pulled.chats;
            if let Some(baseline) = baseline {
                chats.retain(|chat| match crate::oj::chat_send_time(chat) {
                    Some(sec) => sec > baseline || (change.sec == baseline && sec >= baseline),
                    None => true,
                });
            }
            if !chats.is_empty() {
                self.emit_polled_chats(app, event_kind.as_str(), change.id, &chats, false);
            }
        }
        let caught_up = pulled.done || pulled.max_seen.is_some_and(|max| max >= change.sec);
        if pulled.done || caught_up {
            self.last_send_times.insert(change.key.clone(), change.sec);
        }
        if !pulled.done {
            self.backfill.insert(change.key.clone());
        } else {
            self.backfill.remove(&change.key);
        }
    }

    async fn backfill_step(&mut self, app: &AppState, oj: &OjState) {
        let pending: Vec<String> = self
            .backfill
            .iter()
            .take(BACKFILL_BUDGET)
            .cloned()
            .collect();
        for key in pending {
            let Some((prefix, id)) = key.split_once(':') else {
                self.backfill.remove(&key);
                continue;
            };
            let Ok(id) = id.parse::<i64>() else {
                self.backfill.remove(&key);
                continue;
            };
            let kind = match prefix {
                "g" => ChatKind::Group,
                "u" => ChatKind::User,
                _ => {
                    self.backfill.remove(&key);
                    continue;
                }
            };
            let since = self.last_send_times.get(&key).copied();
            match self.pull_conversation(oj, kind, id, false, since).await {
                Ok(pulled) => {
                    if !pulled.chats.is_empty() {
                        self.emit_polled_chats(app, kind.as_str(), id, &pulled.chats, false);
                    }
                    if pulled.done {
                        self.backfill.remove(&key);
                    }
                    if let Some(max) = pulled.max_seen {
                        let current = self.last_send_times.get(&key).copied().unwrap_or(0);
                        if max > current {
                            self.last_send_times.insert(key, max);
                        }
                    }
                }
                Err(err) if err.needs_relogin() => {
                    self.handle_session_invalid(app, oj, &err, "chats").await;
                    return;
                }
                Err(_) => {
                    self.backfill.remove(&key);
                }
            }
        }
    }

    async fn pull_conversation(
        &self,
        oj: &OjState,
        kind: ChatKind,
        id: i64,
        fresh: bool,
        since: Option<i64>,
    ) -> Result<Pulled, OjError> {
        match kind {
            ChatKind::User => {
                let direct = sync::pull_one(oj.client.as_ref(), ChatKind::User, id, fresh, since).await?;
                let replies =
                    sync::pull_one(oj.client.as_ref(), ChatKind::SendUser, id, fresh, since).await?;
                let chats = sync::merge_chats(direct.chats, replies.chats);
                let max_seen = sync::max_send_time(&chats);
                Ok(Pulled {
                    chats,
                    done: direct.done && replies.done,
                    max_seen,
                })
            }
            other => sync::pull_one(oj.client.as_ref(), other, id, fresh, since).await,
        }
    }

    async fn run_initial_sync(&mut self, app: &AppState, oj: &OjState) {
        self.initial_done = false;
        self.initial_fetch_count = 0;
        let mut had_baselines = self.load_baselines(app);
        // 必须先拿 `/chat/info`：它给出 `groups`/`friends`，`/chat/target-times` 依赖这份
        // target 列表（首启时内存里还是空的，早先并发发会让 target-times 拿到空列表、
        // 基线全部没建立）。info 正常时 ~120ms，顺序发可接受。
        let trace = std::env::var_os("CHAT7FA4_TRACE_ENGINE").is_some();
        let step_started = Instant::now();
        let info_result = fetch_info(oj.client.as_ref()).await;
        if trace {
            eprintln!("[engine] initial info 耗时={:?}", step_started.elapsed());
        }
        match info_result {
            Ok(info) => self.apply_info(app, &info),
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, oj, &err, "info").await;
                events::initial_done(app, false, 0);
                return;
            }
            Err(err) => {
                self.status.on_network_error(&err.to_string());
                events::status(app, &self.status);
                self.pending_initial = true;
                events::initial_done(app, false, 0);
                return;
            }
        }
        // 若本地库对该用户还没有任何消息（例如清缓存后、切号、或上次首爬落盘失败），
        // 即使存在旧 engine-baselines.json 也必须强制重新全量爬取。
        if had_baselines {
            let uid = self
                .self_info
                .as_ref()
                .and_then(|u| u.get("uid").and_then(Value::as_i64))
                .unwrap_or(0);
            if uid > 0 && app.with_storage(|s| s.has_messages_for_uid(uid)) == Some(false) {
                had_baselines = false;
                self.last_send_times.clear();
                self.same_second.clear();
            }
        }
        let times_started = Instant::now();
        let times_result = crate::oj::fetch_target_times(
            oj.client.as_ref(),
            &self.target_groups,
            &self.target_users,
        )
        .await;
        if trace {
            eprintln!("[engine] initial times 耗时={:?}", times_started.elapsed());
        }
        let changes = match times_result {
            Ok(times) => {
                self.status.on_success(0, now_ms());
                events::status(app, &self.status);
                sync::collect_changes(
                    &mut self.last_send_times,
                    &mut self.same_second,
                    &times,
                    !had_baselines,
                )
            }
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, oj, &err, "chats").await;
                events::initial_done(app, false, 0);
                return;
            }
            Err(err) => {
                self.status.on_network_error(&err.to_string());
                events::status(app, &self.status);
                self.pending_initial = true;
                events::initial_done(app, false, 0);
                return;
            }
        };
        if trace {
            eprintln!("[engine] initial 增量变更数={}", changes.len());
        }
        if had_baselines {
            // 有持久化基线：补齐「上次运行之后」的离线增量。
            // - 没基线的会话只登记基线（历史在本地库，打开会话时按需补拉）；
            // - 真正拉取的会话数每轮有上限，避免长时间离线后一次补齐上千个会话把启动拖到分钟级。
            let mut applied = 0usize;
            let mut skipped_fresh = 0usize;
            for change in changes {
                if change.fresh {
                    self.last_send_times.insert(change.key.clone(), change.sec);
                    skipped_fresh += 1;
                    continue;
                }
                if applied >= MAX_PULLS_PER_TICK {
                    break;
                }
                applied += 1;
                self.apply_change(app, oj, change).await;
                if !self.status.session_valid {
                    events::initial_done(app, false, self.initial_fetch_count);
                    return;
                }
            }
            if trace {
                eprintln!(
                    "[engine] initial 增量补齐 会话数={applied} 跳过未建基线={skipped_fresh}"
                );
            }
            self.save_baselines(app);
            self.initial_done = true;
            events::initial_done(app, true, self.initial_fetch_count);
            return;
        }

        // 全新设备首启 / 清缓存：对齐 Electron `updateMessagesData(100, true)`——
        // 顺序对 `user`、`send_user`、`group` 按 `take=100, allow_page=true` 逐页流式爬取，
        // 每拉到一页立即推 `oj-chats { initial: true, totalFetched }`，全部完成后发 `oj-initial-done`。
        let now = now_ms();
        let mut all_ok = true;
        for (chat_kind, event_kind) in [
            (ChatKind::User, "user"),
            (ChatKind::SendUser, "user"),
            (ChatKind::Group, "group"),
        ] {
            let result = fetch_chats_streaming(
                oj.client.as_ref(),
                chat_kind,
                None,
                now,
                INITIAL_TAKE,
                true,
                |page| {
                    let fresh = self.take_new_chats(page);
                    if fresh.is_empty() {
                        return;
                    }
                    self.initial_fetch_count += fresh.len();
                    let seq = self.next_seq();
                    events::chats(
                        app,
                        seq,
                        event_kind,
                        0,
                        &fresh,
                        "new",
                        true,
                        Some(self.initial_fetch_count),
                    );
                },
            )
            .await;
            match result {
                Ok(_) => {}
                Err(err) if err.needs_relogin() => {
                    self.handle_session_invalid(app, oj, &err, "chats").await;
                    events::initial_done(app, false, self.initial_fetch_count);
                    return;
                }
                Err(err) => {
                    all_ok = false;
                    self.status.last_error = err.to_string();
                    events::status(app, &self.status);
                }
            }
        }
        if all_ok {
            self.save_baselines(app);
        } else {
            // 首爬未完整完成：对齐 Electron 清空基线，避免下次启动跳过全量爬取。
            self.last_send_times.clear();
            self.same_second.clear();
        }
        self.initial_done = true;
        events::initial_done(app, all_ok, self.initial_fetch_count);
    }

    /// 轮询基线文件路径：`<data_dir>/engine-baselines.json`。
    fn baselines_path(app: &AppState) -> std::path::PathBuf {
        app.data_dir.join(BASELINES_FILE)
    }

    /// 读取上次运行留下的轮询基线；返回是否读到了非空基线。
    fn load_baselines(&mut self, app: &AppState) -> bool {
        let path = Self::baselines_path(app);
        let Ok(text) = std::fs::read_to_string(&path) else {
            return false;
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            return false;
        };
        let Some(map) = value.get("lastSendTimes").and_then(Value::as_object) else {
            return false;
        };
        self.last_send_times.clear();
        for (key, sec) in map {
            if let Some(sec) = sec.as_i64() {
                self.last_send_times.insert(key.clone(), sec);
            }
        }
        !self.last_send_times.is_empty()
    }

    /// 原子写入轮询基线（失败只记为错误，不影响轮询）。
    pub(super) fn save_baselines(&self, app: &AppState) {
        let path = Self::baselines_path(app);
        let mut map = serde_json::Map::new();
        for (key, sec) in &self.last_send_times {
            map.insert(key.clone(), json!(sec));
        }
        let body = json!({ "version": 1, "lastSendTimes": Value::Object(map) });
        let Ok(text) = serde_json::to_string(&body) else {
            return;
        };
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }

    fn apply_info(&mut self, app: &AppState, info: &InfoResponse) {
        events::info(app, info.raw());
        if !info.success() {
            if let Some(message) = info.raw().get("message").and_then(Value::as_str) {
                self.status.last_error = message.to_owned();
                events::status(app, &self.status);
            }
            return;
        }
        self.info_raw = Some(info.raw().clone());
        if let Some(user) = info.raw().get("user") {
            self.self_info = Some(user.clone());
        }
        if let Some(limit) = info.limit() {
            if let Some(time_limit) = limit.get("time_limit").and_then(Value::as_i64) {
                if time_limit > 0 {
                    self.time_limit = time_limit;
                    self.shared
                        .time_limit
                        .store(time_limit, std::sync::atomic::Ordering::Relaxed);
                }
            }
        }
        let (groups, users) = sync::extract_target_ids(info.raw());
        self.target_groups = groups;
        self.target_users = users;
    }

    async fn refresh_info(&mut self, app: &AppState, oj: &OjState) {
        self.last_info_at = now_ms();
        match fetch_info(oj.client.as_ref()).await {
            Ok(info) => self.apply_info(app, &info),
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, oj, &err, "info").await;
            }
            Err(err) => {
                self.status.last_error = err.to_string();
                events::status(app, &self.status);
            }
        }
    }

    async fn refresh_token(&mut self, app: &AppState, oj: &OjState) {
        self.last_token_at = now_ms();
        match oj.refresh_token().await {
            Ok(token) => {
                self.token = Some(token_pair(&token));
                events::token(app, token.remain, token.total, self.time_limit);
            }
            Err(err) if err.needs_relogin() => {
                self.status.on_session_invalid();
                events::status(app, &self.status);
                let (code, message) = status::error_code_and_message(&err);
                events::error(app, "send", code, &message);
            }
            Err(err) => {
                self.status.last_error = err.to_string();
            }
        }
    }

    /// 拉通知；仅在内容变化时发 `oj-notices`。
    async fn refresh_notices(
        &mut self,
        app: &AppState,
        oj: &OjState,
        silent: bool,
    ) -> Result<Vec<Value>, OjError> {
        self.last_notices_at = now_ms();
        match fetch_notices(oj.client.as_ref()).await {
            Ok(notices) => {
                let fingerprint = serde_json::to_string(&notices).unwrap_or_default();
                let changed = self.notices_fingerprint.as_deref() != Some(fingerprint.as_str());
                self.notices = notices.clone();
                if changed {
                    self.notices_fingerprint = Some(fingerprint);
                    events::notices(app, &notices, now_ms());
                }
                Ok(notices)
            }
            Err(err) => {
                if !silent {
                    let (code, message) = status::error_code_and_message(&err);
                    events::error(app, "notices", code, &message);
                }
                if err.needs_relogin() {
                    self.status.on_session_invalid();
                    events::status(app, &self.status);
                }
                Err(err)
            }
        }
    }

    /// 会话失效：更新状态 + 发 `oj-error`，并按设置尝试自动重登（docs §1.3）。
    async fn handle_session_invalid(
        &mut self,
        app: &AppState,
        oj: &OjState,
        err: &OjError,
        scope: &str,
    ) {
        self.status.on_session_invalid();
        events::status(app, &self.status);
        let (code, message) = status::error_code_and_message(err);
        events::error(app, scope, code, &message);
        self.try_relogin(app, oj).await;
        // 注意用 `status.session_valid` 而不是 `oj.has_session()`：会话失效时 cookie
        // 仍在 jar 里（只是服务端不认），has_session 依然为 true。
        if !self.status.session_valid {
            // 无法自动重登：明确 rejected 并停止轮询。否则下一拍 tick 还会以失效
            // 会话请求 OJ，既打服务器又让界面永远停在「重连中」。
            self.status.on_rejected("未登录或会话已失效");
            events::status(app, &self.status);
            self.running = false;
            self.pending_initial = false;
        }
    }

    /// 自动重登：`keepLogin && loginUsername && loginPassword` 才尝试，冷却由
    /// `ReloginState` 控制（网络失败 10 分钟、被拒绝 30 分钟）。
    async fn try_relogin(&mut self, app: &AppState, oj: &OjState) {
        let settings = app.settings.load();
        let keep_login = settings
            .get("keepLogin")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let username = settings
            .get("loginUsername")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        let password = settings
            .get("loginPassword")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if !keep_login || username.is_empty() || password.is_empty() {
            return;
        }
        let now = now_ms();
        let (allowed, retry_at) = {
            let Ok(relogin) = oj.relogin.lock() else {
                return;
            };
            if relogin.can_attempt(now) {
                (true, None)
            } else {
                let wait = relogin.last_rejected_at_ms.map_or(
                    AUTO_RELOGIN_COOLDOWN_MS,
                    |_| AUTO_RELOGIN_REJECT_COOLDOWN_MS,
                );
                let base = relogin
                    .last_rejected_at_ms
                    .or(relogin.last_attempt_at_ms)
                    .unwrap_or(now);
                (false, Some(base.saturating_add(wait)))
            }
        };
        if let Ok(mut relogin) = oj.relogin.lock() {
            if allowed {
                relogin.note_attempt(now);
            }
        }
        if !allowed {
            events::relogin(app, "cooldown", retry_at, Some("自动重登冷却中"));
            return;
        }
        match auth::login(oj.client.as_ref(), &username, &md5_password(&password)).await {
            Ok(response) if response.is_success() => {
                if let Ok(mut relogin) = oj.relogin.lock() {
                    relogin.note_success();
                }
                self.status.on_relogin_ok();
                events::status(app, &self.status);
                events::relogin(app, "ok", None, None);
                self.pending_initial = true;
            }
            Ok(response) => {
                let message = response.display_message();
                let rejected_at = now_ms();
                if let Ok(mut relogin) = oj.relogin.lock() {
                    if response.error_code == LOGIN_ERR_NETWORK {
                        relogin.note_failure(rejected_at);
                    } else {
                        relogin.note_rejected(rejected_at);
                    }
                }
                if response.error_code == LOGIN_ERR_NETWORK {
                    events::relogin(
                        app,
                        "cooldown",
                        Some(rejected_at.saturating_add(AUTO_RELOGIN_COOLDOWN_MS)),
                        Some(&message),
                    );
                    self.status.last_error = message;
                } else {
                    self.status.on_rejected(&message);
                    events::status(app, &self.status);
                    events::relogin(
                        app,
                        "rejected",
                        Some(rejected_at.saturating_add(AUTO_RELOGIN_REJECT_COOLDOWN_MS)),
                        Some(&message),
                    );
                }
            }
            Err(err) => {
                let now = now_ms();
                if let Ok(mut relogin) = oj.relogin.lock() {
                    relogin.note_failure(now);
                }
                events::relogin(
                    app,
                    "cooldown",
                    Some(now.saturating_add(AUTO_RELOGIN_COOLDOWN_MS)),
                    Some(&err.to_string()),
                );
            }
        }
    }

    /// `oj-info`：主动拉一次 `/chat/info`（首屏 / 重连用），返回 OJ 原始 info 对象。
    async fn command_info(&mut self, app: &AppState, oj: &OjState) -> Result<Value, String> {
        match fetch_info(oj.client.as_ref()).await {
            Ok(info) => {
                self.apply_info(app, &info);
                Ok(info.raw().clone())
            }
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, oj, &err, "info").await;
                Ok(json!({ "success": false, "message": err.to_string() }))
            }
            Err(err) => {
                self.status.last_error = err.to_string();
                events::status(app, &self.status);
                Ok(json!({ "success": false, "message": err.to_string() }))
            }
        }
    }

    /// `oj-group-action`：透传一次群管理操作；成功后补一次 info（成员/群列表可能变化）。
    async fn command_group_action(
        &mut self,
        app: &AppState,
        oj: &OjState,
        body: &Value,
    ) -> Result<Value, String> {
        match crate::oj::group::post_group(oj.client.as_ref(), body).await {
            Ok(value) => {
                if value.get("success").and_then(Value::as_bool) == Some(true) {
                    self.refresh_info(app, oj).await;
                }
                Ok(value)
            }
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, oj, &err, "group").await;
                Ok(json!({ "success": false, "err": { "message": err.to_string() } }))
            }
            Err(err) => {
                self.status.last_error = err.to_string();
                events::status(app, &self.status);
                Ok(json!({ "success": false, "err": { "message": err.to_string() } }))
            }
        }
    }

    /// `oj-friends`：发送好友请求（`POST /user/:uid/friend/json`），成功后刷新一次 info。
    async fn command_friends(
        &mut self,
        app: &AppState,
        oj: &OjState,
        uid: i64,
        q: &str,
    ) -> Result<Value, String> {
        match oj.client.post_friend(uid, q).await {
            Ok(value) => {
                if value.get("success").and_then(Value::as_bool) == Some(true) {
                    self.refresh_info(app, oj).await;
                }
                Ok(value)
            }
            Err(err) if err.needs_relogin() => {
                self.handle_session_invalid(app, oj, &err, "friends").await;
                Ok(json!({ "success": false, "err": { "message": err.to_string() } }))
            }
            Err(err) => {
                self.status.last_error = err.to_string();
                events::status(app, &self.status);
                Ok(json!({ "success": false, "err": { "message": err.to_string() } }))
            }
        }
    }

    fn emit_chats(
        &mut self,
        app: &AppState,
        kind: &str,
        id: i64,
        chats: &[Value],
        page: &str,
        initial: bool,
    ) {
        let seq = self.next_seq();
        events::chats(app, seq, kind, id, chats, page, initial, None);
    }

    /// 自动轮询路径推送：按消息 id 去重，避免同秒补拉/回补把同一消息推两次。
    fn emit_polled_chats(
        &mut self,
        app: &AppState,
        kind: &str,
        id: i64,
        chats: &[Value],
        initial: bool,
    ) {
        let fresh = self.take_new_chats(chats);
        if fresh.is_empty() {
            return;
        }
        self.emit_chats(app, kind, id, &fresh, "new", initial);
    }
}

fn clamp_poll(ms: u64) -> u64 {
    ms.clamp(POLL_MIN_MS, POLL_MAX_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_interval_is_clamped() {
        assert_eq!(clamp_poll(0), POLL_MIN_MS);
        assert_eq!(clamp_poll(1000), 1000);
        assert_eq!(clamp_poll(u64::MAX), POLL_MAX_MS);
    }

    #[test]
    fn baselines_persist_and_reload() {
        let dir = std::env::temp_dir().join(format!("7fa4-engine-baselines-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        let app = crate::state::AppState::for_test(dir.clone());
        let mut engine = Engine::new(std::sync::Arc::new(state::FastShared::new()));
        assert!(!engine.load_baselines(&app), "空目录不应读到基线");
        engine.last_send_times.insert("u:1".to_string(), 111);
        engine.last_send_times.insert("g:2".to_string(), 222);
        engine.save_baselines(&app);
        assert!(dir.join(BASELINES_FILE).exists(), "应写出基线文件");
        let mut reloaded = Engine::new(std::sync::Arc::new(state::FastShared::new()));
        assert!(reloaded.load_baselines(&app), "应读回基线");
        assert_eq!(reloaded.last_send_times.get("u:1"), Some(&111));
        assert_eq!(reloaded.last_send_times.get("g:2"), Some(&222));
        drop(app);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
