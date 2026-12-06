//! `/__rpc` 的 channel 分发表（显式 match，禁止反射/动态注册）。
//!
//! 契约：成功 `{ok:true,data}`；业务失败 `{ok:false,error:{code,message}}`，
//! code ∈ not_implemented / not_found / invalid_args / internal / denied。
//! 骨架阶段只实现 5 个 channel，其余一律 `not_implemented`（**不许 panic / 断连**）。

use std::path::PathBuf;

use serde::Serialize;
use serde_json::{json, Value};

use crate::shell::{PickKind, PickRequest, SaveRequest, SaveSource};
use crate::state::AppState;

/// RPC 错误（由 server 层包成契约规定的 error 对象）。
#[derive(Debug, Clone, Serialize)]
pub struct RpcError {
    pub code: &'static str,
    pub message: String,
}

impl RpcError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn not_implemented(channel: &str) -> Self {
        Self::new(
            "not_implemented",
            format!("{channel} 尚未实现（Tauri Rust 主进程骨架阶段）"),
        )
    }

    pub fn invalid_args(message: impl Into<String>) -> Self {
        Self::new("invalid_args", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message)
    }
}

pub type RpcResult = Result<Value, RpcError>;

/// preload 的**原通道名**（kebab-case）权威清单，来源 `tmp/_rpc-channels.json`（去重后 64 个；计时器悬浮窗已全平台删除）。
/// 只收录 bridge 会通过 `postRpc(channel, args)` 打到的 channel；新增 preload 通道必须同步这里，
/// 否则会落到 `not_found` 而不是 `not_implemented`（bridge 对两者都会降级到 stub，但语义不同）。
pub const ALL_CHANNELS: [&str; 64] = [
    "app-flush-before-close",
    "app-flush-done",
    "cancel-camera",
    "check-for-update",
    "clear-cache",
    "clear-session-cookies",
    "clipboard-write-image",
    "clipboard-write-text",
    "download-file",
    "download-update",
    "download-url",
    "export-data",
    "export-markdown-png",
    "fetch-changelog",
    "fetch-sponsors",
    "get-cache-size",
    "get-platform",
    "get-version",
    "get-window-state",
    "import-data",
    "install-update",
    "launch-camera",
    "load-setting",
    "load-users-db",
    "notif-click",
    "notify",
    "open-external",
    "open-tool-window",
    "save-file-to",
    "save-setting",
    "select-file",
    "select-image",
    "set-badge-count",
    "site-notice-action",
    "site-notice-sync",
    "start-file-drag",
    "store-export-all",
    "store-import-all",
    "store-init",
    "store-load-convos",
    "store-load-last-messages",
    "store-load-messages",
    "store-load-prefs",
    "store-save-all",
    "tool-send-image",
    "tool-theme-changed",
    "tool-users-req",
    "tool-users-res",
    "tool-window-event",
    "tool-window-get-init",
    "tool-window-init",
    "tools-fetch-manifest",
    "tools-get-entry-url",
    "tools-install",
    "tools-list-installed",
    "tools-progress",
    "tools-remove",
    "update-status",
    "window-close",
    "window-is-maximized",
    "window-maximize",
    "window-maximized",
    "window-minimize",
    "window-state",
];

/// 已实现的 channel（其余返回 not_implemented）。P0 骨架 5 个 + `store-*` 存储面 8 个 +
/// `load-users-db` + 工具 5 个 + 更新/远端 5 个 + `clear-session-cookies` + native/native-window 落地的
/// 30 个 + `webstore-export`。
///
/// 维护约定：新增 dispatch arm / 业务模块钩子能处理的 channel 必须加进这里，否则
/// `unimplemented_channels_return_not_implemented` 会抓出来（它按本表判定「应当成功」）。
pub const IMPLEMENTED_CHANNELS: [&str; 75] = [
    "get-version",
    "get-platform",
    "load-setting",
    "save-setting",
    "get-cache-size",
    "clear-cache",
    "export-data",
    "import-data",
    "image-proxy",
    "webstore-export",
    "load-users-db",
    "store-init",
    "store-save-all",
    "store-load-convos",
    "store-load-prefs",
    "store-load-last-messages",
    "store-load-messages",
    "store-export-all",
    "store-import-all",
    "tools-fetch-manifest",
    "tools-fetch-detail",
    "tools-install",
    "tools-update",
    "tools-update-all",
    "tools-import-local",
    "tools-remove",
    "tools-list-installed",
    "tools-get-entry-url",
    "tools-submit",
    "tools-update-remote",
    "tools-my-submissions",
    "tools-stop-background",
    "tools-list-background",
    "tool-window-set-dirty",
    "tool-window-confirm-close",
    "tool-window-set-title",
    "tool-storage-get",
    "tool-storage-set",
    "tool-storage-remove",
    "tool-storage-clear",
    "tool-grant-permissions",
    "tool-get-users-snapshot",
    "tool-log",
    "check-for-update",
    "download-update",
    "install-update",
    "fetch-changelog",
    "fetch-sponsors",
    "clear-session-cookies",
    // native.rs：主窗 / 剪贴板 / 通知 / 文件 / 外链 / 摄像头 / 拖出 / flush
    "window-minimize",
    "window-maximize",
    "window-close",
    "window-is-maximized",
    "get-window-state",
    "clipboard-write-text",
    "clipboard-write-image",
    "notify",
    "select-file",
    "select-image",
    "save-file-to",
    "download-file",
    "download-url",
    "export-markdown-png",
    "open-external",
    "launch-camera",
    "cancel-camera",
    "start-file-drag",
    "app-flush-done",
    "set-badge-count",
    // native.rs：站内通知窗 / 工具宿主窗
    "site-notice-sync",
    "open-tool-window",
    "tool-window-get-init",
    "tool-send-image",
    "tool-users-req",
    "tool-users-res",
];

