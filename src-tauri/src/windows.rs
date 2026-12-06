//! 辅助窗口与工具宿主窗（对齐 Electron `src/main/index.js` 的 site-notice /
//! tool-windows.js 两段实现，接口见 ARCH-CONTRACT §4.1）。
//!
//! 设计要点：
//! - Tauri 1.8 没有 per-window preload，也没有 `Window::destroy`，因此辅助页的 `window.siteNotice`
//!   由本模块在 `WindowBuilder::initialization_script` 里注入一段**编译器内嵌**的兼容脚本
//!   （`src-tauri/shim/site-notice-compat.js`）实现：脚本用 `window.__7FA4_RPC__` 的 token 连 SSE 收
//!   状态、用 `fetch('/__rpc')` 发命令，完全不依赖 bridge。
//! - 所有窗口都走 `WindowUrl::External(http://127.0.0.1:<port>/<page>.html)`，页面由 server 静态服务并
//!   注入 boot（`__7FA4_RPC__` / `__7FA4_WIN__`）。
//! - 窗口对象与内存态集中在 `AUX` 一个 `Mutex<AuxState>` 里；事件回调通过 `AppHandle::state` 拿
//!   `Arc<AppState>` 推 SSE。
//! - 已知降级：Linux/v1.8 无 `set_visible_on_all_workspaces`（站内通知窗不能强制全工作区）；
//!   `show_inactive` 不可用，显示辅助窗一律 `show()`；没有托盘，主窗关闭隐藏见 main.rs。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, Position, Size, Window, WindowBuilder, WindowUrl};

use crate::rpc::{RpcError, RpcResult};
use crate::state::AppState;

/// 站内通知窗（Electron: SITE_NOTICE_WIDTH / MIN_H / MAX_H / MARGIN）。
const SITE_NOTICE_WIDTH: f64 = 380.0;
const SITE_NOTICE_MIN_H: f64 = 120.0;
const SITE_NOTICE_MAX_H: f64 = 440.0;
const SITE_NOTICE_DEFAULT_H: f64 = 168.0;
/// 贴边留白（Electron MARGIN）。
const EDGE_MARGIN: f64 = 16.0;
/// 工具窗请求主窗用户快照的超时（Electron 5s）。
const TOOL_USERS_TIMEOUT: Duration = Duration::from_secs(5);
/// 工具宿主窗默认/最小尺寸（新工具规范：期望 960x680，最小 480x360）。
const TOOL_WINDOW_W: f64 = 960.0;
const TOOL_WINDOW_H: f64 = 680.0;
const TOOL_WINDOW_MIN_W: f64 = 480.0;
const TOOL_WINDOW_MIN_H: f64 = 360.0;

/// 辅助页兼容脚本（编译期内嵌；安装包里不依赖源码路径）。
const SITE_NOTICE_COMPAT: &str = include_str!("../shim/site-notice-compat.js");
const TOOL_WINDOW_COMPAT: &str = include_str!("../shim/tool-window-compat.js");
/// 主窗同款 bridge shim（工具宿主页里是完整渲染层页面，需要 `window.api`）。
const API_SHIM: &str = include_str!(concat!(env!("OUT_DIR"), "/api-shim.bundle.js"));

struct ToolWindow {
    window: Window,
    meta: Value,
    background: bool,
    background_hidden: bool,
    dirty: bool,
    force_close: bool,
}

struct AuxState {
    site_notice: Option<Window>,
    site_notice_state: Value,
    site_notice_height: f64,
    tools: HashMap<String, ToolWindow>,
    /// 工具窗 → 主窗的 `tool-users-req` 等待者（reqId → 回包通道）。
    tool_users_waiters: HashMap<String, std::sync::mpsc::Sender<Value>>,
}

impl Default for AuxState {
    fn default() -> Self {
        Self {
            site_notice: None,
            site_notice_state: json!({}),
            site_notice_height: SITE_NOTICE_DEFAULT_H,
            tools: HashMap::new(),
            tool_users_waiters: HashMap::new(),
        }
    }
}

fn aux() -> MutexGuard<'static, AuxState> {
    static AUX: OnceLock<Mutex<AuxState>> = OnceLock::new();
    match AUX.get_or_init(|| Mutex::new(AuxState::default())).lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// 从 AppHandle 里取主进程共享状态（main.rs 用 `.manage(Arc<AppState>)`）。
