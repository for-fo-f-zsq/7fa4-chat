//! 端口带选择 + `data_dir/local-port` 记忆文件（契约 §4）。
//!
//! 目的：主窗 origin 是 `http://127.0.0.1:<port>/`，端口一变 WebKit 的 localStorage /
//! IndexedDB 就按新 origin 重新算，登录态与 OJ cookie 会“丢失”。因此启动时优先复用
//! 上次成功绑定的端口（仅限本端口带内），成功绑定后才回写记忆文件。

use std::fs;
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};

pub const APP_PORT_FILE: &str = "local-port";
pub const TOOL_PORT_FILE: &str = "local-port-tools";
/// 主窗/主 HTTP 服务端口带（与 旧桌面壳 `PORT_BAND_START/SIZE` 一致）。
pub const APP_PORT_RANGE: (u16, u16) = (20000, 20019);
/// 工具宿主页端口带（独立 origin，隔离 cookie）。
pub const TOOL_PORT_RANGE: (u16, u16) = (20020, 20039);

/// 合法端口下限：1024 以下需要 root/CAP_NET_BIND_SERVICE，桌面应用不申请。
const MIN_USER_PORT: u16 = 1024;

/// 解析记忆文件文本：允许前后空白/换行；越界或非数字 → `None`（视为无记忆）。
pub fn parse_port(text: &str) -> Option<u16> {
    let value: u32 = text.trim().parse().ok()?;
    if !(u32::from(MIN_USER_PORT)..=65535).contains(&value) {
        return None;
    }
    Some(value as u16)
}

pub fn read_remembered_port(data_dir: &Path, file: &str) -> Option<u16> {
    let text = fs::read_to_string(data_dir.join(file)).ok()?;
    parse_port(&text)
}

/// 候选端口：记忆端口（仅当落在本端口带内时）优先，其余按 band 升序，去重。
pub fn candidate_ports(remembered: Option<u16>, range: (u16, u16)) -> Vec<u16> {
    let mut ports = Vec::new();
    if let Some(port) = remembered {
        if range.0 <= port && port <= range.1 {
            ports.push(port);
        }
    }
    for port in range.0..=range.1 {
        if !ports.contains(&port) {
            ports.push(port);
        }
    }
    ports
}

/// 原子写端口文件（同目录 tmp + rename）：进程中途被杀也不留半截文件。
pub fn write_port_file(data_dir: &Path, file: &str, port: u16) -> std::io::Result<()> {
    fs::create_dir_all(data_dir)?;
    let target = data_dir.join(file);
    let temp = data_dir.join(format!("{file}.tmp"));
    {
        let mut file_handle = fs::File::create(&temp)?;
        file_handle.write_all(port.to_string().as_bytes())?;
        file_handle.write_all(b"\n")?;
        file_handle.sync_all()?;
    }
    fs::rename(&temp, &target)
}

/// 在 `range` 内绑定 127.0.0.1；全占则退回系统分配端口（:0）。
/// 返回 `(listener, port)`，成功后才写记忆文件。
pub fn bind_listener(
    data_dir: &Path,
    port_file: &str,
    range: (u16, u16),
) -> std::io::Result<(TcpListener, u16)> {
    let remembered = read_remembered_port(data_dir, port_file);
    let mut last_error = None;
    for port in candidate_ports(remembered, range) {
        match bind_localhost(port) {
            Ok(listener) => {
                let bound = listener.local_addr()?.port();
                if let Err(err) = write_port_file(data_dir, port_file, bound) {
                    tracing::warn!(error = %err, file = port_file, "写端口记忆文件失败（不影响本次启动）");
                }
                return Ok((listener, bound));
            }
            Err(err) => last_error = Some(err),
        }
    }

    // 端口带全被占用：系统分配。此时 origin 会变化（localStorage 可能重置），必须告警。
    let listener = bind_localhost(0)?;
    let bound = listener.local_addr()?.port();
    if let Err(err) = write_port_file(data_dir, port_file, bound) {
        tracing::warn!(error = %err, file = port_file, "写端口记忆文件失败（不影响本次启动）");
    }
    tracing::warn!(
        port = bound,
        band = ?range,
        last_error = ?last_error.map(|err| err.to_string()),
        "端口带 20000..20039 内端口全部不可用，已改用系统分配端口（主窗 origin 变化会重置 localStorage）"
    );
    Ok((listener, bound))
}

fn bind_localhost(port: u16) -> std::io::Result<TcpListener> {
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    // 交给 tokio 前必须置为非阻塞，否则 `TcpListener::from_std` 返回错误。
    listener.set_nonblocking(true)?;
    Ok(listener)
}

