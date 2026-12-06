//! 进程级状态：路径、token、端口、窗口状态缓存、事件总线（SSE 广播 + sticky）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::shell::HostShell;
use tokio::sync::broadcast;

/// SSE 广播缓冲。慢客户端落后时丢弃最旧事件（sticky 事件仍可经快照补发）。
pub const EVENT_BUFFER: usize = 1024;

/// sticky 事件：新 SSE 连接建立时立即补发的最新值（每 channel 只保留一条）。
pub const STICKY_CHANNELS: [&str; 3] = ["window-state", "window-maximized", "update-status"];

/// 主窗状态（与 Electron `window-state` 事件负载一致）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowState {
    pub visible: bool,
    pub focused: bool,
    pub minimized: bool,
}

impl WindowState {
    pub fn to_json(self) -> Value {
        json!({
            "visible": self.visible,
            "focused": self.focused,
            "minimized": self.minimized,
        })
    }
}

/// 一条总线事件：channel 即 SSE 的 `event:` 名，data 即 `data:` 行（单个 JSON 值）。
#[derive(Debug, Clone)]
pub struct BusEvent {
    pub channel: String,
    pub data: Value,
}

/// tokio broadcast + sticky 快照。`Clone` 很轻（Arc 内部）。
#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<BusEvent>,
    sticky: Arc<Mutex<HashMap<&'static str, BusEvent>>>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

impl EventBus {
    pub fn new() -> Self {
        let (tx, _rx) = broadcast::channel(EVENT_BUFFER);
        Self {
            tx,
            sticky: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<BusEvent> {
        self.tx.subscribe()
    }

    /// 广播一条事件；sticky channel 额外更新快照。
    pub fn publish(&self, channel: &str, data: Value) {
        let event = BusEvent {
            channel: channel.to_string(),
            data,
        };
        if let Some(key) = sticky_key(channel) {
            if let Some(mut guard) = self.lock_sticky() {
                guard.insert(key, event.clone());
            }
        }
        // 没有订阅者时 send 返回 Err，属正常（启动早期广播），忽略。
        let _ = self.tx.send(event);
    }

    /// 新 SSE 连接建立时补发的 sticky 事件（按 STICKY_CHANNELS 顺序，保证确定性）。
    pub fn sticky_snapshot(&self) -> Vec<BusEvent> {
        let guard = match self.sticky.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        STICKY_CHANNELS
            .iter()
            .filter_map(|channel| guard.get(channel).cloned())
            .collect()
    }

    fn lock_sticky(&self) -> Option<MutexGuard<'_, HashMap<&'static str, BusEvent>>> {
        match self.sticky.lock() {
            Ok(guard) => Some(guard),
            Err(poisoned) => Some(poisoned.into_inner()),
        }
    }
}

fn sticky_key(channel: &str) -> Option<&'static str> {
    STICKY_CHANNELS.iter().copied().find(|name| *name == channel)
}

/// 进程级可变状态（`Arc<AppState>` 贯穿 main / axum / 窗口事件）。
pub struct AppState {
    pub data_dir: PathBuf,
    pub dist_dir: PathBuf,
    pub token: String,
    pub version: &'static str,
    pub platform: &'static str,
    pub bus: EventBus,
    /// 本地反代（7 条 OJ 路径 → `${apiUrl}:8888`）；端口绑定后由 main 调 `set_local_port`。
    pub proxy: Arc<crate::proxy::ProxyState>,
    /// setting.7c 读写与 `enc7f:` 口令加解密（main 启动期已跑 `load_for_startup`）。
    pub settings: crate::settings::Settings,
    /// 用户数据存储；`save_*` 需要 `&mut self`，故放 Mutex。`open_storage` 之前为 None。
    pub storage: Mutex<Option<crate::storage::Storage>>,
    /// OJ 网络层（P2 接线）：启动期按 `apiUrl` 初始化，`ensure` 幂等。
    oj: Mutex<Option<Arc<crate::oj::OjState>>>,
    /// OJ 轮询引擎句柄（P2/P3）：main 启动期 spawn 后写入。
    engine: Mutex<Option<crate::engine::EngineHandle>>,
    /// `oj-snapshot` 缓存：引擎每轮同步后写入，RPC 直接读（不等轮询线程，避免排队超时）。
    engine_snapshot: Mutex<serde_json::Value>,
    app_port: AtomicU16,
    /// 0 = tool 端口未启用（绑定失败时降级，不阻塞启动）。
    tool_port: AtomicU16,
    window_state: Mutex<WindowState>,
    maximized: AtomicBool,
    /// 平台壳适配层（桌面 `TauriShell` / Android `AndroidShell` / 测试 `MockShell`）。
    pub shell: Arc<dyn HostShell>,
}

impl AppState {
    /// 测试专用装配：用 [`MockShell`] 兜住全部壳调用，`dist_dir` 缺省为 `<data_dir>/dist`。
    #[cfg(any(test, feature = "mock-shell"))]
    pub fn for_test(data_dir: PathBuf) -> Self {
        let dist_dir = data_dir.join("dist");
        Self::new(
            data_dir,
            dist_dir,
            Arc::new(crate::shell::MockShell::new()),
        )
    }
    pub fn new(data_dir: PathBuf, dist_dir: PathBuf, shell: Arc<dyn HostShell>) -> Self {
        let settings = crate::settings::Settings::open(&data_dir);
        let proxy = Arc::new(crate::proxy::ProxyState::new(
            data_dir.clone(),
            crate::proxy::upstream_from_api_url(crate::proxy::DEFAULT_API_URL),
        ));
        Self {
            data_dir,
            dist_dir,
            token: generate_token(),
            version: crate::VERSION,
            platform: platform_name(),
            bus: EventBus::new(),
            proxy,
            settings,
            storage: Mutex::new(None),
            oj: Mutex::new(None),
            engine: Mutex::new(None),
            engine_snapshot: Mutex::new(serde_json::Value::Null),
            app_port: AtomicU16::new(0),
            tool_port: AtomicU16::new(0),
            window_state: Mutex::new(WindowState::default()),
            maximized: AtomicBool::new(false),
            shell,
        }
    }

