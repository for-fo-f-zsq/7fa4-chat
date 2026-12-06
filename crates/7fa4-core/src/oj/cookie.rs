//! 持久化 cookie jar：`<data_dir>/oj-cookies.json`（0600，原子写）。
//!
//! 为什么自持 jar 而不是 reqwest 内置的 `Jar`：
//! - reqwest 的 `Jar` 不可枚举、不可序列化，没法落盘；而产品要求「重启免登录」；
//! - 需要 0600 + 原子写（tmp → rename），并在登录 / 每次响应后按需保存。
//!
//! 文件内容采用 `cookie_store::serde::json` 的格式（JSON 数组；`serde_json` feature）。
//! 未使用已废弃的 `CookieStore::save_json`（其新版本会告警，而本项目要求 warning=0）。
//! 文件名沿用渲染层约定 `oj-cookies.json`；解析失败（如升级 `cookie_store` 大版本后格式变化）
//! 时按「空 jar」处理（下一次登录覆盖），绝不 panic。

use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};

use cookie_store::CookieStore;
use reqwest::cookie::CookieStore as ReqwestCookieStore;
use reqwest::header::HeaderValue;
use url::Url;

use super::OjError;

/// jar 文件名（相对 `data_dir`）。
pub const COOKIE_FILE: &str = "oj-cookies.json";

/// 线程安全、可落盘的 cookie 罐。实现 `reqwest::cookie::CookieStore`，可直接
/// 通过 `ClientBuilder::cookie_provider` 注入。
#[derive(Debug)]
pub struct CookieJar {
    path: PathBuf,
    store: Mutex<CookieStore>,
    /// 自上次落盘后是否被改动；请求后据此按需保存（避免每个轮询周期都写盘）。
    dirty: AtomicBool,
}

