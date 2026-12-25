// Shared pure-ESM protocol contract for Web & Android engines.
// Aligned with src/main/engine/constants.js (plus 'oj-times' for lightweight list ordering).

export const EVENT_NAMES = [
  'oj-status',
  'oj-info',
  'oj-chats',
  'oj-times',
  'oj-initial-done',
  'oj-token',
  'oj-notices',
  'oj-notice-updated',
  'oj-relogin',
  'oj-error',
]

export const RPC_METHODS = [
  'oj-start',
  'oj-stop',
  'oj-set-visibility',
  'oj-set-active',
  'oj-set-poll-interval',
  'oj-login',
  'oj-logout',
  'oj-snapshot',
  'oj-info',
  'oj-fetch-chats',
  'oj-send',
  'oj-send-token-refresh',
  'oj-notices-fetch',
  'oj-notice-set',
  'oj-reconnect',
  'oj-ranklist',
  'oj-group-action',
  'oj-friends',
  'oj-users',
  'oj-upload-file',
  'oj-edit-profile',
  'image-proxy',
  'webstore-export',
]

export const LIMITS = {
  BASE_URL: 'https://jx.7fa4.cn:8888',

  // Polling & backoff
  DEFAULT_POLL_MS: 1000,
  POLL_MIN_MS: 200,
  POLL_MAX_MS: 60000,
  HIDDEN_POLL_MS: 10000,
  FAILED_POLL_MS: 10000,
  FAIL_COUNT_THRESHOLD: 3,

  // Periodic refresh cadence
  INFO_EVERY_ROUNDS: 5,
  TOKEN_INTERVAL_MS: 15000,
  NOTICES_EVERY_ROUNDS: 2,
  DEFAULT_TIME_LIMIT: 2400,

  // Pull budgets
  DEFAULT_TAKE: 10,
  PAGE_TAKE: 100,
  FRESH_TAKE: 100,
  INITIAL_TAKE: 100,
  WEB_INITIAL_TAKE: 10,
  WEB_PULL_TAKE: 16,
  WEB_PULL_MAX_PAGES: 2,
  MAX_PAGES: 200,
  MAX_PULLS_PER_TICK: 8,
  INCR_TAKE_START: 5,
  INCR_TAKE_MAX: 16,
  INCR_MAX_PAGES: 4,
  BACKFILL_BUDGET: 3,
  BASELINES_SAVE_EVERY_ROUNDS: 10,
  MAX_MSG_LENGTH: 102400,

  // Network timeouts & size caps
  REQUEST_TIMEOUT_MS: 20000,
  SEND_TIMEOUT_MS: 60000,
  RANKLIST_TIMEOUT_MS: 20000,
  IMAGE_TIMEOUT_MS: 20000,
  IMAGE_MAX_BYTES: 16 * 1024 * 1024,
  INFO_REFRESH_DEBOUNCE_MS: 600,

  // Persistence
  BASELINES_KV_PREFIX: 'engine-baselines:',
  BASELINES_VERSION: 1,
  ENGINE_SEQ_KV_KEY: 'engine-seq',
  SEQ_SAVE_EVERY: 50,
}

const textEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null

/** Normalize polling interval into [POLL_MIN_MS, POLL_MAX_MS]. */
export function normalizePoll(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return LIMITS.DEFAULT_POLL_MS
  return Math.max(LIMITS.POLL_MIN_MS, Math.min(LIMITS.POLL_MAX_MS, Math.floor(n)))
}

/** Whether a periodic task is due (null/undefined means never executed). */
export function isDue(last, interval, nowMs) {
  return last == null || nowMs - last >= interval
}

/** Chat message send timestamp in seconds, or 0 if invalid. */
export function chatSendTime(chat) {
  const t = Number(chat && (chat.send_time || chat.time))
  return Number.isFinite(t) ? t : 0
}

/** Millisecond timestamp -> /chat/chat end_time parameter in seconds (floor(ms/1000)+1). */
export function endTimeSeconds(ms) {
  const n = Number(ms)
  return Math.floor(Math.max(0, Number.isFinite(n) ? n : 0) / 1000) + 1
}

/** Conversation kind -> event kind (merges send_user into user). */
export function eventKindOf(kind) {
  return kind === 'group' ? 'group' : 'user'
}

export function isGroupKind(kind) {
  return kind === 'group'
}

export function isUserKind(kind) {
  return kind === 'user' || kind === 'send_user'
}

/** Baseline key: "u:<id>" or "g:<id>". */
export function baselineKey(kind, id) {
  return (kind === 'group' ? 'g:' : 'u:') + String(id)
}

/** Parse baseline key -> { kind, id } or null. */
export function parseBaselineKey(key) {
  const m = /^([ug]):(\d+)$/.exec(String(key || ''))
  if (!m) return null
  return { kind: m[1] === 'g' ? 'group' : 'user', id: Number(m[2]) }
}

/** Compute UTF-8 byte length using TextEncoder (no Node Buffer dependency). */
export function utf8ByteLength(str) {
  const s = String(str ?? '')
  if (textEncoder) return textEncoder.encode(s).length
  // Pure JS UTF-8 byte length fallback
  let bytes = 0
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      i += 1
      bytes += 4
    } else bytes += 3
  }
  return bytes
}
