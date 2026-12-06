//! 7FA4 Chat 桌面壳入口（Tauri 1.8 + Rust 主进程，无 Node sidecar）。
//!
//! 启动顺序：
//! 1. 解析路径（`CHAT7FA4_DATA_DIR` / `CHAT7FA4_DIST`）、stderr 日志；
//! 2. 单实例锁 + 本地唤醒监听；
//! 3. 初始化存储、设置、OJ 网络层与轮询引擎；
//! 4. 建主窗：prod 走 `WindowUrl::App("index.html")`（`tauri://localhost`），dev 走 `devPath` / `CHAT7FA4_DEV_URL`；
//! 5. `initialization_script` 注入 `webstore::restore_script` + 内嵌 `api-shim.js`；
//! 6. 注册 `#[tauri::command] rpc`、`tool://` 协议、Windows 系统托盘与更新定时检查。

#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tauri::{Manager, WindowBuilder, WindowEvent, WindowUrl};

use chat7fa4_tauri::{
    engine, interaction, native, port, server, shell, state, tools, updater, webstore,
};

const DATA_DIR_ENV: &str = "CHAT7FA4_DATA_DIR";
const DIST_DIR_ENV: &str = "CHAT7FA4_DIST";
/// 旧名（数字开头，shell 不能 `export`，只能用 `env 7FA4_DIST=... cmd` 设置）；读一次做兼容。
const LEGACY_DATA_DIR_ENV: &str = "7FA4_DATA_DIR";
const LEGACY_DIST_DIR_ENV: &str = "7FA4_DIST";
/// bridge shim：**编译期内嵌**（H6）。`build.rs` 读取 `src-tauri/shim/api-shim.js` + 版本 banner
/// 后写到 `OUT_DIR/api-shim.bundle.js`，这里用 `include_str!` 在编译期打进二进制：
/// - 安装包里不依赖 `CARGO_MANIFEST_DIR` 的源码路径（否则装到 `~/.local/share/...` 后
///   `window.api` 缺失 → 白屏）；
/// - shim 源文件缺失/为空时 `build.rs` 直接让构建失败，不会静默产出白屏壳；
/// - 改 shim 后重新编译即可（build.rs 的 `rerun-if-changed` 覆盖）。
const SHIM: &str = include_str!(concat!(env!("OUT_DIR"), "/api-shim.bundle.js"));

#[tauri::command]
async fn rpc(
    state: tauri::State<'_, Arc<state::AppState>>,
    method: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    chat7fa4_tauri::dispatch_rpc_async(state.inner().clone(), method, args).await
}

