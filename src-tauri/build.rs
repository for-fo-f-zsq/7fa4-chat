//! Tauri 构建脚本：把 bridge shim 资源**编译期内嵌**进二进制，并注入 package.json 版本。
//!
//! H6 约束（planner 交叉核对 + lead 确认）：
//! - 不能**运行时**从 `CARGO_MANIFEST_DIR`/安装包路径读 shim（安装包里没有源码树 → window.api 缺失 → 白屏）；
//! - 也不能指望打包时从「仓库根」的相对路径取文件（tauri build 的组件根是 `src-tauri/`）；
//!   因此 shim 源文件放在 `src-tauri/shim/`（组件根内），本脚本读取后写到 `OUT_DIR`，
//!   再由 `main.rs`/`server.rs` 用 `include_str!(concat!(env!("OUT_DIR"), ...))` 编译期内嵌。
//! - shim 文件缺失 / 为空时**让构建直接失败**（显式报错），而不是静默打包出没有 window.api 的白屏壳。
//! - 版本以仓库根 `package.json` 为唯一真相（`get-version`/启动日志/banner 都用它）；读不到时
//!   回退 `CARGO_PKG_VERSION` 并打印 cargo:warning（源码树不完整时仍然可编译）。

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// generate_context! 在编译期读取 tauri.conf.json 的 build.distDir，并要求该目录存在。
/// VM/CI 里仓库可能还没跑过渲染层构建（out/ 不入库），这里只在 index.html 缺失时补一个
/// 编译占位文件，绝不覆盖真实产物。真实产物由 renderer 构建/部署流程提供。
const PLACEHOLDER: &str = r#"<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>7FA4 Chat (placeholder)</title></head>
<body>
<h1>7FA4 Chat</h1>
<p>placeholder for compile-only smoke</p>
<p>distDir 里没有真实渲染产物：本文件仅用于让 cargo build / generate_context! 通过，
运行时请用 7FA4_DIST 指向真实 dist（或部署时拷贝）。</p>
</body>
</html>
"#;

fn fail(message: String) -> ! {
    // 构建脚本 panic 会以非 0 退出码让 cargo build 失败，并打印原因。
    panic!("{message}");
}

/// 读 shim 源文件；缺失/为空直接让构建失败（避免打包出白屏壳）。
fn read_shim(path: &Path, what: &str) -> String {
    match fs::read_to_string(path) {
        Ok(text) if !text.trim().is_empty() => text,
        Ok(_) => fail(format!(
            "shim 资源 {what} 是空文件: {}（禁止打包出没有 window.api 的白屏壳）",
            path.display()
        )),
        Err(err) => fail(format!(
            "读取 shim 资源 {what} 失败: {}: {err}（api-shim.js / export-png.js 必须随 src-tauri/shim/ 一起提交）",
            path.display()
        )),
    }
}

/// 从 package.json 里提取顶层 `"version": "x.y.z"`（不引入 serde_json 构建依赖，做够用的轻量解析）。
fn package_version(manifest_dir: &Path) -> String {
    let pkg = manifest_dir.join("../package.json");
    let fallback = || {
        println!(
            "cargo:warning=读取 {} 失败（源码树不完整？），版本回退为 CARGO_PKG_VERSION",
            pkg.display()
        );
        env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".to_string())
    };
    let raw = match fs::read_to_string(&pkg) {
        Ok(raw) => raw,
        Err(_) => return fallback(),
    };
    extract_json_string(&raw, "version").unwrap_or_else(|| {
        println!(
            "cargo:warning={} 里没找到 \"version\": \"...\"，版本回退为 CARGO_PKG_VERSION",
            pkg.display()
        );
        env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".to_string())
    })
}

/// 轻量提取 JSON 顶层 `"key": "value"` 的字符串 value（跳过空白；值必须以 `"` 开头）。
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
                // 版本号正常不含转义；遇到转义就原样收下一个字符，不追求完整 JSON 语义。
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

    // ---- H6.1：版本唯一真相 = 仓库根 package.json ----
    let version = package_version(&manifest_dir);

    // ---- H6.2：shim 资源编译期打包（禁止运行期读文件） ----
    let shim_dir = manifest_dir.join("shim");
    let api_shim_path = shim_dir.join("api-shim.js");
    let export_png_path = shim_dir.join("export-png.js");
    let api_shim = read_shim(&api_shim_path, "api-shim.js");
    let export_png = read_shim(&export_png_path, "export-png.js");

    // 顶部加版本 banner（普通注释，不破坏 IIFE / 严格模式）。
    let banner = format!(
        "/* 7FA4 Chat Tauri shim · version {version} · 编译期内嵌（build.rs）；\n   \
         RPC=/__rpc SSE=/__events token 来源 window.__7FA4_RPC__ */\n"
    );
    let shim_bundle = format!("{banner}{api_shim}\n");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR 未设置"));
    fs::write(out_dir.join("api-shim.bundle.js"), shim_bundle)
        .expect("写 OUT_DIR/api-shim.bundle.js 失败");
    // export-png.js 由 //__shim/export-png.js 通过 HTTP 以 ES module 形式提供给 shim 动态 import()。
    fs::write(out_dir.join("export-png.js"), export_png)
        .expect("写 OUT_DIR/export-png.js 失败");

    println!("cargo:rustc-env=PACKAGE_VERSION={version}");
    println!("cargo:rerun-if-changed={}", api_shim_path.display());
    println!("cargo:rerun-if-changed={}", export_png_path.display());
    println!(
        "cargo:rerun-if-changed={}",
        manifest_dir.join("../package.json").display()
    );

    // ---- distDir 编译占位（generate_context! 要求目录存在；绝不覆盖真实产物） ----
    let dist_dir = manifest_dir.join("../dist");
    let index_html = dist_dir.join("index.html");
    let dist_existed = dist_dir.is_dir();

    if !index_html.exists() {
        match fs::create_dir_all(&dist_dir) {
            Ok(()) => match fs::write(&index_html, PLACEHOLDER) {
                Ok(()) => println!(
                    "cargo:warning=distDir 缺少 index.html，已生成编译占位: {}（仅用于 cargo build 通过，不代表真实产物）",
                    index_html.display()
                ),
                Err(err) => println!("cargo:warning=distDir 占位 index.html 写入失败: {err}"),
            },
            Err(err) => println!(
                "cargo:warning=distDir 目录创建失败（{}）: {err}；generate_context! 可能报错",
                dist_dir.display()
            ),
        }
    }

    // 目录原本就存在时才监听变化；避免“目录被删除后 build.rs 反复重跑”的抖动。
    if dist_existed {
        println!("cargo:rerun-if-changed={}", dist_dir.display());
    }

    tauri_build::build()
}
