//! `/ranklist` HTML 抓取与解析（P5-a）：零依赖手写 parser，语义对齐渲染层
//! `src/utils/users.js:192-281` 的慢爬逻辑。
//!
//! 只依赖表格里的稳定结构：`tbody tr` 与 `td.cell.{username,nickname,uid,graduate_year}`
//! （另外兼容可选的 `realname` / `score`、`rating` 单元格），不依赖列顺序与表头文案。
//! 未登录时 OJ 会返回 200 + 「请登录后继续」错误页（真实样例见
//! `tests/fixtures/ranklist_page1.html`），这里显式识别为 [`OjError::SessionInvalid`]。

use serde_json::{json, Value};

use super::client::ApiClient;
use super::OjError;

/// 排行榜路径；分页参数 `page` 从 1 开始（越界页会被服务端钳制到最后一页）。
pub const RANKLIST_PATH: &str = "/ranklist";
/// 未登录错误页里的稳定文案（`<title>错误 - 7FA4</title>` + 「请登录后继续。」）。
const LOGIN_PAGE_MARKER: &str = "请登录后继续";
/// 兜底标记：页面里出现跳登录链接（`/login?url=...`）。
const LOGIN_LINK_MARKER: &str = "/login?url=";

/// 单页排行榜条目：字段对齐渲染层 `store.users` 的展示字段（`realname` 以本地库优先，
/// 这里只在 OJ 表格带该列时填充）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RanklistUser {
    /// OJ 用户 id（来自 `td.cell.username a[href="/user/<uid>"]`）。
    pub uid: i64,
    /// OJ 登录名（来自 `td.cell.uid` 文本，与渲染层变量命名一致）。
    pub username: String,
    /// 昵称（来自 `td.cell.nickname` 文本）。
    pub nickname: String,
    /// 真实姓名（可选列 `td.cell.realname`；OJ 默认没有）。
    pub realname: String,
    /// 年级（来自 `td.cell.graduate_year` 文本）。
    pub grade: String,
    /// 分数/rating（可选列；OJ 没渲染时省略）。
    pub score: Option<String>,
}

impl RanklistUser {
    /// RPC 返回用的 JSON 形状（task-28 约定 + 渲染层需要的 `nickname`）。
    pub fn to_json(&self) -> Value {
        let mut value = json!({
            "uid": self.uid,
            "username": self.username,
            "realname": self.realname,
            "nickname": self.nickname,
            "grade": self.grade,
        });
        if let Some(score) = &self.score {
            value["score"] = json!(score);
        }
        value
    }
}

/// 一页排行榜（`page` 原样回传，便于渲染层做分页游标）。
#[derive(Clone, Debug, Default)]
pub struct RanklistPage {
    pub page: u32,
    pub users: Vec<RanklistUser>,
}

/// 拉取并解析一页 `/ranklist?page=N`。
///
/// - 未登录/会话过期（200 + 登录错误页）→ [`OjError::SessionInvalid`]；
/// - HTML 不含排行表格 → [`OjError::Json`]（RPC 侧映射为 `bad_response`）；
/// - 合法空页（`tbody` 存在但无有效行）→ 空 `users`。
pub async fn fetch_ranklist_page(client: &ApiClient, page: u32) -> Result<RanklistPage, OjError> {
    let page = page.max(1);
    let html = client
        .get_text(RANKLIST_PATH, &[("page", page.to_string())])
        .await?;
    if looks_like_login_page(&html) {
        return Err(OjError::SessionInvalid);
    }
    Ok(RanklistPage {
        page,
        users: parse_users(&html)?,
    })
}

/// 未登录错误页判定（「请登录后继续」或 `/login?url=`）。
pub fn looks_like_login_page(html: &str) -> bool {
    html.contains(LOGIN_PAGE_MARKER) || html.contains(LOGIN_LINK_MARKER)
}

/// 解析已拿到的 HTML（单元测试 / 离线 fixture 用）。
pub fn parse_ranklist_html(html: &str, page: u32) -> Result<RanklistPage, OjError> {
    if looks_like_login_page(html) {
        return Err(OjError::SessionInvalid);
    }
    Ok(RanklistPage {
        page,
        users: parse_users(html)?,
    })
}

/// 解析 `tbody` 里的有效行；找不到 `tbody` 视为响应不是排行榜页。
fn parse_users(html: &str) -> Result<Vec<RanklistUser>, OjError> {
    let lower = html.to_ascii_lowercase();
    let Some(tbody_open) = find(&lower, "<tbody", 0) else {
        return Err(OjError::Json(
            "ranklist HTML 解析失败：未找到 tbody（响应可能不是排行榜页）".to_owned(),
        ));
    };
    let Some(content_start) = tag_end(&lower, tbody_open) else {
        return Err(OjError::Json("ranklist HTML 解析失败：tbody 起始标签不完整".to_owned()));
    };
    let Some(tbody_close) = find(&lower, "</tbody>", content_start) else {
        return Err(OjError::Json("ranklist HTML 解析失败：tbody 未闭合".to_owned()));
    };

    let mut users = Vec::new();
    let mut pos = content_start;
    while let Some(tr_open) = find(&lower, "<tr", pos) {
        if tr_open >= tbody_close {
            break;
        }
        let Some(row_start) = tag_end(&lower, tr_open) else {
            break;
        };
        let Some(row_close) = find(&lower, "</tr>", row_start) else {
            break;
        };
        if let Some(user) = parse_row(html, &lower, row_start, row_close) {
            users.push(user);
        }
        pos = row_close + "</tr>".len();
    }
    Ok(users)
}