/// 只由渲染层 shim 触发、不在 preload 传统 72 条 channel 清单里的通道。
/// （旧桌面壳靠 Chromium 的 `-webkit-app-region`，WebKit/Tauri 下由 shim 捕获后走这里。）
///
/// 注：`tools-call-action`（工具互调）尚未实现（审查报告 P1 #5），已从白名单移除，
/// 避免工具误以为宿主支持互调；重新启用前需先实现调用方/目标双重权限校验与深度限制。
pub const SHIM_CHANNELS: [&str; 25] = [
    "window-start-dragging",
    "window-start-resize",
    "webstore-export",
    "image-proxy",
    "tools-fetch-detail",
    "tools-update",
    "tools-update-all",
    "tools-import-local",
    "tools-submit",
    "tools-update-remote",
    "tools-my-submissions",
    "tools-stop-background",
    "tools-list-background",
    "tool-window-set-dirty",
    "tool-window-confirm-close",
    "tool-window-set-title",
    "tool-storage-get",
    "tool-storage-set",
    "tool-storage-remove",
    "tool-storage-clear",
    "tool-grant-permissions",
    "tool-get-users-snapshot",
    "tool-log",
    "tool-check-permission",
    "clipboard-read-text",
];

/// Rust 网络引擎（docs/RUST-ENGINE.md §3.1）新增的 `oj-*` 通道。
/// P0 先冻结名字（未实现时 fallback 返回 not_implemented），P2/P3 逐个落地实现。
pub const OJ_CHANNELS: [&str; 17] = [
    "oj-login",
    "oj-logout",
    "oj-start",
    "oj-stop",
    "oj-snapshot",
    "oj-set-visibility",
    "oj-set-poll-interval",
    "oj-fetch-chats",
    "oj-send",
    "oj-send-token-refresh",
    "oj-notice-set",
    "oj-notices-fetch",
    "oj-reconnect",
    "oj-ranklist",
    "oj-info",
    "oj-group-action",
    "oj-friends",
];

pub fn is_known_channel(method: &str) -> bool {
    ALL_CHANNELS.contains(&method)
        || SHIM_CHANNELS.contains(&method)
        || OJ_CHANNELS.contains(&method)
}

/// 显式分发表。新增 channel 在这里加 arm；未实现的已知 channel 返回 not_implemented，
/// 完全未知的名字返回 not_found（两者都不会 panic / 断连）。
pub fn dispatch(state: &AppState, method: &str, args: &Value) -> RpcResult {
    // Android 壳经 JNI 反向调用的内部通道：通知点击 / 前后台生命周期，参数即事件负载。
    if method == "__notif-click" {
        state.publish("notif-click", args.clone());
        return Ok(json!({ "ok": true }));
    }
    if method == "__lifecycle" {
        state.publish("lifecycle", args.clone());
        return Ok(json!({ "ok": true }));
    }

    // shim 的订阅握手：`{method, args:{subscribe:true}}` 只表示「该事件通道被使用过」，
    // 直接回成功，避免前端日志被 not_implemented 噪音刷屏（事件数据走 SSE，不走 RPC）。
    if args.get("subscribe").and_then(Value::as_bool) == Some(true) && is_known_channel(method) {
        return Ok(json!({ "subscribed": true, "channel": method }));
    }
    if OJ_CHANNELS.contains(&method) {
        return oj_dispatch(state, method, args);
    }
    match method {
        "get-version" => Ok(json!(state.version)),
        "get-platform" => Ok(json!(state.platform)),
        "load-setting" => Ok(state.settings.load()),
        "save-setting" => settings_save(state, args),
        "get-cache-size" => cache_size(state),
        "clear-cache" => clear_cache(state, args),
        "export-data" => export_data(state, args),
        "import-data" => import_data(state),
        "image-proxy" => image_proxy(state, args),
        "webstore-export" => webstore_export(state, args),
        "load-users-db" => load_users_db(state),
        "store-init" => store_init(state, args),
        "store-save-all" => store_save_all(state, args),
        "store-load-convos" => store_load_convos(state, args),
        "store-load-prefs" => store_load_prefs(state, args),
        "store-load-last-messages" => store_load_last_messages(state, args),
        "store-load-messages" => store_load_messages(state, args),
        "store-export-all" => store_export_all(state, args),
        "store-import-all" => store_import_all(state, args),
        // 清除登录态：真正的 Set-Cookie 过期头由 server.rs 的 rpc_handler 挂到响应上
        // （需要 Response 对象），这里只返回「已记录过的 cookie 名数量」。
        "clear-session-cookies" => Ok(json!(state.proxy.cookie_names().len())),
        _ => fallback(state, method, args),
    }
}

/// 当工具窗口代理请求带有 `toolId` / `_toolId` 时，校验该工具是否已获授对应权限。
fn required_tool_permission(method: &str) -> Option<&'static str> {
    match method {
        "select-file" | "select-image" | "save-file-to" | "download-file" | "export-markdown-png" => {
            Some("files")
        }
        "clipboard-write-text" | "clipboard-write-image" | "clipboard-read-text" => {
            Some("clipboard")
        }
        "notify" => Some("notifications"),
        "open-external" => Some("links"),
        "tool-send-image" => Some("chat.share"),
        "tool-users-req" | "tool-get-users-snapshot" => Some("users.read"),
        _ => None,
    }
}