fn shared_state(app: &AppHandle) -> Option<Arc<AppState>> {
    app.try_state::<Arc<AppState>>().map(|state| state.inner().clone())
}

fn app_handle() -> Option<AppHandle> {
    crate::native::app_handle()
}

fn rpc_internal(message: impl Into<String>) -> RpcError {
    RpcError::internal(message)
}

fn secondary_window_url(path_and_query: &str) -> Result<WindowUrl, RpcError> {
    if let Some(dev) = crate::server::dev_url() {
        let base = dev.trim_end_matches('/');
        let rel = path_and_query.trim_start_matches('/');
        let parsed = url::Url::parse(&format!("{base}/{rel}"))
            .map_err(|err| rpc_internal(format!("窗口地址非法: {err}")))?;
        return Ok(WindowUrl::External(parsed));
    }
    Ok(WindowUrl::App(std::path::PathBuf::from(path_and_query)))
}

// ---------------------------------------------------------------------------
// 站内通知窗
// ---------------------------------------------------------------------------

pub fn site_notice_sync(state: &AppState, payload: &Value) -> RpcResult {
    let app = app_handle().ok_or_else(|| rpc_internal("应用未就绪"))?;
    let has_notice = payload
        .get("notice")
        .map(|notice| !notice.is_null())
        .unwrap_or(false);
    if !has_notice {
        let window = {
            let mut guard = aux();
            guard.site_notice_state = payload.clone();
            guard.site_notice.take()
        };
        if let Some(window) = window {
            let _ = window.close();
        }
        return Ok(json!({ "success": true }));
    }

    let (existing, current_height) = {
        let mut guard = aux();
        guard.site_notice_state = payload.clone();
        (guard.site_notice.clone(), guard.site_notice_height)
    };
    if let Some(window) = existing {
        let _ = window.set_always_on_top(true);
        let (x, y) = site_notice_position(&window, current_height);
        let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
        let _ = window.show();
        state.publish("site-notice-state", payload.clone());
        return Ok(json!({ "success": true }));
    }

    let window_url = secondary_window_url("site-notice.html")?;
    let mut notice_builder = WindowBuilder::new(&app, "site-notice", window_url)
        .title("站点通知")
        .inner_size(SITE_NOTICE_WIDTH, current_height)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .initialization_script(SITE_NOTICE_COMPAT);
    // Windows/Linux 用透明窗口做圆角浮层；macOS 的透明窗口依赖 tauri 的
    // macos-private-api 特性（私有 API），不开启时 WindowBuilder 没有 transparent 方法，
    // 因此 macOS 退化为不透明无边框窗口（通知窗内容本身是浅色卡片，视觉差异很小）。
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        notice_builder = notice_builder.transparent(true);
    }
    let window = notice_builder
        .build()
        .map_err(|err| rpc_internal(format!("创建站内通知窗失败: {err}")))?;
    let (x, y) = site_notice_position(&window, current_height);
    let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
    let _ = window.show();

    {
        let mut guard = aux();
        guard.site_notice = Some(window.clone());
    }

    let event_app = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => {
            let mut guard = aux();
            guard.site_notice = None;
        }
        _ => {
            let _ = &event_app;
        }
    });

    state.publish("site-notice-state", payload.clone());
    Ok(json!({ "success": true }))
}

pub fn site_notice_cmd(state: &AppState, payload: &Value) -> RpcResult {
    let kind = payload.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "jump" => {
            let url = payload.get("url").and_then(Value::as_str).unwrap_or("");
            let ok = crate::native::open_external_url(url);
            Ok(json!({ "success": ok }))
        }
        _ => {
            // noticed / checked 回给主窗（Electron：主窗收 site-notice-action）。
            state.publish(
                "site-notice-action",
                json!({ "type": kind, "id": payload.get("id").cloned().unwrap_or(Value::Null) }),
            );
            Ok(json!({ "success": true }))
        }
    }
}

