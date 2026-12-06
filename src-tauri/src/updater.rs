//! 更新与更新相关的静态数据（`check-for-update` / `download-update` / `install-update` /
//! `fetch-changelog` / `fetch-sponsors`）。
//!
//! 契约（RUST-DESIGN §4.8）：GitLab 886 generic 包目录新增 `latest.json`
//! `{version, sha256, size, url, notesUrl?}` + 各平台安装包（Linux 目录包 `7fa4-chat-linux-x64.tar.gz`、
//! Windows NSIS `7fa4-chat-windows-x64-setup.exe`）。目录包形态下无法用
//! `AppHandle::restart`/electron-updater 自更新：Linux 交安装交给随包 `install-update.sh`
//! （它等旧进程退出后切版本目录并 exec launcher），Windows 直接拉起下载好的 NSIS/MSI 安装器。
//! 两种自更新都不可用时降级为 `{status:"manual-required", url}`，**不静默失败**（Windows 还会
//! 顺手打开下载页）。
//!
//! 网络只在本模块内做；RPC dispatch 运行在 `spawn_blocking` 线程，故用 `block_on`
//! 起独立 OS 线程 + current-thread runtime（见 `tools.rs` 同构实现）。

use std::fs;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::http::header;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tracing::warn;

use crate::rpc::RpcResult;
use crate::state::AppState;

/// 首检延迟（对齐 Electron `UPDATE_FIRST_CHECK_DELAY_MS`，由 main 负责调度）。
pub const UPDATE_FIRST_CHECK_DELAY_MS: u64 = 30 * 1000;
/// 周期检查间隔（对齐 Electron `UPDATE_CHECK_INTERVAL_MS`，由 main 负责调度）。
pub const UPDATE_CHECK_INTERVAL_MS: u64 = 4 * 60 * 60 * 1000;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const PENDING_MANIFEST: &str = "latest.json";

// ---------------------------------------------------------------------------
// 数据类型
// ---------------------------------------------------------------------------

/// `latest.json` 解析结果（字段缺失时按可用性降级）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestInfo {
    pub version: String,
    pub sha256: Option<String>,
    pub size: Option<u64>,
    pub url: Option<String>,
    pub notes_url: Option<String>,
}

/// 已下载待安装的更新包。
#[derive(Debug, Clone)]
pub struct PendingUpdate {
    pub version: String,
    pub sha256: Option<String>,
    pub size: Option<u64>,
    pub path: PathBuf,
}

impl PendingUpdate {
    pub fn to_json(&self) -> Value {
        json!({
            "version": self.version,
            "sha256": self.sha256,
            "size": self.size,
            "file": self.path.file_name().map(|name| name.to_string_lossy().to_string()),
        })
    }
}

#[derive(Debug, Default)]
struct UpdaterState {
    latest: Option<LatestInfo>,
    pending: Option<PendingUpdate>,
    is_downloading: bool,
}

fn updater_state() -> &'static Mutex<UpdaterState> {
    static STATE: OnceLock<Mutex<UpdaterState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(UpdaterState::default()))
}

fn locked_state() -> std::sync::MutexGuard<'static, UpdaterState> {
    updater_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ---------------------------------------------------------------------------
// RPC dispatch
// ---------------------------------------------------------------------------

