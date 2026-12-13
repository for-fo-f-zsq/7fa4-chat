// 渲染层通知策略的唯一实现处：会话标识、免打扰判断、通知内容/payload 构造与提示音。
// 只做「纯判断 + 纯构造」，不碰 IPC；真正发通知的路径在 composables/chat/useUnreadNotifications.js。
import { store } from '../store.js'

const NOTIF_FONT_SIZE_DEFAULT = 14

/** 上课时间免打扰 12 个内置时段（[start, end) 左闭右开，本地时间）。 */
export const CLASS_DND_RANGES = Object.freeze([
  Object.freeze(['07:25', '08:40']),
  Object.freeze(['08:50', '09:30']),
  Object.freeze(['09:55', '10:35']),
  Object.freeze(['10:45', '11:25']),
  Object.freeze(['11:35', '12:15']),
  Object.freeze(['14:00', '14:55']),
  Object.freeze(['15:05', '15:45']),
  Object.freeze(['16:00', '16:40']),
  Object.freeze(['16:50', '17:40']),
  Object.freeze(['18:30', '19:50']),
  Object.freeze(['20:00', '21:00']),
  Object.freeze(['21:10', '22:00']),
])

/** 是否处于任一内置上课时间段内。 */
export function isWithinClassDnd(now = new Date()) {
  return CLASS_DND_RANGES.some(([start, end]) => isWithinQuietHours(start, end, now))
}

/** 会话唯一键：所有免打扰/未读映射表都以它作为 key。 */
export function getConvoKey(pageType, pageId) {
  return `${pageType}_${pageId}`
}

/** 单个会话的「消息免打扰」始终生效，优先于全局 DND。 */
export function isConvoMuted(pageType, pageId) {
  return !!store.mutedConvos?.[getConvoKey(pageType, pageId)]
}

/**
 * 'HH:mm' → 当天第几分钟（0..1440）。
 * '<input type="time">' 带秒时会给出 'HH:MM:SS'，末段秒数直接丢弃；
 * '24:00' 是合法输入，语义为「当天结束」= 1440，否则像 22:00→24:00 这种时段会被判非法而静默失效。
 * 其它非法输入一律 null（调用方据此视为「未配置」，不能当成 0 点）。
 */
export function parseHHMM(str) {
  if (typeof str !== 'string') return null
  const m = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d)?$/.exec(str.trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h === 24 && mi === 0) return 24 * 60
  if (h > 23) return null
  return h * 60 + mi
}

/**
 * 是否落在 [start, end) 免打扰时段内。
 * 跨零点（22:00→07:00）自动识别；start === end 视为未配置，非法格式返回 false。
 */
export function isWithinQuietHours(startStr, endStr, now = new Date()) {
  const start = parseHHMM(startStr)
  const end = parseHHMM(endStr)
  if (start === null || end === null) return false
  if (start === end) return false
  const d = now instanceof Date ? now : new Date(now)
  if (!d || Number.isNaN(d.getTime())) return false
  const cur = d.getHours() * 60 + d.getMinutes()
  if (start < end) return cur >= start && cur < end
  // 跨零点：区间是 [start, 24:00) ∪ [00:00, end)
  return cur >= start || cur < end
}

/** 全局免打扰：手动开关优先，其次内置上课时间段。 */
export function isDndActive(setting, now = new Date()) {
  if (!setting) return false
  if (setting.dndEnabled === true) return true
  if (setting.dndClassSchedule === true && isWithinClassDnd(now)) {
    return true
  }
  return false
}

/** 统一免打扰判断入口。 */
export function isInDnd(setting, now = new Date()) {
  return isDndActive(setting, now)
}

/** 兼容旧导出名（历史调用点只认 isDndTime）。 */
export function isDndTime(setting, now = new Date()) {
  return isDndActive(setting, now)
}

/**
 * 通知闸门（带原因，便于调试与埋点）。
 * 顺序：会话免打扰 → 全局 DND → 仅提醒提及我的（只影响群聊，私聊照常）。
 */
export function shouldNotifyDetailed(pageType, pageId, setting, opts = {}) {
  if (isConvoMuted(pageType, pageId)) return { ok: false, reason: 'muted' }
  if (isDndActive(setting)) return { ok: false, reason: 'dnd' }
  // 只看显式 opts.chatType：旧签名不传 opts 时行为必须仍是「仅免打扰 && DND」。
  if (opts.chatType === 'group' && !opts.mention && setting?.notifMentionOnly === true) {
    return { ok: false, reason: 'mention-only' }
  }
  return { ok: true, reason: '' }
}

/** 兼容旧签名：不传 opts 时等价于「非会话免打扰 && 非 DND」。 */
export function shouldNotify(pageType, pageId, setting, opts = {}) {
  return shouldNotifyDetailed(pageType, pageId, setting, opts).ok
}