fn extract_caller_tool_id(args: &Value) -> Option<&str> {
    let obj = match args {
        Value::Object(m) => Some(m),
        Value::Array(arr) => arr.first().and_then(Value::as_object),
        _ => None,
    }?;
    obj.get("_toolId")
        .or_else(|| obj.get("toolId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// 未在上面显式列出的 channel：先交给业务模块钩子（native → tools → updater），
/// 都不认识时按「已知但未实现 / 完全未知」返回（不 panic、不断连）。
fn fallback(state: &AppState, method: &str, args: &Value) -> RpcResult {
    if let (Some(perm), Some(tool_id)) = (required_tool_permission(method), extract_caller_tool_id(args)) {
        if !crate::tools::has_tool_permission(&state.data_dir, tool_id, perm) {
            return Ok(json!({
                "success": false,
                "code": "permission_denied",
                "error": format!("缺少权限：{perm}"),
            }));
        }
    }
    for hook in [
        crate::host_dispatch::dispatch,
        crate::tools::dispatch,
        crate::updates::dispatch,
    ] {
        if let Some(result) = hook(state, method, args) {
            return result;
        }
    }
    if is_known_channel(method) {
        Err(RpcError::not_implemented(method))
    } else {
        Err(RpcError::new("not_found", format!("未知 channel: {method}")))
    }
}

/// 取第一个位置参数；兼容三种调用形态：
/// - `args: [a, b]` 位置参数（preload `invoke(channel, ...args)`）；
/// - `args: {data: …}` / `{args: …}` 包装（旧协议）；
/// - `args: {username, md5pwd}` 命名参数直传（bridge 的 `rpc(method, {…})`）。
fn first_arg(args: &Value) -> Option<&Value> {
    match args {
        Value::Array(items) => items.first(),
        Value::Object(map) => match map.get("data").or_else(|| map.get("args")) {
            Some(inner) => Some(inner),
            // 没有包装键：把整个对象当命名参数包，否则 `{username, md5pwd}` 会被当成空参数。
            None => Some(args),
        },
        Value::Null => None,
        other => Some(other),
    }
}

/// 取第 `index` 个位置参数（只有 `args` 是数组时有效）。
fn arg_at(args: &Value, index: usize) -> Option<&Value> {
    match args {
        Value::Array(items) => items.get(index),
        _ if index == 0 => first_arg(args),
        _ => None,
    }
}

/// 第一个位置参数且必须是对象（`oj-send` / `oj-fetch-chats` 等的参数包）。
fn object_arg(args: &Value) -> Option<&serde_json::Map<String, Value>> {
    arg_at(args, 0).and_then(Value::as_object)
}

fn bool_field(args: &Value, key: &str) -> Option<bool> {
    object_arg(args)
        .and_then(|map| map.get(key))
        .and_then(Value::as_bool)
}

/// `oj-*` 通道（docs/RUST-ENGINE.md §3.1）：参数解析后转发给引擎线程。
///
/// 引擎未启动（例如 RPC 单测）时统一返回业务失败对象，不抛 `not_found`/`not_implemented`；
/// 会话失效等错误由引擎通过 `oj-status` / `oj-error` 事件通知，RPC 只回 `{success:false,...}`。
fn oj_dispatch(state: &AppState, method: &str, args: &Value) -> RpcResult {
    let Some(engine) = state.engine() else {
        return Ok(json!({
            "success": false,
            "reason": "engine_not_started",
            "message": "OJ 引擎未启动",
        }));
    };
    let result = match method {
        "oj-login" => {
            let (username, md5pwd) = match object_arg(args) {
                Some(map) => (
                    map.get("username").and_then(Value::as_str).unwrap_or_default(),
                    map.get("md5pwd").and_then(Value::as_str).unwrap_or_default(),
                ),
                None => (
                    arg_at(args, 0).and_then(Value::as_str).unwrap_or_default(),
                    arg_at(args, 1).and_then(Value::as_str).unwrap_or_default(),
                ),
            };
            if username.is_empty() || md5pwd.is_empty() {
                return Err(RpcError::invalid_args(
                    "oj-login 需要 username 与 md5pwd 两个参数",
                ));
            }
            engine.login(username, md5pwd)
        }
        "oj-logout" => engine.logout(),
        "oj-start" => {
            let poll_interval_ms = object_arg(args)
                .and_then(|map| map.get("pollInterval").or_else(|| map.get("pollIntervalMs")))
                .and_then(Value::as_u64)
                .or_else(|| arg_at(args, 0).and_then(Value::as_u64));
            engine.start(poll_interval_ms)
        }
        "oj-stop" => engine.stop(),
        // 读缓存而不是往引擎命令队列里排队：真实账号单轮同步可达数秒，排队会让前端超时。
        // 缓存为空（刚启动/从未 tick）时回退到引擎，保证首屏拿到真实快照。
        "oj-snapshot" => {
            let cached = state.engine_snapshot();
            if cached.is_null() {
                engine.snapshot()
            } else {
                Ok(cached)
            }
        }
        "oj-info" => engine.info(),
        "oj-group-action" => {
            let body = args
                .get("body")
                .cloned()
                .filter(Value::is_object)
                .or_else(|| object_arg(args).map(|map| Value::Object(map.clone())))
                .ok_or_else(|| RpcError::invalid_args("oj-group-action 需要 body 对象"))?;
            engine.group_action(body)
        }
        "oj-set-visibility" => {
            let hidden = bool_field(args, "hidden")
                .or_else(|| arg_at(args, 0).and_then(Value::as_bool))
                .ok_or_else(|| RpcError::invalid_args("oj-set-visibility 需要 hidden 布尔参数"))?;
            engine.set_visibility(hidden)
        }
        "oj-set-poll-interval" => {
            let ms = object_arg(args)
                .and_then(|map| map.get("ms").or_else(|| map.get("pollInterval")))
                .and_then(Value::as_u64)
                .or_else(|| arg_at(args, 0).and_then(Value::as_u64))
                .ok_or_else(|| RpcError::invalid_args("oj-set-poll-interval 需要毫秒数参数"))?;
            engine.set_poll_interval(ms)
        }
        "oj-fetch-chats" => {
            let Some(map) = object_arg(args) else {
                return Err(RpcError::invalid_args("oj-fetch-chats 需要参数对象"));
            };
            let kind = map.get("kind").and_then(Value::as_str).ok_or_else(|| {
                RpcError::invalid_args("oj-fetch-chats 缺少 kind（user/group/send_user）")
            })?;
            let as_opt_i64 = |v: &Value| -> Option<i64> {
                v.as_i64()
                    .or_else(|| v.as_f64().map(|f| f as i64))
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
            };
            engine.fetch_chats(
                kind,
                map.get("cid").and_then(|v| parse_uid_value(Some(v))),
                map.get("endMs").and_then(as_opt_i64),
                map.get("take").and_then(as_opt_i64),
                map.get("allowPage").and_then(Value::as_bool).unwrap_or(true),
            )
        }
        "oj-send" => {
            let Some(map) = object_arg(args) else {
                return Err(RpcError::invalid_args("oj-send 需要参数对象"));
            };
            let kind = map.get("type").and_then(Value::as_str).ok_or_else(|| {
                RpcError::invalid_args("oj-send 缺少 type（user/group/send_user）")
            })?;
            let target_id = map
                .get("targetId")
                .and_then(|v| parse_uid_value(Some(v)))
                .ok_or_else(|| RpcError::invalid_args("oj-send 缺少 targetId"))?;
            let content = match map.get("msgObj") {
                Some(Value::String(text)) => text.clone(),
                Some(value @ Value::Object(_)) => value
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                _ => {
                    return Err(RpcError::invalid_args(
                        "oj-send 缺少 msgObj（字符串或含 content 的对象）",
                    ))
                }
            };
            engine.send(kind, target_id, &content)
        }
        "oj-send-token-refresh" => engine.refresh_token(),
        "oj-notice-set" => {
            let Some(map) = object_arg(args) else {
                return Err(RpcError::invalid_args("oj-notice-set 需要参数对象"));
            };
            let id = map
                .get("id")
                .and_then(|v| parse_uid_value(Some(v)))
                .ok_or_else(|| RpcError::invalid_args("oj-notice-set 缺少 id"))?;
            let field = map
                .get("field")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_args("oj-notice-set 缺少 field"))?;
            let value = map
                .get("value")
                .and_then(Value::as_bool)
                .ok_or_else(|| RpcError::invalid_args("oj-notice-set 缺少 value 布尔值"))?;
            engine.notice_set(id, field, value)
        }
        "oj-notices-fetch" => {
            let silent = bool_field(args, "silent")
                .or_else(|| arg_at(args, 0).and_then(Value::as_bool))
                .unwrap_or(false);
            engine.notices_fetch(silent)
        }
        "oj-reconnect" => engine.reconnect(),
        "oj-ranklist" => {
            let page = object_arg(args)
                .and_then(|map| map.get("page"))
                .and_then(Value::as_u64)
                .or_else(|| arg_at(args, 0).and_then(Value::as_u64))
                .map(|page| page.min(u32::MAX as u64) as u32);
            engine.ranklist(page)
        }
        "oj-friends" => {
            let uid = object_arg(args)
                .and_then(|map| parse_uid_value(map.get("uid")))
                .or_else(|| parse_uid_value(arg_at(args, 0)))
                .ok_or_else(|| RpcError::invalid_args("oj-friends 缺少有效 uid"))?;
            let q = object_arg(args)
                .and_then(|map| map.get("q"))
                .and_then(Value::as_str)
                .or_else(|| arg_at(args, 1).and_then(Value::as_str))
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .ok_or_else(|| RpcError::invalid_args("oj-friends 缺少 q 参数"))?;
            engine.friends(uid, q)
        }
        other => {
            return Err(RpcError::new(
                "not_found",
                format!("未知 channel: {other}"),
            ))
        }
    };
    Ok(result.unwrap_or_else(|err| json!({ "success": false, "message": err })))
}

/// `save-setting`：`settings.rs` 负责 enc7f 加密与原子写；失败返回 false 而不是抛错（对齐 Electron）。
/// 写盘成功后联动开机自启、反代上游、OJ 客户端 base URL、更新检查与工具主题广播。
fn settings_save(state: &AppState, args: &Value) -> RpcResult {
    let data = first_arg(args)
        .ok_or_else(|| RpcError::invalid_args("save-setting 需要 1 个设置对象参数"))?;
    if !data.is_object() {
        return Err(RpcError::invalid_args("save-setting 的参数必须是对象"));
    }
    let prev = state.settings.load();
    let old_api_url = prev.get("apiUrl").and_then(Value::as_str).map(str::to_owned);
    let old_theme = prev.get("theme").and_then(Value::as_str).map(str::to_owned);
    let old_custom_vars = prev.get("customVars").cloned();

    let saved = state.settings.save(data);
    if saved {
        let launch_at_startup = data
            .get("launchAtStartup")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if let Err(err) = state.shell.sync_autostart(launch_at_startup) {
            tracing::warn!("同步开机自启失败: {err}");
        }
        if let Some(api_url) = data.get("apiUrl").and_then(Value::as_str) {
            if old_api_url.as_deref() != Some(api_url) {
                let upstream = state.proxy.set_upstream(api_url);
                if let Some(oj) = state.oj() {
                    if let Err(err) = oj.client.set_base(&upstream) {
                        tracing::warn!("更新 OJ 客户端 base URL 失败: {err}");
                    }
                }
            if state.shell.is_packaged() {
                let _ = state.shell.check_update();
                }
            }
        }
        let new_theme = data.get("theme").and_then(Value::as_str).map(str::to_owned);
        let new_custom_vars = data.get("customVars").cloned();
        if new_theme != old_theme || new_custom_vars != old_custom_vars {
            state.publish(
                "tool-theme-changed",
                json!({
                    "theme": new_theme.as_deref().unwrap_or("default"),
                    "customVars": new_custom_vars.unwrap_or(Value::Null),
                }),
            );
        }
    }
    Ok(json!(saved))
}

/// `get-cache-size`：口径与 Electron 一致——`data_dir/data` 递归 + `data.db`/`-wal`/`-shm`。
fn cache_size(state: &AppState) -> RpcResult {
    Ok(json!({
        "success": true,
        "size": crate::storage::cache_size(&state.data_dir),
    }))
}

/// `clear-cache`：按登录用户隔离清理旧 `.7c` 与 SQLite 消息表（对齐 Electron `index.js:2622-2633`）。
fn clear_cache(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return Ok(json!({ "success": false, "error": "未登录，无法清理缓存" }));
    };
    let Some(result) = state.with_storage(|storage| storage.clear_cache(uid)) else {
        return store_not_ready();
    };
    if result.get("success").and_then(Value::as_bool) == Some(true) {
        let baselines = state.data_dir.join("engine-baselines.json");
        if baselines.exists() {
            let _ = std::fs::remove_file(&baselines);
        }
    }
    Ok(result)
}

/// `export-data`：弹出保存框把前端导出的 JSON 备份写入文件（对齐 Electron `index.js:2572-2583`）。
fn export_data(state: &AppState, args: &Value) -> RpcResult {
    let payload = match first_arg(args) {
        Some(Value::String(text)) => text.clone(),
        Some(other) if !other.is_null() => serde_json::to_string(other)
            .map_err(|err| RpcError::internal(format!("序列化导出数据失败: {err}")))?,
        _ => String::new(),
    };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let default_name = format!("7fa4-chat-backup-{now_ms}.json");
    let request = SaveRequest {
        title: Some("导出聊天数据".to_string()),
        default_name,
        extensions: vec!["json".to_string()],
        path: None,
        source: SaveSource::Bytes(payload.into_bytes()),
    };
    match state.shell.save_file(request) {
        Ok(outcome) if outcome.saved => {
            let path = outcome.path.unwrap_or_default();
            Ok(json!({ "success": true, "path": path }))
        }
        Ok(_) => Ok(json!({ "success": false, "canceled": true })),
        Err(err) => {
            if let Some(result) = err.into_canceled_result() {
                return result;
            }
            Ok(json!({ "success": false, "error": err.message }))
        }
    }
}

/// `import-data`：弹出打开框读取 JSON 备份文件内容（对齐 Electron `index.js:2586-2597`）。
fn import_data(state: &AppState) -> RpcResult {
    let request = PickRequest {
        kind: PickKind::File,
        title: Some("导入聊天数据".to_string()),
        extensions: vec!["json".to_string()],
        multiple: false,
    };
    match state.shell.pick_files(request) {
        Ok(mut files) => match files.pop() {
            Some(file) => {
                let bytes = crate::native_core::decode_base64(&file.data_base64).unwrap_or_default();
                match String::from_utf8(bytes) {
                    Ok(data) => Ok(json!({ "success": true, "data": data })),
                    Err(err) => Ok(json!({ "success": false, "error": err.to_string() })),
                }
            }
            None => Ok(json!({ "success": false, "canceled": true })),
        },
        Err(err) => {
            if let Some(result) = err.into_canceled_result() {
                return result;
            }
            Ok(json!({ "success": false, "error": err.message }))
        }
    }
}

/// `image-proxy`：在 Rust 侧拉取远程图片并转成 `data:<mime>;base64,<b64>`，供 `tauri://localhost` 使用。
fn image_proxy(state: &AppState, args: &Value) -> RpcResult {
    let url = object_arg(args)
        .and_then(|map| map.get("url"))
        .and_then(Value::as_str)
        .or_else(|| arg_at(args, 0).and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let Some(url) = url else {
        return Ok(json!({ "ok": false, "error": "missing url" }));
    };
    match state.proxy.fetch_image_data_url(url) {
        Ok(data_url) => Ok(json!({ "ok": true, "dataUrl": data_url })),
        Err(err) => Ok(json!({ "ok": false, "error": err })),
    }
}

// 主窗 localStorage 跨 origin 迁移（B1）：渲染层把当前 origin 的键值送来落盘。
fn webstore_export(state: &AppState, args: &Value) -> RpcResult {
    let Some(map) = first_arg(args).and_then(Value::as_object) else {
        return Ok(json!({ "success": false, "error": "缺少 data" }));
    };
    let mut incoming = std::collections::BTreeMap::new();
    for (key, value) in map {
        if let Some(text) = value.as_str() {
            incoming.insert(key.clone(), text.to_string());
        }
    }
    match crate::webstore::merge_save(&state.data_dir, &incoming) {
        Ok(count) => Ok(json!({ "success": true, "keys": count })),
        Err(err) => Ok(json!({ "success": false, "error": err })),
    }
}

// ---------------------------------------------------------------------------
// 存储面（store-*）：参数为位置数组，返回 `{success, ...}`；存储未打开时统一
// `{success:false,error:"存储未初始化"}`（前端只认这些文案，与 Electron 一致）。
// ---------------------------------------------------------------------------

fn store_not_ready() -> RpcResult {
    Ok(json!({ "success": false, "error": "存储未初始化" }))
}

fn parse_uid_value(value: Option<&Value>) -> Option<i64> {
    let value = value?;
    let uid = match value {
        Value::Number(num) => num.as_i64()?,
        Value::String(text) => text.trim().parse::<i64>().ok()?,
        _ => return None,
    };
    (uid > 0).then_some(uid)
}

fn store_uid(args: &Value, index: usize) -> Option<i64> {
    if let Some(uid) = parse_uid_value(arg_at(args, index)) {
        return Some(uid);
    }
    if index == 0 {
        if let Some(map) = args.as_object() {
            if let Some(uid) = parse_uid_value(map.get("uid")) {
                return Some(uid);
            }
        }
    }
    None
}

fn store_uid_missing() -> RpcResult {
    Ok(json!({ "success": false, "error": "缺少 uid" }))
}

fn store_object_arg<'a>(
    args: &'a Value,
    index: usize,
    key: &str,
    error: &'static str,
) -> Result<&'a Value, RpcResult> {
    let found = args
        .get(index)
        .or_else(|| args.as_object().and_then(|map| map.get(key)));
    match found {
        Some(value) if value.is_object() => Ok(value),
        _ => Err(Ok(json!({ "success": false, "error": error }))),
    }
}