/// `updater` 的 dispatch 入口；非本模块 channel 返回 `None`（rpc.rs 继续 fallback）。
pub fn dispatch(state: &AppState, method: &str, args: &Value) -> Option<RpcResult> {
    let _ = args;
    match method {
        "check-for-update" => Some(check_for_update(state)),
        "download-update" => Some(download_update(state)),
        "install-update" => Some(install_update(state)),
        "fetch-changelog" => Some(fetch_changelog(state)),
        "fetch-sponsors" => Some(fetch_sponsors(state)),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// check-for-update
// ---------------------------------------------------------------------------

/// 是否「已打包」：与 Electron `app.isPackaged` 对齐。debug 构建默认视为未打包，
/// 可用 `CHAT7FA4_PACKAGED=1` 在 VM 上强制走网络分支。
pub fn is_packaged() -> bool {
    !cfg!(debug_assertions)
        || matches!(
            std::env::var("CHAT7FA4_PACKAGED").as_deref(),
            Ok("1") | Ok("true")
        )
}

/// `check-for-update`：`{status:"checking",version}` / `{status:"error",error}` /
/// `{status:"not-packaged"}`，并推送 `update-status`。
pub fn check_for_update(state: &AppState) -> RpcResult {
    if !is_packaged() {
        return Ok(json!({ "status": "not-packaged" }));
    }
    state.publish("update-status", json!({ "status": "checking" }));

    let base = latest_package_base(state);
    let latest_url = with_cache_bust(&format!("{base}/latest.json"));
    match block_on(fetch_text(&latest_url, REQUEST_TIMEOUT)) {
        Ok(text) => match serde_json::from_str::<Value>(&text).ok().and_then(|value| parse_latest_json(&value)) {
            Some(info) => {
                let newer = compare_version(crate::VERSION, &info.version) < 0;
                {
                    let mut guard = locked_state();
                    guard.latest = Some(info.clone());
                }
                if newer {
                    state.publish(
                        "update-status",
                        json!({
                            "status": "available",
                            "info": {
                                "version": info.version,
                                "size": info.size,
                                "sha256": info.sha256,
                                "url": info.url,
                                "notesUrl": info.notes_url,
                            },
                        }),
                    );
                    Ok(json!({ "status": "checking", "version": info.version }))
                } else {
                    state.publish(
                        "update-status",
                        json!({ "status": "not-available", "info": { "version": info.version } }),
                    );
                    Ok(json!({ "status": "checking", "version": info.version }))
                }
            }
            None => {
                let error = "更新信息格式异常".to_string();
                state.publish("update-status", json!({ "status": "error", "error": error }));
                Ok(json!({ "status": "error", "error": error }))
            }
        },
        // 目录里还没有 latest.json 时，回退解析 electron-updater 的平台 yml
        // （Linux `latest-linux.yml` / Windows `latest.yml`），仅提示用户手动下载（RUST-DESIGN §4.8.1）。
        Err(error) if error == "HTTP 404" => check_fallback_yml(state, &base),
        Err(error) => {
            state.publish("update-status", json!({ "status": "error", "error": error }));
            Ok(json!({ "status": "error", "error": error }))
        }
    }
}

/// 更新清单的两种形态（按平台）：
/// - Linux 目录包：`latest.json`（首选）+ electron-updater 遗留 `latest-linux.yml`（回退）；
/// - Windows：`latest.json`（首选）+ electron-updater 遗留 `latest.yml`（回退）。
fn fallback_yml_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "latest.yml"
    } else {
        "latest-linux.yml"
    }
}

/// latest.json 未给 `url` 时的缺省更新包文件名（按平台）。
/// Linux 是目录包 tar.gz；Windows 是 NSIS 安装器 exe。
fn default_update_asset_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "7fa4-chat-windows-x64-setup.exe"
    } else {
        "7fa4-chat-linux-x64.tar.gz"
    }
}

fn check_fallback_yml(state: &AppState, base: &str) -> RpcResult {
    let yml_url = with_cache_bust(&format!("{base}/{}", fallback_yml_name()));
    match block_on(fetch_text(&yml_url, REQUEST_TIMEOUT)) {
        Ok(text) => match parse_latest_yml_version(&text) {
            Some(version) => {
                let newer = compare_version(crate::VERSION, &version) < 0;
                if newer {
                    state.publish(
                        "update-status",
                        json!({
                            "status": "available",
                            "info": { "version": version, "fallback": "manual" },
                        }),
                    );
                    Ok(json!({ "status": "checking", "version": version }))
                } else {
                    state.publish(
                        "update-status",
                        json!({ "status": "not-available", "info": { "version": version } }),
                    );
                    Ok(json!({ "status": "checking", "version": version }))
                }
            }
            None => {
                let error = "更新信息格式异常".to_string();
                state.publish("update-status", json!({ "status": "error", "error": error }));
                Ok(json!({ "status": "error", "error": error }))
            }
        },
        Err(error) => {
            state.publish("update-status", json!({ "status": "error", "error": error }));
            Ok(json!({ "status": "error", "error": error }))
        }
    }
}

// ---------------------------------------------------------------------------
// download-update
// ---------------------------------------------------------------------------