fn main() {
    init_logging();
    interaction::set_app_user_model_id("com.forfof.chat7fa4");
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[7fa4] PANIC: {info}");
    }));

    // dev 模式：`CHAT7FA4_DEV_URL`（如 http://127.0.0.1:5173）→ 主窗加载 Vite dev server
    // 页面，拿 HMR；默认仍从本地 HTTP origin 加载构建产物。非法值只告警并回落。
    let dev_url = server::dev_url().map(str::to_string);

    let data_dir = resolve_data_dir();
    let dist_dir = resolve_dist_dir();
    let shell = Arc::new(shell::TauriShell::new());
    let app_state = state::AppState::new(data_dir.clone(), dist_dir.clone(), shell.clone());

    // 一行版本/平台日志（stderr；便于 VM 冒烟 grep）。
    eprintln!(
        "[7fa4] version={} platform={} arch={} data_dir={} dist_dir={}",
        chat7fa4_tauri::VERSION,
        app_state.platform,
        std::env::consts::ARCH,
        data_dir.display(),
        dist_dir.display()
    );
    tracing::info!(
        version = chat7fa4_tauri::VERSION,
        platform = app_state.platform,
        data_dir = %data_dir.display(),
        dist_dir = %dist_dir.display(),
        "7FA4 Chat（Tauri 1.8 / Rust 主进程）启动"
    );

    // 单实例：拿不到锁说明已有进程在跑（可能只是隐藏着），请它把主窗叫出来再退出。
    match native::single_instance::try_acquire(&data_dir) {
        Ok(false) => {
            tracing::warn!("检测到已有实例，尝试唤起后退出");
            let activated = native::single_instance::activate_running(&data_dir);
            eprintln!(
                "[7fa4] 已有实例在运行（唤起{}），本进程退出",
                if activated { "成功" } else { "失败" }
            );
            std::process::exit(0);
        }
        Ok(true) => {}
        Err(err) => {
            tracing::warn!(error = %err, "单实例锁不可用，继续启动（可能出现双实例）");
        }
    }

    // 运行时 token：第二实例唤醒主实例时用它过鉴权（0600，不写日志）。
    if let Err(err) = native::single_instance::write_runtime_token(&data_dir, &app_state.token) {
        tracing::warn!(error = %err, "写 runtime-token 失败（单实例唤起不可用）");
    }

    // 存储：打开 data.db（版本不符整库作废）；失败只降级，不阻塞起窗。
    match app_state.open_storage() {
        Ok(()) => eprintln!("[7fa4] storage ready: {}", app_state.data_dir.join("data.db").display()),
        Err(err) => eprintln!("[7fa4] WARN: data.db 打开失败（store-* 将不可用）: {err}"),
    }
    // 设置：启动期迁移（解 enc7f 口令 / 归一 apiUrl / 明文口令重加密），并把 apiUrl 交给反代。
    let startup_settings = app_state.settings.load_for_startup();
    if let Some(api_url) = startup_settings.get("apiUrl").and_then(|value| value.as_str()) {
        let upstream = app_state.proxy.set_upstream(api_url);
        eprintln!("[7fa4] proxy upstream={upstream}");
    }
    // 自启（旧桌面壳 `applyLaunchAtStartup`：默认开，settings.launchAtStartup === false 才关）。
    let launch_at_startup = startup_settings
        .get("launchAtStartup")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    if let Err(err) = native::sync_autostart(launch_at_startup) {
        tracing::warn!(error = %err, "同步开机自启失败");
    }
    // `--autostart` 启动且开了「最小化到托盘」时不闪主窗。
    native::set_start_hidden(native::should_start_hidden(&startup_settings));

    let app_state = Arc::new(app_state);
    // 预置 sticky 初值：SSE 新连接立即可拿到 window-state / window-maximized。
    app_state.publish_window_state();
    app_state.publish("window-maximized", serde_json::json!(false));

    // OJ 网络层 + 轮询引擎（P2 接线）：按当前反代上游初始化；失败只降级（oj-* 通道返回失败）。
    // 引擎线程独立于 axum runtime；本阶段**不自动 oj-start**（渲染层仍走旧轮询，避免双倍请求）。
    match app_state.init_oj() {
        Ok(oj) => {
            tracing::info!(upstream = oj.upstream(), "OJ 网络层已就绪");
            // 反代复用引擎会话：渲染层不再持有 OJ cookie，剩余直连接口由反代注入。
            let jar = Arc::clone(&oj.jar);
            app_state.proxy.set_cookie_provider(Arc::new(move |url: &url::Url| {
                use reqwest::cookie::CookieStore;
                jar.cookies(url)
            }));
            app_state.set_engine(engine::spawn(&app_state));
        }
        Err(err) => tracing::warn!(error = %err, "OJ 网络层初始化失败（oj-* 通道将返回失败）"),
    }

    // 工具页走本地 HTTP origin：WebView2 的自定义协议只对顶层导航可靠，iframe 子资源会
    // ERR_CONNECTION_REFUSED（表现为工具窗白板）；工具入口 URL 由 tools.rs 按此端口生成。
    match port::bind_listener(&data_dir, port::TOOL_PORT_FILE, port::TOOL_PORT_RANGE) {
        Ok((listener, tool_port)) => {
            app_state.set_ports(0, Some(tool_port));
            let tool_state = app_state.clone();
            let _ = std::thread::Builder::new()
                .name("7fa4-tool-http".to_string())
                .spawn(move || {
                    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    else {
                        tracing::error!("tool 端口 tokio runtime 创建失败");
                        return;
                    };
                    if let Err(err) = runtime.block_on(server::serve_tool(tool_state, listener)) {
                        tracing::error!(error = %err, "tool 端口 HTTP 服务退出");
                    }
                });
        }
        Err(err) => tracing::warn!(error = %err, "tool 端口绑定失败（工具页将回退自定义协议）"),
    }

    let window_url = match dev_url.as_deref() {        Some(url) => {
            let mut url = url.to_string();
            if !url.ends_with('/') {
                url.push('/');
            }
            WindowUrl::External(url::Url::parse(&url).unwrap_or_else(|err| {
                eprintln!("[7fa4] FATAL: 非法 dev URL: {err}");
                std::process::exit(2);
            }))
        }
        None => WindowUrl::App(PathBuf::from("index.html")),
    };
    let setup_state = app_state.clone();
    let setup_shell = Arc::clone(&shell);
    let restore = webstore::restore_script(&data_dir);
    let shim_script = if restore.is_empty() {
        SHIM.to_string()
    } else {
        format!("{restore}\n{SHIM}")
    };
    let tool_data_dir = data_dir.clone();

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .manage(app_state.clone())
        .invoke_handler(tauri::generate_handler![rpc])
        .register_uri_scheme_protocol("tool", move |_app, request| {
            handle_tool_protocol(&tool_data_dir, request)
        })
        .setup(move |app| {
            setup_shell.attach(app.handle().clone());
            native::init(app.handle().clone());
            native::single_instance::start_wake_listener(
                setup_state.data_dir.clone(),
                setup_state.token.clone(),
            );
            spawn_updater_timer(setup_state.clone());
            create_main_window(app, setup_state.clone(), window_url.clone(), shim_script)?;
            Ok(())
        });

    #[cfg(target_os = "windows")]
    {
        builder = builder
            .system_tray(build_windows_tray())
            .on_system_tray_event(|app, event| handle_windows_tray_event(app, event));
    }

    if let Err(err) = builder.run(tauri::generate_context!()) {
        eprintln!("[7fa4] FATAL: Tauri 运行失败: {err}");
        std::process::exit(1);
    }
}