fn store_init(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let legacy_data = state.data_dir.join("data").join(format!("{uid}.7c"));
    let legacy_root = state.data_dir.join(format!("{uid}.7c"));
    let Some(result) = state.with_storage(|storage| {
        let init = storage.init_for_uid(uid);
        if legacy_data.is_file() {
            storage.migrate_legacy(uid, &legacy_data);
        } else if legacy_root.is_file() {
            storage.migrate_legacy(uid, &legacy_root);
        }
        init
    }) else {
        return store_not_ready();
    };
    Ok(result)
}

fn store_save_all(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let data = match store_object_arg(args, 1, "data", "data 需为对象") {
        Ok(data) => data,
        Err(ready) => return ready,
    };
    let Some(result) = state.with_storage(|storage| storage.save_all(uid, data)) else {
        return store_not_ready();
    };
    Ok(result)
}

fn store_load_convos(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let Some(result) = state.with_storage(|storage| storage.load_convos(uid)) else {
        return store_not_ready();
    };
    Ok(result)
}

fn store_load_prefs(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let Some(result) = state.with_storage(|storage| storage.load_prefs(uid)) else {
        return store_not_ready();
    };
    Ok(result)
}

fn store_load_last_messages(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let Some(result) = state.with_storage(|storage| storage.load_last_messages(uid)) else {
        return store_not_ready();
    };
    Ok(result)
}