/// `download-update`：`{status:"downloading"}` / `{status:"error",error}` /
/// `{status:"not-packaged"}`；过程推 `update-status {status:"downloading",progress}`，
/// 完成推 `{status:"downloaded",info}`。
pub fn download_update(state: &AppState) -> RpcResult {
    if !is_packaged() {
        return Ok(json!({ "status": "not-packaged" }));
    }

    // 渲染层可能直接点「下载」；没检查过就先检查一次（Electron autoUpdater 内部也如此）。
    let mut latest = locked_state().latest.clone();
    if latest.is_none() {
        let _ = check_for_update(state);
        latest = locked_state().latest.clone();
    }
    let Some(latest) = latest else {
        let error = "尚未获取到更新信息".to_string();
        state.publish("update-status", json!({ "status": "error", "error": error }));
        return Ok(json!({ "status": "error", "error": error }));
    };

    if latest.sha256.is_none() {
        // latest-linux.yml 回退分支 / 手工下载包：不给自动下载。
        let error = "该更新需要手动下载安装包".to_string();
        state.publish("update-status", json!({ "status": "error", "error": error }));
        return Ok(json!({ "status": "error", "error": error }));
    }

    {
        let mut guard = locked_state();
        if guard.is_downloading {
            return Ok(json!({ "status": "downloading" }));
        }
        guard.is_downloading = true;
    }
    state.publish(
        "update-status",
        json!({ "status": "downloading", "progress": { "percent": 0.0 } }),
    );

    let result = block_on(download_archive(state, &latest));
    {
        let mut guard = locked_state();
        guard.is_downloading = false;
        if let Ok(pending) = &result {
            guard.pending = Some(pending.clone());
        }
    }

    match result {
        Ok(pending) => {
            state.publish(
                "update-status",
                json!({ "status": "downloaded", "info": { "version": pending.version } }),
            );
            Ok(json!({ "status": "downloading" }))
        }
        Err(error) => {
            state.publish("update-status", json!({ "status": "error", "error": error }));
            Ok(json!({ "status": "error", "error": error }))
        }
    }
}

