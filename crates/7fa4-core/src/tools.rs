//! 在线工具（`tools-*`）与 tool origin 静态服务。
//!
//! 语义对齐 Electron `src/main/index.js:1905-2313`：manifest 拉取/校验、逐文件安装
//! （size + sha256 双重校验）、staging 目录原子切换、`installed.json`、卸载、入口 URL。
//!
//! **工具包形态 = 纯静态 HTML/JS 目录**（无归档、无 Node 进程，见 RUST-DESIGN §4.7.1），
//! 因此这里不依赖 zip/解包库：文件逐个从 GitLab generic 包下载后按原相对路径落盘。
//!
//! 接线（由 main/server 负责）：
//! ```ignore
//! // server.rs 里把原来的私有 `fn tool_router` 换成：
//! let router = crate::tools::tool_router(state.clone());
//! axum::serve(tool_listener, router).await
//! ```
//! 入口 URL 形如 `http://127.0.0.1:<tool_port>/__tools/<id>/<entry>`，由渲染层塞进
//! 工具宿主窗的 iframe（Electron 时代的 `tool://<id>/<entry>` 在 Tauri 下不可用）。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use reqwest::cookie::CookieStore as _;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tracing::{info, warn};

use crate::rpc::RpcResult;
use crate::state::AppState;

/// 工具清单请求超时（对齐 Electron `MANIFEST_TIMEOUT_MS`）。
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(20);
/// 单个工具文件请求超时（对齐 Electron `FILE_TIMEOUT_MS`）。
const FILE_TIMEOUT: Duration = Duration::from_secs(60);
/// `installed.json` 文件名（对齐 Electron）。
const INSTALLED_FILE: &str = "installed.json";
/// 缺省入口（对齐 Electron）。
const DEFAULT_ENTRY: &str = "index.html";
/// 离线商店目录缓存文件名。
const CATALOG_CACHE_FILE: &str = "tools-catalog-cache.json";
/// 单个工具隔离 KV 存储上限（5 MiB）。
const TOOL_STORAGE_QUOTA_BYTES: usize = 5 * 1024 * 1024;
/// zip 解压单文件大小上限（50 MiB）与总大小上限（100 MiB）。
const ZIP_MAX_FILE_BYTES: u64 = 50 * 1024 * 1024;
const ZIP_MAX_TOTAL_BYTES: u64 = 100 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 数据类型
// ---------------------------------------------------------------------------

/// 工具包内单个文件（相对路径 + 大小 + sha256），形状对齐 Electron manifest。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// 规范化后的工具元数据（`normalizeToolMeta` 的 Rust 版）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolMeta {
    pub id: String,
    pub name: String,
    pub desc: String,
    pub icon: String,
    pub version: String,
    /// 恒为 `<id>/<version>`（Electron 也强制这个值）。
    pub dir: String,
    pub entry: String,
    pub size: u64,
    pub min_app_version: String,
    pub files: Vec<ToolFile>,
}

/// 已安装工具（读自 `<tools>/<id>/installed.json`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledInfo {
    pub version: String,
    pub installed_at: String,
    pub size: u64,
    pub files: Vec<ToolFile>,
}

/// 工具窗口配置（来自 `manifest.json` 的 `window` 字段）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ToolWindowConfig {
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub min_width: Option<f64>,
    pub min_height: Option<f64>,
    pub background: bool,
}

/// 工具内容安全策略放宽声明（来自 `manifest.json` 的 `csp` 字段）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolCspConfig {
    pub inline_script: bool,
    pub wasm: bool,
    pub iframe: Vec<String>,
    pub data_font: bool,
}

/// 供宿主窗口生命周期与动态 CSP 使用的已安装工具清单。
#[derive(Debug, Clone, PartialEq)]
pub struct ToolManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub entry: String,
    pub window: ToolWindowConfig,
    pub network_domains: Vec<String>,
    pub csp: ToolCspConfig,
    pub permissions: Vec<String>,
    pub actions: Vec<Value>,
    /// 工具声明的最低宿主协议版本（`tool.json` 的 `minProtocolVersion`，缺省视为 "1.0"）。
    pub min_protocol_version: Option<String>,
}

/// 宿主当前实现的工具桥接协议版本（见 docs/tools/工具开发协议.md 的 `minProtocolVersion`）。
pub const HOST_PROTOCOL_VERSION: &str = "1.0";

/// 解析 `major.minor`；非数字段按 0 处理（宽容解析，避免脏 manifest 直接炸窗口）。
fn parse_protocol_version(raw: &str) -> (u64, u64) {
    let mut parts = raw
        .trim()
        .split('.')
        .filter_map(|part| part.trim().parse::<u64>().ok());
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0))
}

/// 判断工具声明的 `minProtocolVersion` 是否被当前宿主满足。
/// `None` / 空串按 "1.0" 处理；宿主版本恒为 `HOST_PROTOCOL_VERSION`。
pub fn is_protocol_compatible(min_protocol_version: Option<&str>) -> bool {
    let raw = min_protocol_version.unwrap_or(HOST_PROTOCOL_VERSION).trim();
    let raw = if raw.is_empty() { HOST_PROTOCOL_VERSION } else { raw };
    parse_protocol_version(raw) <= parse_protocol_version(HOST_PROTOCOL_VERSION)
}