fn store_load_messages(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let map = args.as_object();
    let kind = args
        .get(1)
        .or_else(|| map.and_then(|m| m.get("kind")))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let cid_val = args.get(2).or_else(|| map.and_then(|m| m.get("cid")));
    let Some(cid) = parse_uid_value(cid_val) else {
        return Ok(json!({ "success": false, "error": "缺少会话 id" }));
    };
    let parse_opt_i64 = |v: &Value| -> Option<i64> {
        v.as_i64()
            .or_else(|| v.as_f64().map(|f| f as i64))
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    };
    let limit = args
        .get(3)
        .or_else(|| map.and_then(|m| m.get("limit")))
        .and_then(parse_opt_i64)
        .unwrap_or(500);
    // before：0 / 缺省 = 无游标（Electron 中 0 也表示第一页）。
    let before = args
        .get(4)
        .or_else(|| map.and_then(|m| m.get("before").or_else(|| m.get("beforeId"))))
        .and_then(parse_opt_i64)
        .filter(|before| *before > 0);
    let Some(result) =
        state.with_storage(|storage| storage.load_messages(uid, &kind, cid, limit, before))
    else {
        return store_not_ready();
    };
    Ok(result)
}

fn store_export_all(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let Some(result) = state.with_storage(|storage| storage.export_all(uid)) else {
        return store_not_ready();
    };
    Ok(result)
}