async fn download_archive(state: &AppState, latest: &LatestInfo) -> Result<PendingUpdate, String> {
    let base = latest_package_base(state);
    let default_asset = default_update_asset_name();
    let url = match latest.url.as_deref() {
        Some(url) if url.starts_with("http://") || url.starts_with("https://") => url.to_string(),
        Some(url) => format!("{base}/{}", url.trim_start_matches('/')),
        None => format!("{base}/{default_asset}"),
    };
    let dir = pending_dir();
    fs::create_dir_all(&dir).map_err(|err| format!("创建更新缓存目录失败：{err}"))?;

    let raw_name = url
        .split('/')
        .next_back()
        .filter(|name| !name.is_empty())
        .unwrap_or(default_asset);
    let file_name = if is_safe_file_name(raw_name) {
        raw_name.to_string()
    } else {
        default_asset.to_string()
    };
    let dest = dir.join(&file_name);
    let tmp = dir.join(format!(".download-{}.part", std::process::id()));

    let mut response = http_client()
        .get(&url)
        .timeout(DOWNLOAD_TIMEOUT)
        .header(header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|err| format!("网络错误：{err}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    let total = response
        .content_length()
        .or(latest.size)
        .unwrap_or(0);

    let mut file = fs::File::create(&tmp).map_err(|err| format!("创建下载文件失败：{err}"))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit = Instant::now();
    loop {
        let chunk = match response.chunk().await {
            Ok(chunk) => chunk,
            Err(err) => {
                drop(file);
                let _ = fs::remove_file(&tmp);
                return Err(format!("下载中断：{err}"));
            }
        };
        let Some(chunk) = chunk else {
            break;
        };
        if let Err(err) = file.write_all(&chunk) {
            drop(file);
            let _ = fs::remove_file(&tmp);
            return Err(format!("写入下载文件失败：{err}"));
        }
        hasher.update(&chunk);
        received = received.saturating_add(chunk.len() as u64);
        if last_emit.elapsed() >= Duration::from_millis(200) {
            last_emit = Instant::now();
            let percent = if total > 0 {
                (received as f64 / total as f64 * 100.0).min(100.0)
            } else {
                0.0
            };
            state.publish(
                "update-status",
                json!({
                    "status": "downloading",
                    "progress": { "percent": percent, "transferred": received, "total": total },
                }),
            );
        }
    }
    if let Err(err) = file.sync_all() {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入下载文件失败：{err}"));
    }
    drop(file);

    let mut actual_sha = String::with_capacity(64);
    for byte in hasher.finalize().iter() {
        actual_sha.push_str(&format!("{byte:02x}"));
    }
    if let Some(expected) = &latest.sha256 {
        if actual_sha != *expected {
            let _ = fs::remove_file(&tmp);
            return Err("SHA-256 校验失败".to_string());
        }
    }
    if let Some(expected_size) = latest.size {
        if expected_size > 0 && received != expected_size {
            let _ = fs::remove_file(&tmp);
            return Err("下载文件大小校验失败".to_string());
        }
    }
    if let Err(err) = fs::rename(&tmp, &dest) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存更新包失败：{err}"));
    }

    let pending = PendingUpdate {
        version: latest.version.clone(),
        sha256: Some(actual_sha),
        size: Some(received),
        path: dest,
    };
    let manifest = pending.to_json();
    let text = serde_json::to_string_pretty(&manifest)
        .map_err(|err| format!("序列化更新信息失败：{err}"))?;
    write_atomic(&dir.join(PENDING_MANIFEST), text.as_bytes())?;
    Ok(pending)
}

// ---------------------------------------------------------------------------
// install-update
// ---------------------------------------------------------------------------

/// `install-update`：成功路径返回 `null`（Electron 语义：进程即将退出）；
/// 无法自动安装时返回 `{status:"manual-required", url}`（RUST-DESIGN §7-D6）。
pub fn install_update(state: &AppState) -> RpcResult {
    let pending = {
        let guard = locked_state();
        guard.pending.clone()
    };
    let pending = pending.or_else(read_pending_from_disk);
    let Some(pending) = pending else {
        // Electron：未下载时直接 return（undefined），渲染层不会走到这里。
        return Ok(Value::Null);
    };

    if !pending.path.is_file() {
        let error = "更新包文件缺失，请重新下载".to_string();
        state.publish("update-status", json!({ "status": "error", "error": error }));
        return Ok(Value::Null);
    }
    if let Some(expected) = &pending.sha256 {
        if sha256_file(&pending.path).as_deref() != Some(expected.as_str()) {
            let error = "更新包校验失败，请重新下载".to_string();
            state.publish("update-status", json!({ "status": "error", "error": error }));
            return Ok(Value::Null);
        }
    }

    // 1) 历史 AppImage 形态：把新 AppImage 放到当前 AppImage 同目录，等旧进程退出后 exec。
    // 2) 目录包形态：随包 install-update.sh（等旧 pid 退出 → 切换 versions/<ver> → exec launcher）。
    // 这两条是 unix 语义（POSIX shell / 可执行位），Windows 编译时整段不参与。
    #[cfg(unix)]
    {
        if std::env::var("APPIMAGE").is_ok() {
            if let Some(message) = install_appimage_legacy(&pending) {
                state.publish(
                    "update-status",
                    json!({ "status": "downloaded", "info": { "version": pending.version, "action": message } }),
                );
                schedule_exit();
                return Ok(json!({ "status": "restarting" }));
            }
        }

        if let Some(script) = install_script() {
            if let Some(message) = spawn_install_script(&script, &pending) {
                state.publish(
                    "update-status",
                    json!({ "status": "downloaded", "info": { "version": pending.version, "action": message } }),
                );
                schedule_exit();
                return Ok(json!({ "status": "restarting" }));
            }
        }
    }

    // Windows：Tauri 1.8 无进程内静默更新；下载到的是 NSIS 安装器（.exe）或 MSI，直接拉起安装程序
    // （安装器覆盖安装并自行重启应用），随后退出当前进程。启动失败 → 继续走 manual-required，绝不 panic。
    #[cfg(target_os = "windows")]
    {
        if let Some(message) = install_windows_package(&pending) {
            state.publish(
                "update-status",
                json!({ "status": "downloaded", "info": { "version": pending.version, "action": message } }),
            );
            schedule_exit();
            return Ok(json!({ "status": "restarting" }));
        }
    }

    // 3) 降级：没有任何可自更新的运行时，明确让用户手动下载（不静默失败）。
    let url = official_site_url(state);
    // Windows 连「用 shell 脚本自更新」都没有，直接帮用户打开下载页；Linux 保持原行为（渲染层提示）。
    #[cfg(target_os = "windows")]
    let _ = crate::native::open_external_url(&url);
    state.publish(
        "update-status",
        json!({
            "status": "error",
            "error": format!("当前安装形态需手动更新：{url}"),
        }),
    );
    Ok(json!({ "status": "manual-required", "url": url }))
}

/// Linux AppImage 旧形态（unix 专用）：把新包放到同目录、chmod 755、等旧 pid 退出后 exec。
#[cfg(unix)]
fn install_appimage_legacy(pending: &PendingUpdate) -> Option<String> {
    let appimage = std::env::var("APPIMAGE").ok()?;
    let is_appimage = pending
        .path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("appimage"))
        .unwrap_or(false);
    if !is_appimage {
        return None;
    }
    let target_dir = Path::new(&appimage).parent()?;
    let dest = target_dir.join(format!("7FA4-Chat-{}.AppImage", pending.version));
    fs::copy(&pending.path, &dest).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o755));
    }
    let script = format!(
        "while kill -0 {pid} 2>/dev/null; do sleep 0.2; done; sleep 0.5; exec \"{dest}\" </dev/null >/dev/null 2>&1",
        pid = std::process::id(),
        dest = dest.display(),
    );
    spawn_detached_shell(&script)?;
    Some(format!("已准备替换为 {}", dest.display()))
}