/** 隐私模式：只告诉用户「有新消息」，不泄露正文。 */
export function getNotifContent(content, setting) {
  if (setting?.notifPrivacy) return '收到一条新消息'
  return content
}

function normalizeAccent(value) {
  if (typeof value !== 'string') return ''
  const v = value.trim()
  return /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : ''
}

/** 头像文字：标题首字（按字符而非字节切，兼容中文/emoji），大写化。 */
function avatarOf(title) {
  const chars = Array.from(String(title || '').trim())
  if (!chars.length) return '?'
  return chars[0].toUpperCase()
}

/**
 * 原生系统通知 payload 契约（桌面端通知 / 网页端 Web Notification / 安卓端共用）。
 * id 对同一会话稳定：通知中心/浏览器标签据此替换而不是堆叠。
 */
export function buildNotificationPayload({
  chatType,
  targetId,
  title,
  subtitle,
  body,
  avatar,
  accent,
  mention,
  count,
  setting,
  timestamp,
} = {}) {
  const s = setting || {}
  const type = chatType === 'group' ? 'group' : 'user'
  const safeTitle = String(title || (type === 'group' ? '群聊' : '新消息'))
  const safeCount = Math.max(1, Math.floor(Number(count) || 1))
  return {
    id: `${type}_${targetId}`,
    title: safeTitle,
    subtitle: String(subtitle || ''),
    body: String(body || ''),
    avatar: avatar ? String(avatar) : avatarOf(safeTitle),
    accent: normalizeAccent(accent),
    chatType: type,
    targetId,
    mention: !!mention,
    count: safeCount,
    timestamp: Number(timestamp) || Date.now(),
    privacy: !!s.notifPrivacy,
    theme: s.theme || 'default',
    fontSize: Number(s.fontSize) || NOTIF_FONT_SIZE_DEFAULT,
  }
}

// ---------- 提示音（Web Audio 合成，不打包音频资源） ----------
let _audioCtx = null

function getAudioContext() {
  try {
    if (typeof window === 'undefined') return null
    const Ctor = window.AudioContext || window.webkitAudioContext
    if (!Ctor) return null
    if (!_audioCtx) _audioCtx = new Ctor()
    return _audioCtx
  } catch {
    return null
  }
}

/** 浏览器要求首次用户手势后才能出声：pointerdown 时一次性解锁。 */
export function unlockNotificationAudio() {
  try {
    const ctx = getAudioContext()
    if (ctx && ctx.state === 'suspended') {
      const p = ctx.resume()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    }
  } catch {}
}

// 模块加载即布防；无 document（Node 单测）时跳过。
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  try {
    document.addEventListener('pointerdown', () => unlockNotificationAudio(), { once: true })
  } catch {}
}

/**
 * 温和木琴/玻璃钟声提示音（纯 Web Audio API 合成，零外部音频依赖，时长 ~0.9–1.0s）：
 * - default：温暖 C 大三和弦轻柔琶音 C5 → E5 → G5（523.25 → 659.25 → 783.99Hz），每音错开 85ms；
 * - mention：轻盈上扬四音 E5 → G5 → B5 → E6（659.25 → 783.99 → 987.77 → 1318.51Hz），每音错开 75ms；
 * - 纯净 sine 基频 + 极少量温润 triangle 柔边（0.08x），低通滤波 2200Hz 去除尖锐金属感，18ms 柔和淡入防爆音。
 * 音量 = clamp(0,100)/100 * 0.14 峰值；异常一律吞掉（声音失败不能影响消息流）。
 */
