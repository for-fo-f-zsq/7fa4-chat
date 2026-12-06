//! 平台无关的「更新 / 静态数据」逻辑：官方站点基址、CHANGELOG/赞助名单拉取、
//! 版本号比较与文件名校验。
//!
//! 真正的「检查新版本 / 下载安装包 / 安装」是壳能力（桌面走自研 updater + NSIS/MSI，
//! Android 走 APK 下载 + `ACTION_VIEW`），由 [`crate::shell::HostShell`] 的
//! `check_update` / `download_update` / `install_update` / `update_status` 承担。

use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tracing::warn;

use crate::rpc::RpcResult;
use crate::state::AppState;

/// `fetch-changelog` / `fetch-sponsors`（纯网络，桌面与 Android 共用）。
pub fn dispatch(state: &AppState, method: &str, _args: &Value) -> Option<RpcResult> {
    match method {
        "fetch-changelog" => Some(fetch_changelog(state)),
        "fetch-sponsors" => Some(fetch_sponsors(state)),
        _ => None,
    }
}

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
    // 赞助名单已并入站点后台（jxoi 公开接口），与网页版读同一份数据；不再读 GitLab 仓库文件。
    let url = with_cache_bust(&format!("{}api/sponsors", official_site_url(state)));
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

/// 赞助名单：顶层数组或 `{list:[...]}`。
pub fn parse_sponsors(value: &Value) -> Option<Vec<Value>> {
    match value {
        Value::Array(items) => Some(items.clone()),
        Value::Object(object) => object.get("list").and_then(Value::as_array).cloned(),
        _ => None,
    }
}

/// 版本比较（按 `.` 分段数值比较，缺位补 0）。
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

pub fn is_version(value: &str) -> bool {
    let bytes = value.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b'-'))
}

pub fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// 更新包文件名安全校验（防目录穿越）。
pub fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

// ---------------------------------------------------------------------------
// 基址
// ---------------------------------------------------------------------------

/// apiUrl 的 origin 形式（`https://jx.7fa4.cn`；去尾 `/` 与 `:8888`）。
pub fn api_origin(state: &AppState) -> String {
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

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------

/// 在当前线程跑一个 future（RPC dispatch 在 spawn_blocking 里，不能再嵌套 async）。
pub fn block_on<F, O>(future: F) -> O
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

pub fn http_client() -> &'static reqwest::Client {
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

pub fn with_cache_bust(base: &str) -> String {
    let separator = if base.contains('?') { '&' } else { '?' };
    format!("{base}{separator}t={}", now_millis())
}

pub async fn fetch_text(url: &str, timeout: Duration) -> Result<String, String> {
    use reqwest::header::{CACHE_CONTROL, PRAGMA};
    let response = http_client()
        .get(url)
        .timeout(timeout)
        .header(CACHE_CONTROL, "no-cache")
        .header(PRAGMA, "no-cache")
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

pub fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn compares_versions() {
        assert_eq!(compare_version("4.0.3", "4.0.4"), -1);
        assert_eq!(compare_version("4.0.3", "4.0.3"), 0);
        assert_eq!(compare_version("4.1.0", "4.0.9"), 1);
        assert_eq!(compare_version("4.0", "4.0.0"), 0);
    }

    #[test]
    fn validates_version_sha_and_file_names() {
        assert!(is_version("4.0.3"));
        assert!(is_version("4.0.3-beta.1"));
        assert!(!is_version("bad version"));
        assert!(!is_version(""));
        assert!(is_sha256(&"a".repeat(64)));
        assert!(!is_sha256(&"A".repeat(64)));
        assert!(!is_sha256("short"));
        assert!(is_safe_file_name("7fa4-chat-linux-x64.tar.gz"));
        assert!(!is_safe_file_name(".hidden"));
        assert!(!is_safe_file_name("../evil"));
        assert!(!is_safe_file_name(""));
    }

    #[test]
    fn parses_sponsor_lists() {
        let array = json!([{ "name": "a" }]);
        assert_eq!(parse_sponsors(&array).unwrap().len(), 1);
        let wrapped = json!({ "list": [{ "name": "b" }, { "name": "c" }] });
        assert_eq!(parse_sponsors(&wrapped).unwrap().len(), 2);
        assert!(parse_sponsors(&json!({ "other": 1 })).is_none());
        assert!(parse_sponsors(&json!("nope")).is_none());
    }
}