/// 目录包形态随包的 install-update.sh（unix 专用）。
#[cfg(unix)]
fn install_script() -> Option<PathBuf> {
    if let Ok(value) = std::env::var("CHAT7FA4_INSTALL_SCRIPT") {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Some(path);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?.to_path_buf();
    let candidates = [
        exe_dir.join("install-update.sh"),
        exe_dir.join("resources").join("install-update.sh"),
    ];
    for candidate in candidates {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Some(parent) = exe_dir.parent() {
        let candidate = parent.join("install-update.sh");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// 用 POSIX sh 在旧进程退出后执行安装脚本（unix 专用）。
#[cfg(unix)]
fn spawn_install_script(script: &Path, pending: &PendingUpdate) -> Option<String> {
    let dir = pending.path.parent()?;
    let shell = format!(
        "while kill -0 {pid} 2>/dev/null; do sleep 0.2; done; sleep 0.5; exec \"{script}\" \"{dir}\" </dev/null >>\"{log}\" 2>&1",
        pid = std::process::id(),
        script = script.display(),
        dir = dir.display(),
        log = dir.join("install-update.log").display(),
    );
    spawn_detached_shell(&shell)?;
    Some(format!("已启动安装脚本 {}", script.display()))
}

/// 分离式 POSIX shell（unix 专用；Windows 用 `install_windows_package` 直接拉起安装器）。
#[cfg(unix)]
fn spawn_detached_shell(script: &str) -> Option<()> {
    use std::process::{Command, Stdio};
    Command::new("sh")
        .arg("-c")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| {
            warn!(error = %err, "启动更新安装脚本失败");
        })
        .ok()
}

/// Windows：下载到的是 Tauri NSIS 安装器（.exe）或 MSI，直接拉起安装流程。
/// 返回 `Some(提示文案)` 表示已成功 spawn；None 由调用方降级为 manual-required（不 panic）。
#[cfg(target_os = "windows")]
fn install_windows_package(pending: &PendingUpdate) -> Option<String> {
    use std::process::Command;

    let extension = pending
        .path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut command = match extension.as_str() {
        "exe" => Command::new(&pending.path),
        "msi" => {
            let mut command = Command::new("msiexec");
            command.arg("/i").arg(&pending.path);
            command
        }
        // 非安装器（例如误下成 tar.gz）：不动，交给手动更新分支。
        _ => return None,
    };
    match command.spawn() {
        Ok(_) => Some(format!("已启动安装程序 {}", pending.path.display())),
        Err(err) => {
            warn!(error = %err, path = %pending.path.display(), "启动 Windows 更新安装包失败");
            None
        }
    }
}

/// 给 RPC 响应留出刷新时间后退出进程（Electron `quitAndInstall` 也是马上退出）。
fn schedule_exit() {
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(800));
        std::process::exit(0);
    });
}

fn read_pending_from_disk() -> Option<PendingUpdate> {
    let dir = pending_dir();
    let text = fs::read_to_string(dir.join(PENDING_MANIFEST)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let object = value.as_object()?;
    let version = object.get("version")?.as_str()?.to_string();
    let sha256 = object
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|sha| is_sha256(sha))
        .map(str::to_string);
    let size = object.get("size").and_then(Value::as_u64);
    let file = object.get("file")?.as_str()?;
    if !is_safe_file_name(file) {
        return None;
    }
    let path = dir.join(file);
    if !path.is_file() {
        return None;
    }
    Some(PendingUpdate {
        version,
        sha256,
        size,
        path,
    })
}