pub fn site_notice_resize(height: f64) -> RpcResult {
    let window = { aux().site_notice.clone() };
    let Some(window) = window else {
        return Ok(json!({ "success": false, "error": "通知窗未打开" }));
    };
    let height = height.clamp(SITE_NOTICE_MIN_H, SITE_NOTICE_MAX_H);
    {
        aux().site_notice_height = height;
    }
    let _ = window.set_size(Size::Logical(LogicalSize::new(SITE_NOTICE_WIDTH, height)));
    let (x, y) = site_notice_position(&window, height);
    let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
    Ok(json!({ "success": true }))
}

pub fn site_notice_state_json() -> Value {
    let guard = aux();
    json!({ "state": guard.site_notice_state })
}

fn site_notice_position(window: &Window, logical_height: f64) -> (i32, i32) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let (mx, my, mw, mh, scale) = match monitor {
        Some(monitor) => {
            let pos = monitor.position();
            let size = monitor.size();
            (
                f64::from(pos.x),
                f64::from(pos.y),
                f64::from(size.width),
                f64::from(size.height),
                monitor.scale_factor().max(1.0),
            )
        }
        None => (0.0, 0.0, 1280.0, 900.0, 1.0),
    };
    let taskbar_pad = if cfg!(target_os = "windows") { 48.0 } else { 0.0 };
    let x = mx + mw - (SITE_NOTICE_WIDTH + EDGE_MARGIN) * scale;
    let y = my + mh - (logical_height + EDGE_MARGIN + taskbar_pad) * scale;
    (x.round() as i32, y.round() as i32)
}

// ---------------------------------------------------------------------------
// 工具宿主窗
// ---------------------------------------------------------------------------

/// 取命名参数对象：兼容 `{...}` 与位置参数数组 `[{...}]`（bridge/curl 两种写法）。
fn first_object(args: &Value) -> Option<&serde_json::Map<String, Value>> {
    if let Some(object) = args.as_object() {
        return Some(object);
    }
    args.as_array()?.iter().find_map(Value::as_object)
}

