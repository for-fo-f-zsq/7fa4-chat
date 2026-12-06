//! 用户数据存储内核：data.db（rusqlite，WAL）+ AES-256-GCM v2 信封，行为与 `src/main/storage.js` 等价。

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// 数据密钥版本：与 Electron 字节级一致，禁止改动。
pub const DATA_KEY_VER: i64 = 2;
/// data.db 内容加密口令（`storage.js:14`）。
pub const DATA_PASSPHRASE: &str = "7fa4-chat::userdata::v2";
/// kv 表中的密钥版本标记。
pub const KEYVER_MARK: &str = "data-key-ver";
/// users.7c 静态库口令（`index.js:2638`，与 data.db 不同信封）。
pub const USERS_DB_PASSPHRASE: &str = "7fa4-chat::users-db::v1";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS convos (
  uid INTEGER NOT NULL,
  kind TEXT NOT NULL,
  cid INTEGER NOT NULL,
  meta TEXT NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (uid, kind, cid)
);
CREATE TABLE IF NOT EXISTS messages (
  uid INTEGER NOT NULL,
  kind TEXT NOT NULL,
  cid INTEGER NOT NULL,
  mid INTEGER NOT NULL,
  send_time INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (uid, kind, cid, mid)
);
CREATE INDEX IF NOT EXISTS idx_msg_time ON messages(uid, kind, cid, send_time);
CREATE TABLE IF NOT EXISTS prefs (
  uid INTEGER NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (uid, key)
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);";

/// 指纹缓存上限；超过整体清空（`storage.js:63`）。
const SEEN_LIMIT: usize = 120_000;
/// saveAll 慢日志阈值（`storage.js:65`）。
const SLOW_SAVE_MS: u128 = 40;
/// 消息分页默认条数（`storage.js:370`）。
pub const DEFAULT_MESSAGE_PAGE: i64 = 500;
/// 清理缓存默认每会话保留条数（`storage.js:404`）。
pub const DEFAULT_KEEP_PER_CONVO: i64 = 2_000;
/// v1 导入单批消息数（`storage.js:565`）。
const IMPORT_BATCH: usize = 500;

/// 存储层错误（typed：信封/密钥/IO/SQL 可区分）。
#[derive(Debug)]
pub enum StorageError {
    /// 数据库未打开（对应 JS 的 `db not ready`）。
    NotReady,
    Sqlite(rusqlite::Error),
    Json(serde_json::Error),
    Io(std::io::Error),
    /// AES-256-GCM 认证失败（密钥不符或数据损坏）。
    Crypto,
    /// 信封 JSON 缺字段/类型不符。
    Envelope(String),
    /// 信封 `v` 与 `DATA_KEY_VER` 不符（v1 旧数据）。
    KeyVersion(i64),
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StorageError::NotReady => write!(f, "db not ready"),
            StorageError::Sqlite(e) => write!(f, "{e}"),
            StorageError::Json(e) => write!(f, "{e}"),
            StorageError::Io(e) => write!(f, "{e}"),
            StorageError::Crypto => write!(f, "数据解密失败（密钥不符或数据损坏）"),
            StorageError::Envelope(msg) => write!(f, "信封格式错误: {msg}"),
            StorageError::KeyVersion(v) => write!(f, "数据密钥版本不符（v{v}）"),
        }
    }
}

impl std::error::Error for StorageError {}

impl From<rusqlite::Error> for StorageError {
    fn from(e: rusqlite::Error) -> Self {
        StorageError::Sqlite(e)
    }
}
impl From<serde_json::Error> for StorageError {
    fn from(e: serde_json::Error) -> Self {
        StorageError::Json(e)
    }
}
impl From<std::io::Error> for StorageError {
    fn from(e: std::io::Error) -> Self {
        StorageError::Io(e)
    }
}

pub type Result<T> = std::result::Result<T, StorageError>;

/// v2 信封：字段顺序与 JS `JSON.stringify` 一致（`{"v":2,"iv":..,"tag":..,"data":..}`）。
#[derive(Debug, Serialize, Deserialize)]
struct Envelope {
    v: i64,
    iv: String,
    tag: String,
    data: String,
}

/// 模块级 AES-256 密钥：key = SHA256(DATA_PASSPHRASE)（`storage.js:52-55` 的缓存语义）。
fn aes_key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let digest = Sha256::digest(DATA_PASSPHRASE.as_bytes());
        let mut key = [0u8; 32];
        key.copy_from_slice(&digest);
        key
    })
}

fn cipher() -> Result<Aes256Gcm> {
    Aes256Gcm::new_from_slice(aes_key()).map_err(|_| StorageError::Crypto)
}

/// 加密为 v2 信封字符串（AES-256-GCM，12B 随机 IV）。
pub fn encrypt_text(plain: &str) -> Result<String> {
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let cipher = cipher()?;
    let mut sealed = cipher
        .encrypt(Nonce::from_slice(&iv), plain.as_bytes())
        .map_err(|_| StorageError::Crypto)?;
    // aes-gcm 输出 = 密文 || 16B tag；信封分开存。
    let tag = sealed.split_off(sealed.len() - 16);
    let envelope = Envelope {
        v: DATA_KEY_VER,
        iv: B64.encode(iv),
        tag: B64.encode(tag),
        data: B64.encode(sealed),
    };
    Ok(serde_json::to_string(&envelope)?)
}

/// 解密 v2 信封字符串；版本不符返回 `KeyVersion`，认证失败返回 `Crypto`。
pub fn decrypt_text(payload: &str) -> Result<String> {
    let envelope: Envelope = serde_json::from_str(payload).map_err(|e| {
        StorageError::Envelope(format!("{}: {e}", truncate_for_log(payload)))
    })?;
    if envelope.v != DATA_KEY_VER {
        return Err(StorageError::KeyVersion(envelope.v));
    }
    let iv = decode_b64(&envelope.iv, "iv")?;
    let tag = decode_b64(&envelope.tag, "tag")?;
    let data = decode_b64(&envelope.data, "data")?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err(StorageError::Envelope(format!(
            "iv/tag 长度非法（iv={} tag={}）",
            iv.len(),
            tag.len()
        )));
    }
    let mut sealed = data;
    sealed.extend_from_slice(&tag);
    let plain = cipher()?
        .decrypt(Nonce::from_slice(&iv), sealed.as_slice())
        .map_err(|_| StorageError::Crypto)?;
    Ok(String::from_utf8_lossy(&plain).into_owned())
}

fn decode_b64(text: &str, field: &str) -> Result<Vec<u8>> {
    B64.decode(text)
        .map_err(|e| StorageError::Envelope(format!("{field} 非法 base64: {e}")))
}

fn truncate_for_log(text: &str) -> String {
    text.chars().take(80).collect()
}

/// 内容指纹 = base64(SHA1(明文 JSON))（`storage.js:58-60`）。进程内去重用途，不落盘。
pub fn fingerprint(text: &str) -> String {
    B64.encode(sha1_digest(text.as_bytes()))
}

/// 纯 Rust SHA1（不引入新依赖；输出与 node:crypto 一致）。
fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[4 * i],
                chunk[4 * i + 1],
                chunk[4 * i + 2],
                chunk[4 * i + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn normalize_free(value: &Value) -> bool {
    match value {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f == 1.0).unwrap_or(false),
        Value::String(s) => s == "1",
        _ => false,
    }
}

/// `(a ?? b)`：a 存在且非 null 用 a，否则用 b；都没有视为 null。
fn nullish<'a>(map: &'a Map<String, Value>, a: &str, b: &str) -> Option<&'a Value> {
    match map.get(a) {
        Some(v) if !v.is_null() => Some(v),
        _ => match map.get(b) {
            Some(v) if !v.is_null() => Some(v),
            _ => None,
        },
    }
}

/// 写前归一化：`{...m, id, mid, free}`（`storage.js:91-95`）。
fn normalize_message_for_save(message: &Value, mid: i64) -> Value {
    let mut object = match message {
        Value::Object(object) => object.clone(),
        _ => Map::new(),
    };
    let free = normalize_free(nullish(&object, "token_free", "free").unwrap_or(&Value::Null));
    object.insert("id".to_string(), json!(mid));
    object.insert("mid".to_string(), json!(mid));
    object.insert("free".to_string(), Value::Bool(free));
    Value::Object(object)
}

/// 读时归一化：仅当存在 free/token_free 键时重算 free（`storage.js:97-103`）。
fn normalize_message_on_load(message: &mut Value) {
    if let Value::Object(object) = message {
        if object.contains_key("free") || object.contains_key("token_free") {
            let free = normalize_free(nullish(object, "token_free", "free").unwrap_or(&Value::Null));
            object.insert("free".to_string(), Value::Bool(free));
        }
    }
}

/// JS `Number(v)` 的近似（字符串按 Rust 浮点解析；数组/对象为 NaN）。
fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok()
            }
        }
        _ => None,
    }
}

fn js_i64(value: &Value) -> Option<i64> {
    js_number(value).filter(|f| f.is_finite()).map(|f| f as i64)
}

