//! setting.7c 读写 + `enc7f:` 口令加解密 + 启动期迁移（对齐 `src/main/index.js:789-950`，D7 降级语义）。

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// 口令密文前缀（`index.js:789`）。
pub const PWD_ENC_PREFIX: &str = "enc7f:";
/// 口令信封版本（与 data.db 的 v2 不同）。
const PWD_ENVELOPE_VER: u64 = 1;
/// keyring service 名（`index.js:796`）。
pub const SETTING_KEY_SERVICE: &str = "7fa4-chat";
/// keyring user 名（`index.js:797`）。
pub const SETTING_KEY_USER: &str = "setting";

/// 安全存储密钥后端（Electron 用 safeStorage；Rust 侧替换点）。
pub trait KeyProvider: Send + Sync {
    /// 读取已持久化的 32B 密钥；None = 后端不可用。
    fn get_key(&self) -> Option<Vec<u8>>;
    /// 首次生成并持久化 32B 密钥；失败返回 None。
    fn create_key(&mut self) -> Option<Vec<u8>>;
    /// 诊断名（写日志）。
    fn backend(&self) -> &'static str;
}

/// 无安全存储后端的降级实现：口令保持明文（等价 Electron 无 safeStorage 分支）。
pub struct PlaintextProvider;

impl KeyProvider for PlaintextProvider {
    fn get_key(&self) -> Option<Vec<u8>> {
        None
    }
    fn create_key(&mut self) -> Option<Vec<u8>> {
        None
    }
    fn backend(&self) -> &'static str {
        "plaintext"
    }
}

/// 探测可用后端；当前构建未链接 keyring，固定降级明文并 warn（gate G1）。
pub fn probe_key_provider() -> Arc<Mutex<dyn KeyProvider>> {
    tracing::warn!(
        "安全存储不可用：未编译 keyring 后端，setting.7c 的 loginPassword 将明文保存（与 Electron 无 safeStorage 时一致）"
    );
    Arc::new(Mutex::new(PlaintextProvider))
}

#[derive(Debug)]
pub enum SettingsError {
    Json(String),
    Io(String),
}