/// 每个工具一把安装锁（同工具并发安装串行化；不同工具互不影响）。
fn tool_lock(id: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let locks = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = locks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .entry(id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

// ---------------------------------------------------------------------------
// 纯校验/规范化（离线可测）
// ---------------------------------------------------------------------------

/// `<tools-data>` 根目录：`<data_dir>/tools-data`（按工具 id 隔离的 KV 存储）。
pub fn tools_data_root(data_dir: &Path) -> PathBuf {
    data_dir.join("tools-data")
}

/// 每个工具的数据锁（隔离 KV 读写串行化）。
fn tool_data_lock(id: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    let locks = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = locks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .entry(id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// 从已安装工具目录读取 `ToolManifest`（优先 `<version>/manifest.json`，回退 `installed.json`）。
pub fn get_tool_manifest(data_dir: &Path, id: &str) -> Option<ToolManifest> {
    if !is_valid_tool_id(id) {
        return None;
    }
    let id_dir = tools_root(data_dir).join(id);
    let installed_text = fs::read_to_string(id_dir.join(INSTALLED_FILE)).ok()?;
    let installed_val: Value = serde_json::from_str(&installed_text).ok()?;
    let version = installed_val.get("version")?.as_str()?.to_string();
    if !is_valid_tool_version(&version) {
        return None;
    }
    let manifest_path = id_dir.join(&version).join("manifest.json");
    let manifest_val = fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let src = manifest_val.as_ref().unwrap_or(&installed_val);
    let obj = src.as_object()?;

    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .or_else(|| installed_val.get("name").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .unwrap_or(id)
        .to_string();
    let entry = obj
        .get("entry")
        .and_then(Value::as_str)
        .or_else(|| installed_val.get("entry").and_then(Value::as_str))
        .filter(|s| is_safe_tool_rel_path(s))
        .unwrap_or(DEFAULT_ENTRY)
        .to_string();

    let win_obj = obj
        .get("window")
        .or_else(|| installed_val.get("window"))
        .and_then(Value::as_object);
    let window = ToolWindowConfig {
        width: win_obj.and_then(|w| w.get("width")).and_then(Value::as_f64),
        height: win_obj.and_then(|w| w.get("height")).and_then(Value::as_f64),
        min_width: win_obj
            .and_then(|w| w.get("minWidth").or_else(|| w.get("min_width")))
            .and_then(Value::as_f64),
        min_height: win_obj
            .and_then(|w| w.get("minHeight").or_else(|| w.get("min_height")))
            .and_then(Value::as_f64),
        background: win_obj
            .and_then(|w| w.get("background"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };

    let network_domains = obj
        .get("network")
        .or_else(|| installed_val.get("network"))
        .and_then(Value::as_object)
        .and_then(|n| n.get("domains"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let csp_obj = obj
        .get("csp")
        .or_else(|| installed_val.get("csp"))
        .and_then(Value::as_object);
    let iframe_list = match csp_obj.and_then(|c| c.get("iframe")) {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Some(Value::Bool(true)) => vec!["https:".to_string()],
        _ => Vec::new(),
    };
    let csp = ToolCspConfig {
        inline_script: csp_obj
            .and_then(|c| c.get("inlineScript").or_else(|| c.get("inline_script")))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        wasm: csp_obj
            .and_then(|c| c.get("wasm"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        iframe: iframe_list,
        data_font: csp_obj
            .and_then(|c| c.get("dataFont").or_else(|| c.get("data_font")))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };

    let permissions = parse_string_list(
        obj.get("permissions")
            .or_else(|| installed_val.get("permissions")),
    );
    let actions = obj
        .get("actions")
        .or_else(|| installed_val.get("actions"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let min_protocol_version = obj
        .get("minProtocolVersion")
        .or_else(|| installed_val.get("minProtocolVersion"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    Some(ToolManifest {
        id: id.to_string(),
        name,
        version,
        entry,
        window,
        network_domains,
        csp,
        permissions,
        actions,
        min_protocol_version,
    })
}

fn parse_string_list(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 权限名归一：manifest 里写的是 `files.read` / `clipboard.write` / `timer.float`
/// 这类细分权限，而 RPC 侧按能力族（`files` / `clipboard` / `timerFloat`）校验。
/// 两侧都归一后再比较，避免「声明了却永远匹配不上」。
pub fn canonical_permission(permission: &str) -> Option<&'static str> {
    let lowered = permission.trim().to_ascii_lowercase();
    Some(match lowered.as_str() {
        "files" | "files.read" | "files.write" => "files",
        "clipboard" | "clipboard.read" | "clipboard.write" => "clipboard",
        "notifications" | "notify" => "notifications",
        "links" | "links.open" | "shell.open" => "links",
        "timer.float" | "timerfloat" | "timer_float" => "timerFloat",
        "chat.share" => "chat.share",
        "users.read" | "users" => "users.read",
        "tools.call" | "tools.invoke" => "tools.call",
        "theme" => "theme",
        "storage" => "storage",
        "logs" => "logs",
        "window" => "window",
        _ => return None,
    })
}

/// 校验工具是否已获授某项权限（核心能力 `theme`/`storage`/`logs`/`window` 默认允许）。
pub fn has_tool_permission(data_dir: &Path, id: &str, permission: &str) -> bool {
    let required = match canonical_permission(permission) {
        Some(name) => name,
        None => return false,
    };
    if matches!(required, "theme" | "storage" | "logs" | "window") {
        return true;
    }
    if !is_valid_tool_id(id) {
        return false;
    }
    let id_dir = tools_root(data_dir).join(id);
    let Ok(text) = fs::read_to_string(id_dir.join(INSTALLED_FILE)) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let granted = val
        .get("grantedPermissions")
        .or_else(|| val.get("permissions"));
    parse_string_list(granted)
        .iter()
        .any(|p| canonical_permission(p) == Some(required))
}

/// CSP 安全令牌：拒绝会导致指令注入的字符。
fn sanitize_csp_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains(';')
        || trimmed.contains('\r')
        || trimmed.contains('\n')
        || trimmed.contains('\'')
        || trimmed.contains('"')
        || trimmed.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// 按工具 manifest 生成 CSP（桌面本地 HTTP 工具页与 `tool:` 协议共用）。
pub fn build_tool_csp(manifest: Option<&ToolManifest>) -> String {
    let mut script_parts = vec!["'self'".to_string()];
    let mut img_parts = vec!["'self'".to_string(), "data:".to_string(), "blob:".to_string()];
    let mut font_parts = vec!["'self'".to_string()];
    let mut connect_parts = vec!["'self'".to_string(), "data:".to_string(), "blob:".to_string()];
    let mut frame_parts = vec!["'self'".to_string()];

    if let Some(m) = manifest {
        if m.csp.inline_script {
            script_parts.push("'unsafe-inline'".to_string());
        }
        if m.csp.wasm {
            script_parts.push("'wasm-unsafe-eval'".to_string());
        }
        if m.csp.data_font {
            font_parts.push("data:".to_string());
        }
        for domain in &m.network_domains {
            if let Some(clean) = sanitize_csp_token(domain) {
                connect_parts.push(clean.clone());
                img_parts.push(clean);
            }
        }
        for iframe_src in &m.csp.iframe {
            if let Some(clean) = sanitize_csp_token(iframe_src) {
                frame_parts.push(clean);
            }
        }
    }

    format!(
        "default-src 'self'; script-src {}; style-src 'self' 'unsafe-inline'; img-src {}; font-src {}; connect-src {}; frame-src {}",
        script_parts.join(" "),
        img_parts.join(" "),
        font_parts.join(" "),
        connect_parts.join(" "),
        frame_parts.join(" ")
    )
}

/// `<tools>` 根目录：`<data_dir>/tools`。
pub fn tools_root(data_dir: &Path) -> PathBuf {
    data_dir.join("tools")
}

/// 对齐 Electron `TOOL_ID_RE = /^[a-z0-9][a-z0-9_-]*$/`。
pub fn is_valid_tool_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}

/// 对齐 Electron `TOOL_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/`。
pub fn is_valid_tool_version(version: &str) -> bool {
    let bytes = version.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b'-'))
}

/// 对齐 Electron `TOOL_SHA256_RE = /^[0-9a-f]{64}$/`。
pub fn is_valid_sha256(sha: &str) -> bool {
    sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// 对齐 Electron `TOOL_ICON_RE = /^[a-z0-9][a-z0-9 _-]{0,63}$/i`。
pub fn is_valid_tool_icon(icon: &str) -> bool {
    let len = icon.chars().count();
    if len == 0 || len > 64 {
        return false;
    }
    let mut chars = icon.chars();
    let first = chars.next().unwrap_or(' ');
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '-'))
}

/// 对齐 Electron `isSafeToolRelPath`：拒绝空、NUL、绝对路径、盘符、`.`/`..` 段。
pub fn is_safe_tool_rel_path(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes[0] == b'/' || bytes[0] == b'\\' {
        return false;
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    path.split(['/', '\\']).all(|segment| {
        !segment.is_empty() && segment != "." && segment != ".." && !segment.contains('\0')
    })
}

/// 对齐 Electron `compareToolVersion`：按 `.` 分段数值比较，缺位补 0。
pub fn compare_tool_version(a: &str, b: &str) -> i32 {
    let parse = |value: &str| -> Vec<u64> {
        value
            .split('.')
            .map(|part| part.trim().parse::<u64>().unwrap_or(0))
            .collect()
    };
    let left = parse(a);
    let right = parse(b);
    let len = left.len().max(right.len());
    for index in 0..len {
        let l = left.get(index).copied().unwrap_or(0);
        let r = right.get(index).copied().unwrap_or(0);
        if l != r {
            return if l > r { 1 } else { -1 };
        }
    }
    0
}

/// 对齐 Electron `normalizeToolMeta`（非法返回 `None`，调用方回「工具信息无效」）。
pub fn normalize_tool_meta(raw: &Value) -> Option<ToolMeta> {
    let object = raw.as_object()?;

    let id = object.get("id")?.as_str()?;
    if !is_valid_tool_id(id) {
        return None;
    }
    let version = object.get("version")?.as_str()?;
    if !is_valid_tool_version(version) {
        return None;
    }

    let expected_dir = format!("{id}/{version}");
    let dir = match object.get("dir") {
        None | Some(Value::Null) => expected_dir.clone(),
        Some(value) => value.as_str()?.to_string(),
    };
    if dir != expected_dir {
        return None;
    }

    let entry = match object.get("entry") {
        None | Some(Value::Null) => DEFAULT_ENTRY.to_string(),
        Some(value) => value.as_str()?.to_string(),
    };
    if !is_safe_tool_rel_path(&entry) {
        return None;
    }

    let raw_files = object.get("files")?.as_array()?;
    if raw_files.is_empty() {
        return None;
    }
    let mut files: Vec<ToolFile> = Vec::with_capacity(raw_files.len());
    let mut seen: HashSet<String> = HashSet::new();
    let mut total: u64 = 0;
    for raw_file in raw_files {
        let file = parse_tool_file(raw_file)?;
        if !seen.insert(file.path.clone()) {
            return None;
        }
        total = total.checked_add(file.size)?;
        files.push(file);
    }
    if !files.iter().any(|file| file.path == entry) {
        return None;
    }

    let name = object
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(id)
        .to_string();
    let desc = object
        .get("desc")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let icon = object
        .get("icon")
        .and_then(Value::as_str)
        .filter(|value| is_valid_tool_icon(value))
        .unwrap_or("fas fa-puzzle-piece")
        .to_string();
    let min_app_version = object
        .get("minAppVersion")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    Some(ToolMeta {
        id: id.to_string(),
        name,
        desc,
        icon,
        version: version.to_string(),
        dir,
        entry,
        size: total,
        min_app_version,
        files,
    })
}

/// 解析 manifest/installed.json 里的单个文件对象。
fn parse_tool_file(raw: &Value) -> Option<ToolFile> {
    let object = raw.as_object()?;
    let path = object.get("path")?.as_str()?.to_string();
    if !is_safe_tool_rel_path(&path) {
        return None;
    }
    let size = object.get("size")?.as_u64()?;
    let sha256 = object.get("sha256")?.as_str()?.to_string();
    if !is_valid_sha256(&sha256) {
        return None;
    }
    Some(ToolFile {
        path,
        size,
        sha256,
    })
}

/// 元数据 → JSON（`installed.json` 与 RPC 返回共用）。
pub fn meta_to_json(meta: &ToolMeta) -> Value {
    json!({
        "id": meta.id,
        "name": meta.name,
        "desc": meta.desc,
        "icon": meta.icon,
        "version": meta.version,
        "dir": meta.dir,
        "entry": meta.entry,
        "size": meta.size,
        "minAppVersion": meta.min_app_version,
        "files": meta.files.iter().map(file_to_json).collect::<Vec<_>>(),
    })
}

fn file_to_json(file: &ToolFile) -> Value {
    json!({ "path": file.path, "size": file.size, "sha256": file.sha256 })
}

/// 对齐 Electron `readInstalledMeta`：版本正则不过视为未安装。
pub fn read_installed_meta(id_dir: &Path) -> Option<InstalledInfo> {
    let text = fs::read_to_string(id_dir.join(INSTALLED_FILE)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let object = value.as_object()?;
    let version = object.get("version")?.as_str()?.to_string();
    if !is_valid_tool_version(&version) {
        return None;
    }
    let installed_at = object
        .get("installedAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let size = object.get("size").and_then(Value::as_u64).unwrap_or(0);
    let files = object
        .get("files")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(parse_tool_file).collect())
        .unwrap_or_default();
    Some(InstalledInfo {
        version,
        installed_at,
        size,
        files,
    })
}

/// 已安装工具当前生效的授权集合（升级时用于计算「旧授权 ∩ 新声明」）。
fn read_installed_permissions(id_dir: &Path) -> Option<Vec<String>> {
    let text = fs::read_to_string(id_dir.join(INSTALLED_FILE)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let object = value.as_object()?;
    let list = object
        .get("grantedPermissions")
        .or_else(|| object.get("permissions"))?;
    Some(parse_string_list(Some(list)))
}

/// 读取安装目录里的 `installed.json` 原始内容（窗口初始化需要 permissions/previousVersion 等字段）。
pub fn read_installed_raw(id_dir: &Path) -> Option<Value> {
    let text = fs::read_to_string(id_dir.join(INSTALLED_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// 对齐 Electron `pickToolEntry`：preferred（合法且在 files 内）→ index.html → 第一个 html。
pub fn pick_tool_entry(installed: &InstalledInfo, preferred: &str) -> Option<String> {
    if !preferred.is_empty()
        && is_safe_tool_rel_path(preferred)
        && installed.files.iter().any(|file| file.path == preferred)
    {
        return Some(preferred.to_string());
    }
    if installed
        .files
        .iter()
        .any(|file| file.path == DEFAULT_ENTRY)
    {
        return Some(DEFAULT_ENTRY.to_string());
    }
    installed
        .files
        .iter()
        .find(|file| file.path.to_ascii_lowercase().ends_with(".html"))
        .map(|file| file.path.clone())
}

/// JS `encodeURIComponent` 等价实现（下载 URL 的文件名编码与入口 URL 的路径段编码）。
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(*byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// sha256 hex（小写）。
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest.iter() {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// 原子写文件：同目录 `.tmp-<pid>-<ts>-<rand>` + rename（对齐 Electron `writeFileAtomic`）。
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("无效的写入路径：{}", path.display()))?;
    fs::create_dir_all(parent).map_err(|err| format!("创建目录失败：{err}"))?;
    let tmp = parent.join(format!(
        ".tmp-{}-{}-{:04x}.tmp",
        std::process::id(),
        now_millis(),
        rand::random::<u16>()
    ));
    let mut file = fs::File::create(&tmp).map_err(|err| format!("创建临时文件失败：{err}"))?;
    if let Err(err) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入临时文件失败：{err}"));
    }
    drop(file);
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("替换文件失败：{err}"));
    }
    Ok(())
}

/// 把单个工具文件写进 staging 目录（路径已校验，二次防护越界）。
pub fn stage_tool_file(staging: &Path, rel_path: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    if !is_safe_tool_rel_path(rel_path) {
        return Err(format!("文件路径非法：{rel_path}"));
    }
    let segments: Vec<&str> = rel_path.split(['/', '\\']).collect();
    let mut dest = staging.to_path_buf();
    for segment in &segments[..segments.len().saturating_sub(1)] {
        dest.push(segment);
    }
    let dest_file = dest.join(segments[segments.len() - 1]);
    if !dest_file.starts_with(staging) {
        return Err(format!("文件路径非法：{rel_path}"));
    }
    if let Some(parent) = dest_file.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建目录失败：{err}"))?;
    }
    let mut file =
        fs::File::create(&dest_file).map_err(|err| format!("写入文件失败：{err}"))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|err| format!("写入文件失败：{err}"))?;
    Ok(dest_file)
}

// ---------------------------------------------------------------------------
// 网络与 GitLab 基址
// ---------------------------------------------------------------------------

/// 在一个「干净」的 OS 线程里跑一个 current-thread tokio runtime 上的 future。
///
/// 为什么不用 `Handle::current()`：RPC dispatch 运行在 axum 的 `spawn_blocking`
/// 线程上（server.rs），其线程已带 runtime 上下文，直接 `block_on` 会 panic。
/// 在当前线程跑一个 future（RPC dispatch 在 spawn_blocking 里，不能再嵌套 async）。
/// 直接返回 future 的输出（调用方自己再处理里面的 `Result`），线程 panic 视为致命错误。
fn http_runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("创建工具 HTTP 运行时失败")
    })
}

/// 在持久化的工具 HTTP 运行时上同步执行异步请求，保持 `http_client()` 连接池与 keep-alive 复用。
fn block_on<F, O>(future: F) -> O
where
    F: std::future::Future<Output = O> + Send,
    O: Send,
{
    http_runtime().block_on(future)
}

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        match reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .gzip(true)
            .build()
        {
            Ok(client) => client,
            Err(err) => {
                warn!(error = %err, "创建 HTTP 客户端失败，回退默认客户端");
                reqwest::Client::new()
            }
        }
    })
}

/// `?t=<毫秒>` 绕过 GitLab 的 ETag/边缘缓存（对齐 Electron 的 `Date.now()` 后缀）。
fn with_cache_bust(base: &str) -> String {
    let separator = if base.contains('?') { '&' } else { '?' };
    format!("{base}{separator}t={}", now_millis())
}

async fn fetch_text(url: &str, timeout: Duration) -> Result<String, String> {
    let response = http_client()
        .get(url)
        .timeout(timeout)
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::PRAGMA, "no-cache")
        .send()
        .await
        .map_err(|err| format!("网络错误：{err}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    response
        .text()
        .await
        .map_err(|err| format!("读取响应失败：{err}"))
}

async fn download_bytes(url: &str, timeout: Duration) -> Result<Vec<u8>, String> {
    let response = http_client()
        .get(url)
        .timeout(timeout)
        .header(header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|err| format!("网络错误：{err}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    response
        .bytes()
        .await
        .map(|bytes| bytes.to_vec())
        .map_err(|err| format!("读取文件失败：{err}"))
}

/// GitLab Web 基址：`<apiUrl>:9080`（`apiUrl` 强制 https、去尾 `/`）。
pub fn gitlab_web_base(state: &AppState) -> String {
    let api_url = state
        .settings
        .load()
        .get("apiUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(crate::proxy::DEFAULT_API_URL)
        .trim_end_matches('/')
        .to_string();
    let api_url = match api_url.strip_prefix("http://") {
        Some(rest) => format!("https://{rest}"),
        None => api_url,
    };
    format!("{api_url}:9080")
}

/// 官方工具商店 API 基址（优先 `settings.siteUrl`，回退 `official_site_url`）。
pub fn tools_store_base(state: &AppState) -> String {
    if let Some(custom) = state
        .settings
        .load()
        .get("siteUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return custom.trim_end_matches('/').to_string();
    }
    crate::updates::official_site_url(state)
        .trim_end_matches('/')
        .to_string()
}

/// 从 `AppState::oj()` 提取发往 `target_url` 的 `Cookie` 请求头（供提交/查询商店使用）。
fn oj_cookie_header(state: &AppState, target_url: &str) -> Option<String> {
    let oj = state.oj()?;
    let url = url::Url::parse(target_url).ok()?;
    let hv = oj.jar.cookies(&url)?;
    hv.to_str().ok().map(str::to_string)
}

/// 从 `AppState::engine()` 提取当前已登录 OJ 用户的 `(uid, username)`，
/// 供官方商店开发者接口鉴权（`X-OJ-Uid` / `X-OJ-Username`）。
fn oj_identity_headers(state: &AppState) -> Option<(i64, String)> {
    let engine = state.engine()?;
    let snap = engine.snapshot().ok()?;
    let self_obj = snap.get("self")?.as_object()?;
    let uid = self_obj.get("id").and_then(Value::as_i64).filter(|&id| id > 0)?;
    let name = self_obj
        .get("nickname")
        .or_else(|| self_obj.get("username"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    Some((uid, name))
}

fn encode_header_component(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

async fn fetch_json_with_cookies(
    url: &str,
    cookie: Option<&str>,
    identity: Option<(i64, String)>,
    timeout: Duration,
) -> Result<Value, String> {
    let mut req = http_client()
        .get(url)
        .timeout(timeout)
        .header(header::CACHE_CONTROL, "no-cache");
    if let Some(c) = cookie {
        req = req.header(header::COOKIE, c);
    }
    if let Some((uid, name)) = identity {
        req = req.header("X-OJ-Uid", uid.to_string());
        if !name.is_empty() {
            req = req.header("X-OJ-Username", encode_header_component(&name));
        }
    }
    let resp = req.send().await.map_err(|e| format!("网络错误：{e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("读取响应失败：{e}"))?;
    if let Ok(mut val) = serde_json::from_str::<Value>(&text) {
        if !status.is_success() && val.get("error").is_none() && val.get("message").is_none() {
            return Err(format!("HTTP {}", status.as_u16()));
        }
        if status.is_success() {
            if let Some(obj) = val.as_object_mut() {
                if !obj.contains_key("success") {
                    let ok = obj.get("ok").and_then(Value::as_bool).unwrap_or(true);
                    obj.insert("success".into(), Value::Bool(ok));
                }
            }
        }
        return Ok(val);
    }
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    Err("响应不是有效 JSON".to_string())
}

async fn post_zip_with_cookies(
    url: &str,
    zip_bytes: Vec<u8>,
    cookie: Option<&str>,
    identity: Option<(i64, String)>,
    timeout: Duration,
) -> Result<Value, String> {
    let mut req = http_client()
        .post(url)
        .timeout(timeout)
        .header(header::CONTENT_TYPE, "application/zip")
        .body(zip_bytes);
    if let Some(c) = cookie {
        req = req.header(header::COOKIE, c);
    }
    if let Some((uid, name)) = identity {
        req = req.header("X-OJ-Uid", uid.to_string());
        if !name.is_empty() {
            req = req.header("X-OJ-Username", encode_header_component(&name));
        }
    }
    let resp = req.send().await.map_err(|e| format!("网络错误：{e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| format!("读取响应失败：{e}"))?;
    if let Ok(mut val) = serde_json::from_str::<Value>(&text) {
        if !status.is_success() && val.get("success").and_then(Value::as_bool) != Some(false) {
            let msg = val
                .get("message")
                .or_else(|| val.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("提交失败");
            return Ok(json!({ "success": false, "status": status.as_u16(), "error": msg }));
        }
        if status.is_success() {
            if let Some(obj) = val.as_object_mut() {
                if !obj.contains_key("success") {
                    let ok = obj.get("ok").and_then(Value::as_bool).unwrap_or(true);
                    obj.insert("success".into(), Value::Bool(ok));
                }
            }
        }
        return Ok(val);
    }
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    Err("响应不是有效 JSON".to_string())
}

// ---------------------------------------------------------------------------
// RPC 方法
// ---------------------------------------------------------------------------

/// `tools-*` / `tool-*` 的 dispatch 入口；非本模块 channel 返回 `None`（rpc.rs 继续 fallback）。
pub fn dispatch(state: &AppState, method: &str, args: &Value) -> Option<RpcResult> {
    match method {
        "tools-fetch-manifest" => Some(fetch_manifest(state, args)),
        "tools-fetch-detail" => Some(fetch_detail(state, args)),
        "tools-install" => Some(install_tool(state, args)),
        "tools-update" => Some(update_tool(state, args)),
        "tools-update-all" => Some(update_all_tools(state, args)),
        "tools-import-local" => Some(import_local_tool(state, args)),
        "tools-remove" => Some(Ok(remove_tool(state, args))),
        "tools-list-installed" => Some(Ok(list_installed(state))),
        "tools-get-entry-url" => Some(Ok(get_entry_url(state, args))),
        "tools-submit" | "tools-update-remote" => Some(submit_tool(state, args)),
        "tools-my-submissions" => Some(my_submissions(state)),
        "tool-storage-get" => Some(Ok(tool_storage_get(state, args))),
        "tool-storage-set" => Some(Ok(tool_storage_set(state, args))),
        "tool-storage-remove" => Some(Ok(tool_storage_remove(state, args))),
        "tool-storage-clear" => Some(Ok(tool_storage_clear(state, args))),
        "tool-grant-permissions" => Some(Ok(tool_grant_permissions(state, args))),
        "tool-get-users-snapshot" => Some(Ok(tool_get_users_snapshot(state, args))),
        "tool-log" => Some(Ok(tool_log(args))),
        _ => None,
    }
}

/// 解析调用参数对象（支持 `args[0]` 为对象或直接传对象）。
fn arg_object(args: &Value) -> Option<&Map<String, Value>> {
    match args {
        Value::Array(items) => items.first().and_then(Value::as_object),
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn arg_str<'a>(args: &'a Value, keys: &[&str], pos: usize) -> Option<&'a str> {
    if let Some(map) = arg_object(args) {
        for key in keys {
            if let Some(s) = map.get(*key).and_then(Value::as_str) {
                return Some(s);
            }
        }
    }
    args.as_array()
        .and_then(|arr| arr.get(pos))
        .and_then(Value::as_str)
}

fn arg_bool(args: &Value, keys: &[&str], pos: usize) -> Option<bool> {
    if let Some(map) = arg_object(args) {
        for key in keys {
            if let Some(b) = map.get(*key).and_then(Value::as_bool) {
                return Some(b);
            }
        }
    }
    args.as_array()
        .and_then(|arr| arr.get(pos))
        .and_then(Value::as_bool)
}

/// `tools-fetch-manifest`：拉取官方商店目录（支持 q/category/sort，带本地离线缓存）。
pub fn fetch_manifest(state: &AppState, args: &Value) -> RpcResult {
    let base = tools_store_base(state);
    let q = arg_str(args, &["q"], 0).unwrap_or("").trim();
    let category = arg_str(args, &["category"], 1).unwrap_or("").trim();
    let sort = arg_str(args, &["sort"], 2).unwrap_or("").trim();

    let mut url = format!("{base}/api/tools/catalog");
    let mut query_parts: Vec<String> = Vec::new();
    if !q.is_empty() {
        query_parts.push(format!("q={}", encode_uri_component(q)));
    }
    if !category.is_empty() && category != "all" {
        query_parts.push(format!("category={}", encode_uri_component(category)));
    }
    if !sort.is_empty() {
        query_parts.push(format!("sort={}", encode_uri_component(sort)));
    }
    if !query_parts.is_empty() {
        url.push('?');
        url.push_str(&query_parts.join("&"));
    }
    let cache_path = state.data_dir.join(CATALOG_CACHE_FILE);
    let is_unfiltered = q.is_empty() && (category.is_empty() || category == "all");

    match block_on(fetch_text(&with_cache_bust(&url), MANIFEST_TIMEOUT)) {
        Ok(text) => {
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                return Ok(json!({
                    "success": false,
                    "tools": [],
                    "items": [],
                    "error": "商店目录格式异常",
                }));
            };
            let raw_items = value
                .get("items")
                .or_else(|| value.get("tools"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let updated_at = value
                .get("updatedAt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let payload = json!({
                "success": true,
                "tools": raw_items,
                "items": raw_items,
                "updatedAt": updated_at,
                "cached": false,
            });
            if is_unfiltered {
                if let Ok(bytes) = serde_json::to_vec(&payload) {
                    let _ = write_atomic(&cache_path, &bytes);
                }
            }
            Ok(payload)
        }
        Err(error) => {
            if let Ok(cached_text) = fs::read_to_string(&cache_path) {
                if let Ok(mut cached_val) = serde_json::from_str::<Value>(&cached_text) {
                    if let Some(obj) = cached_val.as_object_mut() {
                        obj.insert("cached".to_string(), Value::Bool(true));
                        obj.insert("offlineError".to_string(), Value::String(error));
                    }
                    return Ok(cached_val);
                }
            }
            Ok(json!({
                "success": false,
                "tools": [],
                "items": [],
                "error": error,
            }))
        }
    }
}

/// `tools-fetch-detail`：拉取单个商店工具详情。
pub fn fetch_detail(state: &AppState, args: &Value) -> RpcResult {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    if !is_valid_tool_id(id) {
        return Ok(json!({ "success": false, "error": "工具 ID 无效" }));
    }
    let url = format!("{}/api/tools/{}", tools_store_base(state), encode_uri_component(id));
    match block_on(fetch_json_with_cookies(&with_cache_bust(&url), None, None, MANIFEST_TIMEOUT)) {
        Ok(val) => Ok(val),
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

/// `tools-install`：从官方商店下载 `.zip` 并校验安装（禁止降级）。
pub fn install_tool(state: &AppState, args: &Value) -> RpcResult {
    let raw = first_arg(args).unwrap_or(Value::Null);
    let Some(obj) = raw.as_object() else {
        return Ok(json!({ "success": false, "error": "工具信息无效" }));
    };
    let id = obj
        .get("id")
        .or_else(|| obj.get("toolId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_valid_tool_id(id) {
        return Ok(json!({ "success": false, "error": "工具 ID 无效" }));
    }
    if let Some(min_ver) = obj.get("minAppVersion").and_then(Value::as_str) {
        if !min_ver.is_empty() && compare_tool_version(crate::VERSION, min_ver) < 0 {
            return Ok(json!({
                "success": false,
                "error": format!("请先更新应用（需要 v{min_ver} 及以上）"),
            }));
        }
    }
    let granted = obj
        .get("grantedPermissions")
        .map(|v| parse_string_list(Some(v)));
    let download_url = obj
        .get("downloadUrl")
        .and_then(Value::as_str)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "{}/api/tools/{}/download",
                tools_store_base(state),
                encode_uri_component(id)
            )
        });

    let zip_bytes = match block_on(download_bytes(&with_cache_bust(&download_url), FILE_TIMEOUT)) {
        Ok(bytes) => bytes,
        Err(error) => return Ok(json!({ "success": false, "error": format!("下载工具包失败：{error}") })),
    };

    match install_from_zip_bytes(state, &zip_bytes, "store", true, false, granted, Some(&raw)) {
        Ok(installed) => Ok(json!({ "success": true, "installed": installed })),
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

/// `tools-update`：检查并更新单个商店工具（要求新版本 > 已安装版本）。
pub fn update_tool(state: &AppState, args: &Value) -> RpcResult {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    if !is_valid_tool_id(id) {
        return Ok(json!({ "success": false, "error": "工具 ID 无效" }));
    }
    let id_dir = tools_root(&state.data_dir).join(id);
    let Some(cur) = read_installed_meta(&id_dir) else {
        return Ok(json!({ "success": false, "error": "工具未安装" }));
    };
    let detail = fetch_detail(state, args)?;
    let item = detail.get("item").or_else(|| detail.get("tool")).unwrap_or(&detail);
    let Some(latest_ver) = item.get("version").and_then(Value::as_str) else {
        let err = detail
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("获取商店版本失败");
        return Ok(json!({ "success": false, "error": err }));
    };
    if compare_tool_version(latest_ver, &cur.version) <= 0 {
        return Ok(json!({ "success": false, "error": "当前已是最新版本（不允许降级）" }));
    }
    let mut install_arg = item.clone();
    if let Some(map) = install_arg.as_object_mut() {
        // 支持两种调用形态：`{id, grantedPermissions}` 或 `["<id>", ["files", ...]]`。
        let granted = arg_object(args)
            .and_then(|m| m.get("grantedPermissions"))
            .cloned()
            .or_else(|| match args {
                Value::Array(arr) => arr.get(1).cloned(),
                _ => None,
            });
        if let Some(granted) = granted {
            map.insert("grantedPermissions".to_string(), granted);
        }
    }
    install_tool(state, &install_arg)
}

/// `tools-update-all`：批量更新所有可更新的商店工具（新增权限需确认时跳过并报告）。
pub fn update_all_tools(state: &AppState, args: &Value) -> RpcResult {
    let catalog = fetch_manifest(state, &json!({}))?;
    if catalog.get("success").and_then(Value::as_bool) != Some(true) {
        return Ok(catalog);
    }
    let items = catalog
        .get("items")
        .or_else(|| catalog.get("tools"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let catalog_map: HashMap<String, Value> = items
        .into_iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str)?.to_string();
            Some((id, item))
        })
        .collect();

    let installed_list = list_installed(state);
    let Some(installed_obj) = installed_list.get("installed").and_then(Value::as_object) else {
        return Ok(json!({ "success": true, "results": [] }));
    };
    let auto_grant = arg_bool(args, &["autoGrant"], 0).unwrap_or(false);
    let mut results = Vec::new();

    for (id, info) in installed_obj {
        let source = info.get("source").and_then(Value::as_str).unwrap_or("store");
        if source != "store" {
            continue;
        }
        let cur_ver = info.get("version").and_then(Value::as_str).unwrap_or("");
        let Some(remote) = catalog_map.get(id) else {
            continue;
        };
        let remote_ver = remote.get("version").and_then(Value::as_str).unwrap_or("");
        if compare_tool_version(remote_ver, cur_ver) <= 0 {
            continue;
        }
        let cur_perms: HashSet<String> =
            parse_string_list(info.get("grantedPermissions").or_else(|| info.get("permissions")))
                .into_iter()
                .collect();
        let new_perms: Vec<String> = parse_string_list(remote.get("permissions"))
            .into_iter()
            .filter(|p| !cur_perms.contains(p))
            .collect();
        if !new_perms.is_empty() && !auto_grant {
            results.push(json!({
                "id": id,
                "success": false,
                "needsPermissionConfirm": true,
                "newPermissions": new_perms,
                "version": remote_ver,
            }));
            continue;
        }
        let res = install_tool(state, remote)?;
        results.push(json!({
            "id": id,
            "success": res.get("success").and_then(Value::as_bool).unwrap_or(false),
            "version": remote_ver,
            "error": res.get("error"),
        }));
    }
    Ok(json!({ "success": true, "results": results }))
}

/// `tools-import-local`：开发者模式本地 `.zip` 导入（允许同版本/低版本覆盖，files 哈希可选）。
pub fn import_local_tool(state: &AppState, args: &Value) -> RpcResult {
    let settings = state.settings.load();
    let dev_mode = settings
        .get("toolsDevMode")
        .or_else(|| settings.get("developerMode"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !dev_mode {
        return Ok(json!({
            "success": false,
            "error": "请先在设置中开启「开发者模式」后再导入本地工具包",
        }));
    }
    // 路径参数优先；没有就弹原生选择框（桌面走文件对话框，Android 走 SAF）。
    let mut picked_bytes: Option<Vec<u8>> = None;
    let Some(zip_path) = arg_str(args, &["zipPath", "path"], 0)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let request = crate::shell::PickRequest {
                kind: crate::shell::PickKind::File,
                title: Some("选择本地工具包（.zip）".to_string()),
                extensions: vec!["zip".to_string()],
                multiple: false,
            };
            state
                .shell
                .pick_files(request)
                .ok()
                .and_then(|mut files| files.pop())
                .map(|file| {
                    picked_bytes = crate::native_core::decode_base64(&file.data_base64);
                    file.path
                })
        })
    else {
        // 用户在文件选择框里取消：不是错误，返回 canceled 让前端安静结束。
        return Ok(json!({ "success": true, "canceled": true }));
    };
    let zip_bytes = match fs::read(zip_path.as_str()) {
        Ok(bytes) => bytes,
        Err(err) => match picked_bytes.filter(|bytes| !bytes.is_empty()) {
            Some(bytes) => bytes,
            None => {
                return Ok(json!({ "success": false, "error": format!("读取 zip 失败：{err}") }));
            }
        },
    };
    let granted = arg_object(args)
        .and_then(|m| m.get("grantedPermissions"))
        .map(|v| parse_string_list(Some(v)));

    match install_from_zip_bytes(state, &zip_bytes, "local", false, true, granted, None) {
        Ok(installed) => Ok(json!({ "success": true, "installed": installed })),
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

/// 解压 `.zip` 到 staging 目录并读取 `manifest.json`。
fn extract_zip_to_staging(zip_bytes: &[u8], staging: &Path) -> Result<(Value, Vec<ToolFile>), String> {
    let cursor = Cursor::new(zip_bytes);
    let mut archive =
        zip::ZipArchive::new(cursor).map_err(|err| format!("无效的 zip 工具包：{err}"))?;
    let mut extracted = Vec::new();
    let mut seen = HashSet::new();
    let mut total_bytes: u64 = 0;

    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|err| format!("读取 zip 条目失败：{err}"))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().replace('\\', "/");
        let rel = raw_name.trim_start_matches("./");
        if !is_safe_tool_rel_path(rel) {
            return Err(format!("zip 内包含非法路径：{raw_name}"));
        }
        if entry.size() > ZIP_MAX_FILE_BYTES {
            return Err(format!("文件过大：{rel}"));
        }
        total_bytes = total_bytes
            .checked_add(entry.size())
            .ok_or_else(|| "zip 解压总大小溢出".to_string())?;
        if total_bytes > ZIP_MAX_TOTAL_BYTES {
            return Err("zip 解压总大小超过 100MB 上限".to_string());
        }
        let mut buf = Vec::with_capacity(entry.size().min(1024 * 1024) as usize);
        entry
            .take(ZIP_MAX_FILE_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|err| format!("解压 {rel} 失败：{err}"))?;
        if buf.len() as u64 > ZIP_MAX_FILE_BYTES {
            return Err(format!("文件实际大小超限：{rel}"));
        }
        if !seen.insert(rel.to_string()) {
            return Err(format!("zip 内存在重复文件：{rel}"));
        }
        stage_tool_file(staging, rel, &buf)?;
        extracted.push(ToolFile {
            path: rel.to_string(),
            size: buf.len() as u64,
            sha256: sha256_hex(&buf),
        });
    }

    let manifest_bytes = fs::read(staging.join("manifest.json"))
        .map_err(|_| "工具包缺少 manifest.json".to_string())?;
    let manifest: Value = serde_json::from_slice(&manifest_bytes)
        .map_err(|err| format!("manifest.json 解析失败：{err}"))?;
    if !manifest.is_object() {
        return Err("manifest.json 必须是 JSON 对象".to_string());
    }
    Ok((manifest, extracted))
}

/// 校验并确定最终写入 `installed.json` 的文件清单。
fn verify_and_collect_files(
    manifest: &Value,
    extracted: &[ToolFile],
    require_hashes: bool,
) -> Result<Vec<ToolFile>, String> {
    let extracted_map: HashMap<&str, &ToolFile> =
        extracted.iter().map(|f| (f.path.as_str(), f)).collect();
    let declared = manifest.get("files").and_then(Value::as_array);
    match declared {
        Some(items) if !items.is_empty() => {
            let mut verified = Vec::with_capacity(items.len());
            for item in items {
                let obj = item
                    .as_object()
                    .ok_or_else(|| "manifest.files 包含非对象条目".to_string())?;
                let path = obj
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "manifest.files 条目缺少 path".to_string())?;
                if !is_safe_tool_rel_path(path) {
                    return Err(format!("manifest.files 路径非法：{path}"));
                }
                let actual = extracted_map
                    .get(path)
                    .ok_or_else(|| format!("工具包缺少声明的文件：{path}"))?;
                if let Some(expected_size) = obj.get("size").and_then(Value::as_u64) {
                    if actual.size != expected_size {
                        return Err(format!("文件大小校验失败：{path}"));
                    }
                }
                if let Some(expected_sha) = obj.get("sha256").and_then(Value::as_str) {
                    if !is_valid_sha256(expected_sha) || actual.sha256 != expected_sha {
                        return Err(format!("SHA-256 校验失败：{path}"));
                    }
                } else if require_hashes {
                    return Err(format!("商店包文件缺少 SHA-256：{path}"));
                }
                verified.push((*actual).clone());
            }
            Ok(verified)
        }
        _ if require_hashes => Err("商店工具包缺少完整性校验清单 (files)".to_string()),
        _ => Ok(extracted.to_vec()),
    }
}

fn install_from_zip_bytes(
    state: &AppState,
    zip_bytes: &[u8],
    source: &str,
    require_hashes: bool,
    allow_downgrade: bool,
    granted_permissions: Option<Vec<String>>,
    fallback_meta: Option<&Value>,
) -> Result<Value, String> {
    let root = tools_root(&state.data_dir);
    fs::create_dir_all(&root).map_err(|err| format!("创建工具根目录失败：{err}"))?;
    let tmp_staging = root.join(format!(
        ".staging-zip-{}-{}-{:04x}",
        std::process::id(),
        now_millis(),
        rand::random::<u16>()
    ));
    fs::create_dir_all(&tmp_staging).map_err(|err| format!("创建 staging 目录失败：{err}"))?;

    let install_res = (|| -> Result<Value, String> {
        let (manifest, extracted) = extract_zip_to_staging(zip_bytes, &tmp_staging)?;
        let obj = manifest.as_object().ok_or("manifest.json 无效")?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or("manifest.json 缺少 id")?;
        if !is_valid_tool_id(id) {
            return Err(format!("工具 ID 格式非法：{id}"));
        }
        let version = obj
            .get("version")
            .and_then(Value::as_str)
            .ok_or("manifest.json 缺少 version")?;
        if !is_valid_tool_version(version) {
            return Err(format!("工具版本号格式非法：{version}"));
        }
        if let Some(min_ver) = obj.get("minAppVersion").and_then(Value::as_str) {
            if !min_ver.is_empty() && compare_tool_version(crate::VERSION, min_ver) < 0 {
                return Err(format!("请先更新应用（需要 v{min_ver} 及以上）"));
            }
        }
        let files = verify_and_collect_files(&manifest, &extracted, require_hashes)?;
        let entry = obj
            .get("entry")
            .and_then(Value::as_str)
            .filter(|s| is_safe_tool_rel_path(s))
            .unwrap_or(DEFAULT_ENTRY)
            .to_string();
        if !files.iter().any(|f| f.path == entry) {
            return Err(format!("入口文件缺失：{entry}"));
        }

        let lock = tool_lock(id);
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

        let id_dir = root.join(id);
        fs::create_dir_all(&id_dir).map_err(|err| format!("创建工具目录失败：{err}"))?;
        let prev = read_installed_meta(&id_dir);
        if !allow_downgrade {
            if let Some(ref cur) = prev {
                if compare_tool_version(version, &cur.version) <= 0 {
                    return Err(format!(
                        "不允许降级或重复安装（已安装 {}，目标 {}）",
                        cur.version, version
                    ));
                }
            }
        }

        let target = id_dir.join(version);
        if target.exists() {
            remove_dir_with_retry(&target).map_err(|err| format!("清理旧版本目录失败：{err}"))?;
        }
        rename_with_retry(&tmp_staging, &target)
            .map_err(|err| format!("切换工具目录失败：{err}"))?;

        let total_size: u64 = files.iter().map(|f| f.size).sum();
        let declared_perms = parse_string_list(obj.get("permissions"));
        // 未显式传 granted 时：升级保留「旧授权 ∩ 新声明」，新增权限绝不静默授予
        // （前端确认后会用 grantedPermissions 显式传回完整授权集）；全新安装按声明授予。
        let granted = match granted_permissions {
            Some(list) => list,
            None => match read_installed_permissions(&id_dir) {
                Some(old) => {
                    let declared_set: HashSet<String> = declared_perms.iter().cloned().collect();
                    old.into_iter()
                        .filter(|p| declared_set.contains(p))
                        .collect()
                }
                None => declared_perms.clone(),
            },
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let desc = obj
            .get("description")
            .or_else(|| obj.get("summary"))
            .or_else(|| obj.get("desc"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let author = obj
            .get("author")
            .or_else(|| fallback_meta.and_then(|m| m.get("author")))
            .cloned()
            .unwrap_or(Value::Null);
        let author_name = obj
            .get("authorName")
            .or_else(|| fallback_meta.and_then(|m| m.get("authorName")))
            .and_then(Value::as_str)
            .unwrap_or("");
        let icon = obj
            .get("icon")
            .and_then(Value::as_str)
            .unwrap_or("fas fa-puzzle-piece");
        let category = obj
            .get("category")
            .and_then(Value::as_str)
            .unwrap_or("other");

        let mut installed_obj = Map::new();
        installed_obj.insert("id".to_string(), json!(id));
        installed_obj.insert("name".to_string(), json!(name));
        installed_obj.insert("desc".to_string(), json!(desc));
        installed_obj.insert("icon".to_string(), json!(icon));
        installed_obj.insert("category".to_string(), json!(category));
        installed_obj.insert("author".to_string(), author);
        installed_obj.insert("authorName".to_string(), json!(author_name));
        installed_obj.insert("version".to_string(), json!(version));
        installed_obj.insert("entry".to_string(), json!(entry));
        installed_obj.insert("size".to_string(), json!(total_size));
        installed_obj.insert("source".to_string(), json!(source));
        installed_obj.insert("installedAt".to_string(), json!(iso8601_now()));
        if let Some(ref cur) = prev {
            installed_obj.insert("previousVersion".to_string(), json!(cur.version));
        }
        installed_obj.insert("permissions".to_string(), json!(declared_perms));
        installed_obj.insert("grantedPermissions".to_string(), json!(granted));
        if let Some(w) = obj.get("window") {
            installed_obj.insert("window".to_string(), w.clone());
        }
        if let Some(n) = obj.get("network") {
            installed_obj.insert("network".to_string(), n.clone());
        }
        if let Some(c) = obj.get("csp") {
            installed_obj.insert("csp".to_string(), c.clone());
        }
        if let Some(a) = obj.get("actions") {
            installed_obj.insert("actions".to_string(), a.clone());
        }
        installed_obj.insert(
            "files".to_string(),
            Value::Array(files.iter().map(file_to_json).collect()),
        );

        let installed_val = Value::Object(installed_obj);
        let text = serde_json::to_string_pretty(&installed_val)
            .map_err(|err| format!("序列化 installed.json 失败：{err}"))?;
        write_atomic(&id_dir.join(INSTALLED_FILE), text.as_bytes())?;

        if let Ok(entries) = fs::read_dir(&id_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() && entry.file_name().to_string_lossy() != version {
                    let _ = fs::remove_dir_all(&path);
                }
            }
        }
        Ok(installed_val)
    })();

    if install_res.is_err() {
        let _ = fs::remove_dir_all(&tmp_staging);
    }
    install_res
}

/// `tools-list-installed`：`{success:true,installed:{<id>:{version,installedAt,size,...}}}`。
pub fn list_installed(state: &AppState) -> Value {
    let mut installed = Map::new();
    if let Ok(entries) = fs::read_dir(tools_root(&state.data_dir)) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().to_string();
            if !is_valid_tool_id(&id) {
                continue;
            }
            let Some(meta) = read_installed_meta(&path) else {
                continue;
            };
            let raw_val = fs::read_to_string(path.join(INSTALLED_FILE))
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok());
            let mut item = Map::new();
            item.insert("version".to_string(), json!(meta.version));
            item.insert("installedAt".to_string(), json!(meta.installed_at));
            item.insert("size".to_string(), json!(meta.size));
            if let Some(Value::Object(raw)) = raw_val {
                for key in [
                    "name",
                    "desc",
                    "icon",
                    "category",
                    "author",
                    "authorName",
                    "entry",
                    "source",
                    "previousVersion",
                    "permissions",
                    "grantedPermissions",
                    "window",
                    "network",
                    "csp",
                    "actions",
                ] {
                    if let Some(v) = raw.get(key) {
                        item.insert(key.to_string(), v.clone());
                    }
                }
            }
            installed.insert(id, Value::Object(item));
        }
    }
    json!({ "success": true, "installed": Value::Object(installed) })
}

/// `tools-remove`：`{ id, deleteData? }` -> 删除工具目录；仅当 `deleteData == true` 时才删除隔离存储。
pub fn remove_tool(state: &AppState, args: &Value) -> Value {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    if !is_valid_tool_id(id) {
        return json!({ "success": false, "error": "工具 ID 无效" });
    }
    let delete_data = arg_bool(args, &["deleteData"], 1).unwrap_or(false);
    let dir = tools_root(&state.data_dir).join(id);
    if dir.exists() {
        let lock = tool_lock(id);
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if remove_dir_with_retry(&dir).is_err() {
            return json!({ "success": false, "error": "卸载工具失败" });
        }
    }
    if delete_data {
        let data_lock = tool_data_lock(id);
        let _guard = data_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let data_file = tools_data_root(&state.data_dir).join(format!("{id}.json"));
        if data_file.exists() {
            let _ = fs::remove_file(&data_file);
        }
    }
    json!({ "success": true })
}

/// `tools-submit` / `tools-update-remote`：代理上传 `.zip` 到官方商店审核/更新。
/// 支持传入 `{ zipPath }` 或已安装的 `{ id }`（自动打包当前安装目录）。
pub fn submit_tool(state: &AppState, args: &Value) -> RpcResult {
    let zip_bytes = if let Some(zip_path) = arg_str(args, &["zipPath", "path"], 0)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match fs::read(zip_path) {
            Ok(b) => b,
            Err(err) => {
                return Ok(json!({ "success": false, "error": format!("读取 zip 失败：{err}") }))
            }
        }
    } else if let Some(id) = arg_str(args, &["id", "toolId"], 0).filter(|s| is_valid_tool_id(s)) {
        match pack_installed_tool_zip(&state.data_dir, id) {
            Ok(b) => b,
            Err(err) => return Ok(json!({ "success": false, "error": err })),
        }
    } else {
        return Ok(json!({ "success": false, "error": "缺少 zip 文件路径或工具 ID" }));
    };
    let url = format!("{}/api/tools/submit", tools_store_base(state));
    let cookie = oj_cookie_header(state, &url);
    let identity = oj_identity_headers(state);
    match block_on(post_zip_with_cookies(
        &url,
        zip_bytes,
        cookie.as_deref(),
        identity,
        FILE_TIMEOUT,
    )) {
        Ok(val) => Ok(val),
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

fn pack_installed_tool_zip(data_dir: &Path, id: &str) -> Result<Vec<u8>, String> {
    let id_dir = tools_root(data_dir).join(id);
    let installed = read_installed_meta(&id_dir).ok_or_else(|| "工具未安装".to_string())?;
    let ver_dir = id_dir.join(&installed.version);
    if !ver_dir.is_dir() {
        return Err("工具版本目录缺失".to_string());
    }
    let mut buf = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut buf);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let mut stack = vec![ver_dir.clone()];
        while let Some(dir) = stack.pop() {
            let entries = fs::read_dir(&dir).map_err(|e| format!("读取工具目录失败：{e}"))?;
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.is_file() {
                    let rel = path
                        .strip_prefix(&ver_dir)
                        .map_err(|e| e.to_string())?
                        .to_string_lossy()
                        .replace('\\', "/");
                    let data = fs::read(&path).map_err(|e| format!("读取 {rel} 失败：{e}"))?;
                    writer
                        .start_file(&rel, options)
                        .map_err(|e| format!("写入 zip 条目失败：{e}"))?;
                    writer
                        .write_all(&data)
                        .map_err(|e| format!("写入 zip 数据失败：{e}"))?;
                }
            }
        }
        writer
            .finish()
            .map_err(|e| format!("封包 zip 失败：{e}"))?;
    }
    Ok(buf.into_inner())
}

/// `tools-my-submissions`：查询当前 OJ 账号的商店提交列表。
pub fn my_submissions(state: &AppState) -> RpcResult {
    let url = with_cache_bust(&format!("{}/api/tools/my", tools_store_base(state)));
    let cookie = oj_cookie_header(state, &url);
    let identity = oj_identity_headers(state);
    match block_on(fetch_json_with_cookies(
        &url,
        cookie.as_deref(),
        identity,
        MANIFEST_TIMEOUT,
    )) {
        Ok(val) => Ok(val),
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

// ---------------------------------------------------------------------------
// 工具隔离 KV 存储 / 权限 / 用户快照 / 日志
// ---------------------------------------------------------------------------

fn read_tool_kv(data_dir: &Path, id: &str) -> Map<String, Value> {
    let path = tools_data_root(data_dir).join(format!("{id}.json"));
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

pub fn tool_storage_get(state: &AppState, args: &Value) -> Value {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    let key = arg_str(args, &["key"], 1).unwrap_or("");
    if !is_valid_tool_id(id) || key.is_empty() {
        return json!({ "success": false, "error": "参数无效" });
    }
    let lock = tool_data_lock(id);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let map = read_tool_kv(&state.data_dir, id);
    let value = map.get(key).cloned().unwrap_or(Value::Null);
    json!({ "success": true, "value": value })
}

pub fn tool_storage_set(state: &AppState, args: &Value) -> Value {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    let key = arg_str(args, &["key"], 1).unwrap_or("");
    if !is_valid_tool_id(id) || key.is_empty() {
        return json!({ "success": false, "error": "参数无效" });
    }
    let val = arg_object(args)
        .and_then(|m| m.get("value"))
        .cloned()
        .or_else(|| args.as_array().and_then(|a| a.get(2)).cloned())
        .unwrap_or(Value::Null);

    let lock = tool_data_lock(id);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut map = read_tool_kv(&state.data_dir, id);
    map.insert(key.to_string(), val);
    let bytes = match serde_json::to_vec(&Value::Object(map)) {
        Ok(b) => b,
        Err(err) => return json!({ "success": false, "error": format!("序列化失败：{err}") }),
    };
    if bytes.len() > TOOL_STORAGE_QUOTA_BYTES {
        return json!({ "success": false, "error": "超出单工具 5MB 存储配额" });
    }
    let path = tools_data_root(&state.data_dir).join(format!("{id}.json"));
    match write_atomic(&path, &bytes) {
        Ok(()) => json!({ "success": true }),
        Err(error) => json!({ "success": false, "error": error }),
    }
}

pub fn tool_storage_remove(state: &AppState, args: &Value) -> Value {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    let key = arg_str(args, &["key"], 1).unwrap_or("");
    if !is_valid_tool_id(id) || key.is_empty() {
        return json!({ "success": false, "error": "参数无效" });
    }
    let lock = tool_data_lock(id);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut map = read_tool_kv(&state.data_dir, id);
    map.remove(key);
    let path = tools_data_root(&state.data_dir).join(format!("{id}.json"));
    let Ok(bytes) = serde_json::to_vec(&Value::Object(map)) else {
        return json!({ "success": false, "error": "序列化失败" });
    };
    match write_atomic(&path, &bytes) {
        Ok(()) => json!({ "success": true }),
        Err(error) => json!({ "success": false, "error": error }),
    }
}

pub fn tool_storage_clear(state: &AppState, args: &Value) -> Value {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    if !is_valid_tool_id(id) {
        return json!({ "success": false, "error": "工具 ID 无效" });
    }
    let lock = tool_data_lock(id);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = tools_data_root(&state.data_dir).join(format!("{id}.json"));
    if path.exists() {
        let _ = fs::remove_file(&path);
    }
    json!({ "success": true })
}

pub fn tool_grant_permissions(state: &AppState, args: &Value) -> Value {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("");
    if !is_valid_tool_id(id) {
        return json!({ "success": false, "error": "工具 ID 无效" });
    }
    let perms = arg_object(args)
        .and_then(|m| m.get("permissions"))
        .or_else(|| args.as_array().and_then(|a| a.get(1)))
        .map(|v| parse_string_list(Some(v)))
        .unwrap_or_default();
    let lock = tool_lock(id);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let installed_path = tools_root(&state.data_dir).join(id).join(INSTALLED_FILE);
    let Ok(text) = fs::read_to_string(&installed_path) else {
        return json!({ "success": false, "error": "工具未安装" });
    };
    let Ok(mut val) = serde_json::from_str::<Value>(&text) else {
        return json!({ "success": false, "error": "installed.json 损坏" });
    };
    if let Some(obj) = val.as_object_mut() {
        obj.insert("grantedPermissions".to_string(), json!(perms));
    }
    let Ok(bytes) = serde_json::to_vec_pretty(&val) else {
        return json!({ "success": false, "error": "序列化失败" });
    };
    match write_atomic(&installed_path, &bytes) {
        Ok(()) => json!({ "success": true, "grantedPermissions": perms }),
        Err(error) => json!({ "success": false, "error": error }),
    }
}

pub fn tool_get_users_snapshot(state: &AppState, args: &Value) -> Value {
    if let Some(id) = arg_str(args, &["id", "toolId"], 0).filter(|s| !s.is_empty()) {
        if !has_tool_permission(&state.data_dir, id, "users.read") {
            return json!({ "success": false, "code": "permission_denied", "error": "缺少权限：users.read" });
        }
    }
    let packaged_root = state.dist_dir.clone();
    let dev_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../public");
    let dir = if packaged_root.join("users.7c").is_file() {
        packaged_root
    } else {
        dev_root
    };
    let res = crate::storage::load_users_db(&dir);
    if res.get("success").and_then(Value::as_bool) != Some(true) {
        return json!({ "success": true, "users": [] });
    }
    let mut users = Vec::new();
    if let Some(map) = res.get("data").and_then(Value::as_object) {
        for (uid, info) in map {
            let name = info
                .get("nickname")
                .or_else(|| info.get("name"))
                .and_then(Value::as_str)
                .unwrap_or(uid);
            let grade_color = info
                .get("gradeColor")
                .or_else(|| info.get("grade_color"))
                .cloned()
                .unwrap_or(Value::Null);
            users.push(json!({
                "uid": uid,
                "name": name,
                "gradeColor": grade_color,
            }));
        }
    }
    json!({ "success": true, "users": users })
}

pub fn tool_log(args: &Value) -> Value {
    let id = arg_str(args, &["id", "toolId"], 0).unwrap_or("unknown");
    let level = arg_str(args, &["level"], 1).unwrap_or("info");
    let message = arg_str(args, &["message", "msg"], 2).unwrap_or("");
    let truncated: String = message.chars().take(512).collect();
    match level {
        "warn" | "error" => warn!(tool_id = %id, level = %level, "[tool] {truncated}"),
        _ => info!(tool_id = %id, "[tool] {truncated}"),
    }
    json!({ "success": true })
}

/// `tools-get-entry-url`：`{success:true,url}` / `{success:false,error}`。
pub fn get_entry_url(state: &AppState, args: &Value) -> Value {
    let id = args
        .get(0)
        .or_else(|| args.get("id"))
        .or_else(|| args.get("toolId"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let preferred = args
        .get(1)
        .or_else(|| args.get("preferred"))
        .or_else(|| args.get("entry"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_valid_tool_id(id) {
        return json!({ "success": false, "error": "工具 ID 无效" });
    }
    let id_dir = tools_root(&state.data_dir).join(id);
    let Some(installed) = read_installed_meta(&id_dir) else {
        return json!({ "success": false, "error": "工具未安装" });
    };
    let Some(entry) = pick_tool_entry(&installed, preferred) else {
        return json!({ "success": false, "error": "工具入口文件缺失" });
    };
    let encoded = entry
        .split('/')
        .map(encode_uri_component)
        .collect::<Vec<_>>()
        .join("/");
    #[cfg(target_os = "windows")]
    let url = format!("https://tool.localhost/{id}/{encoded}");
    #[cfg(not(target_os = "windows"))]
    let url = format!("tool://localhost/{id}/{encoded}");
    // 工具页优先走本地 HTTP origin：WebView2 的自定义协议只对顶层导航可靠，
    // iframe 里的子资源（相对路径的 ./assets/*.js）会 ERR_CONNECTION_REFUSED → 白板。
    let url = match state.tool_origin() {
        Some(origin) => format!("{origin}/__tools/{id}/{encoded}"),
        None => url,
    };
    json!({
        "success": true,
        "url": url,
    })
}

/// 同步读取已安装工具文件（供 Tauri `tool://` / `https://tool.localhost` 自定义协议复用路径校验与 MIME）。
pub fn read_tool_asset(data_dir: &Path, id: &str, rel: &str) -> Option<(Vec<u8>, &'static str)> {
    if !is_valid_tool_id(id) {
        return None;
    }
    let id_dir = tools_root(data_dir).join(id);
    let installed = read_installed_meta(&id_dir)?;
    let cleaned = rel
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_start_matches('/');
    let decoded = percent_decode_lossy(cleaned);
    let relative = if decoded.is_empty() {
        pick_tool_entry(&installed, "")?
    } else {
        decoded
    };
    if !is_safe_tool_rel_path(&relative) {
        return None;
    }
    if !installed.files.iter().any(|file| file.path == relative) {
        return None;
    }
    let version_dir = id_dir.join(&installed.version);
    let mut full_path = version_dir.clone();
    for segment in relative.split('/') {
        full_path.push(segment);
    }
    if !full_path.starts_with(&version_dir) {
        return None;
    }
    let bytes = std::fs::read(&full_path).ok()?;
    Some((bytes, mime_for_path(&relative)))
}

fn percent_decode_lossy(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// tool origin 静态服务（由 main 挂到 tool listener）
// ---------------------------------------------------------------------------

/// tool origin 的 router：仅暴露 `/__tools/<id>/<rel>`（其余路径 404）。
///
/// 接线：在 `server::serve` 里把现有私有 `fn tool_router` 替换为
/// `crate::tools::tool_router(tool_state)` 即可。
pub fn tool_router(state: Arc<AppState>) -> Router {
    // 工具页与主页面同源能力：安卓工具窗加载的是本 origin，window.api shim 通过
    // 本 origin 的 /__rpc + /__events 访问（token 已由 boot_script 注入页面）。
    // 桌面端工具页仍走 Tauri IPC，这几条路由只在安卓的 HTTP 传输下被使用。
    Router::new()
        .route("/__tools/:id", get(serve_entry))
        .route("/__tools/:id/*rel", get(serve_file))
        .route("/__rpc", post(crate::server::rpc_handler))
        .route("/__rpc/state", get(crate::server::rpc_state))
        .route("/__events", get(crate::server::events))
        .route("/__shim/api-shim.js", get(crate::server::shim_api_js))
        .with_state(state)
}

async fn serve_entry(State(state): State<Arc<AppState>>, AxumPath(id): AxumPath<String>) -> Response {
    serve_tool(&state, &id, "").await
}

async fn serve_file(
    State(state): State<Arc<AppState>>,
    AxumPath((id, rel)): AxumPath<(String, String)>,
) -> Response {
    serve_tool(&state, &id, &rel).await
}

async fn serve_tool(state: &AppState, id: &str, rel: &str) -> Response {
    if !is_valid_tool_id(id) {
        return not_found_response();
    }
    let id_dir = tools_root(&state.data_dir).join(id);
    let Some(installed) = read_installed_meta(&id_dir) else {
        return not_found_response();
    };

    let relative = if rel.is_empty() {
        let Some(entry) = pick_tool_entry(&installed, "") else {
            return not_found_response();
        };
        entry
    } else {
        rel.to_string()
    };
    if !is_safe_tool_rel_path(&relative) {
        return not_found_response();
    }
    // 只服务 installed.json 清单内文件，避免暴露版本目录里的其它内容。
    if !installed.files.iter().any(|file| file.path == relative) {
        return not_found_response();
    }

    let version_dir = id_dir.join(&installed.version);
    let mut full_path = version_dir.clone();
    for segment in relative.split('/') {
        full_path.push(segment);
    }
    if !full_path.starts_with(&version_dir) {
        return not_found_response();
    }

    let bytes = match tokio::fs::read(&full_path).await {
        Ok(bytes) => bytes,
        Err(_) => return not_found_response(),
    };
    let mime = mime_for_path(&relative);
    // 安卓工具窗（ToolActivity 的 WebView）没有 Tauri initialization_script：
    // 在 HTML 里注入 __7FA4_RPC__ + window.api shim，工具页才能调用 window.api。
    let bytes = if mime.starts_with("text/html") && state.platform == "android" {
        match String::from_utf8(bytes) {
            Ok(html) => crate::server::inject_boot(&html, state, "tool").into_bytes(),
            Err(err) => err.into_bytes(),
        }
    } else {
        bytes
    };
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(mime),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response.headers_mut().insert(
        "X-Content-Type-Options",
        HeaderValue::from_static("nosniff"),
    );
    // 桌面主路径走本地 HTTP 端口（`http://127.0.0.1:<port>/__tools/`），
    // CSP 必须由这里下发；`tool:` 自定义协议分支同样复用 tools::build_tool_csp。
    if mime.starts_with("text/html") {
        let manifest = get_tool_manifest(&state.data_dir, id);
        let csp = build_tool_csp(manifest.as_ref());
        if let Ok(value) = HeaderValue::from_str(&csp) {
            response.headers_mut().insert(
                header::HeaderName::from_static("content-security-policy"),
                value,
            );
        }
    }
    response
}

fn not_found_response() -> Response {
    let mut response = (StatusCode::NOT_FOUND, "Not Found").into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

/// 工具静态资源 MIME（对齐 Electron `TOOL_MIME_TYPES`）。
pub fn mime_for_path(path: &str) -> &'static str {
    let clean = path.split(['?', '#']).next().unwrap_or("");
    let lower = clean.to_ascii_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    match ext {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/// RPC 位置参数：取 args[0]（preload 把方法参数按顺序放进数组）。
fn first_arg(args: &Value) -> Option<Value> {
    match args {
        Value::Array(items) => items.first().cloned(),
        Value::Object(object) => object
            .get("tool")
            .or_else(|| object.get("toolMeta"))
            .or_else(|| object.get("data"))
            .or_else(|| object.get("args"))
            .cloned()
            .or_else(|| Some(args.clone())),
        _ => None,
    }
}

fn remove_dir_with_retry(path: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..4 {
        match fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(err) if attempt < 3 => {
                last_err = Some(err);
                std::thread::sleep(Duration::from_millis(60 * (attempt + 1) as u64));
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "remove_dir_all failed")))
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) if attempt < 3 => {
                last_err = Some(err);
                std::thread::sleep(Duration::from_millis(60 * (attempt + 1) as u64));
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "rename failed")))
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

/// ISO-8601 UTC 时间戳（npm 的 `new Date().toISOString()` 等价形状，毫秒固定 `.000Z`）。
fn iso8601_now() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let days = (seconds / 86_400) as i64;
    let rest = seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
        rest / 3600,
        (rest % 3600) / 60,
        rest % 60
    )
}

/// Howard Hinnant 的 days→(y,m,d) 算法（避免引入 chrono）。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = (z - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era as i64 + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn validators_match_electron_rules() {
        assert!(is_valid_tool_id("image"));
        assert!(is_valid_tool_id("a1-b_c"));
        assert!(!is_valid_tool_id("Image"));
        assert!(!is_valid_tool_id("-abc"));
        assert!(!is_valid_tool_id(""));
        assert!(is_valid_tool_version("1.2.3"));
        assert!(is_valid_tool_version("v2"));
        assert!(!is_valid_tool_version(".1"));
        assert!(is_safe_tool_rel_path("assets/app.js"));
        assert!(!is_safe_tool_rel_path("../etc/passwd"));
        assert!(!is_safe_tool_rel_path("/etc/passwd"));
        assert!(!is_safe_tool_rel_path("a//b"));
        assert!(!is_safe_tool_rel_path("C:/x"));
        assert_eq!(compare_tool_version("1.10.0", "1.9.9"), 1);
        assert_eq!(compare_tool_version("1.0", "1.0.0"), 0);
        assert_eq!(compare_tool_version("0.9", "1.0.0"), -1);
        assert_eq!(
            encode_uri_component("a b/中"),
            "a%20b%2F%E4%B8%AD"
        );
    }

    #[test]
    fn iso8601_and_mime() {
        assert!(iso8601_now().ends_with(".000Z"));
        assert_eq!(mime_for_path("index.html"), "text/html; charset=utf-8");
        assert_eq!(mime_for_path("a/b.css"), "text/css; charset=utf-8");
        assert_eq!(mime_for_path("x.bin"), "application/octet-stream");
    }

    #[test]
    fn first_arg_unwraps_tool_wrapper_and_remove_accepts_object_id() {
        let meta = json!({
            "id": "demo-tool",
            "version": "1.0.0",
            "files": [{
                "path": "index.html",
                "size": 12,
                "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
            }]
        });
        let unwrapped = first_arg(&json!({ "tool": meta })).unwrap();
        assert!(normalize_tool_meta(&unwrapped).is_some());

        let dir = std::env::temp_dir().join(format!("7fa4-tools-unit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let state = AppState::for_test(dir.clone());
        let tool_dir = tools_root(&dir).join("demo-tool");
        fs::create_dir_all(&tool_dir).unwrap();
        let res = remove_tool(&state, &json!({ "id": "demo-tool" }));
        assert_eq!(res["success"], json!(true));
        assert!(!tool_dir.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_tool_asset_strips_query_and_fragment_and_decodes_percent() {
        let dir = std::env::temp_dir().join(format!("7fa4-tools-asset-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let id_dir = tools_root(&dir).join("calc");
        let ver_dir = id_dir.join("1.0.0").join("assets");
        fs::create_dir_all(&ver_dir).unwrap();
        fs::write(id_dir.join("1.0.0").join("index.html"), b"<h1>hi</h1>").unwrap();
        fs::write(ver_dir.join("app main.js"), b"console.log(1)").unwrap();
        let installed = json!({
            "version": "1.0.0",
            "installedAt": "2026-01-01T00:00:00.000Z",
            "size": 25,
            "files": [
                { "path": "index.html", "size": 11, "sha256": "0000000000000000000000000000000000000000000000000000000000000000" },
                { "path": "assets/app main.js", "size": 14, "sha256": "0000000000000000000000000000000000000000000000000000000000000000" }
            ]
        });
        fs::write(id_dir.join(INSTALLED_FILE), serde_json::to_vec(&installed).unwrap()).unwrap();

        let (bytes, mime) = read_tool_asset(&dir, "calc", "assets/app%20main.js?v=123#top").unwrap();
        assert_eq!(bytes, b"console.log(1)");
        assert_eq!(mime, "text/javascript; charset=utf-8");

        let (html, html_mime) = read_tool_asset(&dir, "calc", "").unwrap();
        assert_eq!(html, b"<h1>hi</h1>");
        assert_eq!(html_mime, "text/html; charset=utf-8");

        let _ = fs::remove_dir_all(&dir);
    }

    fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn zip_install_store_no_downgrade_local_allows_overwrite_and_manifest_loads() {
        let dir = std::env::temp_dir().join(format!("7fa4-tools-zip-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let state = AppState::for_test(dir.clone());

        let index = b"<h1>v1</h1>";
        let manifest_v1 = json!({
            "id": "my-tool",
            "name": "My Tool",
            "version": "1.1.0",
            "permissions": ["files", "notifications"],
            "window": { "width": 800, "height": 600, "background": true },
            "network": { "domains": ["api.example.com"] },
            "csp": { "inlineScript": true, "wasm": false, "iframe": ["https://geo.example.com"], "dataFont": true },
            "files": [
                { "path": "index.html", "size": index.len(), "sha256": sha256_hex(index) }
            ]
        });
        let zip_v1 = make_zip(&[
            ("manifest.json", &serde_json::to_vec(&manifest_v1).unwrap()),
            ("index.html", index),
        ]);
        let installed = install_from_zip_bytes(&state, &zip_v1, "store", true, false, None, None).unwrap();
        assert_eq!(installed["version"], json!("1.1.0"));
        assert_eq!(installed["source"], json!("store"));

        // Store rejects same/lower version
        let err = install_from_zip_bytes(&state, &zip_v1, "store", true, false, None, None).unwrap_err();
        assert!(err.contains("降级") || err.contains("重复"));

        // Manifest helper returns full window/network/csp config
        let m = get_tool_manifest(&dir, "my-tool").unwrap();
        assert_eq!(m.window.width, Some(800.0));
        assert!(m.window.background);
        assert_eq!(m.network_domains, vec!["api.example.com".to_string()]);
        assert!(m.csp.inline_script);
        assert!(m.csp.data_font);
        assert_eq!(m.csp.iframe, vec!["https://geo.example.com".to_string()]);

        // Permission check
        assert!(has_tool_permission(&dir, "my-tool", "storage"));
        assert!(has_tool_permission(&dir, "my-tool", "files"));
        assert!(!has_tool_permission(&dir, "my-tool", "clipboard"));

        // Local dev zip without files[] hashes & lower version succeeds
        let manifest_v0 = json!({ "id": "my-tool", "name": "My Tool", "version": "1.0.0" });
        let zip_v0 = make_zip(&[
            ("manifest.json", &serde_json::to_vec(&manifest_v0).unwrap()),
            ("index.html", b"<h1>v0</h1>"),
        ]);
        let local = install_from_zip_bytes(&state, &zip_v0, "local", false, true, None, None).unwrap();
        assert_eq!(local["version"], json!("1.0.0"));
        assert_eq!(local["source"], json!("local"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn isolated_tool_storage_quota_and_remove_delete_data_flag() {
        let dir = std::env::temp_dir().join(format!("7fa4-tools-kv-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let state = AppState::for_test(dir.clone());
        fs::create_dir_all(tools_root(&dir).join("kv-tool")).unwrap();

        assert_eq!(tool_storage_set(&state, &json!({ "id": "kv-tool", "key": "k1", "value": "v1" }))["success"], json!(true));
        assert_eq!(tool_storage_get(&state, &json!({ "id": "kv-tool", "key": "k1" }))["value"], json!("v1"));

        // Exceeds 5MB quota
        let huge = "x".repeat(TOOL_STORAGE_QUOTA_BYTES + 100);
        assert_eq!(tool_storage_set(&state, &json!({ "id": "kv-tool", "key": "huge", "value": huge }))["success"], json!(false));

        // Uninstall with deleteData=false keeps KV data
        assert_eq!(remove_tool(&state, &json!({ "id": "kv-tool", "deleteData": false }))["success"], json!(true));
        assert_eq!(tool_storage_get(&state, &json!({ "id": "kv-tool", "key": "k1" }))["value"], json!("v1"));

        // Uninstall with deleteData=true removes KV data
        assert_eq!(remove_tool(&state, &json!({ "id": "kv-tool", "deleteData": true }))["success"], json!(true));
        assert_eq!(tool_storage_get(&state, &json!({ "id": "kv-tool", "key": "k1" }))["value"], Value::Null);

        let _ = fs::remove_dir_all(&dir);
    }
}