fn spawn_updater_timer(state: Arc<state::AppState>) {
    let _ = std::thread::Builder::new()
        .name("7fa4-updater".to_string())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(updater::UPDATE_FIRST_CHECK_DELAY_MS));
            loop {
                let _ = updater::check_for_update(&state);
                std::thread::sleep(Duration::from_millis(updater::UPDATE_CHECK_INTERVAL_MS));
            }
        });
}

fn handle_tool_protocol(
    data_dir: &Path,
    request: &tauri::http::Request,
) -> Result<tauri::http::Response, Box<dyn std::error::Error>> {
    let parsed = url::Url::parse(request.uri())?;
    let host = parsed.host_str().unwrap_or("");
    let path = parsed.path().trim_start_matches('/');
    let (raw_id, raw_rel) = if !host.is_empty() && host != "localhost" && host != "tool.localhost" {
        (host, path)
    } else {
        match path.split_once('/') {
            Some((id, rel)) => (id, rel),
            None => (path, ""),
        }
    };
    let id = server::percent_decode(raw_id).unwrap_or_default();
    let rel = if raw_rel.is_empty() {
        String::new()
    } else {
        match server::percent_decode(raw_rel) {
            Some(decoded) => decoded,
            None => {
                return tauri::http::ResponseBuilder::new()
                    .status(404)
                    .header("Content-Type", "text/plain; charset=utf-8")
                    .body(b"Not Found".to_vec());
            }
        }
    };
    match tools::read_tool_asset(data_dir, &id, &rel) {
        Some((bytes, mime)) => {
            let mut builder = tauri::http::ResponseBuilder::new()
                .status(200)
                .header("Content-Type", mime)
                .header("Cache-Control", "no-cache")
                .header("X-Content-Type-Options", "nosniff");
            if mime.starts_with("text/html") {
                let manifest = tools::get_tool_manifest(data_dir, &id);
                let csp = tools::build_tool_csp(manifest.as_ref());
                builder = builder.header("Content-Security-Policy", csp);
            }
            builder.body(bytes)
        }
        None => tauri::http::ResponseBuilder::new()
            .status(404)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(b"Not Found".to_vec()),
    }
}

fn decode_png_icon(bytes: &[u8]) -> Option<tauri::Icon> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf[..info.buffer_size()].to_vec(),
        png::ColorType::Rgb => buf[..info.buffer_size()]
            .chunks_exact(3)
            .flat_map(|c| [c[0], c[1], c[2], 255])
            .collect(),
        _ => return None,
    };
    Some(tauri::Icon::Rgba {
        rgba,
        width: info.width,
        height: info.height,
    })
}

#[cfg(target_os = "windows")]
fn build_windows_tray() -> tauri::SystemTray {
    use tauri::{CustomMenuItem, SystemTray, SystemTrayMenu, SystemTrayMenuItem};
    // 与 Electron 版保持一致的菜单：显示窗口 / 重启 / 退出（不再提供「隐藏窗口」，
    // 与旧版托盘行为对齐）。
    let menu = SystemTrayMenu::new()
        .add_item(CustomMenuItem::new("show", "显示窗口"))
        .add_item(CustomMenuItem::new("restart", "重启"))
        .add_native_item(SystemTrayMenuItem::Separator)
        .add_item(CustomMenuItem::new("quit", "退出"));
    let mut tray = SystemTray::new().with_tooltip("7FA4 Chat").with_menu(menu);
    if let Some(icon) = decode_png_icon(include_bytes!("../icons/32x32.png")) {
        tray = tray.with_icon(icon);
    }
    tray
}

