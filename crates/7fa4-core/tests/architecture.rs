//! 架构测试：`crates/7fa4-core` 是平台无关 crate，源码里不允许出现桌面壳符号。
//!
//! 对应 `docs/android-design.md` §9：
//! - 禁止 `tauri::`（包含 `use tauri::...`、`tauri::AppHandle` 等）；
//! - 禁止 `arboard` / `notify_rust` / `notify-rust` / `winreg` / `gtk` / `gdk` 这些只在壳侧
//!   存在的平台依赖（防止有人把桌面代码又搬回来）；
//! - `Cargo.toml` 的 `[dependencies]` 里也不能出现上述包名。

use std::fs;
use std::path::{Path, PathBuf};

const FORBIDDEN_IN_SRC: [&str; 6] = [
    "tauri::",
    "arboard",
    "notify_rust",
    "notify-rust",
    "winreg",
    "gtk::",
];

fn collect_rs(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rs(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

#[test]
fn core_sources_have_no_desktop_shell_symbols() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect_rs(&src, &mut files);
    assert!(!files.is_empty(), "core src 目录没有任何 .rs 文件？");

    let mut violations = Vec::new();
    for file in &files {
        let text = fs::read_to_string(file).expect("读取 core 源码失败");
        for needle in FORBIDDEN_IN_SRC {
            if text.contains(needle) {
                let rel = file.strip_prefix(&src).unwrap_or(file);
                violations.push(format!("{} 里出现了 `{}`", rel.display(), needle));
            }
        }
    }
    assert!(
        violations.is_empty(),
        "core 不允许出现平台壳符号：\n{}",
        violations.join("\n")
    );
}

#[test]
fn core_manifest_has_no_platform_dependencies() {
    let manifest = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"))
        .expect("读取 Cargo.toml 失败");
    // 只看 [dependencies] / [target...dependencies] 段里的包名声明行（行首 `名字 =`）。
    let mut in_deps = false;
    for line in manifest.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_deps = trimmed.contains("dependencies");
            continue;
        }
        if !in_deps || trimmed.starts_with('#') || trimmed.is_empty() {
            continue;
        }
        let Some(name) = trimmed.split('=').next().map(str::trim) else {
            continue;
        };
        for forbidden in ["tauri", "arboard", "notify-rust", "winreg", "gtk", "gdk"] {
            assert_ne!(
                name, forbidden,
                "core 的 Cargo.toml 不允许依赖 `{forbidden}`（平台壳专属）"
            );
        }
    }
}
