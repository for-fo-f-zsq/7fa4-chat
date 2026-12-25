'use strict';

// 主进程 JS 引擎的常量与小工具。
//
// 语义来源：
// - .tmp/engine-p1-design.md §3（行为规范）
// - 5.0.0 渲染端引擎实现（迁移后 src/renderer/src/engine/web-engine.js）
// 数值与 5.0.0 引擎一致，渲染端的连接状态/退避直接消费它们。

const BASE_URL = 'https://jx.7fa4.cn:8888';

// ---- 轮询 / 退避（与 web-engine.js 一致） ----
const DEFAULT_POLL_MS = 1000;
const POLL_MIN_MS = 200;
const POLL_MAX_MS = 60000;
const HIDDEN_POLL_MS = 10000; // 窗口隐藏时降频下限
const FAILED_POLL_MS = 10000; // 连续失败 >= FAIL_COUNT_THRESHOLD 后的退避间隔
const FAIL_COUNT_THRESHOLD = 3; // 连续失败 3 次视为离线

// ---- 周期刷新：每轮 target-times + notices，info / 用户列表每 5 轮，token 每 15s ----
const INFO_EVERY_ROUNDS = 5;
const TOKEN_INTERVAL_MS = 15000;
const NOTICES_EVERY_ROUNDS = 1;
const DEFAULT_TIME_LIMIT = 2400;

// ---- 拉取预算（增量/首爬策略） ----
const DEFAULT_TAKE = 10; // oj-fetch-chats 默认条数
const PAGE_TAKE = 100; // 翻页/首爬每页条数
const FRESH_TAKE = 100; // fresh 会话单页拉取条数
const MAX_PAGES = 200; // 单次翻页上限
const MAX_PULLS_PER_TICK = 8; // 单轮 tick 最多真正拉取的会话数
const INCR_TAKE_START = 5; // 增量起始条数
const INCR_TAKE_MAX = 16; // 增量后续页条数
const INCR_MAX_PAGES = 4; // 增量单会话最多翻几页
const BACKFILL_BUDGET = 3; // backfill_step 每轮追平会话数
const BASELINES_SAVE_EVERY_ROUNDS = 10; // 每 N 轮 tick 落一次基线
const MAX_MSG_LENGTH = 102400; // 发送内容上限（字节）

// ---- 网络超时 ----
const REQUEST_TIMEOUT_MS = 20000;
const SEND_TIMEOUT_MS = 60000;
const RANKLIST_TIMEOUT_MS = 20000;
const IMAGE_TIMEOUT_MS = 20000;
const IMAGE_MAX_BYTES = 16 * 1024 * 1024;

// ---- 自动重登冷却 ----
const RELOGIN_COOLDOWN_MS = 10 * 60 * 1000;
const RELOGIN_REJECT_COOLDOWN_MS = 30 * 60 * 1000;
const LOGIN_ERR_UNKNOWN = -1;
const LOGIN_ERR_NETWORK = -2;
const LOGIN_ERR_MESSAGE = -3;
const PASSWORD_SALT = 'syzoj2_xxx'; // 与服务端登录约定一致

// ---- 持久化（design §3.9：只存 baseline/snapshot/seq，消息由渲染端唯一写入） ----
const BASELINES_KV_PREFIX = 'engine-baselines:'; // +uid
const BASELINES_VERSION = 1;
const ENGINE_SEQ_KV_KEY = 'engine-seq';
const SEQ_SAVE_EVERY = 50;

// ---- 与渲染端 bridge.js ENGINE_EVENT_NAMES 严格一致的 10 个事件 ----
const EVENT_NAMES = [
  'oj-status',
  'oj-info',
  'oj-chats',
  'oj-initial-done',
  'oj-token',
  'oj-times',
  'oj-notices',
  'oj-notice-updated',
  'oj-relogin',
  'oj-error',
];

/** 轮询间隔归一到 [200, 60000]，非法值回落 1000 */
function normalizePoll(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_MS;
  return Math.max(POLL_MIN_MS, Math.min(POLL_MAX_MS, Math.floor(n)));
}

/** 周期任务是否到期（last 为 null 视为从未执行；design §3.6） */
function isDue(last, interval, nowMs) {
  return last == null || nowMs - last >= interval;
}

/** OJ 消息的发送时间（秒），异常返回 0 */
function chatSendTime(chat) {
  const t = Number(chat && (chat.send_time || chat.time));
  return Number.isFinite(t) ? t : 0;
}

/** 毫秒时间戳 → /chat/chat 的 end_time 秒参数（floor(ms/1000)+1，覆盖当前秒） */
function endTimeSeconds(ms) {
  const n = Number(ms);
  return Math.floor(Math.max(0, Number.isFinite(n) ? n : 0) / 1000) + 1;
}

/** 会话 kind → 事件里的 kind（send_user 归并到 user） */
function eventKindOf(kind) {
  return kind === 'group' ? 'group' : 'user';
}

function isGroupKind(kind) {
  return kind === 'group';
}

function isUserKind(kind) {
  return kind === 'user' || kind === 'send_user';
}

/** 基线 key："u:<id>" / "g:<id>"（与 5.0.0 引擎一致） */
function baselineKey(kind, id) {
  return (kind === 'group' ? 'g:' : 'u:') + String(id);
}

/** 基线 key → {kind,id}；非法返回 null */
function parseBaselineKey(key) {
  const m = /^([ug]):(\d+)$/.exec(String(key || ''));
  if (!m) return null;
  return { kind: m[1] === 'g' ? 'group' : 'user', id: Number(m[2]) };
}

module.exports = {
  BASE_URL,
  DEFAULT_POLL_MS,
  POLL_MIN_MS,
  POLL_MAX_MS,
  HIDDEN_POLL_MS,
  FAILED_POLL_MS,
  FAIL_COUNT_THRESHOLD,
  INFO_EVERY_ROUNDS,
  TOKEN_INTERVAL_MS,
  NOTICES_EVERY_ROUNDS,
  DEFAULT_TIME_LIMIT,
  DEFAULT_TAKE,
  PAGE_TAKE,
  FRESH_TAKE,
  MAX_PAGES,
  MAX_PULLS_PER_TICK,
  INCR_TAKE_START,
  INCR_TAKE_MAX,
  INCR_MAX_PAGES,
  BACKFILL_BUDGET,
  BASELINES_SAVE_EVERY_ROUNDS,
  MAX_MSG_LENGTH,
  REQUEST_TIMEOUT_MS,
  SEND_TIMEOUT_MS,
  RANKLIST_TIMEOUT_MS,
  IMAGE_TIMEOUT_MS,
  IMAGE_MAX_BYTES,
  RELOGIN_COOLDOWN_MS,
  RELOGIN_REJECT_COOLDOWN_MS,
  LOGIN_ERR_UNKNOWN,
  LOGIN_ERR_NETWORK,
  LOGIN_ERR_MESSAGE,
  PASSWORD_SALT,
  BASELINES_KV_PREFIX,
  BASELINES_VERSION,
  ENGINE_SEQ_KV_KEY,
  SEQ_SAVE_EVERY,
  EVENT_NAMES,
  normalizePoll,
  isDue,
  chatSendTime,
  endTimeSeconds,
  eventKindOf,
  isGroupKind,
  isUserKind,
  baselineKey,
  parseBaselineKey,
};