// ---------------------------------------------------------------------------
// fetch-changelog / fetch-sponsors
// ---------------------------------------------------------------------------

/// `fetch-changelog`：`{success,markdown}` / `{success:false,error}`。
pub fn fetch_changelog(state: &AppState) -> RpcResult {
    let url = with_cache_bust(&format!("{}/CHANGELOG", latest_package_base(state)));
    match block_on(fetch_text(&url, Duration::from_secs(15))) {
        Ok(text) => {
            if text.trim().is_empty() {
                Ok(json!({ "success": false, "error": "更新日志为空" }))
            } else {
                Ok(json!({ "success": true, "markdown": text }))
            }
        }
        Err(error) => Ok(json!({ "success": false, "error": error })),
    }
}

/// `fetch-sponsors`：`{success,list}` / `{success:false,list:[],error}`。
pub fn fetch_sponsors(state: &AppState) -> RpcResult {
    let url = with_cache_bust(&format!(
        "{}/repository/files/assets%2Fsponsors.json/raw?ref=master",
        gitlab_api_base(state)
    ));
    match block_on(fetch_text(&url, Duration::from_secs(10))) {
        Ok(text) => match serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|value| parse_sponsors(&value))
        {
            Some(list) => Ok(json!({ "success": true, "list": list })),
            None => Ok(json!({ "success": false, "list": [], "error": "赞助名单格式异常" })),
        },
        Err(error) => Ok(json!({ "success": false, "list": [], "error": error })),
    }
}

// ---------------------------------------------------------------------------
// 解析（离线可测）
// ---------------------------------------------------------------------------

/// 解析 `latest.json`；`version` 非法或缺失返回 `None`。
pub fn parse_latest_json(value: &Value) -> Option<LatestInfo> {
    let object = value.as_object()?;
    let version = object.get("version")?.as_str()?;
    if !is_version(version) {
        return None;
    }
    let sha256 = object
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|sha| is_sha256(sha))
        .map(str::to_string);
    let size = object.get("size").and_then(Value::as_u64);
    let url = object
        .get("url")
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
        .map(str::to_string);
    let notes_url = object
        .get("notesUrl")
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
        .map(str::to_string);
    Some(LatestInfo {
        version: version.to_string(),
        sha256,
        size,
        url,
        notes_url,
    })
}

/// 从 electron-updater 的 `latest-linux.yml` 里取顶层 `version:`（回退分支用）。
pub fn parse_latest_yml_version(text: &str) -> Option<String> {
    for line in text.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix("version:") else {
            continue;
        };
        let value = rest.trim().trim_matches(|c| c == '"' || c == '\'');
        if is_version(value) {
            return Some(value.to_string());
        }
    }
    None
}

/// 赞助名单：顶层数组或 `{list:[...]}`。
pub fn parse_sponsors(value: &Value) -> Option<Vec<Value>> {
    match value {
        Value::Array(items) => Some(items.clone()),
        Value::Object(object) => object.get("list").and_then(Value::as_array).cloned(),
        _ => None,
    }
}

/// 与 tools 一致的版本比较（按 `.` 分段数值比较，缺位补 0）。
pub fn compare_version(a: &str, b: &str) -> i32 {
    let parse = |value: &str| -> Vec<u64> {
        value
            .split('.')
            .map(|part| part.trim().parse::<u64>().unwrap_or(0))
            .collect()
    };
    let left = parse(a);
    let right = parse(b);
    for index in 0..left.len().max(right.len()) {
        let l = left.get(index).copied().unwrap_or(0);
        let r = right.get(index).copied().unwrap_or(0);
        if l != r {
            return if l > r { 1 } else { -1 };
        }
    }
    0
}

fn is_version(value: &str) -> bool {
    let bytes = value.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b'-'))
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

// ---------------------------------------------------------------------------
// 基址/路径
// ---------------------------------------------------------------------------

/// apiUrl 的 origin 形式（`https://jx.7fa4.cn`；去尾 `/` 与 `:8888`）。
fn api_origin(state: &AppState) -> String {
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
    match api_url.strip_suffix(":8888") {
        Some(rest) => rest.to_string(),
        None => api_url,
    }
}