    /// 初始化（或取回）OJ 网络层：上游地址取本地反代当前目标，超时 30s。
    pub fn init_oj(&self) -> Result<Arc<crate::oj::OjState>, String> {
        self.init_oj_with(&self.proxy.upstream(), std::time::Duration::from_secs(30))
    }

    /// 懒初始化入口（与 [`Self::init_oj`] 等价）：上游优先取设置里的 `apiUrl`，
    /// 经 [`crate::proxy::upstream_from_api_url`] 归一（缺省/无端口补齐语义在 proxy 层）。
    pub fn ensure_oj(&self) -> Result<Arc<crate::oj::OjState>, String> {
        let upstream = self
            .settings
            .load()
            .get("apiUrl")
            .and_then(|value| value.as_str())
            .map(crate::proxy::upstream_from_api_url)
            .unwrap_or_else(|| self.proxy.upstream());
        self.init_oj_with(&upstream, std::time::Duration::from_secs(15))
    }

    /// 让本地反代复用引擎的 OJ 会话（渲染层不再持有 OJ cookie）。
    ///
    /// 桌面 `src-tauri/src/main.rs` 与 Android `nativeStart` 都在 `ensure_oj` 之后调用一次；
    /// 放在 core 里，壳就不必直接依赖 reqwest 的 cookie API。
    pub fn adopt_oj_cookies(&self, oj: &Arc<crate::oj::OjState>) {
        let jar = Arc::clone(&oj.jar);
        self.proxy.set_cookie_provider(Arc::new(move |url: &reqwest::Url| {
            use reqwest::cookie::CookieStore;
            jar.cookies(url)
        }));
    }

    /// 指定上游地址初始化 OJ 网络层（幂等；测试用它指向 mock 服务）。
    pub fn init_oj_with(
        &self,
        upstream: &str,
        timeout: std::time::Duration,
    ) -> Result<Arc<crate::oj::OjState>, String> {
        if let Some(existing) = self.oj() {
            return Ok(existing);
        }
        let oj = Arc::new(
            crate::oj::OjState::new(upstream.to_owned(), self.data_dir.clone(), timeout)
                .map_err(|err| err.to_string())?,
        );
        let mut guard = self
            .oj
            .lock()
            .map_err(|_| "OJ 锁中毒（oj Mutex poisoned）".to_string())?;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        *guard = Some(oj.clone());
        Ok(oj)
    }

