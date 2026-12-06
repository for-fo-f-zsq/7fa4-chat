//! 端口带选择 / 记忆文件（纯逻辑 + 真实绑定）测试。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use chat7fa4_tauri::port::{
    bind_listener, candidate_ports, parse_port, read_remembered_port, write_port_file,
    APP_PORT_FILE, APP_PORT_RANGE,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let index = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "7fa4-tauri-{tag}-{}-{index}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("创建临时目录");
    dir
}

#[test]
fn parse_port_accepts_plain_and_trailing_newline() {
    assert_eq!(parse_port("20000"), Some(20000));
    assert_eq!(parse_port("20019\n"), Some(20019));
    assert_eq!(parse_port("  25000  "), Some(25000));
    assert_eq!(parse_port("65535"), Some(65535));
}

#[test]
fn parse_port_rejects_garbage_and_reserved_ports() {
    for invalid in ["", "abc", "0", "80", "1023", "65536", "-1", "20000.0"] {
        assert_eq!(parse_port(invalid), None, "不应接受 {invalid:?}");
    }
}

#[test]
fn candidate_ports_prefers_remembered_only_inside_band() {
    let with_remembered = candidate_ports(Some(20005), APP_PORT_RANGE);
    assert_eq!(with_remembered[0], 20005);
    assert_eq!(with_remembered.len(), APP_PORT_RANGE.1 as usize - APP_PORT_RANGE.0 as usize + 1);
    // 去重：band 内每个端口只出现一次
    let mut unique = with_remembered.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), with_remembered.len());

    // 记忆端口合法但不在本端口带（例如旧 Electron 版记到 24567）→ 不优先，按 band 升序
    let out_of_band = candidate_ports(Some(24567), APP_PORT_RANGE);
    assert_eq!(out_of_band[0], APP_PORT_RANGE.0);
    assert_eq!(out_of_band.len(), 20);
}

#[test]
fn remembered_port_round_trip_and_corruption() {
    let dir = temp_dir("port-file");
    assert_eq!(read_remembered_port(&dir, APP_PORT_FILE), None);

    write_port_file(&dir, APP_PORT_FILE, 20007).expect("写端口文件");
    assert_eq!(read_remembered_port(&dir, APP_PORT_FILE), Some(20007));

    std::fs::write(dir.join(APP_PORT_FILE), "not-a-port").unwrap();
    assert_eq!(
        read_remembered_port(&dir, APP_PORT_FILE),
        None,
        "损坏的记忆文件应视为无记忆"
    );

    std::fs::write(dir.join(APP_PORT_FILE), "80").unwrap();
    assert_eq!(
        read_remembered_port(&dir, APP_PORT_FILE),
        None,
        "越界端口应视为无记忆"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn bind_listener_reuses_remembered_port_across_restarts() {
    let dir = temp_dir("bind");
    let (first_listener, first_port) =
        bind_listener(&dir, APP_PORT_FILE, APP_PORT_RANGE).expect("首次绑定");
    assert!(
        (APP_PORT_RANGE.0..=APP_PORT_RANGE.1).contains(&first_port),
        "首次绑定的端口 {first_port} 不在端口带内"
    );
    assert_eq!(read_remembered_port(&dir, APP_PORT_FILE), Some(first_port));
    drop(first_listener);

    // 模拟重启：同 data_dir 再绑，应复用记忆端口（origin 稳定 → localStorage 不丢）
    let (second_listener, second_port) =
        bind_listener(&dir, APP_PORT_FILE, APP_PORT_RANGE).expect("再次绑定");
    assert_eq!(second_port, first_port, "重启后应复用上次端口");
    drop(second_listener);

    let _ = std::fs::remove_dir_all(&dir);
}
