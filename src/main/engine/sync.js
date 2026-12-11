'use strict';

// 同步算法纯函数层：与 5.0.0 引擎 web-engine.js 的
// collectTargetChanges / pullTarget 语义一致。这里不碰网络、不碰状态对象，便于在纯 Node 下单测。
//
// 设计文档 §3.2 / §3.3：
// - collectChanges：target-times → 变更列表（fresh = 没有基线，只登记不拉历史）
// - filterSince / mergeChats / maxSendTime：拉回消息的过滤、按 id 去重、send_time 升序

const { chatSendTime, baselineKey, parseBaselineKey } = require('./constants');

/** 某个 target 的时间基线 key（'u:1' / 'g:2'） */
function keyOf(kind, id) {
  return baselineKey(kind, id);
}

/**
 * 变更判定（design §3.2）：
 * - id<=0 || sec<=0 跳过；
 * - sec < prev：过期响应，忽略；
 * - sec === prev：seed / prev===0 / 本秒已补拉过（sameSecond[key]===sec）→ 忽略，否则记 sameSecond 并产变更；
 * - sec > prev：seed 只登记基线不产变更，否则产变更（fresh=prev===0）。
 *
 * @param {object} p
 * @param {Map<string, number>} p.lastSendTimes
 * @param {Map<string, number>} p.sameSecond
 * @param {object} p.users /chat/target-times 的 users 对象
 * @param {object} p.groups /chat/target-times 的 groups 对象
 * @param {boolean} [p.seed] 是否只登记基线（首爬时 hadBaselines=false 用）
 * @returns {Array<{kind:string,id:number,key:string,sec:number,fresh:boolean}>}
 */
function collectChanges({ lastSendTimes, sameSecond, users, groups, seed = false }) {
  const changes = [];
  const apply = (raw, kind) => {
    if (!raw || typeof raw !== 'object') return;
    for (const rawKey of Object.keys(raw)) {
      const id = Number(rawKey);
      const sec = Number(raw[rawKey]) || 0;
      if (!(id > 0) || !(sec > 0)) continue;
      const key = keyOf(kind, id);
      const prev = Number(lastSendTimes.get(key)) || 0;
      if (sec < prev) continue; // 服务端时间回退/过期响应
      if (sec === prev) {
        if (seed || prev === 0 || sameSecond.get(key) === sec) continue;
        // 同一秒内又来了新消息：每个目标每秒只补拉一次
        sameSecond.set(key, sec);
        changes.push({ kind, id, key, sec, fresh: false });
        continue;
      }
      if (seed) {
        lastSendTimes.set(key, sec);
        continue;
      }
      changes.push({ kind, id, key, sec, fresh: prev === 0 });
    }
  };
  apply(users, 'user');
  apply(groups, 'group');
  return changes;
}

/** 只保留 send_time >= since 的消息；同秒消息全部保留 */
function filterSince(chats, since) {
  const base = Number(since) || 0;
  if (!base) return Array.isArray(chats) ? chats.slice() : [];
  const out = [];
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (chatSendTime(chat) >= base) out.push(chat);
  }
  return out;
}

/** 消息 id（OJ 用 id，兼容 chat_id 字段） */
function chatId(chat) {
  const id = Number(chat && (chat.id != null ? chat.id : chat.chat_id));
  return Number.isFinite(id) ? id : 0;
}

/**
 * 按 id 去重 + send_time 升序。
 * @returns {Array<object>}
 */
function mergeChats(lists) {
  const seen = new Set();
  const out = [];
  for (const list of Array.isArray(lists) ? lists : [lists]) {
    for (const chat of Array.isArray(list) ? list : []) {
      const id = chatId(chat);
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      out.push(chat);
    }
  }
  out.sort((a, b) => chatSendTime(a) - chatSendTime(b));
  return out;
}

/** 消息集合里的最大 send_time（秒），空返回 0 */
function maxSendTime(chats) {
  let max = 0;
  for (const chat of Array.isArray(chats) ? chats : []) {
    const t = chatSendTime(chat);
    if (t > max) max = t;
  }
  return max;
}

/** 去重（保留传入顺序），用于首爬流式去重 */
function takeNewChats(delivered, chats) {
  const out = [];
  for (const chat of Array.isArray(chats) ? chats : []) {
    const id = chatId(chat);
    if (id) {
      if (delivered.has(id)) continue;
      delivered.add(id);
    }
    out.push(chat);
  }
  return out;
}

/** /chat/info → target id 列表（friends / groups 数组） */
function extractTargetIds(infoRaw) {
  const root = infoRaw || {};
  const friends = Array.isArray(root.friends)
    ? root.friends
    : Array.isArray(root.user && root.user.friends)
      ? root.user.friends
      : [];
  const groups = Array.isArray(root.groups) ? root.groups : [];
  const userIds = [];
  const groupIds = [];
  for (const f of friends) {
    const id = Number(f && (f.id != null ? f.id : f.uid));
    if (id > 0) userIds.push(id);
  }
  for (const g of groups) {
    const id = Number(g && (g.id != null ? g.id : g.gid));
    if (id > 0) groupIds.push(id);
  }
  return { userIds, groupIds };
}

/**
 * 发送成功后从消息里推断会话对端 id（用于推进基线，避免目标时间轮询再拉一遍自己发的消息）。
 * - group：就是 target id；
 * - user：sender 是 self 则取 receiver，否则取 sender。
 */
function peerIdOf(chat, kind, targetId, selfUid) {
  if (kind === 'group') return Number(targetId) || 0;
  const sender = Number(chat && (chat.sender_id != null ? chat.sender_id : chat.sender));
  const receiver = Number(chat && (chat.receiver_id != null ? chat.receiver_id : chat.receiver));
  if (Number(selfUid) && sender === Number(selfUid)) return receiver || Number(targetId) || 0;
  return sender || Number(targetId) || 0;
}

/** Map<'u:1',sec> → {1:sec}（snapshot 的 lastSendTimes.user 形状） */
function splitBaselines(lastSendTimes) {
  const user = {};
  const group = {};
  for (const [key, sec] of lastSendTimes instanceof Map ? lastSendTimes : Object.entries(lastSendTimes || {})) {
    const parsed = parseBaselineKey(key);
    if (!parsed) continue;
    if (parsed.kind === 'group') group[parsed.id] = Number(sec) || 0;
    else user[parsed.id] = Number(sec) || 0;
  }
  return { user, group };
}

/** 把 {u:1,...} / {g:2,...} 恢复进 Map（用于 restore baselines） */
function mergeBaselinesInto(maps, saved) {
  const { lastSendTimes, sameSecond } = maps;
  const put = (raw, kind) => {
    if (!raw || typeof raw !== 'object') return;
    for (const rawKey of Object.keys(raw)) {
      const id = Number(rawKey);
      const sec = Number(raw[rawKey]) || 0;
      if (id > 0 && sec > 0) lastSendTimes.set(keyOf(kind, id), sec);
    }
  };
  put(saved && saved.lastSendTimesUser, 'user');
  put(saved && saved.lastSendTimesGroup, 'group');
  put(saved && saved.sameSecondUser, 'user');
  put(saved && saved.sameSecondGroup, 'group');
  return maps;
}

module.exports = {
  keyOf,
  collectChanges,
  filterSince,
  chatId,
  mergeChats,
  maxSendTime,
  takeNewChats,
  extractTargetIds,
  peerIdOf,
  splitBaselines,
  mergeBaselinesInto,
};