impl CookieJar {
    /// 从 `path` 加载（不存在/损坏均视为空 jar）。
    pub fn load(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let store = match File::open(&path) {
            Ok(file) => match cookie_store::serde::json::load(BufReader::new(file)) {
                Ok(store) => store,
                Err(err) => {
                    tracing::warn!(error = %err, "oj:cookie 无法解析 cookie 文件，按空 jar 处理");
                    CookieStore::new()
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => CookieStore::new(),
            Err(err) => {
                tracing::warn!(error = %err, "oj:cookie 无法读取 cookie 文件，按空 jar 处理");
                CookieStore::new()
            }
        };
        Self { path, store: Mutex::new(store), dirty: AtomicBool::new(false) }
    }

    /// jar 落盘路径。
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn lock(&self) -> MutexGuard<'_, CookieStore> {
        // 锁内只做纯内存 cookie 操作，不会在持锁期间 await；中毒（panic 后）直接恢复，
        // 保证网络层不因一次 panic 永久不可用。
        match self.store.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// 是否持有可发往 `url` 的未过期 cookie（用于「未登录」快速判定）。
    pub fn has_cookies_for(&self, url: &Url) -> bool {
        self.lock().get_request_values(url).next().is_some()
    }

    /// 发往 `url` 的 cookie 名列表（测试/诊断用，不含值）。
    pub fn cookie_names_for(&self, url: &Url) -> Vec<String> {
        self.lock().get_request_values(url).map(|(name, _)| name.to_string()).collect()
    }

    /// 清空内存 jar 并删除落盘文件。
    pub fn clear(&self) -> Result<(), OjError> {
        {
            let mut store = self.lock();
            store.clear();
        }
        self.dirty.store(false, Ordering::Relaxed);
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(OjError::Io(format!("删除 cookie 文件失败：{err}"))),
        }
    }

    /// 标记 jar 已改动（如登录成功后主动保存）。
    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Relaxed);
    }

    /// 若自上次保存后有改动则落盘；无改动时零 IO。
    pub fn save_if_dirty(&self) -> Result<(), OjError> {
        if !self.dirty.swap(false, Ordering::Relaxed) {
            return Ok(());
        }
        self.write_atomic()
    }

    /// 无条件落盘（登录成功、退出前等场景）。
    pub fn save(&self) -> Result<(), OjError> {
        self.dirty.store(false, Ordering::Relaxed);
        self.write_atomic()
    }

    /// 把内存 jar 序列化到 `writer`。
    ///
    /// 使用未废弃的 `cookie_store::serde::json::save_incl_expired_and_nonpersistent`：
    /// - 不能只用 `save`：它只序列化「未过期且持久（带 Expires/Max-Age）」的 cookie，而 OJ 的
    ///   会话 cookie 通常是无过期时间的 session cookie，只存持久 cookie 会导致重启后掉登录；
    /// - 过期 cookie 也会写入，但 `load` 会跳过过期项，功能上等价于「只恢复未过期 cookie」，
    ///   代价是文件里可能残留少量过期项，下一次保存时自然消失。
    fn save_store_to(&self, writer: &mut impl Write) -> Result<(), OjError> {
        let store = self.lock();
        cookie_store::serde::json::save_incl_expired_and_nonpersistent(&store, writer)
            .map_err(|err| OjError::Io(format!("序列化 cookie 失败：{err}")))
    }

    fn write_atomic(&self) -> Result<(), OjError> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|err| OjError::Io(format!("创建 cookie 目录失败：{err}")))?;
            }
        }
        let tmp = self.path.with_file_name(format!(
            "{}.{}.tmp",
            self.path.file_name().and_then(|name| name.to_str()).unwrap_or(COOKIE_FILE),
            std::process::id()
        ));
        let result = {
            let mut options = OpenOptions::new();
            options.create(true).write(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&tmp) {
                Ok(file) => {
                    let mut writer = BufWriter::new(file);
                    let written = self
                        .save_store_to(&mut writer)
                        .and_then(|()| {
                            writer
                                .flush()
                                .map_err(|err| OjError::Io(format!("写入 cookie 失败：{err}")))
                        });
                    let _ = writer.get_ref().sync_all();
                    written
                }
                Err(err) => Err(OjError::Io(format!("创建临时 cookie 文件失败：{err}"))),
            }
        };

        if result.is_err() {
            let _ = fs::remove_file(&tmp);
            return result;
        }
        // 已存在的 jar 可能是旧权限；rename 会覆盖成 tmp 的 0600（unix）。
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        match fs::rename(&tmp, &self.path) {
            Ok(()) => Ok(()),
            Err(err) => {
                // Windows 上目标文件被其他句柄占用时 rename 可能失败：回退为直接覆写，
                // 牺牲原子性但保证「登录态能持久化」这一功能优先。
                tracing::warn!(error = %err, "oj:cookie 原子替换失败，回退直接覆写");
                let fallback = (|| {
                    let file = OpenOptions::new()
                        .create(true)
                        .write(true)
                        .truncate(true)
                        .open(&self.path)
                        .map_err(|err| OjError::Io(format!("写入 cookie 失败：{err}")))?;
                    let mut writer = BufWriter::new(file);
                    self.save_store_to(&mut writer).and_then(|()| {
                        writer
                            .flush()
                            .map_err(|err| OjError::Io(format!("写入 cookie 失败：{err}")))
                    })
                })();
                let _ = fs::remove_file(&tmp);
                fallback
            }
        }
    }
}

impl ReqwestCookieStore for CookieJar {
    fn set_cookies(&self, cookie_headers: &mut dyn Iterator<Item = &HeaderValue>, url: &Url) {
        let mut changed = false;
        {
            let mut store = self.lock();
            for header in cookie_headers {
                let Ok(text) = header.to_str() else {
                    tracing::debug!("oj:cookie 丢弃非 UTF-8 的 Set-Cookie");
                    continue;
                };
                // 格式错误（缺属性/域不匹配）的 cookie 直接忽略：login 的成功靠
                // error_code，而不是「jar 里必有 cookie」。
                match store.parse(text, url) {
                    Ok(_) => changed = true,
                    Err(err) => tracing::debug!(error = %err, "oj:cookie 丢弃无法解析的 Set-Cookie"),
                }
            }
        }
        if changed {
            self.dirty.store(true, Ordering::Relaxed);
        }
    }