impl fmt::Display for SettingsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SettingsError::Json(msg) => write!(f, "{msg}"),
            SettingsError::Io(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for SettingsError {}

/// enc7f 信封 `{"v":1,"iv","tag","data"}`。
#[derive(Debug, Serialize, Deserialize)]
struct PasswordEnvelope {
    v: u64,
    iv: String,
    tag: String,
    data: String,
}

/// `setting.7c` 读写器（进程内缓存，与 Electron 的 `cachedSetting` 一致）。
pub struct Settings {
    path: PathBuf,
    provider: Arc<Mutex<dyn KeyProvider>>,
    cached: Mutex<Option<Value>>,
}

impl Settings {
    /// `<data_dir>/setting.7c` + 默认（明文降级）后端。
    pub fn open(data_dir: &Path) -> Settings {
        Settings::with_provider(data_dir, probe_key_provider())
    }

    /// 注入自定义密钥后端（后续接 keyring 时使用）。
    pub fn with_provider(data_dir: &Path, provider: Arc<Mutex<dyn KeyProvider>>) -> Settings {
        Settings {
            path: data_dir.join("setting.7c"),
            provider,
            cached: Mutex::new(None),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 当前密钥后端名。
    pub fn backend(&self) -> &'static str {
        self.provider.lock().map(|p| p.backend()).unwrap_or("unknown")
    }

    /// 读取并缓存（解密 loginPassword）；文件不存在返回 `{}`（Electron 初值）。
    pub fn load(&self) -> Value {
        if let Ok(cache) = self.cached.lock() {
            if let Some(cached) = cache.as_ref() {
                return cached.clone();
            }
        }
        let raw = match std::fs::read_to_string(&self.path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let empty = json!({});
                if let Ok(mut cache) = self.cached.lock() {
                    *cache = Some(empty.clone());
                }
                return empty;
            }
            Err(err) => {
                tracing::warn!(error = %err, "读取 setting.7c 失败");
                return json!({});
            }
        };
        let mut value: Value = match serde_json::from_str(&raw) {
            Ok(value) => value,
            Err(err) => {
                tracing::warn!(error = %err, "解析 setting.7c 失败");
                return json!({});
            }
        };
        if let Some(password) = value.get("loginPassword").and_then(Value::as_str) {
            let plain = self.decrypt_password(password);
            if let Value::Object(object) = &mut value {
                object.insert("loginPassword".to_string(), Value::String(plain));
            }
        }
        if let Ok(mut cache) = self.cached.lock() {
            *cache = Some(value.clone());
        }
        value
    }

    /// 保存：口令加密后原子写盘（tmp + rename）；缓存与 Electron 一致保留明文副本。
    pub fn save(&self, data: &Value) -> bool {
        let mut to_write = data.clone();
        if let Some(password) = data.get("loginPassword").and_then(Value::as_str) {
            // 已是 enc7f 密文时保持原样，避免二次加密
            let encrypted = if password.starts_with(PWD_ENC_PREFIX) {
                password.to_string()
            } else {
                self.encrypt_password(password)
            };
            if let Value::Object(object) = &mut to_write {
                object.insert("loginPassword".to_string(), Value::String(encrypted));
            }
        }
        // 先更新缓存（与 index.js:895 顺序一致）。
        if let Ok(mut cache) = self.cached.lock() {
            *cache = Some(data.clone());
        }
        let text = match serde_json::to_string(&to_write) {
            Ok(text) => text,
            Err(err) => {
                tracing::warn!(error = %err, "序列化 setting.7c 失败");
                return false;
            }
        };
        let tmp_path = self.path.with_extension("7c.tmp");
        match write_atomic(&tmp_path, &self.path, &text) {
            Ok(()) => true,
            Err(err) => {
                tracing::warn!(error = %err, "写入 setting.7c 失败");
                false
            }
        }
    }

    /// 启动期一次性迁移（`index.js:716-730`）：明文口令立即加密回写 + apiUrl 归一化回写。
    pub fn load_for_startup(&self) -> Value {
        let mut setting = self.load();
        let needs_password_encryption = setting
            .get("loginPassword")
            .and_then(Value::as_str)
            .map(|password| !password.is_empty() && !password.starts_with(PWD_ENC_PREFIX))
            .unwrap_or(false);
        if needs_password_encryption {
            self.save(&setting);
        }
        let api_url = setting
            .get("apiUrl")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_default();
        if !api_url.is_empty() {
            let normalized = normalize_api_url(&api_url);
            if normalized != api_url {
                if let Value::Object(object) = &mut setting {
                    object.insert("apiUrl".to_string(), Value::String(normalized));
                }
                self.save(&setting);
            }
        }
        setting
    }

    /// 加密口令；空串或后端不可用时返回明文（`index.js:855-877`）。
    pub fn encrypt_password(&self, value: &str) -> String {
        if value.is_empty() {
            return value.to_string();
        }
        let mut guard = match self.provider.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let key = guard.get_key().or_else(|| guard.create_key());
        let Some(key) = key else {
            tracing::warn!(backend = guard.backend(), "无法加密口令：安全存储不可用，降级明文");
            return value.to_string();
        };
        let key: [u8; 32] = match key.as_slice().try_into() {
            Ok(key) => key,
            Err(_) => {
                tracing::warn!("安全存储返回的密钥长度非 32，降级明文");
                return value.to_string();
            }
        };
        match seal_password(&key, value) {
            Ok(envelope) => format!("{PWD_ENC_PREFIX}{envelope}"),
            Err(err) => {
                tracing::warn!(error = %err, "口令加密失败，降级明文");
                value.to_string()
            }
        }
    }

    /// 解密口令；非 enc7f、旧 safeStorage 密文、后端不可用、认证失败 → 空串 + warn（D7）。
    pub fn decrypt_password(&self, value: &str) -> String {
        if !value.starts_with(PWD_ENC_PREFIX) {
            return value.to_string();
        }
        let (key, backend) = {
            let guard = match self.provider.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            (guard.get_key(), guard.backend())
        };
        let Some(key) = key else {
            tracing::warn!(backend, "无法解密口令：安全存储不可用，返回空串");
            return String::new();
        };
        let key: [u8; 32] = match key.as_slice().try_into() {
            Ok(key) => key,
            Err(_) => return String::new(),
        };
        match open_password(&key, &value[PWD_ENC_PREFIX.len()..]) {
            Ok(plain) => plain,
            Err(err) => {
                tracing::warn!(error = %err, backend, "解密码失败（旧 safeStorage 密文或密钥不匹配），返回空串");
                String::new()
            }
        }
    }

    /// 写盘（不加密，仅用于测试/诊断）。
    pub fn write_raw(&self, text: &str) -> std::io::Result<()> {
        std::fs::write(&self.path, text)
    }
}

fn seal_password(key: &[u8; 32], plain: &str) -> Result<String, SettingsError> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| SettingsError::Json("口令密钥长度非法".to_string()))?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let mut sealed = cipher
        .encrypt(Nonce::from_slice(&iv), plain.as_bytes())
        .map_err(|_| SettingsError::Json("口令加密失败".to_string()))?;
    let tag = sealed.split_off(sealed.len() - 16);
    let envelope = PasswordEnvelope {
        v: PWD_ENVELOPE_VER,
        iv: B64.encode(iv),
        tag: B64.encode(tag),
        data: B64.encode(sealed),
    };
    serde_json::to_string(&envelope).map_err(|err| SettingsError::Json(err.to_string()))
}

