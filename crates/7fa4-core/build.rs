//! core 构建脚本：把渲染层 shim 资源 `export-png.js` 编译期内嵌（`server.rs` 的
//! `include_str!(concat!(env!("OUT_DIR"), "/export-png.js"))`），并注入版本号。
//!
//! 与 `src-tauri/build.rs` 的差异：core 不依赖 tauri，不做 `generate_context!`/distDir 占位，
//! 只负责这两件事。shim 源文件仍在 `src-tauri/shim/`（桌面与 Android 共用同一份资源，
//! 避免两份 JS 漂移）；目录位置可用 `CHAT7FA4_SHIM_DIR` 覆盖。
//! 版本以仓库根 `package.json` 为唯一真相，读不到时回退 `CARGO_PKG_VERSION` 并 warning。

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn fail(message: String) -> ! {
    panic!("{message}");
}

/// 逐个候选定位 shim 目录（core 可能位于 `crates/7fa4-core` 或 `src-tauri/core`）。
fn shim_candidates(manifest_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(dir) = env::var("CHAT7FA4_SHIM_DIR") {
        if !dir.is_empty() {
            out.push(PathBuf::from(dir));
        }
    }
    out.push(manifest_dir.join("../../src-tauri/shim"));
    out.push(manifest_dir.join("../src-tauri/shim"));
    out.push(manifest_dir.join("../../shim"));
    out.push(manifest_dir.join("../shim"));
    out
}

fn locate_shim(manifest_dir: &Path) -> PathBuf {
    for candidate in shim_candidates(manifest_dir) {
        if candidate.join("export-png.js").is_file() {
            return candidate;
        }
    }
    fail(format!(
        "找不到 shim 资源 export-png.js（core 的 /__shim/export-png.js 需要编译期内嵌）。\
         已尝试: {:?}；可用环境变量 CHAT7FA4_SHIM_DIR 指定 shim 目录。",
        shim_candidates(manifest_dir)
    ))
}

/// 从 package.json 里提取顶层 `"version": "x.y.z"`（轻量解析，不引入构建依赖）。
fn package_version(manifest_dir: &Path) -> String {
    let fallback = || env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".to_string());
    let mut candidates = vec![
        manifest_dir.join("../../package.json"),
        manifest_dir.join("../package.json"),
    ];
    if let Ok(pkg) = env::var("CHAT7FA4_PACKAGE_JSON") {
        if !pkg.is_empty() {
            candidates.insert(0, PathBuf::from(pkg));
        }
    }
    for pkg in candidates {
        let Ok(raw) = fs::read_to_string(&pkg) else {
            continue;
        };
        if let Some(version) = extract_json_string(&raw, "version") {
            println!("cargo:rerun-if-changed={}", pkg.display());
            return version;
        }
        println!(
            "cargo:warning={} 里没找到 \"version\": \"...\"，尝试下一个候选",
            pkg.display()
        );
    }
    println!("cargo:warning=读取仓库根 package.json 失败，版本回退为 CARGO_PKG_VERSION");
    fallback()
}

/// 轻量提取 JSON 顶层 `"key": "value"` 的字符串 value。
fn extract_json_string(raw: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let key_pos = raw.find(&needle)?;
    let rest = &raw[key_pos + needle.len()..];
    let colon = rest.find(':')?;
    let after = rest[colon + 1..].trim_start();
    let bytes = after.as_bytes();
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let mut out = String::new();
    let mut chars = after[1..].chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            }
            other => out.push(other),
        }
    }
    None
}

fn main() {
    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR 未设置"));
    let version = package_version(&manifest_dir);
    let shim_dir = locate_shim(&manifest_dir);
    let export_png_path = shim_dir.join("export-png.js");
    let export_png = match fs::read_to_string(&export_png_path) {
        Ok(text) if !text.trim().is_empty() => text,
        Ok(_) => fail(format!("shim 资源 export-png.js 是空文件: {}", export_png_path.display())),
        Err(err) => fail(format!(
            "读取 shim 资源 export-png.js 失败: {}: {err}",
            export_png_path.display()
        )),
    };
    // window.api shim（Android 的 HTTP 传输版由 /__shim/api-shim.js 提供）。
    // 由 `node scripts/tauri-shim/build-shim.mjs` 生成；缺失时给出可执行的修复提示。
    let api_shim_path = shim_dir.join("api-shim.js");
    let api_shim = match fs::read_to_string(&api_shim_path) {
        Ok(text) if !text.trim().is_empty() => text,
        _ => fail(format!(
            "找不到或读取不了 shim 资源 api-shim.js: {}；\
             先运行 node scripts/tauri-shim/build-shim.mjs 生成它",
            api_shim_path.display()
        )),
    };
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR 未设置"));
    fs::write(out_dir.join("export-png.js"), export_png).expect("写 OUT_DIR/export-png.js 失败");
    fs::write(out_dir.join("api-shim.js"), api_shim).expect("写 OUT_DIR/api-shim.js 失败");
    println!("cargo:rustc-env=CHAT7FA4_VERSION={version}");
    println!("cargo:rerun-if-changed={}", export_png_path.display());
    println!("cargo:rerun-if-changed={}", api_shim_path.display());
    println!("cargo:rerun-if-env-changed=CHAT7FA4_SHIM_DIR");
    println!("cargo:rerun-if-env-changed=CHAT7FA4_PACKAGE_JSON");
}