pub fn open_tool_window(state: &AppState, args: &Value) -> RpcResult {
    let app = app_handle().ok_or_else(|| rpc_internal("应用未就绪"))?;
    let Some(payload) = first_object(args) else {
        return Ok(json!({ "success": false, "error": "工具参数无效" }));
    };
    let id = payload.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let id = if id.is_empty() {
        payload
            .get("id")
            .map(|value| value.to_string())
            .unwrap_or_default()
    } else {
        id
    };
    let id = id.trim_matches('"').to_string();
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| if id.is_empty() { "工具".to_string() } else { id.clone() });
    let tool_url = payload.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let version = payload.get("version").and_then(Value::as_str).unwrap_or("").to_string();
    let pending_event = payload
        .get("event")
        .filter(|event| event.get("name").and_then(Value::as_str).is_some())
        .cloned();
    let action_name = payload
        .get("action")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let action_params = payload.get("params").cloned().unwrap_or(Value::Null);
    let pending_action = action_name.as_ref().map(|act| {
        json!({
            "id": id,
            "action": act,
            "params": action_params,
        })
    });

    if !crate::tools::is_valid_tool_id(&id) {
        return Ok(json!({ "success": false, "error": "工具 ID 无效" }));
    }
    if !crate::native::is_valid_tool_url(&tool_url) {
        return Ok(json!({ "success": false, "error": "工具地址无效" }));
    }

    let label = format!("tool-{id}");
    if let Some(window) = app.get_window(&label) {
        let was_bg_hidden = {
            let mut guard = aux();
            if let Some(entry) = guard.tools.get_mut(&id) {
                let was = entry.background_hidden;
                entry.background_hidden = false;
                was
            } else {
                false
            }
        };
        if was_bg_hidden {
            publish_background_tools(state);
        }
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(act) = pending_action {
            let _ = window.emit("tool-action", act.clone());
            state.publish("tool-action", act);
        }
        if let Some(event) = pending_event {
            state.publish("tool-window-event", event);
        }
        return Ok(json!({ "success": true, "reused": true }));
    }

    let manifest = crate::tools::get_tool_manifest(&state.data_dir, &id);
    // 启动前校验工具声明的最低协议版本（docs/tools/工具开发协议.md §3.1 minProtocolVersion）。
    if let Some(m) = &manifest {
        if !crate::tools::is_protocol_compatible(m.min_protocol_version.as_deref()) {
            return Ok(json!({
                "success": false,
                "error": format!(
                    "工具「{}」要求宿主协议 ≥{}，当前宿主支持 {}，请升级 7FA4 Chat",
                    name,
                    m.min_protocol_version.as_deref().unwrap_or("1.0"),
                    crate::tools::HOST_PROTOCOL_VERSION
                )
            }));
        }
    }
    // 窗口初始化下发的授权/前版本/互调能力：供工具 bridge 做兼容性判断（协议 §5.1）。
    let installed_raw = crate::tools::read_installed_raw(&crate::tools::tools_root(&state.data_dir).join(&id));
    let installed_permissions: Vec<String> = match installed_raw
        .as_ref()
        .and_then(|v| v.get("permissions"))
        .and_then(Value::as_array)
    {
        Some(items) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        None => manifest
            .as_ref()
            .map(|m| m.permissions.clone())
            .unwrap_or_default(),
    };
    let granted_permissions: Vec<String> = match installed_raw
        .as_ref()
        .and_then(|v| v.get("grantedPermissions"))
        .and_then(Value::as_array)
    {
        Some(items) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        None => installed_permissions.clone(),
    };
    let previous_version = installed_raw
        .as_ref()
        .and_then(|v| v.get("previousVersion"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let win_w = manifest
        .as_ref()
        .and_then(|m| m.window.width)
        .unwrap_or(TOOL_WINDOW_W)
        .max(TOOL_WINDOW_MIN_W);
    let win_h = manifest
        .as_ref()
        .and_then(|m| m.window.height)
        .unwrap_or(TOOL_WINDOW_H)
        .max(TOOL_WINDOW_MIN_H);
    let min_w = manifest
        .as_ref()
        .and_then(|m| m.window.min_width)
        .unwrap_or(TOOL_WINDOW_MIN_W)
        .min(win_w);
    let min_h = manifest
        .as_ref()
        .and_then(|m| m.window.min_height)
        .unwrap_or(TOOL_WINDOW_MIN_H)
        .min(win_h);
    let background = manifest.as_ref().map(|m| m.window.background).unwrap_or(false);

    let window_url = secondary_window_url("tool-window.html")?;
    let meta = json!({
        "id": id,
        "name": name,
        "url": tool_url,
        "version": version,
        "background": background,
        "pendingEvent": pending_event.clone().unwrap_or(Value::Null),
        "pendingAction": pending_action.clone().unwrap_or(Value::Null),
        "themeSetting": theme_setting(state),
        "hostSettings": host_settings(state),
        // 协议协商字段（§5.1）：宿主协议版本、工具权限声明、前版本、是否单实例。
        "protocolVersion": crate::tools::HOST_PROTOCOL_VERSION,
        "minProtocolVersion": manifest
            .as_ref()
            .and_then(|m| m.min_protocol_version.clone())
            .unwrap_or_else(|| crate::tools::HOST_PROTOCOL_VERSION.to_string()),
        "permissions": installed_permissions,
        "grantedPermissions": granted_permissions,
        "previousVersion": previous_version,
        "singleInstance": true,
    });
    let meta_script = format!(
        "window.__7FA4_TOOL_META__ = {};\n",
        serde_json::to_string(&meta).unwrap_or_else(|_| "null".to_string())
    );

    let window = WindowBuilder::new(&app, &label, window_url)
        .title(&name)
        .inner_size(win_w, win_h)
        .min_inner_size(min_w, min_h)
        .resizable(true)
        .decorations(true)
        .visible(false)
        .initialization_script(&meta_script)
        .initialization_script(API_SHIM)
        .initialization_script(TOOL_WINDOW_COMPAT)
        .build()
        .map_err(|err| rpc_internal(format!("创建工具窗口失败: {err}")))?;

    let window_id = id.clone();
    {
        let mut guard = aux();
        guard.tools.insert(
            id.clone(),
            ToolWindow {
                window: window.clone(),
                meta: meta.clone(),
                background,
                background_hidden: false,
                dirty: false,
                force_close: false,
            },
        );
    }
    let event_window = window.clone();
    let event_app = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            let (force_close, dirty, is_bg) = {
                let guard = aux();
                guard
                    .tools
                    .get(&window_id)
                    .map(|t| (t.force_close, t.dirty, t.background))
                    .unwrap_or((true, false, false))
            };
            if force_close {
                return;
            }
            if dirty {
                api.prevent_close();
                let payload = json!({ "id": window_id });
                let _ = event_window.emit("tool-close-requested", payload.clone());
                if let Some(state) = shared_state(&event_app) {
                    state.publish("tool-close-requested", payload);
                }
            } else if is_bg {
                api.prevent_close();
                {
                    let mut guard = aux();
                    if let Some(entry) = guard.tools.get_mut(&window_id) {
                        entry.background_hidden = true;
                    }
                }
                let _ = event_window.hide();
                if let Some(state) = shared_state(&event_app) {
                    publish_background_tools(&state);
                }
            }
        }
        tauri::WindowEvent::Destroyed => {
            let was_bg = {
                let mut guard = aux();
                guard
                    .tools
                    .remove(&window_id)
                    .map(|t| t.background || t.background_hidden)
                    .unwrap_or(false)
            };
            if was_bg {
                if let Some(state) = shared_state(&event_app) {
                    publish_background_tools(&state);
                }
            }
        }
        _ => {}
    });
    let _ = window.show();
    let _ = window.set_focus();
    state.publish("tool-window-init", meta);
    Ok(json!({ "success": true, "reused": false }))
}