fn open_password(key: &[u8; 32], payload: &str) -> Result<String, SettingsError> {
    let envelope: PasswordEnvelope =
        serde_json::from_str(payload).map_err(|err| SettingsError::Json(err.to_string()))?;
    if envelope.v != PWD_ENVELOPE_VER {
        return Err(SettingsError::Json(format!(
            "口令信封版本不符（v{}）",
            envelope.v
        )));
    }
    let iv = B64
        .decode(&envelope.iv)
        .map_err(|err| SettingsError::Json(err.to_string()))?;
    let tag = B64
        .decode(&envelope.tag)
        .map_err(|err| SettingsError::Json(err.to_string()))?;
    let data = B64
        .decode(&envelope.data)
        .map_err(|err| SettingsError::Json(err.to_string()))?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err(SettingsError::Json("口令信封 iv/tag 长度非法".to_string()));
    }
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| SettingsError::Json("口令密钥长度非法".to_string()))?;
    let mut sealed = data;
    sealed.extend_from_slice(&tag);
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), sealed.as_slice())
        .map_err(|_| SettingsError::Json("口令解密认证失败".to_string()))?;
    Ok(String::from_utf8_lossy(&plain).into_owned())
}

/// apiUrl 归一化：http:// → https://、去掉尾部 `/`（`index.js:760-767`）。
pub fn normalize_api_url(raw: &str) -> String {
    raw.trim()
        .trim_end_matches('/')
        .replacen("http://", "https://", 1)
}

/// 是否 enc7f 密文。
pub fn is_encrypted(value: &str) -> bool {
    value.starts_with(PWD_ENC_PREFIX)
}

/// 原子写：先写 tmp 再 rename（Windows 上 rename 覆盖失败时降级直接写）。
fn write_atomic(tmp_path: &Path, target: &Path, text: &str) -> std::io::Result<()> {
    std::fs::write(tmp_path, text)?;
    match std::fs::rename(tmp_path, target) {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = std::fs::remove_file(tmp_path);
            std::fs::write(target, text)
        }
    }
}

/// 计算第三方 keyring 后端可用时的密钥指纹（调试用）。
pub fn key_fingerprint(provider: &Arc<Mutex<dyn KeyProvider>>) -> Option<String> {
    let key = provider.lock().ok()?.get_key()?;
    let digest = Sha256::digest(&key);
    Some(digest.iter().take(8).map(|b| format!("{b:02x}")).collect())
}