/// 中间态的单元格文本（一次遍历收齐，避免重复扫行）。
#[derive(Default)]
struct Cells {
    username: String,
    nickname: String,
    uid: String,
    grade: String,
    realname: String,
    score: Option<String>,
    link_uid: Option<i64>,
}

/// 解析一行；无 `/user/<uid>` 链接、或用户名与昵称都空时跳过（与渲染层一致）。
fn parse_row(html: &str, lower: &str, start: usize, end: usize) -> Option<RanklistUser> {
    let mut cells = Cells::default();
    let mut pos = start;
    while let Some(td_open) = find(lower, "<td", pos) {
        if td_open >= end {
            break;
        }
        let Some(td_close) = tag_end(lower, td_open) else {
            break;
        };
        let Some(cell_close) = find(lower, "</td>", td_close) else {
            break;
        };
        let attrs = &html[td_open + "<td".len()..td_close];
        let inner = &html[td_close + 1..cell_close];
        let class = attr_value(attrs, "class");
        if has_token(&class, "username") {
            cells.link_uid = link_uid(inner);
            cells.username = cell_text(inner);
        } else if has_token(&class, "nickname") {
            cells.nickname = cell_text(inner);
        } else if has_token(&class, "uid") {
            cells.uid = cell_text(inner);
        } else if has_token(&class, "graduate_year") {
            cells.grade = cell_text(inner);
        } else if has_token(&class, "realname") {
            cells.realname = cell_text(inner);
        } else if has_token(&class, "score") || has_token(&class, "rating") {
            let score = cell_text(inner);
            if !score.is_empty() {
                cells.score = Some(score);
            }
        }
        pos = cell_close + "</td>".len();
    }

    let uid = cells.link_uid?;
    if uid <= 0 {
        return None;
    }
    // `cell.username` 里的链接文本有时是展示名：作为 `realname` 兜底（旧渲染层用它填 realname），
    // 并在没有 `cell.uid` 列时退回它当登录名。
    if cells.realname.is_empty() {
        cells.realname = cells.username.clone();
    }
    if cells.uid.is_empty() {
        cells.uid = std::mem::take(&mut cells.username);
    }
    if cells.uid.is_empty() && cells.nickname.is_empty() {
        return None;
    }
    Some(RanklistUser {
        uid,
        username: cells.uid,
        nickname: cells.nickname,
        realname: cells.realname,
        grade: cells.grade,
        score: cells.score,
    })
}

/// 从 `cell.username` 的 `<a href="/user/<uid>">` 里取 uid。
fn link_uid(fragment: &str) -> Option<i64> {
    let lower = fragment.to_ascii_lowercase();
    let anchor = find(&lower, "<a", 0)?;
    let gt = find(&lower, ">", anchor)?;
    let attrs = &fragment[anchor + "<a".len()..gt];
    let href = attr_value(attrs, "href");
    let path = href.split(['?', '#']).next().unwrap_or("");
    let segment = path.trim_end_matches('/').rsplit('/').next()?;
    segment.parse::<i64>().ok().filter(|uid| *uid > 0)
}

/// 取标签起始处（`<td`/`<tr`/`<tbody` 的索引）之后第一个 `>` 的位置。
fn tag_end(lower: &str, tag_start: usize) -> Option<usize> {
    find(lower, ">", tag_start)
}

/// 大小写不敏感的字节级查找（调用方已把 haystack 转小写；needle 必须小写）。
fn find(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    if from >= haystack.len() {
        return None;
    }
    haystack[from..].find(needle).map(|offset| from + offset)
}

/// 取属性值（`class="cell nickname"` / `href='/user/1'`），找不到返回空串。
fn attr_value(attrs: &str, name: &str) -> String {
    let lower = attrs.to_ascii_lowercase();
    let mut from = 0;
    while let Some(index) = find(&lower, name, from) {
        let boundary = index == 0 || !is_name_char(lower.as_bytes()[index - 1]);
        let mut cursor = index + name.len();
        cursor = skip_ascii_whitespace(&lower, cursor);
        if boundary && lower.as_bytes().get(cursor) == Some(&b'=') {
            cursor += 1;
            cursor = skip_ascii_whitespace(&lower, cursor);
            let Some(quote) = lower.as_bytes().get(cursor).copied() else {
                return String::new();
            };
            if quote == b'"' || quote == b'\'' {
                let value_start = cursor + 1;
                if let Some(offset) = lower[value_start..].find(quote as char) {
                    return attrs[value_start..value_start + offset].to_owned();
                }
                return String::new();
            }
            let value_end = lower[cursor..]
                .find(|ch: char| ch.is_ascii_whitespace() || ch == '>' || ch == '/')
                .map(|offset| cursor + offset)
                .unwrap_or(lower.len());
            return attrs[cursor..value_end].to_owned();
        }
        from = index + name.len();
    }
    String::new()
}