#[cfg(target_os = "windows")]
fn handle_windows_tray_event(_app: &tauri::AppHandle, event: tauri::SystemTrayEvent) {
    use tauri::SystemTrayEvent;
    match event {
        SystemTrayEvent::LeftClick { .. } | SystemTrayEvent::DoubleClick { .. } => {
            native::show_main_window();
        }
        SystemTrayEvent::MenuItemClick { id, .. } => match id.as_str() {
            "show" => native::show_main_window(),
            "restart" => native::restart_app(),
            "quit" => native::quit_app(),
            _ => {}
        },
        _ => {}
    }
}

/// 主窗：prod 走 `WindowUrl::App("index.html")`（`tauri://localhost`），dev 走 `devPath` / `CHAT7FA4_DEV_URL`。
fn create_main_window(
    app: &mut tauri::App,
    state: Arc<state::AppState>,
    window_url: WindowUrl,
    shim_script: String,
) -> Result<tauri::Window, Box<dyn std::error::Error>> {
    let mut builder = WindowBuilder::new(app, "main", window_url)
        .title("7FA4 Chat")
        .inner_size(1100.0, 830.0)
        .resizable(true)
        .decorations(false)
        .visible(false)
        // v1 的 shim 注入点在 WindowBuilder 上（global object 之后、HTML 解析之前执行）。
        .initialization_script(&shim_script);
    if let Some(icon) = decode_png_icon(include_bytes!("../icons/icon.png")) {
        builder = builder.icon(icon)?;
    }
    let window = builder.build()?;
    apply_window_frame(&window);

    // 窗口事件（v1 的 WindowEvent 只有 Resized/Focused/CloseRequested/Destroyed 等；
    // 没有 Maximized/Minimized/Shown/Hidden，后两者的完整状态推送归后续窗口任务）。
    let event_window = window.clone();
    let event_state = state.clone();
    window.on_window_event(move |event| handle_window_event(&event_window, &event_state, event));

    // tauri 1.8 的 Window 没有 on_page_load：延迟 350ms 再显示（给首帧渲染留时间），
    // 避免白屏闪烁；同时推送首帧窗口状态。后续换成 on_page_load 等价钩子时再收敛。
    let show_window = window.clone();
    let show_state = state.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(350));
        if native::start_hidden() {
            // `--autostart` + minimizeToTray：静默启动（托盘不做，改为直接不显示）。
            tracing::info!("自启静默启动：主窗保持隐藏");
        } else {
            let _ = show_window.show();
            ensure_window_sane(&show_window);
            let _ = show_window.set_focus();
        }
        refresh_window_state(&show_window, &show_state);
        show_state.publish_window_state();
        tracing::info!(
            port = show_state.app_port(),
            "主窗已显示（本地 origin 页面）"
        );
    });

    Ok(window)
}