/// JS `m.send_time || 0` 后再 `Number(...)`。
fn js_send_time(value: Option<&Value>) -> i64 {
    let value = match value {
        None => return 0,
        Some(Value::Null) => return 0,
        Some(Value::Bool(false)) => return 0,
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => return 0,
        Some(Value::String(s)) if s.is_empty() => return 0,
        Some(v) => v,
    };
    js_i64(value).unwrap_or(0)
}

/// JS 对象键的字符串化（消息 id → export messages 的键）。
fn js_key(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// 遍历 `Object.values(x)`：对象取 value，数组取元素（与 JS 宽松语义一致）。
fn object_values(value: Option<&Value>) -> Vec<&Value> {
    match value {
        Some(Value::Object(map)) => map.values().collect(),
        Some(Value::Array(items)) => items.iter().collect(),
        _ => Vec::new(),
    }
}

#[derive(Debug, Clone)]
struct ConvoRow {
    kind: String,
    cid: i64,
    json: String,
    key: String,
    sig: String,
}

#[derive(Debug, Clone)]
struct MsgRow {
    kind: String,
    cid: i64,
    mid: i64,
    send_time: i64,
    json: String,
    key: String,
    sig: String,
}

#[derive(Debug, Clone)]
struct PrefRow {
    key: String,
    json: String,
    sig: String,
}

#[derive(Clone, Copy)]
enum SeenKind {
    Convos,
    Msgs,
    Prefs,
}

/// 进程内指纹缓存（`storage.js:122` 的 `seen`）。
#[derive(Default)]
struct Seen {
    convos: HashMap<String, String>,
    msgs: HashMap<String, String>,
    prefs: HashMap<String, String>,
}

impl Seen {
    fn map(&self, kind: SeenKind) -> &HashMap<String, String> {
        match kind {
            SeenKind::Convos => &self.convos,
            SeenKind::Msgs => &self.msgs,
            SeenKind::Prefs => &self.prefs,
        }
    }

    fn map_mut(&mut self, kind: SeenKind) -> &mut HashMap<String, String> {
        match kind {
            SeenKind::Convos => &mut self.convos,
            SeenKind::Msgs => &mut self.msgs,
            SeenKind::Prefs => &mut self.prefs,
        }
    }
}

/// 唯一拥有 data.db 的存储句柄（连接 + 指纹缓存）。非 `Sync`，由上层用锁持有。
pub struct Storage {
    data_dir: PathBuf,
    db_path: PathBuf,
    db: Option<Connection>,
    seen: Seen,
}

impl Storage {
    /// 打开（或初始化）data.db：建目录 → 旧版/旧密钥整体作废 → 建表 → WAL/NORMAL → 写版本标记。
    pub fn open(data_dir: &Path) -> Result<Storage> {
        std::fs::create_dir_all(data_dir)?;
        let db_path = data_dir.join("data.db");
        // 版本不符整体作废（`storage.js:132-139`）：旧数据由服务端重新拉取。
        if is_stale(&db_path) {
            let mb = db_file_bytes(&db_path) as f64 / 1_048_576.0;
            drop_stale(&db_path);
            tracing::warn!(
                size_mb = format!("{mb:.1}"),
                "检测到旧版数据（密钥 v1），已作废本地缓存，将从服务端重新拉取"
            );
        }
        let connection = Connection::open(&db_path)?;
        // 与 JS 一致：逐条执行、单条失败忽略（表已存在等）。
        for statement in SCHEMA.split(';') {
            let statement = statement.trim();
            if !statement.is_empty() {
                if let Err(err) = connection.execute_batch(statement) {
                    tracing::warn!(error = %err, "建表语句执行失败（忽略）");
                }
            }
        }
        // journal_mode=WAL 需读回校验；synchronous=NORMAL 减少 COMMIT fsync。
        let journal_mode: String = connection
            .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
            .unwrap_or_default();
        if !journal_mode.eq_ignore_ascii_case("wal") {
            tracing::warn!(mode = %journal_mode, "data.db journal_mode 非 WAL");
        }
        if let Err(err) = connection.pragma_update(None, "synchronous", "NORMAL") {
            tracing::warn!(error = %err, "设置 synchronous=NORMAL 失败（忽略）");
        }
        let mut storage = Storage {
            data_dir: data_dir.to_path_buf(),
            db_path,
            db: Some(connection),
            seen: Seen::default(),
        };
        // 密钥版本标记（`storage.js:153`，失败忽略）。
        let _ = storage.kv_set(KEYVER_MARK, &DATA_KEY_VER.to_string());
        Ok(storage)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// 数据库是否已打开。
    pub fn is_open(&self) -> bool {
        self.db.is_some()
    }

    fn connection(&self) -> Result<&Connection> {
        self.db.as_ref().ok_or(StorageError::NotReady)
    }

    /// 是否残留旧密钥数据（`storage.js:157-175`）：kv 无版本标记且已有密文用当前密钥解不开。
    pub fn detect_stale(&self) -> bool {
        is_stale(&self.db_path)
    }

    /// 作废整个本地库（含 WAL/SHM）。
    pub fn drop_stale(&self) {
        drop_stale(&self.db_path);
    }

    /// `PRAGMA wal_checkpoint(TRUNCATE)`（`storage.js:184-192`）。
    pub fn checkpoint(&mut self) -> Value {
        let Some(db) = self.db.as_ref() else {
            return json!({ "success": false, "error": "db not ready" });
        };
        match db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())) {
            Ok(()) => json!({ "success": true }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// checkpoint + close（`storage.js:194-199`）；之后句柄不可再用，需重新 `open`。
    pub fn close(&mut self) {
        if self.db.is_none() {
            return;
        }
        let _ = self.checkpoint();
        self.db = None;
    }

    // ---------- 增量写入规划 ----------

    fn plan_convos(&self, uid: i64, convos: Option<&Value>) -> Vec<ConvoRow> {
        let mut rows = Vec::new();
        let Some(items) = convos.and_then(Value::as_array) else {
            return rows;
        };
        for convo in items {
            let Value::Object(object) = convo else {
                continue;
            };
            let Some(cid) = object.get("cid").and_then(js_i64) else {
                continue;
            };
            let kind = match object.get("kind").and_then(Value::as_str) {
                Some("group") => "group",
                Some("user") => "user",
                _ => continue,
            };
            let meta = object.get("meta").cloned().unwrap_or(Value::Null);
            let json = serde_json::to_string(&meta).unwrap_or_else(|_| "null".to_string());
            let key = format!("{uid}|{kind}:{cid}");
            let sig = fingerprint(&json);
            if self.seen.map(SeenKind::Convos).get(&key) == Some(&sig) {
                continue;
            }
            rows.push(ConvoRow {
                kind: kind.to_string(),
                cid,
                json,
                key,
                sig,
            });
        }
        rows
    }

    /// messages: `{"user:cid"|"group:cid": [msgs]}` → 待写行。
    fn plan_messages(&self, uid: i64, messages: Option<&Value>) -> Vec<MsgRow> {
        let mut rows = Vec::new();
        let Some(Value::Object(messages)) = messages else {
            return rows;
        };
        for (convo_key, msgs) in messages {
            let Some((kind, cid_text)) = convo_key.split_once(':') else {
                continue;
            };
            if kind != "user" && kind != "group" {
                continue;
            }
            let Some(cid) = js_i64(&Value::String(cid_text.to_string())) else {
                continue;
            };
            let Some(items) = msgs.as_array() else {
                continue;
            };
            for message in items {
                let Value::Object(object) = message else {
                    continue;
                };
                let Some(mid) = nullish(object, "mid", "id").and_then(js_i64) else {
                    continue;
                };
                let json = serde_json::to_string(&normalize_message_for_save(message, mid))
                    .unwrap_or_else(|_| "null".to_string());
                let key = format!("{uid}|{kind}:{cid}:{mid}");
                let sig = fingerprint(&json);
                if self.seen.map(SeenKind::Msgs).get(&key) == Some(&sig) {
                    continue;
                }
                rows.push(MsgRow {
                    kind: kind.to_string(),
                    cid,
                    mid,
                    send_time: js_send_time(object.get("send_time")),
                    json,
                    key,
                    sig,
                });
            }
        }
        rows
    }

    fn plan_prefs(&self, uid: i64, prefs: Option<&Value>) -> Vec<PrefRow> {
        let mut rows = Vec::new();
        let Some(Value::Object(prefs)) = prefs else {
            return rows;
        };
        for (key, value) in prefs {
            if value.is_null() {
                continue;
            }
            let json = match serde_json::to_string(value) {
                Ok(json) => json,
                Err(_) => continue,
            };
            let sig = fingerprint(&json);
            if self.seen.map(SeenKind::Prefs).get(&format!("{uid}|{key}")) == Some(&sig) {
                continue;
            }
            rows.push(PrefRow {
                key: key.clone(),
                json,
                sig,
            });
        }
        rows
    }

    fn seen_put(&mut self, kind: SeenKind, key: &str, sig: &str) {
        let map = self.seen.map_mut(kind);
        if map.len() >= SEEN_LIMIT {
            map.clear();
        }
        map.insert(key.to_string(), sig.to_string());
    }

    /// 单事务写入规划行；成功后才登记指纹（`storage.js:307-334`）。
    fn write_rows(
        &mut self,
        uid: i64,
        convo_rows: &[ConvoRow],
        msg_rows: &[MsgRow],
        pref_rows: &[PrefRow],
    ) -> Result<usize> {
        let total = convo_rows.len() + msg_rows.len() + pref_rows.len();
        if total == 0 {
            return Ok(0);
        }
        let db = self.db.as_mut().ok_or(StorageError::NotReady)?;
        let transaction = db.transaction()?;
        let now = now_millis();
        for row in convo_rows {
            transaction.execute(
                "INSERT OR REPLACE INTO convos (uid, kind, cid, meta, updated) VALUES (?,?,?,?,?)",
                params![uid, row.kind, row.cid, encrypt_text(&row.json)?, now],
            )?;
        }
        for row in msg_rows {
            transaction.execute(
                "INSERT OR REPLACE INTO messages (uid, kind, cid, mid, send_time, content) VALUES (?,?,?,?,?,?)",
                params![
                    uid,
                    row.kind,
                    row.cid,
                    row.mid,
                    row.send_time,
                    encrypt_text(&row.json)?
                ],
            )?;
        }
        for row in pref_rows {
            transaction.execute(
                "INSERT OR REPLACE INTO prefs (uid, key, value) VALUES (?,?,?)",
                params![uid, row.key, encrypt_text(&row.json)?],
            )?;
        }
        transaction.commit()?;
        for row in convo_rows {
            self.seen_put(SeenKind::Convos, &row.key, &row.sig);
        }
        for row in msg_rows {
            self.seen_put(SeenKind::Msgs, &row.key, &row.sig);
        }
        for row in pref_rows {
            self.seen_put(SeenKind::Prefs, &format!("{uid}|{}", row.key), &row.sig);
        }
        Ok(total)
    }

    // ---------- 全量快照（唯一保存通道） ----------

    /// saveAll：单事务写入 convos/prefs/messages；全部未变化 → `{success:true,writes:0,skipped:true}`。
    pub fn save_all(&mut self, uid: i64, data: &Value) -> Value {
        if self.db.is_none() {
            return json!({ "success": false, "error": "db not ready" });
        }
        let Value::Object(object) = data else {
            return json!({ "success": false, "error": "data 需为对象" });
        };
        let started = Instant::now();
        let convo_rows = self.plan_convos(uid, object.get("convos"));
        let msg_rows = self.plan_messages(uid, object.get("messages"));
        let pref_rows = self.plan_prefs(uid, object.get("prefs"));
        let result = self.write_rows(uid, &convo_rows, &msg_rows, &pref_rows);
        let ms = started.elapsed().as_millis();
        match result {
            Ok(0) => json!({ "success": true, "writes": 0, "skipped": true, "ms": ms }),
            Ok(writes) => {
                if ms >= SLOW_SAVE_MS {
                    tracing::warn!(
                        ms,
                        writes,
                        convos = convo_rows.len(),
                        messages = msg_rows.len(),
                        prefs = pref_rows.len(),
                        "saveAll 偏慢"
                    );
                }
                json!({ "success": true, "writes": writes, "ms": ms })
            }
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// convos 批量 upsert（`storage.js:203-210`）。
    pub fn save_convos(&mut self, uid: i64, convos: &Value) -> Value {
        if self.db.is_none() {
            return json!({ "success": false, "error": "db not ready" });
        }
        let convos = match convos.as_array() {
            Some(_) if !convos.as_array().unwrap().is_empty() => convos,
            _ => return json!({ "success": true, "count": 0 }),
        };
        let count = convos.as_array().map(Vec::len).unwrap_or(0);
        let rows = self.plan_convos(uid, Some(convos));
        match self.write_rows(uid, &rows, &[], &[]) {
            Ok(0) => json!({ "success": true, "count": count, "writes": 0 }),
            Ok(writes) => json!({ "success": true, "count": count, "writes": writes }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 单会话消息批量 upsert（`storage.js:233-240`）。
    pub fn save_messages(&mut self, uid: i64, kind: &str, cid: i64, msgs: &Value) -> Value {
        if self.db.is_none() {
            return json!({ "success": false, "error": "db not ready" });
        }
        let Some(items) = msgs.as_array() else {
            return json!({ "success": true, "count": 0 });
        };
        if items.is_empty() {
            return json!({ "success": true, "count": 0 });
        }
        let mut messages = Map::new();
        messages.insert(format!("{kind}:{cid}"), msgs.clone());
        let rows = self.plan_messages(uid, Some(&Value::Object(messages)));
        match self.write_rows(uid, &[], &rows, &[]) {
            Ok(writes) => json!({ "success": true, "count": items.len(), "writes": writes }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 偏好批量 upsert（`storage.js:434-440`）。
    pub fn save_prefs(&mut self, uid: i64, prefs: &Value) -> Value {
        if self.db.is_none() {
            return json!({ "success": false, "error": "db not ready" });
        }
        if !prefs.is_object() {
            return json!({ "success": true, "writes": 0 });
        }
        let rows = self.plan_prefs(uid, Some(prefs));
        match self.write_rows(uid, &[], &[], &rows) {
            Ok(writes) => json!({ "success": true, "writes": writes }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    // ---------- 读取 ----------

    /// 会话元数据：按 kind 分组为 `{users:{cid:meta},groups:{cid:meta}}`（`storage.js:212-229`）。
    pub fn load_convos(&self, uid: i64) -> Value {
        let mut users = Map::new();
        let mut groups = Map::new();
        let result = (|| -> Result<()> {
            let mut statement =
                self.connection()?
                    .prepare("SELECT kind, cid, meta FROM convos WHERE uid=?1")?;
            let mut rows = statement.query(params![uid])?;
            while let Some(row) = rows.next()? {
                let kind: String = row.get(0)?;
                let cid: i64 = row.get(1)?;
                let meta: String = row.get(2)?;
                let Ok(plain) = decrypt_text(&meta) else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<Value>(&plain) else {
                    continue;
                };
                if kind == "group" {
                    groups.insert(cid.to_string(), value);
                } else {
                    users.insert(cid.to_string(), value);
                }
            }
            Ok(())
        })();
        match result {
            Ok(()) => json!({ "success": true, "users": users, "groups": groups }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 会话分页：send_time 降序，before 为时间游标（`storage.js:370-384`）。
    pub fn load_messages(
        &self,
        uid: i64,
        kind: &str,
        cid: i64,
        limit: i64,
        before: Option<i64>,
    ) -> Value {
        let result = (|| -> Result<Vec<Value>> {
            let db = self.connection()?;
            let mut contents: Vec<String> = Vec::new();
            // JS: `before ? ... : ...`，0 视为未提供。
            match before.filter(|value| *value != 0) {
                Some(before) => {
                    let mut statement = db.prepare(
                        "SELECT content FROM messages WHERE uid=?1 AND kind=?2 AND cid=?3 AND send_time < ?4 ORDER BY send_time DESC LIMIT ?5",
                    )?;
                    let mut rows = statement.query(params![uid, kind, cid, before, limit])?;
                    while let Some(row) = rows.next()? {
                        contents.push(row.get::<_, String>(0)?);
                    }
                }
                None => {
                    let mut statement = db.prepare(
                        "SELECT content FROM messages WHERE uid=?1 AND kind=?2 AND cid=?3 ORDER BY send_time DESC LIMIT ?4",
                    )?;
                    let mut rows = statement.query(params![uid, kind, cid, limit])?;
                    while let Some(row) = rows.next()? {
                        contents.push(row.get::<_, String>(0)?);
                    }
                }
            }
            // 单条解密/解析失败跳过（同 JS）。
            Ok(contents
                .into_iter()
                .filter_map(|content| {
                    decrypt_text(&content).ok().and_then(|plain| {
                        let mut message = serde_json::from_str::<Value>(&plain).ok()?;
                        normalize_message_on_load(&mut message);
                        Some(message)
                    })
                })
                .collect())
        })();
        match result {
            Ok(data) => json!({ "success": true, "data": data }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// `load_messages` 的契约名别名（RPC payload 字段一致）。
    pub fn messages_page(
        &self,
        uid: i64,
        kind: &str,
        cid: i64,
        limit: i64,
        before: Option<i64>,
    ) -> Value {
        self.load_messages(uid, kind, cid, limit, before)
    }

    /// 每会话最新一条消息 `[{kind,cid,msg}]`（`storage.js:387-401`）。
    pub fn load_last_messages(&self, uid: i64) -> Value {
        let result = (|| -> Result<Vec<Value>> {
            let mut statement = self.connection()?.prepare(
                "SELECT kind, cid, content FROM messages m WHERE uid=?1 AND mid = (SELECT MAX(mid) FROM messages WHERE uid=?2 AND kind = m.kind AND cid = m.cid)",
            )?;
            let mut rows = statement.query(params![uid, uid])?;
            let mut data = Vec::new();
            while let Some(row) = rows.next()? {
                let kind: String = row.get(0)?;
                let cid: i64 = row.get(1)?;
                let content: String = row.get(2)?;
                let Ok(mut message) = decrypt_text(&content)
                    .and_then(|plain| serde_json::from_str::<Value>(&plain).map_err(StorageError::Json))
                else {
                    continue;
                };
                normalize_message_on_load(&mut message);
                data.push(json!({ "kind": kind, "cid": cid, "msg": message }));
            }
            Ok(data)
        })();
        match result {
            Ok(data) => json!({ "success": true, "data": data }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 偏好 `{data:{key:value}}`（`storage.js:442-454`）。
    pub fn load_prefs(&self, uid: i64) -> Value {
        let result = (|| -> Result<Map<String, Value>> {
            let mut statement = self
                .connection()?
                .prepare("SELECT key, value FROM prefs WHERE uid=?1")?;
            let mut rows = statement.query(params![uid])?;
            let mut data = Map::new();
            while let Some(row) = rows.next()? {
                let key: String = row.get(0)?;
                let value: String = row.get(1)?;
                let Ok(plain) = decrypt_text(&value) else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<Value>(&plain) else {
                    continue;
                };
                data.insert(key, value);
            }
            Ok(data)
        })();
        match result {
            Ok(data) => json!({ "success": true, "data": data }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 全量导出：`{users,groups,messages:{id:msg},prefs}`（`storage.js:471-488`）。
    pub fn export_all(&self, uid: i64) -> Value {
        let convos = self.load_convos(uid);
        if convos.get("success") != Some(&Value::Bool(true)) {
            return convos;
        }
        let prefs = self.load_prefs(uid);
        if prefs.get("success") != Some(&Value::Bool(true)) {
            return prefs;
        }
        let messages = (|| -> Result<Map<String, Value>> {
            let mut statement = self
                .connection()?
                .prepare("SELECT content FROM messages WHERE uid=?1")?;
            let mut rows = statement.query(params![uid])?;
            let mut messages = Map::new();
            while let Some(row) = rows.next()? {
                let content: String = row.get(0)?;
                let Ok(mut message) = decrypt_text(&content)
                    .and_then(|plain| serde_json::from_str::<Value>(&plain).map_err(StorageError::Json))
                else {
                    continue;
                };
                normalize_message_on_load(&mut message);
                let Some(id) = message.get("id").and_then(js_key) else {
                    continue;
                };
                messages.insert(id, message);
            }
            Ok(messages)
        })();
        let messages = match messages {
            Ok(messages) => messages,
            Err(err) => return json!({ "success": false, "error": err.to_string() }),
        };
        json!({
            "success": true,
            "users": convos.get("users").cloned().unwrap_or_else(|| json!({})),
            "groups": convos.get("groups").cloned().unwrap_or_else(|| json!({})),
            "messages": messages,
            "prefs": prefs.get("data").cloned().unwrap_or_else(|| json!({})),
        })
    }

    /// `export_all` 的契约名别名。
    pub fn get_all(&self, uid: i64) -> Value {
        self.export_all(uid)
    }

    // ---------- v1 明文导入 / 旧文件迁移 ----------

    /// 把 v1 明文数据对象（备份 JSON / 旧 data/<uid>.7c）写入 SQLite（`storage.js:520-579`）。
    pub fn import_all(&mut self, uid: i64, data: &Value) -> Value {
        if self.db.is_none() {
            return json!({ "success": false, "error": "db not ready" });
        }
        if !data.is_object() {
            return json!({ "success": false, "error": "数据格式异常" });
        }
        let result = self.import_all_inner(uid, data);
        match result {
            Ok(messages) => json!({ "success": true, "messages": messages }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// `import_all` 的契约名别名。
    pub fn import_v1_legacy(&mut self, uid: i64, data: &Value) -> Value {
        self.import_all(uid, data)
    }

    fn import_all_inner(&mut self, uid: i64, data: &Value) -> Result<usize> {
        let object = data.as_object().ok_or_else(|| {
            StorageError::Envelope("数据格式异常".to_string())
        })?;
        // mid → (kind, cid)；cid 非有限数时跳过（对应 JS 的 NaN 键不会被写入）。
        let mut convo_map: HashMap<i64, (String, i64)> = HashMap::new();
        for user in object_values(object.get("users")) {
            let Some(item) = user.as_object() else {
                continue;
            };
            let Some(cid) = nullish(item, "uid", "id").and_then(js_i64) else {
                continue;
            };
            if let Some(ids) = item.get("message_ids").and_then(Value::as_array) {
                for mid in ids {
                    if let Some(mid) = js_i64(mid) {
                        convo_map.insert(mid, ("user".to_string(), cid));
                    }
                }
            }
        }
        for group in object_values(object.get("groups")) {
            let Some(item) = group.as_object() else {
                continue;
            };
            let Some(cid) = nullish(item, "gid", "id").and_then(js_i64) else {
                continue;
            };
            if let Some(ids) = item.get("message_ids").and_then(Value::as_array) {
                for mid in ids {
                    if let Some(mid) = js_i64(mid) {
                        convo_map.insert(mid, ("group".to_string(), cid));
                    }
                }
            }
        }

        // 会话元数据
        let mut convos = Vec::new();
        for user in object_values(object.get("users")) {
            if let Some(item) = user.as_object() {
                if let Some(cid) = nullish(item, "uid", "id").and_then(js_i64) {
                    convos.push(json!({ "kind": "user", "cid": cid, "meta": Value::Object(item.clone()) }));
                }
            }
        }
        for group in object_values(object.get("groups")) {
            if let Some(item) = group.as_object() {
                if let Some(cid) = nullish(item, "gid", "id").and_then(js_i64) {
                    convos.push(json!({ "kind": "group", "cid": cid, "meta": Value::Object(item.clone()) }));
                }
            }
        }
        if !convos.is_empty() {
            let rows = self.plan_convos(uid, Some(&Value::Array(convos)));
            self.write_rows(uid, &rows, &[], &[])?;
        }

        // 消息按会话分组、每 500 条一批
        let mut total_messages = 0usize;
        let mut by_convo: HashMap<String, Vec<Value>> = HashMap::new();
        for message in object_values(object.get("messages")) {
            let Some(item) = message.as_object() else {
                continue;
            };
            let Some(mid) = nullish(item, "id", "mid").and_then(js_i64) else {
                continue;
            };
            let Some((kind, cid)) = convo_map.get(&mid) else {
                continue;
            };
            let mut with_mid = item.clone();
            with_mid.insert("mid".to_string(), json!(mid));
            by_convo
                .entry(format!("{kind}:{cid}"))
                .or_default()
                .push(Value::Object(with_mid));
        }
        for (convo_key, messages) in by_convo {
            if convo_key.split_once(':').is_none() {
                continue;
            }
            for chunk in messages.chunks(IMPORT_BATCH) {
                let mut map = Map::new();
                map.insert(convo_key.clone(), Value::Array(chunk.to_vec()));
                let rows = self.plan_messages(uid, Some(&Value::Object(map)));
                self.write_rows(uid, &[], &rows, &[])?;
                total_messages += chunk.len();
            }
        }

        // 偏好全量写入
        let prefs = object.get("prefs").cloned().unwrap_or_else(|| json!({}));
        if prefs.is_object() {
            let rows = self.plan_prefs(uid, Some(&prefs));
            self.write_rows(uid, &[], &[], &rows)?;
        }
        Ok(total_messages)
    }

    /// 旧版单文件迁移：`data/<uid>.7c` → data.db，成功后改名为 `.migrated`（`storage.js:582-595`）。
    pub fn migrate_legacy(&mut self, uid: i64, legacy_path: &Path) -> Value {
        if !legacy_path.exists() {
            return json!({ "success": true, "migrated": false });
        }
        let raw = match std::fs::read_to_string(legacy_path) {
            Ok(raw) => raw,
            Err(err) => return json!({ "success": false, "error": err.to_string() }),
        };
        let data: Value = match serde_json::from_str(&raw) {
            Ok(data) => data,
            Err(err) => return json!({ "success": false, "error": err.to_string() }),
        };
        let imported = self.import_all(uid, &data);
        if imported.get("success") != Some(&Value::Bool(true)) {
            return imported;
        }
        let migrated_path = {
            let mut path = legacy_path.as_os_str().to_owned();
            path.push(".migrated");
            PathBuf::from(path)
        };
        if let Err(err) = std::fs::rename(legacy_path, &migrated_path) {
            return json!({ "success": false, "error": err.to_string() });
        }
        json!({
            "success": true,
            "migrated": true,
            "messages": imported.get("messages").cloned().unwrap_or(json!(0)),
        })
    }

    /// `store-init`：迁移 `<data_dir>/data/<uid>.7c`（`index.js:1833-1843`）。
    pub fn init_for_uid(&mut self, uid: i64) -> Value {
        let legacy_path = self.data_dir.join("data").join(format!("{uid}.7c"));
        self.migrate_legacy(uid, &legacy_path)
    }

    // ---------- 全局 kv ----------

    pub fn kv_set(&mut self, key: &str, value: &str) -> Value {
        let Some(db) = self.db.as_ref() else {
            return json!({ "success": false, "error": "db not ready" });
        };
        match db.execute(
            "INSERT OR REPLACE INTO kv (key, value) VALUES (?1,?2)",
            params![key, value],
        ) {
            Ok(_) => json!({ "success": true }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    pub fn kv_get(&self, key: &str) -> Value {
        let result = (|| -> Result<Option<String>> {
            Ok(self
                .connection()?
                .query_row("SELECT value FROM kv WHERE key=?1", params![key], |row| {
                    row.get::<_, String>(0)
                })
                .optional()?)
        })();
        match result {
            Ok(value) => json!({ "success": true, "data": value }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    pub fn kv_del(&mut self, key: &str) -> Value {
        let Some(db) = self.db.as_ref() else {
            return json!({ "success": false, "error": "db not ready" });
        };
        match db.execute("DELETE FROM kv WHERE key=?1", params![key]) {
            Ok(removed) => json!({ "success": true, "removed": removed }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    pub fn kv_keys(&self) -> Value {
        let result = (|| -> Result<Vec<String>> {
            let mut statement = self.connection()?.prepare("SELECT key FROM kv ORDER BY key")?;
            let mut rows = statement.query([])?;
            let mut keys = Vec::new();
            while let Some(row) = rows.next()? {
                keys.push(row.get::<_, String>(0)?);
            }
            Ok(keys)
        })();
        match result {
            Ok(keys) => json!({ "success": true, "data": keys }),
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    // ---------- 缓存清理 ----------

    /// 每会话只保留最近 keep 条消息（`storage.js:404-430`）。
    pub fn clean_messages(&mut self, uid: i64, keep_per_convo: i64) -> Value {
        if self.db.is_none() {
            return json!({ "success": false, "error": "db not ready" });
        }
        let keep = if keep_per_convo == 0 {
            DEFAULT_KEEP_PER_CONVO
        } else {
            keep_per_convo
        };
        let result = (|| -> Result<usize> {
            let db = self.db.as_mut().ok_or(StorageError::NotReady)?;
            let mut candidates: Vec<(String, i64, i64)> = Vec::new();
            {
                let mut statement = db.prepare(
                    "SELECT kind, cid, COUNT(*) AS c FROM messages WHERE uid=?1 GROUP BY kind, cid HAVING c > ?2",
                )?;
                let mut rows = statement.query(params![uid, keep])?;
                while let Some(row) = rows.next()? {
                    candidates.push((row.get(0)?, row.get(1)?, row.get(2)?));
                }
            }
            if candidates.is_empty() {
                return Ok(0);
            }
            let transaction = db.transaction()?;
            let mut removed = 0usize;
            for (kind, cid, count) in &candidates {
                let excess = count - keep;
                removed += transaction.execute(
                    "DELETE FROM messages WHERE uid=?1 AND kind=?2 AND cid=?3 AND mid IN (SELECT mid FROM messages WHERE uid=?4 AND kind=?5 AND cid=?6 ORDER BY send_time ASC LIMIT ?7)",
                    params![uid, kind, cid, uid, kind, cid, excess],
                )?;
            }
            transaction.commit()?;
            Ok(removed)
        })();
        match result {
            Ok(removed) => {
                self.seen.msgs.clear();
                json!({ "success": true, "removed": removed })
            }
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 清空全部消息表（`storage.js:491-500`）。
    pub fn clear_all_messages(&mut self) -> Value {
        let Some(db) = self.db.as_ref() else {
            return json!({ "success": false, "error": "db not ready" });
        };
        match db.execute("DELETE FROM messages", []) {
            Ok(removed) => {
                self.seen.msgs.clear();
                json!({ "success": true, "removed": removed })
            }
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 清空某用户全部消息（`storage.js:503-513`）。
    pub fn clean_all_messages(&mut self, uid: i64) -> Value {
        let Some(db) = self.db.as_ref() else {
            return json!({ "success": false, "error": "db not ready" });
        };
        match db.execute("DELETE FROM messages WHERE uid=?1", params![uid]) {
            Ok(removed) => {
                self.seen.msgs.clear();
                json!({ "success": true, "removed": removed })
            }
            Err(err) => json!({ "success": false, "error": err.to_string() }),
        }
    }

    /// 检查指定用户在本地库是否已有至少一条消息（用于判断引擎是否需要首次全量爬取）。
    pub fn has_messages_for_uid(&self, uid: i64) -> bool {
        if uid <= 0 {
            return false;
        }
        let Ok(db) = self.connection() else {
            return false;
        };
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE uid=?1)",
            params![uid],
            |row| row.get::<_, i64>(0),
        )
        .map(|exists| exists != 0)
        .unwrap_or(false)
    }

    /// `clear-cache`：删 `data/<uid>.7c` + `DELETE FROM messages WHERE uid=?`（`index.js:2622-2633`）。
    pub fn clear_cache(&mut self, uid: i64) -> Value {
        if uid <= 0 {
            return json!({ "success": false, "error": "未登录，无法清理缓存" });
        }
        let legacy_path = self.data_dir.join("data").join(format!("{uid}.7c"));
        if legacy_path.exists() {
            if let Err(err) = std::fs::remove_file(&legacy_path) {
                return json!({ "success": false, "error": err.to_string() });
            }
        }
        if self.db.is_some() {
            let _ = self.clean_all_messages(uid);
        }
        json!({ "success": true })
    }
}

impl Drop for Storage {
    fn drop(&mut self) {
        // 退出时尽量落主库并截断 WAL（对应 will-quit 的 checkpoint + close）。
        if self.db.is_some() {
            let _ = self.checkpoint();
            self.db = None;
        }
    }
}

/// 库文件（含 WAL/SHM）总字节数（`storage.js:106-112`）。
fn db_file_bytes(db_path: &Path) -> u64 {
    let mut total = 0;
    for suffix in ["", "-wal", "-shm"] {
        let mut path = db_path.as_os_str().to_owned();
        path.push(suffix);
        if let Ok(meta) = std::fs::metadata(PathBuf::from(path)) {
            total += meta.len();
        }
    }
    total
}

/// 是否残留旧密钥数据：kv 无版本标记，且库里已有密文用当前密钥解不开（`storage.js:157-175`）。
fn is_stale(db_path: &Path) -> bool {
    if !db_path.exists() {
        return false;
    }
    let connection = match Connection::open(db_path) {
        Ok(connection) => connection,
        Err(_) => return false,
    };
    let mark = connection
        .query_row("SELECT value FROM kv WHERE key=?1", params![KEYVER_MARK], |row| {
            row.get::<_, String>(0)
        })
        .optional();
    let mark = match mark {
        Ok(mark) => mark,
        Err(_) => return false, // 表结构读不出（全新空文件等）→ 不擅自删
    };
    if mark.as_deref() == Some(DATA_KEY_VER.to_string().as_str()) {
        return false;
    }
    // messages/content → convos/meta → prefs/value 任一行的密文（顺序同 JS）。
    let row = first_ciphertext(&connection, "SELECT content AS c FROM messages LIMIT 1")
        .or_else(|| first_ciphertext(&connection, "SELECT meta AS c FROM convos LIMIT 1"))
        .or_else(|| first_ciphertext(&connection, "SELECT value AS c FROM prefs LIMIT 1"));
    let Some(ciphertext) = row else {
        return false;
    };
    decrypt_text(&ciphertext).is_err()
}

fn first_ciphertext(connection: &Connection, sql: &str) -> Option<String> {
    connection
        .query_row(sql, [], |row| row.get::<_, String>(0))
        .optional()
        .ok()
        .flatten()
}

/// 删除 `data.db`、`-wal`、`-shm`（`storage.js:178-182`）。
fn drop_stale(db_path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let mut path = db_path.as_os_str().to_owned();
        path.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(path));
    }
}

/// 递归统计 `data_dir/data` 全部文件字节数（供 `get-cache-size` 使用）。
pub fn data_subdir_bytes(data_dir: &Path) -> u64 {
    fn walk(dir: &Path, depth: u32) -> u64 {
        if depth > 64 {
            return 0;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return 0;
        };
        let mut total = 0u64;
        for entry in entries.flatten() {
            let path = entry.path();
            match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_dir() => total += walk(&path, depth + 1),
                Ok(meta) if meta.is_file() => total += meta.len(),
                _ => {}
            }
        }
        total
    }
    walk(&data_dir.join("data"), 0)
}

/// `get-cache-size` 口径：`data/` 递归 + data.db/-wal/-shm（`index.js:2599-2619`）。
pub fn cache_size(data_dir: &Path) -> u64 {
    data_subdir_bytes(data_dir) + db_file_bytes(&data_dir.join("data.db"))
}

/// 读 `users.7c`（AES-256-GCM，passphrase 与 data.db 不同，信封无 `v` 字段）（`index.js:2635-2665`）。
pub fn load_users_db(renderer_root: &Path) -> Value {
    let path = renderer_root.join("users.7c");
    let result = (|| -> Result<Value> {
        let text = std::fs::read_to_string(&path)?;
        let payload: Value = serde_json::from_str(&text)?;
        let field = |name: &str| -> Result<String> {
            payload
                .get(name)
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| StorageError::Envelope(format!("users.7c 缺少 {name}")))
        };
        let iv = decode_b64(&field("iv")?, "iv")?;
        let tag = decode_b64(&field("tag")?, "tag")?;
        let data = decode_b64(&field("data")?, "data")?;
        if iv.len() != 12 || tag.len() != 16 {
            return Err(StorageError::Envelope("users.7c iv/tag 长度非法".to_string()));
        }
        let key = Sha256::digest(USERS_DB_PASSPHRASE.as_bytes());
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| StorageError::Crypto)?;
        let mut sealed = data;
        sealed.extend_from_slice(&tag);
        let plain = cipher
            .decrypt(Nonce::from_slice(&iv), sealed.as_slice())
            .map_err(|_| StorageError::Crypto)?;
        let value: Value = serde_json::from_slice(&plain)?;
        Ok(value)
    })();
    match result {
        Ok(data) => json!({ "success": true, "data": data }),
        Err(err) => json!({ "success": false, "error": err.to_string() }),
    }
}

/// 便于日志/诊断的耗时（JS 的 `ms`）。
pub fn elapsed_ms(started: Instant) -> u128 {
    started.elapsed().as_millis()
}



#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// 与 `tmp/storage-dev/fixtures/js_envelope_v2.json` 完全一致（node 侧 encryptText 产物）。
    const JS_V2_PLAIN: &str = r#"{"id":42,"mid":42,"content":"你好，7fa4！信封互验","send_time":1700000000000,"free":true}"#;
    const JS_V2_ENVELOPE: &str = r#"{"v":2,"iv":"IgBXim/LlFOG/yp+","tag":"Xd8IDtIZImbLXu1i/n0/xw==","data":"d+UyUDunrp3Z5XzRnHK8giYlT/22jrxZWjBVgc+EHvpxqay04ZzDhkVFNiCUnkGVZ+vdPkRKMUL6bKXM4kPhPJUzoYlFXnklpSA6aUbGX1yQ6MaafXFnEbrHxq7kTc0Pew=="}"#;
    /// v1 旧信封（JS 生成）：必须被识别为版本不符。
    const JS_V1_ENVELOPE: &str = r#"{"v":1,"iv":"B+/cF9kNIpfOzn/V","tag":"gJre+0yJ4qaF6gRJ0pv6hA==","data":"qKoYB+pBkEG9v+4="}"#;
    /// users.7c 信封（不同 passphrase、无 v 字段）。
    const JS_USERS_7C: &str = r#"{"iv":"FGFxbmHG5KzlCufA","tag":"67b9A2LD+wVaPxe6X5x3KA==","data":"L2tRC/ikhUEMSBBaE3QQJlKs1S53l8r/soQKmpJkvpLXPktfQNq054JMTPs8imA3AXT+"}"#;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> TempDir {
            let path = std::env::temp_dir().join(format!(
                "7fa4-storage-test-{}-{}-{tag}",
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

    fn open(tag: &str) -> (TempDir, Storage) {
        let dir = TempDir::new(tag);
        let storage = Storage::open(dir.path()).expect("open storage");
        (dir, storage)
    }

    fn message(mid: i64, send_time: i64, content: &str) -> Value {
        json!({"mid": mid, "id": mid, "send_time": send_time, "content": content})
    }

    fn sqlite_open(dir: &Path) -> Connection {
        Connection::open(dir.join("data.db")).expect("raw open")
    }

    /// 小写十六进制（避免为测试新增 hex 依赖）。
    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn sha1_and_fingerprint_match_node_crypto_vectors() {
        assert_eq!(
            to_hex(&sha1_digest(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            to_hex(&sha1_digest(b"")),
            "da39a3ee5e6b4b0d3255bfef95601890afd80709"
        );
        assert_eq!(fingerprint("abc"), "qZk+NkcGgWq6PiVxeFDCbJzQ2J0=");
        assert_eq!(fingerprint(""), "2jmj7l5rSw0yVb/vlWAYkK/YBwk=");
    }

    #[test]
    fn envelope_v2_round_trip_preserves_unicode_json_payload() {
        let plain = r#"{"content":"中文 + emoji 🚀 + \"quotes\"","n":1}"#;
        let envelope = encrypt_text(plain).expect("encrypt");
        // 信封字段形状与 JS 一致
        let parsed: Value = serde_json::from_str(&envelope).unwrap();
        assert_eq!(parsed["v"], json!(DATA_KEY_VER));
        assert_eq!(parsed["iv"].as_str().unwrap().len(), 16); // 12B base64
        assert_eq!(parsed["tag"].as_str().unwrap().len(), 24); // 16B base64
        assert_eq!(decrypt_text(&envelope).expect("decrypt"), plain);
    }

    #[test]
    fn envelope_round_trips_large_json_payload() {
        let big = "x".repeat(256 * 1024);
        let plain = json!({ "content": big, "id": 99 }).to_string();
        let envelope = encrypt_text(&plain).unwrap();
        assert_eq!(decrypt_text(&envelope).unwrap(), plain);
    }

    #[test]
    fn rust_decrypts_javascript_generated_v2_envelope() {
        assert_eq!(decrypt_text(JS_V2_ENVELOPE).unwrap(), JS_V2_PLAIN);
        // 规范化后可原样读回
        let mut value: Value = serde_json::from_str(JS_V2_PLAIN).unwrap();
        normalize_message_on_load(&mut value);
        assert_eq!(value["free"], json!(true));
    }

    #[test]
    fn javascript_v1_envelope_is_rejected_for_version_mismatch() {
        match decrypt_text(JS_V1_ENVELOPE) {
            Err(StorageError::KeyVersion(1)) => {}
            other => panic!("期望 KeyVersion(1)，实际 {other:?}"),
        }
    }

    #[test]
    fn tampered_envelope_is_rejected_with_crypto_error() {
        let envelope = encrypt_text(r#"{"a":1}"#).unwrap();
        let mut parsed: Value = serde_json::from_str(&envelope).unwrap();
        let data = parsed["data"].as_str().unwrap();
        let mut bytes = B64.decode(data).unwrap();
        bytes[0] ^= 0xff;
        parsed["data"] = Value::String(B64.encode(bytes));
        match decrypt_text(&parsed.to_string()) {
            Err(StorageError::Crypto) => {}
            other => panic!("期望 Crypto，实际 {other:?}"),
        }
    }

    #[test]
    fn malformed_envelope_is_rejected_as_envelope_error() {
        match decrypt_text("not json") {
            Err(StorageError::Envelope(_)) => {}
            other => panic!("期望 Envelope，实际 {other:?}"),
        }
        match decrypt_text(r#"{"v":2,"iv":"","tag":"","data":""}"#) {
            Err(StorageError::Envelope(_)) => {}
            other => panic!("期望 Envelope，实际 {other:?}"),
        }
    }

    #[test]
    fn load_users_db_fixture_decrypts_to_same_plain_object() {
        let dir = TempDir::new("users7c");
        std::fs::write(dir.path().join("users.7c"), JS_USERS_7C).unwrap();
        let result = load_users_db(dir.path());
        assert_eq!(result["success"], json!(true));
        assert_eq!(
            result["data"],
            json!({"alice":{"name":"爱丽丝"},"bob":{"name":"Bob"}})
        );
        // 缺文件不 panic
        assert_eq!(load_users_db(&dir.path().join("missing"))["success"], json!(false));
    }

    #[test]
    fn normalize_free_matches_javascript_strict_number_semantics() {
        let cases = [
            (json!(true), true),
            (json!(false), false),
            (json!(1), true),
            (json!(0), false),
            (json!("1"), true),
            (json!("0"), false),
            (json!(null), false),
            (json!(2), false),
            (json!(1.0), true),
        ];
        for (value, expected) in cases {
            let saved = normalize_message_for_save(&json!({"mid": 1, "token_free": value}), 1);
            assert_eq!(saved["free"], json!(expected), "token_free={value}");
        }
        // token_free 优先于 free（?? 语义）
        let saved = normalize_message_for_save(&json!({"id": 9, "token_free": 1, "free": false}), 9);
        assert_eq!(saved["free"], json!(true));
        assert_eq!(saved["id"], json!(9));
        assert_eq!(saved["mid"], json!(9));
    }

    #[test]
    fn save_all_writes_convos_messages_prefs_and_reads_back_same_shapes() {
        let (_dir, mut storage) = open("save-all");
        let uid = 7;
        let data = json!({
            "convos": [
                {"kind":"group","cid":10,"meta":{"name":"G","gid":10}},
                {"kind":"user","cid":5,"meta":{"name":"U","uid":5}}
            ],
            "messages": {
                "group:10": [message(1, 100, "a"), message(2, 200, "b")],
                "user:5": [{"mid":3,"send_time":50,"content":"c","token_free":1}]
            },
            "prefs": {"theme": "default"}
        });
        let saved = storage.save_all(uid, &data);
        assert_eq!(saved["success"], json!(true));
        assert_eq!(saved["writes"], json!(6));
        assert_eq!(saved["skipped"], json!(null));

        let convos = storage.load_convos(uid);
        assert_eq!(convos["success"], json!(true));
        assert_eq!(convos["groups"]["10"]["name"], json!("G"));
        assert_eq!(convos["users"]["5"]["name"], json!("U"));

        let messages = storage.load_messages(uid, "group", 10, DEFAULT_MESSAGE_PAGE, None);
        assert_eq!(messages["data"].as_array().unwrap().len(), 2);
        assert_eq!(messages["data"][0]["id"], json!(2)); // send_time DESC
        assert_eq!(messages["data"][1]["id"], json!(1));

        let messages = storage.load_messages(uid, "user", 5, DEFAULT_MESSAGE_PAGE, None);
        let first = &messages["data"][0];
        assert_eq!(first["id"], json!(3));
        assert_eq!(first["mid"], json!(3));
        assert_eq!(first["free"], json!(true));

        let prefs = storage.load_prefs(uid);
        assert_eq!(prefs["data"]["theme"], json!("default"));
    }

    #[test]
    fn save_all_second_identical_snapshot_is_fully_skipped_by_fingerprints() {
        let (_dir, mut storage) = open("fp-skip");
        let data = json!({
            "convos": [{"kind":"group","cid":1,"meta":{"name":"G"}}],
            "messages": {"group:1":[message(1, 10, "hi")]},
            "prefs": {"theme":"default"}
        });
        assert_eq!(storage.save_all(11, &data)["writes"], json!(3));
        let again = storage.save_all(11, &data);
        assert_eq!(again["success"], json!(true));
        assert_eq!(again["writes"], json!(0));
        assert_eq!(again["skipped"], json!(true));
        // 空 turn：无变化返回 skipped
        let empty = storage.save_all(11, &json!({}));
        assert_eq!(empty["writes"], json!(0));
        // 非对象被拒绝
        assert_eq!(
            storage.save_all(11, &json!([1, 2]))["error"],
            json!("data 需为对象")
        );
    }

    #[test]
    fn save_all_rolls_back_every_table_when_message_insert_fails() {
        let (_dir, mut storage) = open("tx-rollback");
        storage
            .db
            .as_ref()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER injected_failure BEFORE INSERT ON messages \
                 BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
            )
            .unwrap();
        let data = json!({
            "convos": [{"kind":"group","cid":1,"meta":{"name":"G"}}],
            "messages": {"group:1":[message(1, 10, "hi")]},
            "prefs": {"theme":"default"}
        });
        let failed = storage.save_all(12, &data);
        assert_eq!(failed["success"], json!(false));
        // 失败事务整体回滚：convos/prefs 也不应残留
        let db = storage.db.as_ref().unwrap();
        let convos: i64 = db
            .query_row("SELECT COUNT(*) FROM convos", [], |row| row.get(0))
            .unwrap();
        let prefs: i64 = db
            .query_row("SELECT COUNT(*) FROM prefs", [], |row| row.get(0))
            .unwrap();
        assert_eq!((convos, prefs), (0, 0));
        // 失败不登记指纹：移除触发器后重试仍会写入
        db.execute_batch("DROP TRIGGER injected_failure;").unwrap();
        let retried = storage.save_all(12, &data);
        assert_eq!(retried["writes"], json!(3));
    }

    #[test]
    fn message_pagination_uses_send_time_desc_with_exclusive_before_cursor() {
        let (_dir, mut storage) = open("paging");
        let messages: Vec<Value> = (1..=5)
            .map(|i| message(i, i * 100, &format!("m{i}")))
            .collect();
        let data = json!({"messages": {"group:1": messages}});
        assert_eq!(storage.save_all(3, &data)["writes"], json!(5));
        let first = storage.load_messages(3, "group", 1, 2, None);
        assert_eq!(
            first["data"].as_array().unwrap().iter().map(|m| m["id"].clone()).collect::<Vec<_>>(),
            vec![json!(5), json!(4)]
        );
        let page2 = storage.load_messages(3, "group", 1, 2, Some(400));
        assert_eq!(
            page2["data"].as_array().unwrap().iter().map(|m| m["id"].clone()).collect::<Vec<_>>(),
            vec![json!(3), json!(2)]
        );
        // before=0 视为未提供（与 JS 的 `before ?` 一致）
        assert_eq!(storage.load_messages(3, "group", 1, 2, Some(0))["data"].as_array().unwrap().len(), 2);
        // 游标不在时间点上：严格小于
        let page = storage.load_messages(3, "group", 1, 10, Some(350));
        assert_eq!(
            page["data"].as_array().unwrap().iter().map(|m| m["id"].clone()).collect::<Vec<_>>(),
            vec![json!(3), json!(2), json!(1)]
        );
    }

    #[test]
    fn load_messages_skips_rows_that_fail_to_decrypt_or_parse() {
        let (_dir, mut storage) = open("corrupt");
        let data = json!({"messages": {"group:1":[message(1, 10, "good")]}});
        storage.save_all(4, &data);
        storage
            .db
            .as_ref()
            .unwrap()
            .execute(
                "INSERT INTO messages (uid,kind,cid,mid,send_time,content) VALUES (4,'group',1,2,20,'not-json')",
                [],
            )
            .unwrap();
        let loaded = storage.load_messages(4, "group", 1, DEFAULT_MESSAGE_PAGE, None);
        assert_eq!(loaded["data"].as_array().unwrap().len(), 1);
        let exported = storage.export_all(4);
        assert_eq!(exported["messages"].as_object().unwrap().len(), 1);
    }

    #[test]
    fn stale_database_with_v1_ciphertext_is_dropped_and_reinitialized() {
        let (dir, mut storage) = open("stale");
        storage.save_all(5, &json!({"messages": {"group:1":[message(1, 1, "x")]}}));
        storage.close();
        {
            let db = sqlite_open(dir.path());
            db.execute("UPDATE kv SET value='1' WHERE key=?1", params![KEYVER_MARK])
                .unwrap();
            db.execute("UPDATE messages SET content=?1", params![JS_V1_ENVELOPE])
                .unwrap();
            db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
                .unwrap();
        }
        assert!(is_stale(&dir.path().join("data.db")));
        // 重新打开时自动作废并初始化空库
        let reopened = Storage::open(dir.path()).unwrap();
        assert_eq!(reopened.kv_get(KEYVER_MARK)["data"], json!("2"));
        assert_eq!(
            reopened.load_messages(5, "group", 1, 10, None)["data"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        assert!(!reopened.detect_stale());
    }

    #[test]
    fn import_v1_legacy_payload_restores_convos_messages_and_prefs() {
        let (_dir, mut storage) = open("import-v1");
        // v1 明文格式：users/groups/messages 都是 {id: 对象} 平铺映射（`storage.js:520-579`）
        let legacy = json!({
            "users": {"5": {"uid":5, "name":"A", "message_ids":[11,12]}},
            "groups": {"7": {"gid":7, "name":"G", "message_ids":[13]}},
            "messages": {
                "11": {"id":11, "sender":5, "send_time":100, "content":"a"},
                "12": {"id":12, "sender":5, "send_time":120, "content":"b"},
                "13": {"id":13, "sender":7, "send_time":130, "content":"c"},
                "14": {"id":14, "sender":9, "send_time":140, "content":"orphan"}
            },
            "prefs": {"theme":"default"}
        });
        let result = storage.import_all(9, &legacy);
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["messages"], json!(3)); // 14 无 message_ids 归属 → 跳过
        let convos = storage.load_convos(9);
        assert_eq!(convos["users"]["5"]["name"], json!("A"));
        assert_eq!(convos["groups"]["7"]["name"], json!("G"));
        let user_messages = storage.load_messages(9, "user", 5, 500, None);
        assert_eq!(user_messages["data"].as_array().unwrap().len(), 2);
        assert_eq!(user_messages["data"][0]["id"], json!(12));
        assert_eq!(user_messages["data"][0]["mid"], json!(12));
        assert_eq!(storage.load_prefs(9)["data"]["theme"], json!("default"));
    }

    #[test]
    fn migrate_legacy_file_imports_then_renames_to_migrated_suffix() {
        let (dir, mut storage) = open("migrate");
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let legacy_path = data_dir.join("42.7c");
        std::fs::write(
            &legacy_path,
            json!({
                "users": {},
                "groups": {"1": {"gid":1, "message_ids":[100]}},
                "messages": {"100": {"id":100, "send_time":7, "content":"ok"}},
                "prefs": {}
            })
            .to_string(),
        )
        .unwrap();
        let result = storage.init_for_uid(42);
        assert_eq!(result, json!({"success":true,"migrated":true,"messages":1}));
        assert!(!legacy_path.exists());
        assert!(data_dir.join("42.7c.migrated").exists());
        assert_eq!(
            storage.load_messages(42, "group", 1, 10, None)["data"][0]["content"],
            json!("ok")
        );
        // 无旧文件 → migrated:false
        assert_eq!(storage.init_for_uid(43)["migrated"], json!(false));
    }

    #[test]
    fn checkpoint_flushes_wal_so_data_is_readable_from_copied_main_db() {
        let (dir, mut storage) = open("checkpoint");
        storage.save_all(6, &json!({"messages": {"group:1":[message(1, 1, "persisted")]}}));
        assert_eq!(storage.checkpoint()["success"], json!(true));
        let wal = dir.path().join("data.db-wal");
        let wal_size = std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0);
        assert_eq!(wal_size, 0, "checkpoint(TRUNCATE) 应把 WAL 截断为 0");
        // 只拷贝主库文件到新目录也应有数据（证明已落主库）
        let copied = TempDir::new("checkpoint-copy");
        std::fs::copy(dir.path().join("data.db"), copied.path().join("data.db")).unwrap();
        let reopened = Storage::open(copied.path()).unwrap();
        assert_eq!(
            reopened.load_messages(6, "group", 1, 10, None)["data"][0]["content"],
            json!("persisted")
        );
    }

    #[test]
    fn close_and_reopen_keeps_data_readable() {
        let (dir, mut storage) = open("reopen");
        storage.save_all(8, &json!({"messages": {"group:2":[message(1, 3, "x")]}}));
        storage.close();
        assert!(!storage.is_open());
        let reopened = Storage::open(dir.path()).unwrap();
        assert!(reopened.is_open());
        assert_eq!(
            reopened.load_messages(8, "group", 2, 10, None)["data"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn kv_round_trip_and_keys_listing() {
        let (_dir, mut storage) = open("kv");
        assert_eq!(storage.kv_set("theme", "dark")["success"], json!(true));
        assert_eq!(storage.kv_get("theme")["data"], json!("dark"));
        assert_eq!(storage.kv_get("missing")["data"], json!(null));
        let keys = storage.kv_keys();
        let keys = keys["data"].as_array().unwrap();
        assert!(keys.contains(&json!("theme")));
        assert!(keys.contains(&json!(KEYVER_MARK)));
        assert_eq!(storage.kv_del("theme")["removed"], json!(1));
        assert_eq!(storage.kv_get("theme")["data"], json!(null));
    }

    #[test]
    fn load_last_messages_returns_latest_mid_per_conversation() {
        let (_dir, mut storage) = open("last");
        storage.save_all(10, &json!({
            "messages": {
                "group:1": [message(1, 10, "old"), message(5, 50, "new")],
                "user:9": [message(2, 20, "a"), message(3, 30, "b")]
            }
        }));
        let last = storage.load_last_messages(10);
        let rows = last["data"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        let group = rows.iter().find(|row| row["kind"] == json!("group")).unwrap();
        assert_eq!(group["cid"], json!(1));
        assert_eq!(group["msg"]["id"], json!(5));
        let user = rows.iter().find(|row| row["kind"] == json!("user")).unwrap();
        assert_eq!(user["msg"]["id"], json!(3));
    }

    #[test]
    fn export_all_keys_messages_by_message_id() {
        let (_dir, mut storage) = open("export");
        storage.save_all(11, &json!({
            "convos": [{"kind":"group","cid":3,"meta":{"name":"G"}}],
            "messages": {"group:3": [message(77, 1, "x"), message(78, 2, "y")]},
            "prefs": {"theme":"dark"}
        }));
        let export = storage.export_all(11);
        assert_eq!(export["success"], json!(true));
        assert_eq!(export["groups"]["3"]["name"], json!("G"));
        assert_eq!(export["messages"]["77"]["id"], json!(77));
        assert_eq!(export["messages"]["78"]["id"], json!(78));
        assert_eq!(export["prefs"]["theme"], json!("dark"));
        assert_eq!(storage.get_all(11)["messages"]["77"]["id"], json!(77));
    }

    #[test]
    fn clean_messages_keeps_only_newest_n_per_conversation() {
        let (_dir, mut storage) = open("clean");
        let messages: Vec<Value> = (1..=5).map(|i| message(i, i * 10, "m")).collect();
        storage.save_all(12, &json!({"messages": {"group:1": messages}}));
        let result = storage.clean_messages(12, 2);
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["removed"], json!(3));
        let remaining = storage.load_messages(12, "group", 1, 10, None);
        let ids: Vec<Value> = remaining["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].clone())
            .collect();
        assert_eq!(ids, vec![json!(5), json!(4)]);
        // 清理会清空消息指纹（JS `this.seen.msgs.clear()`），同一批数据重写会被全部计为写入
        let messages: Vec<Value> = (1..=5).map(|i| message(i, i * 10, "m")).collect();
        let again = storage.save_all(12, &json!({"messages": {"group:1": messages}}));
        assert_eq!(again["writes"], json!(5));
        assert_eq!(storage.load_messages(12, "group", 1, 10, None)["data"].as_array().unwrap().len(), 5);
    }

    #[test]
    fn clear_all_and_clean_all_messages_remove_rows() {
        let (_dir, mut storage) = open("clear");
        storage.save_all(13, &json!({
            "messages": {"group:1": [message(1, 1, "a")], "user:2": [message(2, 2, "b")]}
        }));
        assert_eq!(storage.clean_all_messages(13)["removed"], json!(2));
        assert_eq!(storage.load_messages(13, "group", 1, 10, None)["data"].as_array().unwrap().len(), 0);
        storage.save_all(13, &json!({"messages": {"group:1": [message(3, 3, "c")]}}));
        assert_eq!(storage.clear_all_messages()["removed"], json!(1));
        assert_eq!(storage.load_messages(13, "group", 1, 10, None)["data"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn clear_cache_rejects_anonymous_uid_and_deletes_legacy_file() {
        let (dir, mut storage) = open("clear-cache");
        assert_eq!(storage.clear_cache(0)["error"], json!("未登录，无法清理缓存"));
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let legacy = data_dir.join("21.7c");
        std::fs::write(&legacy, "{}").unwrap();
        assert_eq!(storage.clear_cache(21)["success"], json!(true));
        assert!(!legacy.exists());
    }

    #[test]
    fn data_subdir_and_cache_size_cover_wal_and_legacy_files() {
        let (dir, mut storage) = open("cache-size");
        storage.save_all(14, &json!({"messages": {"group:1": [message(1, 1, "a")]}}));
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(data_dir.join("nested")).unwrap();
        std::fs::write(data_dir.join("nested").join("x"), vec![0u8; 1024]).unwrap();
        assert!(data_subdir_bytes(dir.path()) >= 1024);
        assert!(cache_size(dir.path()) >= 1024 + 4096); // 至少主库页大小
    }

    #[test]
    fn storage_without_open_returns_not_ready_errors_instead_of_panicking() {
        let dir = TempDir::new("not-ready");
        let mut storage = Storage {
            data_dir: dir.path().to_path_buf(),
            db_path: dir.path().join("data.db"),
            db: None,
            seen: Seen::default(),
        };
        assert_eq!(storage.save_all(1, &json!({}))["error"], json!("db not ready"));
        assert_eq!(storage.load_convos(1)["error"], json!("db not ready"));
        assert_eq!(storage.load_messages(1, "group", 1, 10, None)["error"], json!("db not ready"));
        assert_eq!(storage.load_prefs(1)["error"], json!("db not ready"));
        assert_eq!(storage.export_all(1)["error"], json!("db not ready"));
        assert_eq!(storage.import_all(1, &json!({}))["error"], json!("db not ready"));
        assert_eq!(storage.kv_get("x")["error"], json!("db not ready"));
        assert_eq!(storage.kv_set("x", "1")["error"], json!("db not ready"));
        assert_eq!(storage.clean_messages(1, 10)["error"], json!("db not ready"));
        assert_eq!(storage.checkpoint()["error"], json!("db not ready"));
    }

    #[test]
    fn drop_stale_removes_all_three_database_files() {
        let (dir, mut storage) = open("drop-stale");
        storage.save_all(15, &json!({"messages": {"group:1": [message(1, 1, "a")]}}));
        storage.close();
        assert!(dir.path().join("data.db").exists());
        drop_stale(&dir.path().join("data.db"));
        for suffix in ["", "-wal", "-shm"] {
            let mut path = dir.path().join("data.db").as_os_str().to_owned();
            path.push(suffix);
            assert!(!PathBuf::from(path).exists());
        }
        // 不存在的库不会被误判为 stale
        assert!(!is_stale(&dir.path().join("data.db")));
    }

    #[test]
    fn save_messages_and_save_convos_and_save_prefs_are_usable_standalone() {
        let (_dir, mut storage) = open("incremental");
        assert_eq!(
            storage.save_convos(16, &json!([{"kind":"user","cid":1,"meta":{"name":"U"}}]))["count"],
            json!(1)
        );
        assert_eq!(
            storage.save_messages(16, "user", 1, &json!([message(1, 1, "a")]))["count"],
            json!(1)
        );
        assert_eq!(storage.save_prefs(16, &json!({"theme":"x"}))["writes"], json!(1));
        assert_eq!(storage.load_messages(16, "user", 1, 10, None)["data"].as_array().unwrap().len(), 1);
        // 空数组/空对象不报错
        assert_eq!(storage.save_convos(16, &json!([]))["count"], json!(0));
        assert_eq!(storage.save_messages(16, "user", 1, &json!([]))["count"], json!(0));
    }
}