fn store_import_all(state: &AppState, args: &Value) -> RpcResult {
    let Some(uid) = store_uid(args, 0) else {
        return store_uid_missing();
    };
    let data = match store_object_arg(args, 1, "data", "备份数据格式异常") {
        Ok(data) => data,
        Err(ready) => return ready,
    };
    let Some(result) = state.with_storage(|storage| storage.import_all(uid, data)) else {
        return store_not_ready();
    };
    Ok(result)
}

/// `load-users-db`：静态用户库 `users.7c`（packaged 在 renderer 根目录，dev 在 `public`）。
fn load_users_db(state: &AppState) -> RpcResult {
    // 注意传「目录」：storage::load_users_db 内部会拼 `users.7c`。之前这里传的是文件路径，
    // 拼出来变成 `users.7c/users.7c`，安卓上直接 ENOTDIR（Not a directory），用户库静默失效。
    let packaged_dir = state.dist_dir.clone();
    let dev_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../public");
    let dir = if packaged_dir.join("users.7c").is_file() {
        packaged_dir
    } else {
        dev_dir
    };
    Ok(crate::storage::load_users_db(&dir))
}

// ---------------------------------------------------------------------------
// 测试：channel 覆盖 + 骨架已实现 channel 的行为
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicU64, Ordering};

    use serde_json::json;

    use super::*;
    use crate::state::AppState;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_state() -> AppState {
        let index = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "7fa4-tauri-rpc-{}-{}",
            std::process::id(),
            index
        ));
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        AppState::for_test(dir.clone())
    }

    fn cleanup(state: &AppState) {
        let _ = std::fs::remove_dir_all(&state.data_dir);
    }

    #[test]
    fn channel_list_is_unique_and_non_empty() {
        let unique: HashSet<&str> = ALL_CHANNELS.iter().copied().collect();
        assert_eq!(unique.len(), ALL_CHANNELS.len(), "ALL_CHANNELS 有重复项");
        assert_eq!(ALL_CHANNELS.len(), 64, "与 tmp/_rpc-channels.json 去重后的 64 个 channel 不同步");
        assert!(ALL_CHANNELS.iter().all(|channel| !channel.is_empty()));
    }

    #[test]
    fn implemented_channels_are_known() {
        for channel in IMPLEMENTED_CHANNELS {
            assert!(
                ALL_CHANNELS.contains(&channel) || SHIM_CHANNELS.contains(&channel),
                "{channel} 已实现但不在权威 channel 清单里"
            );
        }
    }

    #[test]
    fn oj_channels_are_known_and_not_found_free() {
        let state = temp_state();
        for channel in OJ_CHANNELS {
            assert!(is_known_channel(channel), "{channel} 未登记为已知 channel");
            if let Err(err) = dispatch(&state, channel, &json!([])) { assert_ne!(err.code, "not_found", "{channel} 被当成未知 channel") }
        }
        cleanup(&state);
    }

    #[test]
    fn shim_channels_are_known_and_dispatched() {
        let state = temp_state();
        for channel in SHIM_CHANNELS {
            assert!(is_known_channel(channel), "{channel} 是 shim 通道却被当成未知");
            if let Err(err) = dispatch(&state, channel, &json!([{ "dir": "n" }])) { assert_ne!(
                err.code, "not_found",
                "{channel} 在 shim 清单里却被当成未知 channel"
            ) }
        }
        cleanup(&state);
    }

    #[test]
    fn every_known_channel_is_dispatched_without_not_found() {
        let state = temp_state();
        for channel in ALL_CHANNELS {
            if is_side_effecting(channel) {
                // 弹对话框 / 写剪贴板 / 发网络请求 / 起窗口的通道在单测里 dispatch 会阻塞
                // （例：download-file 空参数会弹「另存为」等人点），这里只校验已登记，
                // 真实行为由 VM 的 smoke.sh 覆盖。
                assert!(is_known_channel(channel), "{channel} 未登记为已知 channel");
                continue;
            }
            let result = dispatch(&state, channel, &json!([]));
            if let Err(err) = &result {
                assert_ne!(
                    err.code, "not_found",
                    "{channel} 在权威清单里却被当成未知 channel"
                );
            }
        }
        cleanup(&state);
    }

    /// 有副作用、不能在单测里真 dispatch 的通道（见上一个测试的注释）。
    fn is_side_effecting(channel: &str) -> bool {
        const PREFIXES: [&str; 5] = [
            "window-",
            "site-notice-",
            "tool-",
            "tools-",
            "clipboard-",
        ];
        PREFIXES.iter().any(|prefix| channel.starts_with(prefix))
            || matches!(
                channel,
                "notify"
                    | "select-file"
                    | "select-image"
                    | "save-file-to"
                    | "download-file"
                    | "download-url"
                    | "export-data"
                    | "import-data"
                    | "export-markdown-png"
                    | "open-external"
                    | "launch-camera"
                    | "cancel-camera"
                    | "start-file-drag"
                    | "app-flush-done"
                    | "check-for-update"
                    | "download-update"
                    | "install-update"
                    | "fetch-changelog"
                    | "fetch-sponsors"
                    | "clear-session-cookies"
            )
    }

    #[test]
    fn unimplemented_channels_return_not_implemented() {
        let state = temp_state();
        for channel in ALL_CHANNELS {
            if IMPLEMENTED_CHANNELS.contains(&channel) {
                continue;
            }
            match dispatch(&state, channel, &json!([])) {
                Err(err) => assert_eq!(err.code, "not_implemented", "{channel}"),
                Ok(value) => panic!("{channel} 未实现却返回成功: {value}"),
            }
        }
        cleanup(&state);
    }

    #[test]
    fn unknown_channel_returns_not_found() {
        let state = temp_state();
        match dispatch(&state, "settings.load", &json!([])) {
            Err(err) => assert_eq!(err.code, "not_found"),
            Ok(value) => panic!("未知 channel 不应成功: {value}"),
        }
        cleanup(&state);
    }

    #[test]
    fn get_version_and_platform() {
        let state = temp_state();
        assert_eq!(
            dispatch(&state, "get-version", &json!([])).unwrap(),
            json!(crate::VERSION)
        );
        assert_eq!(
            dispatch(&state, "get-platform", &json!([])).unwrap(),
            json!(crate::state::platform_name())
        );
        cleanup(&state);
    }

    #[test]
    fn settings_round_trip() {
        let state = temp_state();
        assert_eq!(
            dispatch(&state, "load-setting", &json!([])).unwrap(),
            json!({}),
            "缺少设置文件应返回空对象"
        );
        let saved = dispatch(
            &state,
            "save-setting",
            &json!([{ "theme": "midnight", "minimizeToTray": true }]),
        )
        .unwrap();
        assert_eq!(saved, json!(true));
        let loaded = dispatch(&state, "load-setting", &json!([])).unwrap();
        assert_eq!(loaded["theme"], json!("midnight"));
        assert_eq!(loaded["minimizeToTray"], json!(true));
        cleanup(&state);
    }

    #[test]
    fn settings_save_rejects_non_object() {
        let state = temp_state();
        let err = dispatch(&state, "save-setting", &json!(["nope"])).unwrap_err();
        assert_eq!(err.code, "invalid_args");
        let err = dispatch(&state, "save-setting", &json!([])).unwrap_err();
        assert_eq!(err.code, "invalid_args");
        cleanup(&state);
    }

    #[test]
    fn cache_size_sums_data_dir() {
        let state = temp_state();
        let nested = state.data_dir.join("data").join("uid-1");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("a.bin"), vec![0u8; 100]).unwrap();
        std::fs::write(state.data_dir.join("data.db"), vec![0u8; 50]).unwrap();
        let value = dispatch(&state, "get-cache-size", &json!([])).unwrap();
        assert_eq!(value["success"], json!(true));
        assert_eq!(value["size"], json!(150));
        cleanup(&state);
    }

    #[test]
    fn hash_map_order_does_not_matter_for_sticky() {
        // 防御性：sticky 快照顺序固定，避免测试/前端依赖 HashMap 随机序。
        let state = temp_state();
        state.publish_window_state();
        state.publish("window-maximized", json!(true));
        let events = state.bus.sticky_snapshot();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].channel, "window-state");
        assert_eq!(events[1].channel, "window-maximized");
        cleanup(&state);
    }

    #[test]
    fn store_uid_accepts_integer_and_numeric_string() {
        assert_eq!(store_uid(&json!([42]), 0), Some(42));
        assert_eq!(store_uid(&json!(["42"]), 0), Some(42));
        assert_eq!(store_uid(&json!({ "uid": "99" }), 0), Some(99));
        assert_eq!(store_uid(&json!([0]), 0), None);
        assert_eq!(store_uid(&json!(["-5"]), 0), None);
        assert_eq!(store_uid(&json!(["abc"]), 0), None);
    }

    #[test]
    fn clear_cache_removes_legacy_file_and_messages() {
        let state = temp_state();
        state.open_storage().unwrap();
        let legacy_dir = state.data_dir.join("data");
        std::fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_file = legacy_dir.join("21.7c");
        std::fs::write(&legacy_file, b"legacy").unwrap();

        let bad = dispatch(&state, "clear-cache", &json!([0])).unwrap();
        assert_eq!(bad["success"], json!(false));

        let ok = dispatch(&state, "clear-cache", &json!(["21"])).unwrap();
        assert_eq!(ok["success"], json!(true));
        assert!(!legacy_file.exists());
        cleanup(&state);
    }

    #[test]
    fn settings_save_updates_proxy_oj_base_and_publishes_theme() {
        let state = temp_state();
        let oj = state.init_oj().unwrap();
        let mut rx = state.bus.subscribe();

        let saved = dispatch(
            &state,
            "save-setting",
            &json!([{ "apiUrl": "https://oj.example.com", "theme": "dark" }]),
        )
        .unwrap();
        assert_eq!(saved, json!(true));
        assert_eq!(state.proxy.upstream(), "https://oj.example.com:8888");
        assert_eq!(oj.client.base(), "https://oj.example.com:8888/");

        // save-setting 可能同时触发其它事件（如 apiUrl 变更后的 update-status），
        // 这里只关心 tool-theme-changed，按通道筛选而不是取第一条。
        let mut theme_ev = None;
        while let Ok(ev) = rx.try_recv() {
            if ev.channel == "tool-theme-changed" {
                theme_ev = Some(ev);
                break;
            }
        }
        let ev = theme_ev.expect("未收到 tool-theme-changed 事件");
        assert_eq!(ev.data["theme"], json!("dark"));
        cleanup(&state);
    }

    #[test]
    fn image_proxy_rejects_missing_and_private_urls() {
        let state = temp_state();
        let missing = dispatch(&state, "image-proxy", &json!([])).unwrap();
        assert_eq!(missing["ok"], json!(false));
        assert_eq!(missing["error"], json!("missing url"));

        let local = dispatch(&state, "image-proxy", &json!([{ "url": "http://127.0.0.1:8080/a.png" }])).unwrap();
        assert_eq!(local["ok"], json!(false));
        assert_eq!(local["error"], json!("forbidden target"));
        cleanup(&state);
    }

    #[test]
    fn oj_friends_validates_args_and_handles_unstarted_engine() {
        let state = temp_state();
        let unstarted = dispatch(&state, "oj-friends", &json!([{ "uid": "7", "q": "alice" }])).unwrap();
        assert_eq!(unstarted["success"], json!(false));
        assert_eq!(unstarted["reason"], json!("engine_not_started"));
        cleanup(&state);
    }

    #[test]
    fn store_load_messages_accepts_string_uid_and_cid() {
        let state = temp_state();
        state.open_storage().unwrap();
        let res = dispatch(&state, "store-load-messages", &json!(["10", "user", "20", 50, 0])).unwrap();
        assert_eq!(res["success"], json!(true));
        cleanup(&state);
    }

    #[test]
    fn store_save_all_and_load_messages_accept_named_object_args() {
        let state = temp_state();
        state.open_storage().unwrap();
        let saved = dispatch(
            &state,
            "store-save-all",
            &json!({
                "uid": 10,
                "data": {
                    "messages": {
                        "user:20": [{
                            "id": 1001,
                            "from_user_id": 20,
                            "to_user_id": 10,
                            "content": "hello",
                            "send_time": 1700000000
                        }]
                    }
                }
            }),
        )
        .unwrap();
        assert_eq!(saved["success"], json!(true));

        let loaded = dispatch(
            &state,
            "store-load-messages",
            &json!({ "uid": 10, "kind": "user", "cid": 20, "limit": 100, "before": null }),
        )
        .unwrap();
        assert_eq!(loaded["success"], json!(true));
        assert_eq!(loaded["data"].as_array().unwrap().len(), 1);
        assert_eq!(loaded["data"][0]["id"], json!(1001));
        cleanup(&state);
    }
}
