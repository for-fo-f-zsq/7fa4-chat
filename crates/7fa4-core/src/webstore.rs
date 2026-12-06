//! 主窗 localStorage 跨 origin 迁移（B1 阶段）：旧 origin 的键值落盘，新 origin 启动时
//! 由初始化脚本在 document-start 恢复。仅在主窗切到 `tauri://` 后才真正生效（B3）。
//!
//! 迁移清单与依据：`docs/TAURI-B-PLAN.md` §1（`7fa4_logined`/`7fa4_self`/`7fa4_last_uid`/
//! `7fa4_conn_history_v1`/`7fa4_setting`/`md_tool_scroll_sync`）。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const STORE_FILE: &str = "webstore.json";

/// 允许迁移的键（白名单，避免把第三方脚本的键也搬走）。
pub const MIGRATED_KEYS: [&str; 14] = [
    "7fa4_logined",
    "7fa4_self",
    "7fa4_last_uid",
    "7fa4_conn_history_v1",
    "7fa4_setting",
    "7fa4_emoji_picker_h",
    "md_tool_scroll_sync",
    "welcome-seen",
    "onboarding-seen",
    "announcement-seen-version",
    "tools-manifest-cache-v1",
    "tools-installed-cache-v1",
    "7fa4-tool-calculator-history-v1",
    "7fa4-timer-v1",
];

/// 判断 localStorage 键是否属于允许迁移的业务键（白名单 + 业务前缀）。
pub fn is_migrated_key(key: &str) -> bool {
    MIGRATED_KEYS.contains(&key)
        || key.starts_with("7fa4_")
        || key.starts_with("7fa4-")
        || key.starts_with("emoji_")
        || key.starts_with("calc_")
        || key.starts_with("timer_")
        || key.starts_with("tools-")
}

/// 落盘文件：`<data_dir>/webstore.json`。
pub fn path(data_dir: &Path) -> PathBuf {
    data_dir.join(STORE_FILE)
}

/// 读出已落盘的键值（只含白名单键；文件损坏/不存在都返回空表）。
pub fn load(data_dir: &Path) -> BTreeMap<String, String> {
    std::fs::read(path(data_dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<BTreeMap<String, String>>(&bytes).ok())
        .map(|map| {
            map.into_iter()
                .filter(|(key, _)| is_migrated_key(key.as_str()))
                .collect()
        })
        .unwrap_or_default()
}

/// 合并写入（只接受白名单键）；返回最终键数量。原子写：先写 `.tmp` 再 rename。
pub fn merge_save(data_dir: &Path, incoming: &BTreeMap<String, String>) -> Result<usize, String> {
    let mut merged = load(data_dir);
    for (key, value) in incoming {
        if is_migrated_key(key.as_str()) {
            merged.insert(key.clone(), value.clone());
        }
    }
    let json = serde_json::to_vec_pretty(&merged).map_err(|err| format!("序列化失败: {err}"))?;
    std::fs::create_dir_all(data_dir).map_err(|err| format!("建目录失败: {err}"))?;
    let target = path(data_dir);
    let temp = target.with_extension("json.tmp");
    std::fs::write(&temp, &json).map_err(|err| format!("写临时文件失败: {err}"))?;
    std::fs::rename(&temp, &target).map_err(|err| format!("替换文件失败: {err}"))?;
    Ok(merged.len())
}

/// 生成 document-start 恢复脚本；没有可迁移数据时返回空串。
pub fn restore_script(data_dir: &Path) -> String {
    let stored = load(data_dir);
    if stored.is_empty() {
        return String::new();
    }
    let pairs: Vec<(&str, &str)> = stored
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    let Ok(json) = serde_json::to_string(&pairs) else {
        return String::new();
    };
    format!(
        "(function(){{try{{var d={json};for(var i=0;i<d.length;i++){{try{{localStorage.setItem(d[i][0],d[i][1])}}catch(e){{}}}}}}catch(e){{}}}})();"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("7fa4-webstore-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn merge_save_filters_keys_and_persists() {
        let dir = temp_dir("merge");
        let mut incoming = BTreeMap::new();
        incoming.insert("7fa4_self".to_string(), "{\"id\":991}".to_string());
        incoming.insert("evil".to_string(), "x".to_string());
        assert_eq!(merge_save(&dir, &incoming).unwrap(), 1);

        let stored = load(&dir);
        assert_eq!(stored.get("7fa4_self").map(String::as_str), Some("{\"id\":991}"));
        assert!(!stored.contains_key("evil"));

        let mut more = BTreeMap::new();
        more.insert("7fa4_last_uid".to_string(), "991".to_string());
        more.insert("7fa4-timer-v1".to_string(), "{}".to_string());
        more.insert("emoji_recent".to_string(), "[]".to_string());
        assert_eq!(merge_save(&dir, &more).unwrap(), 4);
        assert_eq!(load(&dir).len(), 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_script_is_empty_without_data_and_contains_pairs_after_save() {
        let dir = temp_dir("script");
        assert!(restore_script(&dir).is_empty());

        let mut incoming = BTreeMap::new();
        incoming.insert("7fa4_logined".to_string(), "1".to_string());
        merge_save(&dir, &incoming).unwrap();
        let script = restore_script(&dir);
        assert!(script.contains("localStorage.setItem"));
        assert!(script.contains("7fa4_logined"));
        assert!(script.contains("\"1\""));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