    fn cookies(&self, url: &Url) -> Option<HeaderValue> {
        let value = {
            let store = self.lock();
            let mut pairs: Vec<String> = Vec::new();
            for (name, val) in store.get_request_values(url) {
                pairs.push(format!("{name}={val}"));
            }
            if pairs.is_empty() {
                None
            } else {
                Some(pairs.join("; "))
            }
        };
        match value {
            Some(text) => match HeaderValue::from_str(&text) {
                Ok(header) => Some(header),
                Err(err) => {
                    tracing::warn!(error = %err, "oj:cookie 组装 Cookie 头失败，本次不带 cookie");
                    None
                }
            },
            None => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "7fa4-oj-cookie-{name}-{}-{:04x}.json",
            std::process::id(),
            rand::random::<u16>()
        ))
    }

    fn base_url() -> Url {
        Url::parse("https://127.0.0.1:8888/").expect("测试 URL 固定合法")
    }

    /// 直接塞一条 cookie 进 store（模拟 Set-Cookie 后的状态），仅供测试。
    fn insert_cookie(jar: &CookieJar, url: &Url, name: &str, value: &str) {
        let mut store = jar.lock();
        let action = store
            .parse(&format!("{name}={value}; Path=/"), url)
            .expect("测试 cookie 应可解析");
        assert!(matches!(action, cookie_store::StoreAction::Inserted));
    }

    #[test]
    fn save_then_load_roundtrip() {
        let path = temp_path("roundtrip");
        let url = base_url();
        {
            let jar = CookieJar::load(&path);
            insert_cookie(&jar, &url, "session", "abc123");
            assert!(jar.has_cookies_for(&url));
            jar.save().expect("cookie 应能落盘");
        }
        assert!(path.exists(), "jar 文件应存在");

        let loaded = CookieJar::load(&path);
        assert!(loaded.has_cookies_for(&url), "重新加载后 cookie 应还在");
        assert_eq!(loaded.cookie_names_for(&url), vec!["session".to_string()]);

        loaded.clear().expect("清空 jar 应成功");
        assert!(!loaded.has_cookies_for(&url));
        assert!(!path.exists(), "清空后 jar 文件应被删除");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn corrupt_file_falls_back_to_empty_jar() {
        let path = temp_path("corrupt");
        fs::write(&path, b"this is definitely not a cookie store").expect("写坏文件");
        let jar = CookieJar::load(&path);
        assert!(!jar.has_cookies_for(&base_url()), "坏文件应按空 jar 处理");
        jar.save().expect("空 jar 也应能落盘");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn save_if_dirty_is_noop_when_clean() {
        let path = temp_path("clean");
        let jar = CookieJar::load(&path);
        jar.save_if_dirty().expect("无改动保存应成功");
        assert!(!path.exists(), "无改动时不应创建文件");
    }

    #[test]
    fn jar_is_usable_as_reqwest_cookie_store() {
        fn assert_store<T: ReqwestCookieStore + Send + Sync>(_: &T) {}
        let jar = Arc::new(CookieJar::load(temp_path("trait")));
        assert_store(&*jar);
        // 同一 jar 的 cookies() 输入应为 `name=value; ` 拼接格式。
        let url = base_url();
        insert_cookie(&jar, &url, "a", "1");
        insert_cookie(&jar, &url, "b", "2");
        let header = jar.cookies(&url).expect("应生成 Cookie 头");
        let text = header.to_str().expect("Cookie 头应合法");
        assert!(text.contains("a=1"), "Cookie 头应含 a=1，实际 {text}");
        assert!(text.contains("b=2"), "Cookie 头应含 b=2，实际 {text}");
        let _ = fs::remove_file(jar.path());
    }

    #[cfg(unix)]
    #[test]
    fn saved_file_is_private_on_unix() {
        use std::os::unix::fs::PermissionsExt;
        let path = temp_path("mode");
        let jar = CookieJar::load(&path);
        insert_cookie(&jar, &base_url(), "session", "secret");
        jar.save().expect("cookie 应能落盘");
        let mode = fs::metadata(&path).expect("应能读元数据").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "cookie 文件权限应为 0600，实际 {mode:o}");
        let _ = fs::remove_file(&path);
    }
}