/// 应用官网（手动下载页），对齐渲染层 `officialSiteUrl = origin:8888/7fa4-chat/`。
pub fn official_site_url(state: &AppState) -> String {
    format!("{}:8888/7fa4-chat/", api_origin(state))
}

/// GitLab v4 API 基址：`<apiOrigin>:9080/api/v4/projects/886`。
pub fn gitlab_api_base(state: &AppState) -> String {
    format!("{}:9080/api/v4/projects/886", api_origin(state))
}

/// 更新包目录：`<apiOrigin>:9080/api/v4/projects/886/packages/generic/7FA4-Chat/latest`。
pub fn latest_package_base(state: &AppState) -> String {
    format!(
        "{}/packages/generic/7FA4-Chat/latest",
        gitlab_api_base(state)
    )
}

/// 更新缓存目录：Linux `$XDG_CACHE_HOME/7fa4-chat-updater/pending`（缺省 `~/.cache/...`）；
/// Windows `%LOCALAPPDATA%\7fa4-chat-updater\pending`；两者都缺环境变量时退到临时目录。
pub fn pending_dir() -> PathBuf {
    if cfg!(target_os = "windows") {
        // Windows 没有 HOME/XDG：用 LocalAppData（与 Electron app.getPath('userData') 同族）。
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if !local.trim().is_empty() {
                return PathBuf::from(local)
                    .join("7fa4-chat-updater")
                    .join("pending");
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.trim().is_empty() {
                return PathBuf::from(profile)
                    .join("AppData")
                    .join("Local")
                    .join("7fa4-chat-updater")
                    .join("pending");
            }
        }
        return std::env::temp_dir()
            .join("7fa4-chat-updater")
            .join("pending");
    }
    if let Ok(xdg) = std::env::var("XDG_CACHE_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("7fa4-chat-updater").join("pending");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home)
                .join(".cache")
                .join("7fa4-chat-updater")
                .join("pending");
        }
    }
    std::env::temp_dir()
        .join("7fa4-chat-updater")
        .join("pending")
}

// ---------------------------------------------------------------------------
// 小工具（与 tools.rs 同构：两模块独立演进，避免互相耦合）
// ---------------------------------------------------------------------------

/// 在当前线程跑一个 future（RPC dispatch 在 spawn_blocking 里，不能再嵌套 async）。
/// 直接返回 future 的输出（调用方自己再处理里面的 `Result`），线程 panic 视为致命错误。
fn block_on<F, O>(future: F) -> O
where
    F: std::future::Future<Output = O> + Send,
    O: Send,
{
    std::thread::scope(|scope| {
        let handle = scope.spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("创建 HTTP 运行时失败");
            runtime.block_on(future)
        });
        match handle.join() {
            Ok(value) => value,
            Err(_) => panic!("HTTP 请求线程异常退出"),
        }
    })
}

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        match reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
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

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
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

fn sha256_file(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => hasher.update(&buffer[..read]),
            Err(_) => return None,
        }
    }
    let mut out = String::with_capacity(64);
    for byte in hasher.finalize().iter() {
        out.push_str(&format!("{byte:02x}"));
    }
    Some(out)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn parses_latest_json_and_yml() {
        let value = json!({
            "version": "4.0.4",
            "sha256": "a".repeat(64),
            "size": 123,
            "url": "7fa4-chat-linux-x64.tar.gz",
        });
        let info = parse_latest_json(&value).expect("valid latest.json");
        assert_eq!(info.version, "4.0.4");
        assert_eq!(info.size, Some(123));
        assert!(parse_latest_json(&json!({ "version": "bad version" })).is_none());
        assert!(parse_latest_json(&json!({})).is_none());
        assert_eq!(
            parse_latest_yml_version("version: 4.0.3\nfiles:\n  - url: x\n"),
            Some("4.0.3".to_string())
        );
        assert_eq!(parse_latest_yml_version("files: []"), None);
    }

    #[test]
    fn compares_versions() {
        assert_eq!(compare_version("4.0.3", "4.0.4"), -1);
        assert_eq!(compare_version("4.0.3", "4.0.3"), 0);
        assert_eq!(compare_version("4.1.0", "4.0.9"), 1);
    }
}