pub fn get_tool_window_init(state: &AppState, args: &Value) -> RpcResult {
    let object = first_object(args);
    let tool_id = object
        .and_then(|value| value.get("toolId").or_else(|| value.get("id")))
        .and_then(Value::as_str)
        .map(str::to_string);
    let guard = aux();
    let found = match &tool_id {
        Some(id) => guard.tools.get(id).map(|tool| tool.meta.clone()),
        None => {
            // 没有 toolId 时取唯一打开的工具窗（单工具场景兜底）。
            if guard.tools.len() == 1 {
                guard.tools.values().next().map(|tool| tool.meta.clone())
            } else {
                None
            }
        }
    };
    drop(guard);
    let Some(mut meta) = found else {
        return Ok(Value::Null);
    };
    // Electron：pendingEvent / pendingAction 一次性取走。
    if let Some(obj) = meta.as_object_mut() {
        obj.insert("themeSetting".into(), theme_setting(state));
        obj.insert("hostSettings".into(), host_settings(state));
        if let Some(pending) = obj.get("pendingEvent").cloned() {
            if !pending.is_null() {
                obj.insert("pendingEvent".into(), Value::Null);
            }
        }
        if let Some(pending_act) = obj.get("pendingAction").cloned() {
            if !pending_act.is_null() {
                obj.insert("pendingAction".into(), Value::Null);
            }
        }
    }
    Ok(meta)
}

fn background_tool_ids() -> Vec<String> {
    let guard = aux();
    let mut ids: Vec<String> = guard
        .tools
        .iter()
        .filter(|(_, tool)| tool.background && tool.background_hidden)
        .map(|(id, _)| id.clone())
        .collect();
    ids.sort();
    ids
}

fn publish_background_tools(state: &AppState) {
    let ids = background_tool_ids();
    state.publish("tools-background-changed", json!({ "ids": ids }));
}

pub fn list_background_tools() -> RpcResult {
    Ok(json!({ "success": true, "ids": background_tool_ids() }))
}

pub fn stop_background_tool(state: &AppState, tool_id: &str) -> RpcResult {
    let window = {
        let mut guard = aux();
        if let Some(entry) = guard.tools.get_mut(tool_id) {
            entry.force_close = true;
            entry.dirty = false;
            entry.background_hidden = false;
            Some(entry.window.clone())
        } else {
            None
        }
    };
    if let Some(window) = window {
        let _ = window.close();
    }
    publish_background_tools(state);
    Ok(json!({ "success": true }))
}

pub fn set_tool_window_dirty(tool_id: &str, dirty: bool) -> RpcResult {
    let mut guard = aux();
    if let Some(entry) = guard.tools.get_mut(tool_id) {
        entry.dirty = dirty;
        return Ok(json!({ "success": true }));
    }
    Ok(json!({ "success": false, "error": "工具窗口未打开" }))
}

