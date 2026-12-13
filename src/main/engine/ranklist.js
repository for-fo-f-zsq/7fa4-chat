'use strict';

// 排行榜 HTML 解析（无 DOM）：与 5.0.0 引擎 web-engine.js parseRanklist 字段一致。
//
// 渲染端 consumers（src/renderer/src/utils/users.js:274-297）只消费：
//   { success:true, users:[{uid,username,nickname,grade,score,realname,seat}], page, hasNext }
// 所以字段名按 web-engine 的解析结果输出（rating/rank 由渲染端在 applyRanklistRow 里兼容，
// 这里同时输出 rating/rank 以便逐字段对照）。

const USER_LINK_RE = /href=["']\/user\/(\d+)["']/i;
const LOGIN_PAGE_RE = /请登录后继续|请先登录|name=["']username["']|name=["']password["']|\/login\?url=/i;
const NEXT_PAGE_LINK_RE = /<a\b[^>]*>[^<]*(?:下一页|\bnext\b)[^<]*<\/a>/i;

function stripTags(html) {
  return String(html).replace(/<[^>]*>/g, '');
}

/** 极简 HTML 实体解码（&amp; &lt; &gt; &quot; &#39; &nbsp;） */
function decodeEntities(text) {
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function cellText(row, className) {
  const re = new RegExp(`<td[^>]*class=["'][^"']*\\b${className}\\b[^"']*["'][^>]*>([\\s\\S]*?)<\\/td>`, 'i');
  const m = row.match(re);
  return m ? decodeEntities(stripTags(m[1])) : '';
}

/**
 * @param {string} html /ranklist 页面
 * @param {number} page 页码（1 起）
 * @returns {{users:Array<object>, hasNext:boolean} | {error:{code:string,message:string}}}
 */
function parseRanklist(html, page) {
  const text = String(html || '');
  const pageNum = Math.max(1, Number(page) || 1);

  const hasUserLink = /\/user\/\d+/.test(text);
  // 未登录：OJ 返回登录页（含登录表单或「请登录后继续」）
  if (!hasUserLink && LOGIN_PAGE_RE.test(text)) {
    return { error: { code: 'session_invalid', message: '排行榜需要登录' } };
  }

  const users = [];
  const rows = text.split(/<tr[\s>]/i).slice(1);
  for (const row of rows) {
    const m = row.match(USER_LINK_RE);
    if (!m) continue;
    const uid = Number(m[1]);
    if (!(uid > 0)) continue;
    const username = cellText(row, 'username');
    const nickname = cellText(row, 'nickname');
    if (!username && !nickname) continue;
    const grade = cellText(row, 'grade');
    const scoreText = cellText(row, 'score');
    const ratingText = cellText(row, 'rating');
    const rankText = cellText(row, 'rank');
    const realname = cellText(row, 'realname');
    users.push({
      uid,
      username,
      nickname,
      realname,
      grade,
      score: Number(scoreText) || 0,
      rating: Number(ratingText || scoreText) || 0,
      rank: Number(rankText) || users.length + 1,
      seat: cellText(row, 'seat'),
    });
  }

  // 分页判定：pager 出现 page=N+1 或可点击的「下一页」链接即认为还有；忽略 disabled 按钮。
  const hasNext = new RegExp(`[?&]page=${pageNum + 1}(?:[^0-9]|$)`).test(text)
    || NEXT_PAGE_LINK_RE.test(text);

  return { users, hasNext };
}

module.exports = { parseRanklist, decodeEntities, stripTags };