/// 修正「窗口以最小化/离屏/极小尺寸创建」的启动异常。
///
/// 某些启动方式（被 STARTF_USESHOWWINDOW 标记为最小化的父进程拉起、脚本 `Start-Process`、
/// 远程会话）会让首个 `show()` 继承最小化态：WebView 视口退化成 158x26，首帧按小视口布局，
/// 表现为「窗口存在但内容错位/空白」。这里一次性修正，不影响用户此后的缩放与位置记忆。
/// 无边框窗口的系统外观：Win11 交给 DWM 做系统圆角（与系统应用一致）。
///
/// - Win11（build >= 22000）：DWMWA_WINDOW_CORNER_PREFERENCE = ROUND 生效，得到系统圆角；
/// - Win10：该属性不存在（DwmSetWindowAttribute 返回 E_INVALIDARG），保持直角，
///   与 Win10 系统应用一致。
///
/// 不用「窗口透明 + CSS 裁圆角」：WebView2 在透明窗口下（本机实测）整窗不参与
/// 桌面合成，内容不可见；且 Win10/11 半径本身就不一致。
#[cfg(target_os = "windows")]
fn apply_window_frame(window: &tauri::Window) {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(hwnd: isize, attr: u32, value: *const c_void, size: u32) -> i32;
    }

    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: i32 = 2;

    if let Ok(hwnd) = window.hwnd() {
        let value = DWMWCP_ROUND;
        // Win10 上会失败，忽略即可（窗口保持直角）。
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &value as *const i32 as *const c_void,
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_window_frame(_window: &tauri::Window) {}

fn ensure_window_sane(window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if let Ok(position) = window.outer_position() {
        // 最小化窗口在 Windows 上会落在 -32000 一类的离屏坐标
        if position.x < -10_000 || position.y < -10_000 {
            let _ = window.center();
        }
    }
    // inner_size 是物理像素：400 的阈值只用来识别「被压成最小化尺寸」的异常，不参与 DPI 计算
    if let Ok(size) = window.inner_size() {
        if size.width < 400 || size.height < 300 {
            let _ = window.set_size(tauri::LogicalSize::new(1100.0, 830.0));
            let _ = window.center();
        }
    }
}

fn handle_window_event(window: &tauri::Window, state: &state::AppState, event: &WindowEvent) {
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            if native::should_minimize_to_tray(state) {
                tracing::info!("主窗关闭请求 → 隐藏到托盘（单实例/托盘/通知可唤回）");
                native::hide_main_on_close(state);
            } else {
                tracing::info!("主窗关闭请求 → 退出（minimizeToTray=false）");
                native::quit_app();
            }
        }
        WindowEvent::Focused(_) => {
            refresh_window_state(window, state);
            state.publish_window_state();
        }
        WindowEvent::Resized(_) => {
            if let Ok(maximized) = window.is_maximized() {
                if state.set_maximized(maximized) {
                    state.publish("window-maximized", serde_json::json!(maximized));
                }
            }
            refresh_window_state(window, state);
        }
        WindowEvent::Destroyed => {
            native::on_main_window_destroyed();
            window.app_handle().exit(0);
        }
        _ => {}
    }
}

fn refresh_window_state(window: &tauri::Window, state: &state::AppState) {
    state.set_window_state(state::WindowState {
        visible: window.is_visible().unwrap_or(false),
        focused: window.is_focused().unwrap_or(false),
        minimized: window.is_minimized().unwrap_or(false),
    });
}

/// 读新名环境变量，旧名作为兼容兜底。
fn env_path(primary: &str, legacy: &str) -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os(primary) {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os(legacy).map(PathBuf::from)
}

/// data_dir：`CHAT7FA4_DATA_DIR` > Windows `%APPDATA%/7FA4 Chat` > Linux `$XDG_CONFIG_HOME/7FA4 Chat`
/// （默认 `~/.config/7FA4 Chat`）。与 旧桌面壳 `app.getPath('userData')` 对齐，便于复用旧数据。
fn resolve_data_dir() -> PathBuf {
    if let Some(dir) = env_path(DATA_DIR_ENV, LEGACY_DATA_DIR_ENV) {
        return dir;
    }
    if cfg!(target_os = "windows") {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return PathBuf::from(appdata).join("7FA4 Chat");
        }
    } else {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME") {
            let xdg = PathBuf::from(xdg);
            if !xdg.as_os_str().is_empty() {
                return xdg.join("7FA4 Chat");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(".config").join("7FA4 Chat");
        }
    }
    PathBuf::from(".7fa4-chat")
}

/// dist_dir：`CHAT7FA4_DIST` > 安装目录里的 `tauri-dist/` > 开发时 `<repo>/dist`。
///
/// 各平台安装布局不同，按候选顺序找：
/// - Windows NSIS / Linux deb：资源目录就在可执行文件旁（`tauri-dist/`）；
/// - 某些打包器把资源放到 `resources/` 子目录；
/// - macOS .app：`Contents/MacOS/<bin>` 与 `Contents/Resources/tauri-dist` 同级。
fn resolve_dist_dir() -> PathBuf {
    if let Some(dir) = env_path(DIST_DIR_ENV, LEGACY_DIST_DIR_ENV) {
        return dir;
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let candidates = [
                parent.join("tauri-dist"),
                parent.join("resources").join("tauri-dist"),
                parent.join("..").join("Resources").join("tauri-dist"),
                parent.join("..").join("lib").join("tauri-dist"),
            ];
            for packaged in candidates {
                if packaged.is_dir() {
                    return packaged;
                }
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist")
}

fn init_logging() {
    use tracing_subscriber::{fmt, EnvFilter};
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_target(false)
        .try_init();
}