fn skip_ascii_whitespace(text: &str, mut cursor: usize) -> usize {
    while text.as_bytes().get(cursor) == Some(&b' ') {
        cursor += 1;
    }
    cursor
}

fn is_name_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'
}

/// class 里是否含某个独立 token。
fn has_token(class: &str, token: &str) -> bool {
    class
        .split_ascii_whitespace()
        .any(|item| item.eq_ignore_ascii_case(token))
}

/// 单元格文本：去标签、解 HTML 实体、折叠空白。
fn cell_text(fragment: &str) -> String {
    let mut out = String::with_capacity(fragment.len());
    let mut in_tag = false;
    for ch in fragment.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    decode_entities(&out)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// 解常见 HTML 实体（`&amp;` `&nbsp;` `&#x1F600;` `&#39;` 等），未知实体原样保留。
fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find('&') {
        out.push_str(&rest[..index]);
        let tail = &rest[index..];
        let Some(semi) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let entity = &tail[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => entity[1..]
                .parse::<u32>()
                .ok()
                .and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(ch) => {
                out.push(ch);
                rest = &tail[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOGGED_IN: &str = include_str!("../../tests/fixtures/ranklist_logged_in.html");
    const LOGIN_PAGE: &str = include_str!("../../tests/fixtures/ranklist_page1.html");

    #[test]
    fn parses_fields_by_cell_class() {
        let page = parse_ranklist_html(LOGGED_IN, 1).expect("登录态样例应能解析");
        assert_eq!(page.page, 1);
        // 第 4 行没有 /user/<uid> 链接 → 跳过，与渲染层一致。
        assert_eq!(page.users.len(), 3);

        let first = &page.users[0];
        assert_eq!(first.uid, 101);
        assert_eq!(first.username, "alice_l");
        assert_eq!(first.nickname, "Alice");
        assert_eq!(first.grade, "2024");
        assert_eq!(first.score.as_deref(), Some("1000"));
        // 没有显式 `cell.realname` 列时，用 `cell.username` 的链接文本作展示名兜底。
        assert_eq!(first.realname, "alice");

        // `&amp;` / `&nbsp;` 实体解码 + 空白折叠 + href 带尾斜杠。
        let second = &page.users[1];
        assert_eq!(second.uid, 102);
        assert_eq!(second.username, "bob_jr");
        assert_eq!(second.nickname, "Bob Jr.");

        // `td.cell.rating` 作为 score 兜底；`&#x1F600;` 数字实体解码。
        let third = &page.users[2];
        assert_eq!(third.uid, 103);
        assert_eq!(third.score.as_deref(), Some("😀 960"));
    }

    #[test]
    fn rpc_shape_omits_missing_score() {
        let user = RanklistUser {
            uid: 7,
            username: "u7".into(),
            nickname: "N".into(),
            realname: String::new(),
            grade: "2024".into(),
            score: None,
        };
        let value = user.to_json();
        assert_eq!(value["uid"], 7);
        assert_eq!(value["username"], "u7");
        assert_eq!(value["nickname"], "N");
        assert_eq!(value["grade"], "2024");
        assert!(value.get("score").is_none());
    }

    #[test]
    fn detects_real_unauth_login_page() {
        assert!(looks_like_login_page(LOGIN_PAGE));
        assert_eq!(
            parse_ranklist_html(LOGIN_PAGE, 1).unwrap_err(),
            OjError::SessionInvalid
        );
    }

    #[test]
    fn empty_tbody_is_valid_empty_page() {
        let html = "<table><tbody></tbody></table>";
        let page = parse_ranklist_html(html, 3).expect("空页应可解析");
        assert!(page.users.is_empty());
        assert_eq!(page.page, 3);
    }

    #[test]
    fn missing_tbody_is_bad_response() {
        let error = parse_ranklist_html("<html><body>not a ranklist</body></html>", 1)
            .expect_err("非排行榜页应报错");
        assert!(matches!(error, OjError::Json(_)));
    }

    #[test]
    fn decodes_basic_entities() {
        assert_eq!(decode_entities("a&amp;b&lt;c&gt;d&quot;e&#39;f"), "a&b<c>d\"e'f");
        assert_eq!(decode_entities("x&nbsp;y"), "x y");
        assert_eq!(decode_entities("100% &unknown;"), "100% &unknown;");
    }
}