/// 调试用：把当前 app 端口写到 `$TMP/7fa4-chat-dev-port`（旧桌面壳 dev 转发脚本也会读它）。
pub fn write_dev_port_file(port: u16) {
    if let Some(temp) = std::env::var_os("TMPDIR")
        .or_else(|| std::env::var_os("TMP"))
        .or_else(|| std::env::var_os("TEMP"))
    {
        let path = PathBuf::from(temp).join("7fa4-chat-dev-port");
        let _ = fs::write(path, format!("{port}\n"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "7fa4-port-test-{tag}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parse_port_accepts_ports_in_band_and_rejects_out_of_range_or_garbage() {
        assert_eq!(parse_port("20000"), Some(20000));
        assert_eq!(parse_port(" 20001\n"), Some(20001));
        assert_eq!(parse_port("65535"), Some(65535));
        // 1024 以下需要特权，桌面应用不接受（也避免误读空文件为 0）
        assert_eq!(parse_port("1023"), None);
        assert_eq!(parse_port("0"), None);
        assert_eq!(parse_port("65536"), None);
        assert_eq!(parse_port("-1"), None);
        assert_eq!(parse_port("abc"), None);
        assert_eq!(parse_port(""), None);
    }

    #[test]
    fn candidate_ports_prefers_remembered_port_inside_band_only() {
        let range = APP_PORT_RANGE;
        let ports = candidate_ports(Some(20005), range);
        assert_eq!(ports[0], 20005, "记忆端口应最先尝试（保住 localStorage origin）");
        assert_eq!(ports.len(), 20);
        assert_eq!(ports.iter().filter(|port| **port == 20005).count(), 1);
        assert_eq!(ports[1], 20000);

        // 端口带外的记忆端口不参与候选（契约 §4：仅 band 内复用）
        let ports = candidate_ports(Some(40000), range);
        assert_eq!(ports[0], 20000);
        assert!(!ports.contains(&40000));
    }

    #[test]
    fn write_port_file_is_atomic_and_readable() {
        let dir = temp_dir("atomic");
        write_port_file(&dir, APP_PORT_FILE, 23456).unwrap();
        assert_eq!(fs::read_to_string(dir.join(APP_PORT_FILE)).unwrap().trim(), "23456");
        assert!(!dir.join(format!("{APP_PORT_FILE}.tmp")).exists(), "临时文件应被 rename 掉");
        assert_eq!(read_remembered_port(&dir, APP_PORT_FILE), Some(23456));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn bind_listener_reuses_remembered_port_when_still_free() {
        let dir = temp_dir("reuse");
        let range = (39000, 39009);
        let (listener, first) = bind_listener(&dir, APP_PORT_FILE, range).unwrap();
        drop(listener);
        assert!(range.0 <= first && first <= range.1, "应落在端口带内: {first}");

        let (listener, second) = bind_listener(&dir, APP_PORT_FILE, range).unwrap();
        assert_eq!(second, first, "端口空闲时必须复用记忆端口（否则 origin 变化重置登录态）");
        drop(listener);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn bind_listener_skips_busy_remembered_port_and_updates_file() {
        let dir = temp_dir("busy");
        let range = (39010, 39019);
        let (busy_listener, busy_port) = bind_listener(&dir, APP_PORT_FILE, range).unwrap();
        // 把记忆文件改成仍被占用的端口：必须跳过并回写真正绑定的端口
        write_port_file(&dir, APP_PORT_FILE, busy_port).unwrap();

        let (listener, port) = bind_listener(&dir, APP_PORT_FILE, range).unwrap();
        assert_ne!(port, busy_port, "被占用的记忆端口不能复用");
        assert!(range.0 <= port && port <= range.1);
        assert_eq!(read_remembered_port(&dir, APP_PORT_FILE), Some(port));
        drop(listener);
        drop(busy_listener);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_port_file_is_treated_as_no_memory() {
        let dir = temp_dir("corrupt");
        fs::write(dir.join(APP_PORT_FILE), "not-a-port\n").unwrap();
        assert_eq!(read_remembered_port(&dir, APP_PORT_FILE), None);

        let range = (39020, 39029);
        let (listener, port) = bind_listener(&dir, APP_PORT_FILE, range).unwrap();
        assert!(range.0 <= port && port <= range.1);
        assert_eq!(read_remembered_port(&dir, APP_PORT_FILE), Some(port), "损坏文件应被覆盖");
        drop(listener);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn write_failure_does_not_block_binding() {
        // data_dir 是普通文件 → create_dir_all/write 必失败；绑定仍应成功（只告警）
        let dir = temp_dir("writefail");
        let not_a_dir = dir.join("not-a-dir");
        fs::write(&not_a_dir, b"x").unwrap();

        let range = (39030, 39039);
        let (listener, port) = bind_listener(&not_a_dir, APP_PORT_FILE, range).unwrap();
        assert!(range.0 <= port && port <= range.1);
        drop(listener);
        let _ = fs::remove_dir_all(dir);
    }
}