/// 后端健康信息 `{backend, available}`（对应 D7 探针输出）。
pub fn backend_health(provider: &Arc<Mutex<dyn KeyProvider>>) -> Value {
    let (backend, available) = match provider.lock() {
        Ok(provider) => (provider.backend(), provider.get_key().is_some()),
        Err(_) => ("unknown", false),
    };
    json!({ "backend": backend, "available": available })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// 固定 32B 密钥的内存后端（模拟 keyring 可用）。
    struct FixedProvider {
        key: [u8; 32],
    }

    impl KeyProvider for FixedProvider {
        fn get_key(&self) -> Option<Vec<u8>> {
            Some(self.key.to_vec())
        }
        fn create_key(&mut self) -> Option<Vec<u8>> {
            Some(self.key.to_vec())
        }
        fn backend(&self) -> &'static str {
            "test-keyring"
        }
    }

    static SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> TempDir {
            let path = std::env::temp_dir().join(format!(
                "7fa4-settings-test-{}-{}-{tag}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            TempDir(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn provider() -> Arc<Mutex<dyn KeyProvider>> {
        Arc::new(Mutex::new(FixedProvider { key: [7u8; 32] }))
    }

    #[test]
    fn plaintext_provider_keeps_password_unencrypted() {
        let dir = TempDir::new("plain");
        let settings = Settings::open(dir.path());
        assert_eq!(settings.backend(), "plaintext");
        assert_eq!(settings.encrypt_password("secret"), "secret");
        assert_eq!(settings.decrypt_password("secret"), "secret");
        assert_eq!(settings.encrypt_password(""), "");
    }

    #[test]
    fn enc7f_password_round_trips_with_key_provider() {
        let dir = TempDir::new("enc7f");
        let settings = Settings::with_provider(dir.path(), provider());
        let encrypted = settings.encrypt_password("p@ss 中文");
        assert!(encrypted.starts_with(PWD_ENC_PREFIX));
        let payload = &encrypted[PWD_ENC_PREFIX.len()..];
        let envelope: Value = serde_json::from_str(payload).unwrap();
        assert_eq!(envelope["v"], json!(1));
        assert_eq!(settings.decrypt_password(&encrypted), "p@ss 中文");
    }

    #[test]
    fn electron_safe_storage_ciphertext_degrades_to_empty_string() {
        // Electron safeStorage 密文（"v10" 前缀的原始字节），Rust 无法解密 → 空串 + warn（D7）。
        let value = "enc7f:djEwsH/Uepxtpnf0OIvvz5PME4bkMyjw1aDEj89ttnJNQeLeEdOhp0FY1OEnB92J8yGQ";
        let dir = TempDir::new("safe-storage");
        let settings = Settings::with_provider(dir.path(), provider());
        assert_eq!(settings.decrypt_password(value), "");
    }

    #[test]
    fn decryption_with_wrong_key_returns_empty_string() {
        let dir = TempDir::new("wrong-key");
        let settings = Settings::with_provider(dir.path(), provider());
        let encrypted = settings.encrypt_password("secret");
        let other = Arc::new(Mutex::new(FixedProvider { key: [9u8; 32] }));
        let other_settings = Settings::with_provider(dir.path(), other);
        assert_eq!(other_settings.decrypt_password(&encrypted), "");
    }

    #[test]
    fn save_then_load_round_trip_keeps_password_plaintext_in_memory() {
        let dir = TempDir::new("save-load");
        let settings = Settings::with_provider(dir.path(), provider());
        let data = json!({"loginPassword":"secret","theme":"dark","apiUrl":"https://jx.7fa4.cn"});
        assert!(settings.save(&data));
        // 磁盘上是 enc7f
        let raw = std::fs::read_to_string(settings.path()).unwrap();
        let on_disk: Value = serde_json::from_str(&raw).unwrap();
        assert!(on_disk["loginPassword"].as_str().unwrap().starts_with(PWD_ENC_PREFIX));
        assert_eq!(on_disk["theme"], json!("dark"));
        // 内存中恢复明文
        let loaded = settings.load();
        assert_eq!(loaded["loginPassword"], json!("secret"));
        assert_eq!(loaded["theme"], json!("dark"));
    }

    #[test]
    fn load_missing_or_corrupt_file_returns_empty_object() {
        let dir = TempDir::new("missing");
        let settings = Settings::open(dir.path());
        assert_eq!(settings.load(), json!({}));
        std::fs::write(settings.path(), "{not json").unwrap();
        let fresh = Settings::open(dir.path());
        assert_eq!(fresh.load(), json!({}));
    }

    #[test]
    fn startup_migration_encrypts_plaintext_password_and_normalizes_api_url() {
        let dir = TempDir::new("startup");
        let settings = Settings::with_provider(dir.path(), provider());
        settings
            .write_raw(r#"{"loginPassword":"plain-secret","apiUrl":"http://jx.7fa4.cn/"}"#)
            .unwrap();
        let setting = settings.load_for_startup();
        // 返回明文口令给渲染进程
        assert_eq!(setting["loginPassword"], json!("plain-secret"));
        // 磁盘上口令已加密、apiUrl 已归一化
        let raw: Value = serde_json::from_str(&std::fs::read_to_string(settings.path()).unwrap()).unwrap();
        assert!(raw["loginPassword"].as_str().unwrap().starts_with(PWD_ENC_PREFIX));
        assert_eq!(raw["apiUrl"], json!("https://jx.7fa4.cn"));
        // 二次启动：与 Electron 一致（内存中为明文 → 每次启动重新加密，新 IV），语义不变
        let second = Settings::with_provider(dir.path(), provider());
        let again = second.load_for_startup();
        assert_eq!(again["loginPassword"], json!("plain-secret"));
        let raw_again: Value =
            serde_json::from_str(&std::fs::read_to_string(settings.path()).unwrap()).unwrap();
        assert!(raw_again["loginPassword"].as_str().unwrap().starts_with(PWD_ENC_PREFIX));
        assert_eq!(second.decrypt_password(raw_again["loginPassword"].as_str().unwrap()), "plain-secret");
        assert_eq!(raw_again["apiUrl"], json!("https://jx.7fa4.cn"));
    }

    #[test]
    fn startup_migration_keeps_empty_password_and_encrypted_values_decryptable() {
        let dir = TempDir::new("startup-keep");
        let settings = Settings::with_provider(dir.path(), provider());
        let encrypted = settings.encrypt_password("secret");
        settings
            .write_raw(&json!({"loginPassword": encrypted, "apiUrl": "https://ok.cn"}).to_string())
            .unwrap();
        let setting = settings.load_for_startup();
        // 内存中还原明文，磁盘上仍是可解密的 enc7f（Electron 每次启动都会重写密文）
        assert_eq!(setting["loginPassword"], json!("secret"));
        let raw: Value = serde_json::from_str(&std::fs::read_to_string(settings.path()).unwrap()).unwrap();
        let on_disk = raw["loginPassword"].as_str().unwrap();
        assert!(on_disk.starts_with(PWD_ENC_PREFIX));
        assert_eq!(settings.decrypt_password(on_disk), "secret");
        // 空口令不加密、不触发重写
        settings
            .write_raw(&json!({"loginPassword": "", "theme": "default"}).to_string())
            .unwrap();
        let empty_loaded = Settings::with_provider(dir.path(), provider()).load_for_startup();
        assert_eq!(empty_loaded["loginPassword"], json!(""));
        let raw_empty: Value =
            serde_json::from_str(&std::fs::read_to_string(settings.path()).unwrap()).unwrap();
        assert_eq!(raw_empty["loginPassword"], json!(""));
    }

    #[test]
    fn api_url_normalization_matches_electron_rules() {
        assert_eq!(normalize_api_url("https://a.cn/"), "https://a.cn");
        assert_eq!(normalize_api_url("http://a.cn/"), "https://a.cn");
        assert_eq!(normalize_api_url("  http://a.cn//  "), "https://a.cn");
        assert_eq!(normalize_api_url("https://a.cn/path/"), "https://a.cn/path");
        assert_eq!(normalize_api_url("https://a.cn"), "https://a.cn");
        assert!(is_encrypted("enc7f:abc"));
        assert!(!is_encrypted("plain"));
    }

    #[test]
    fn backend_health_reports_plaintext_fallback() {
        let provider: Arc<Mutex<dyn KeyProvider>> = Arc::new(Mutex::new(PlaintextProvider));
        let health = backend_health(&provider);
        assert_eq!(health["available"], json!(false));
        assert_eq!(health["backend"], json!("plaintext"));
    }
}