    /// 当前 OJ 网络层（未初始化 / 测试未接线时为 None）。
    pub fn oj(&self) -> Option<Arc<crate::oj::OjState>> {
        match self.oj.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    /// 写入 OJ 引擎句柄（main 启动期调用一次）。
    pub fn set_engine(&self, engine: crate::engine::EngineHandle) {
        match self.engine.lock() {
            Ok(mut guard) => *guard = Some(engine),
            Err(poisoned) => *poisoned.into_inner() = Some(engine),
        }
    }

    /// 当前 OJ 引擎句柄（未启动时为 None）。
    pub fn engine(&self) -> Option<crate::engine::EngineHandle> {
        match self.engine.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    /// 更新 `oj-snapshot` 缓存（引擎每轮同步/每条命令后调用）。
    pub fn set_engine_snapshot(&self, snapshot: serde_json::Value) {
        match self.engine_snapshot.lock() {
            Ok(mut guard) => *guard = snapshot,
            Err(poisoned) => *poisoned.into_inner() = snapshot,
        }
    }

    /// 读取 `oj-snapshot` 缓存：RPC 直接返回，不阻塞在引擎命令队列上。
    pub fn engine_snapshot(&self) -> serde_json::Value {
        match self.engine_snapshot.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    /// 打开 data.db（幂等）。密钥版本不符时按 Electron 语义「整库作废后重建」。
    /// 失败只降级：`store-*` 返回「存储未初始化」，不阻塞起窗。
    pub fn open_storage(&self) -> Result<(), String> {
        let mut guard = self
            .storage
            .lock()
            .map_err(|_| "存储锁中毒（storage Mutex poisoned）".to_string())?;
        if guard.is_some() {
            return Ok(());
        }
        let mut storage =
            crate::storage::Storage::open(&self.data_dir).map_err(|err| err.to_string())?;
        if storage.detect_stale() {
            eprintln!("[7fa4] data.db 密钥版本不符：按 Electron 语义整库作废后重建");
            storage.close();
            storage.drop_stale();
            storage = crate::storage::Storage::open(&self.data_dir).map_err(|err| err.to_string())?;
        }
        *guard = Some(storage);
        Ok(())
    }

    /// 借用存储执行 RPC 逻辑；未打开返回 None（调用方回「存储未初始化」）。
    pub fn with_storage<R>(&self, f: impl FnOnce(&mut crate::storage::Storage) -> R) -> Option<R> {
        let mut guard = self.storage.lock().ok()?;
        guard.as_mut().map(f)
    }

    /// 端口绑定完成后写入（在 `Arc::new` 之前调用；使用原子量，`&self` 即可）。
    pub fn set_ports(&self, app_port: u16, tool_port: Option<u16>) {
        self.app_port.store(app_port, Ordering::Relaxed);
        self.tool_port
            .store(tool_port.unwrap_or(0), Ordering::Relaxed);
    }

    pub fn app_port(&self) -> u16 {
        self.app_port.load(Ordering::Relaxed)
    }

    pub fn tool_port(&self) -> Option<u16> {
        match self.tool_port.load(Ordering::Relaxed) {
            0 => None,
            port => Some(port),
        }
    }

    /// 主窗 origin，如 `http://127.0.0.1:20000`。
    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.app_port())
    }

    /// 工具页 origin，如 `http://127.0.0.1:20020`；工具端口未起来时为 `None`。
    pub fn tool_origin(&self) -> Option<String> {
        self.tool_port()
            .map(|port| format!("http://127.0.0.1:{port}"))
    }

    pub fn window_state(&self) -> WindowState {
        match self.window_state.lock() {
            Ok(guard) => *guard,
            Err(poisoned) => *poisoned.into_inner(),
        }
    }

    pub fn set_window_state(&self, state: WindowState) {
        match self.window_state.lock() {
            Ok(mut guard) => *guard = state,
            Err(poisoned) => *poisoned.into_inner() = state,
        }
    }

    pub fn set_maximized(&self, value: bool) -> bool {
        self.maximized.swap(value, Ordering::Relaxed) != value
    }

    pub fn is_maximized(&self) -> bool {
        self.maximized.load(Ordering::Relaxed)
    }


    /// 当前壳（测试 / 壳侧需要读具体能力时用）。
    pub fn shell(&self) -> &Arc<dyn HostShell> {
        &self.shell
    }

    pub fn publish(&self, channel: &str, data: Value) {
        self.bus.publish(channel, data.clone());
        // 桌面壳把事件镜像给 Tauri `emit_all`；Android 只有 SSE（默认 no-op）。
        self.shell.emit_event(channel, &data);
    }

    /// 推送当前窗口状态（同时更新 sticky 快照）。
    pub fn publish_window_state(&self) {
        let value = self.window_state().to_json();
        self.publish("window-state", value);
    }

    /// `GET /__rpc/state` 的 data（契约 §5）。
    pub fn state_json(&self) -> Value {
        json!({
            "windowState": self.window_state().to_json(),
            "maximized": self.is_maximized(),
            "version": self.version,
            "platform": self.platform,
            "toolProgress": {},
        })
    }
}

/// 32 位 hex token（每次启动随机；只注入页面，不写日志）。
fn generate_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub fn platform_name() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "desktop"
    }
}