export function playNotificationSound(type = 'default', volumePercent = 60) {
  try {
    const ctx = getAudioContext()
    if (!ctx) return
    if (ctx.state === 'suspended') {
      const p = ctx.resume()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    }
    const volume = Math.min(100, Math.max(0, Number(volumePercent) || 0)) / 100
    const peak = volume * 0.14
    if (peak <= 0) return // 静音档：不建振荡器，避免无意义的音频调度

    const isMention = type === 'mention'
    const notes = isMention
      ? [
          { freq: 659.25, at: 0, dur: 0.6, gain: 0.72 },
          { freq: 783.99, at: 0.075, dur: 0.65, gain: 0.8 },
          { freq: 987.77, at: 0.15, dur: 0.72, gain: 0.86 },
          { freq: 1318.51, at: 0.225, dur: 0.85, gain: 0.78 },
        ]
      : [
          { freq: 523.25, at: 0, dur: 0.68, gain: 0.85 },
          { freq: 659.25, at: 0.085, dur: 0.75, gain: 0.92 },
          { freq: 783.99, at: 0.17, dur: 0.85, gain: 0.96 },
        ]
    const start = ctx.currentTime

    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.setValueAtTime(2200, start)
    filter.Q.setValueAtTime(0.6, start)

    const master = ctx.createGain()
    master.gain.setValueAtTime(1, start)
    filter.connect(master)
    master.connect(ctx.destination)

    const playSoftNote = ({ freq, at, dur, gain: gainScale }) => {
      const t0 = start + at
      const notePeak = Math.max(0.0002, peak * gainScale)

      // 基频：纯净圆润 sine，18ms 淡入避免爆音
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, t0)
      gain.gain.setValueAtTime(0.0001, t0)
      gain.gain.linearRampToValueAtTime(notePeak, t0 + 0.018)
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur)
      osc.connect(gain)
      gain.connect(filter)
      osc.start(t0)
      osc.stop(t0 + dur + 0.04)

      // 极少量温润 triangle 柔边（更快衰减，增添柔和木琴/玻璃钟声质感）
      const edge = ctx.createOscillator()
      const edgeGain = ctx.createGain()
      edge.type = 'triangle'
      edge.frequency.setValueAtTime(freq, t0)
      edgeGain.gain.setValueAtTime(0.0001, t0)
      edgeGain.gain.linearRampToValueAtTime(Math.max(0.0002, notePeak * 0.08), t0 + 0.014)
      edgeGain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur * 0.45)
      edge.connect(edgeGain)
      edgeGain.connect(filter)
      edge.start(t0)
      edge.stop(t0 + dur * 0.5 + 0.03)
    }

    for (const note of notes) playSoftNote(note)
  } catch {}
}

/** 设置页「提示音量」试听：受 notifSound 开关约束，关闭提示音时绝不出声。 */
export function previewNotificationSound(volumePercent = 60, enabled = true) {
  if (enabled === false) return
  playNotificationSound('default', volumePercent)
}

const TEST_NOTIF_BODY = '这是一条测试通知，收到说明通知已正常工作。'

/**
 * 测试通知的 payload：故意用示例群聊（而不是 user/test），
 * 这样「群名 → 副标题(发送者) → 正文」三层与隐私脱敏都能一次看清。
 * targetId 用空串：`group_` 不会撞任何真实会话（会话 id 都是数字），
 * 且主进程的 `if (chatType && targetId)` 会直接放过 —— 点测试卡只会把主窗拉到前台，不会切到不存在的会话。
 */
export function buildTestNotificationPayload(setting) {
  const s = setting || {}
  return buildNotificationPayload({
    chatType: 'group',
    targetId: '',
    title: '7FA4 Chat 测试群',
    subtitle: '7FA4 小助手',
    // 与真实消息同一条脱敏路径，隐私口径不允许出现第二套文案
    body: getNotifContent(TEST_NOTIF_BODY, s),
    mention: false,
    count: 1,
    setting: s,
    timestamp: Date.now(),
  })
}

/**
 * 设置页「发送测试通知」：走与真实消息同一条 window.api.notify 通道，
 * 让用户当场验证权限/位置/时长/隐私效果，再播放一次提示音并 toast 反馈结果。
 */
export async function sendTestNotification(setting) {
  const s = setting || {}
  if (isInDnd(s)) {
    try {
      const { showToast } = await import('../composables/useToast.js')
      showToast('当前处于免打扰时段，无法发送测试通知', { type: 'warning', duration: 3000 })
    } catch {}
    return false
  }
  let ok = false
  let permission = ''
  try {
    if (typeof window !== 'undefined' && window.api) {
      if (window.api.requestNotificationPermission) {
        try {
          permission = await window.api.requestNotificationPermission()
        } catch {}
      }
      if (window.api.notify) {
        // test 标记：web-api 据此主动弹出授权请求，而不是静默失败。
        await window.api.notify({ ...buildTestNotificationPayload(s), test: true, silent: true })
        ok = true
      }
    }
  } catch {
    ok = false
  }

  // 严格遵守 notifSound 开关：关闭提示音时绝不播放任何声音
  if (s.notifSound !== false) {
    playNotificationSound('default', s.notifSoundVolume ?? 60)
  }

  try {
    const { showToast } = await import('../composables/useToast.js')
    if (ok) {
      showToast(
        s.notifDesktop === false ? '测试提示已发出（桌面弹窗已关闭，仅声音）' : '测试通知已发送',
        { type: 'success', duration: 3000 },
      )
    } else if (permission === 'denied') {
      showToast('通知权限被拒绝，请在系统设置中允许本站通知', { type: 'warning', duration: 3600 })
    } else {
      showToast('当前环境不支持通知', { type: 'warning', duration: 3600 })
    }
  } catch {}

  return ok
}