pub fn confirm_tool_window_close(state: &AppState, tool_id: &str, allow: bool) -> RpcResult {
    if !allow {
        return Ok(json!({ "success": true }));
    }
    let (window, is_bg) = {
        let mut guard = aux();
        if let Some(entry) = guard.tools.get_mut(tool_id) {
            entry.dirty = false;
            if entry.background {
                entry.background_hidden = true;
                (Some(entry.window.clone()), true)
            } else {
                entry.force_close = true;
                (Some(entry.window.clone()), false)
            }
        } else {
            (None, false)
        }
    };
    if let Some(window) = window {
        if is_bg {
            let _ = window.hide();
            publish_background_tools(state);
        } else {
            let _ = window.close();
        }
    }
    Ok(json!({ "success": true }))
}

pub fn set_tool_window_title(tool_id: &str, title: &str) -> RpcResult {
    let window = {
        let guard = aux();
        guard.tools.get(tool_id).map(|t| t.window.clone())
    };
    if let Some(window) = window {
        let _ = window.set_title(title);
        return Ok(json!({ "success": true }));
    }
    Ok(json!({ "success": false, "error": "工具窗口未打开" }))
}

pub fn close_tool_window(tool_id: &str) -> RpcResult {
    let window = {
        let guard = aux();
        guard.tools.get(tool_id).map(|tool| tool.window.clone())
    };
    if let Some(window) = window {
        // v1 无 destroy：close() 触发 CloseRequested（默认放行）→ Destroyed 清理。
        let _ = window.close();
    }
    Ok(json!({ "success": true }))
}

pub fn close_all_aux() {
    let (notice, tools) = {
        let guard = aux();
        (
            guard.site_notice.clone(),
            guard
                .tools
                .values()
                .map(|tool| tool.window.clone())
                .collect::<Vec<_>>(),
        )
    };
    if let Some(window) = notice {
        let _ = window.close();
    }
    for window in tools {
        let _ = window.close();
    }
}

pub fn send_tool_image(state: &AppState, payload: &Value) -> RpcResult {
    let Some(app) = app_handle() else {
        return Ok(json!({ "success": false, "error": "主窗口未就绪" }));
    };
    let Some(main) = app.get_window("main") else {
        return Ok(json!({ "success": false, "error": "主窗口未就绪" }));
    };
    let _ = main.show();
    let _ = main.set_focus();
    state.publish("tool-send-image", payload.clone());
    Ok(json!({ "success": true }))
}

/// 工具窗请求主窗用户快照：广播 `tool-users-req`，等主窗 `tool-users-res`（5s 超时回落）。
pub fn request_tool_users(state: &AppState) -> RpcResult {
    use std::sync::mpsc;

    let req_id = format!("req-{}", rand::random::<u64>());
    let (tx, rx) = mpsc::channel::<Value>();
    {
        let mut guard = aux();
        guard.tool_users_waiters.insert(req_id.clone(), tx);
    }
    state.publish("tool-users-req", json!({ "reqId": req_id }));
    let response = rx.recv_timeout(TOOL_USERS_TIMEOUT).ok();
    {
        let mut guard = aux();
        guard.tool_users_waiters.remove(&req_id);
    }
    Ok(response.unwrap_or_else(|| {
        json!({ "users": {}, "usersJson": {}, "ranklistOrder": [] })
    }))
}

pub fn resolve_tool_users(args: &Value) -> RpcResult {
    let req_id = args.get("reqId").and_then(Value::as_str).unwrap_or("");
    let snapshot = args
        .get("snapshot")
        .cloned()
        .unwrap_or_else(|| json!({ "users": {}, "usersJson": {}, "ranklistOrder": [] }));
    let sender = {
        let mut guard = aux();
        guard.tool_users_waiters.remove(req_id)
    };
    if let Some(sender) = sender {
        let _ = sender.send(snapshot);
    }
    Ok(json!({ "success": true }))
}

fn theme_setting(state: &AppState) -> Value {
    let settings = state.settings.load();
    json!({
        "theme": settings.get("theme").cloned().unwrap_or_else(|| json!("default")),
        "customVars": settings.get("customVars").cloned().unwrap_or(Value::Null),
    })
}

fn host_settings(state: &AppState) -> Value {
    let settings = state.settings.load();
    let zoom = settings
        .get("zoom")
        .and_then(Value::as_f64)
        .unwrap_or(1.0);
    let reduce_motion = settings
        .get("reduceMotion")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    json!({
        "zoom": zoom,
        "reduceMotion": reduce_motion,
    })
}
