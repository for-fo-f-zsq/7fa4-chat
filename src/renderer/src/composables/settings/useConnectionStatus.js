import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getConnHourlySnapshot, store } from '@/store.js'

const LATENCY_REFRESH_MS = 10 * 1000
const STATUS_HOURS = 24

function normalizeTsMs(raw) {
  const n = Number(raw) || 0
  if (!n) return 0
  return n < 1e12 ? n * 1000 : n
}

function formatHourRange(hourTs) {
  const d0 = new Date(hourTs)
  const d1 = new Date(hourTs + 3600 * 1000)
  const pad = (x) => String(x).padStart(2, '0')
  return `${pad(d0.getMonth() + 1)}-${pad(d0.getDate())} ${pad(d0.getHours())}:00–${pad(d1.getHours())}:00`
}

function formatDurationShort(ms) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min} 分 ${remSec} 秒` : `${min} 分钟`
  const h = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${h} 小时 ${remMin} 分` : `${h} 小时`
}

function stateToneAndLabel(st) {
  if (st === 'ok') return { tone: 'success', label: '正常' }
  if (st === 'connecting') return { tone: 'brand', label: '连接中' }
  if (st === 'reconnecting') return { tone: 'warning', label: '重连中' }
  if (st === 'rejected') return { tone: 'danger', label: '会话拒绝' }
  if (st === 'offline') return { tone: 'danger', label: '离线' }
  return { tone: 'neutral', label: '未记录' }
}

/**
 * 连接状态展示组合式函数（含 24 小时可用率时间轴、延迟节流刷新、事件列表与重连）。
 */
export function useConnectionStatus({ isLoggedIn, connStatus, onReconnect }) {
  const conn = computed(() => connStatus() || store.connStatus || {})
  const nowMs = ref(Date.now())
  const slowNowMs = ref(Date.now())
  const displayLatencyMs = ref(null)
  let lastLatencySyncAt = 0
  let statusClockTimer = null
  let statusSlowTimer = null
  let reconnectResetTimer = null

  function syncLatencyDisplay(force = false) {
    const raw = Number(conn.value.latencyMs)
    if (!Number.isFinite(raw) || raw < 0) return
    const now = Date.now()
    if (force || displayLatencyMs.value === null || now - lastLatencySyncAt >= LATENCY_REFRESH_MS) {
      displayLatencyMs.value = raw
      lastLatencySyncAt = now
    }
  }

  watch(
    () => conn.value.latencyMs,
    () => {
      if (displayLatencyMs.value === null) syncLatencyDisplay(true)
    },
    { immediate: true }
  )

  watch(
    () => conn.value.state,
    () => {
      slowNowMs.value = Date.now()
    }
  )

  onMounted(() => {
    syncLatencyDisplay(true)
    statusClockTimer = setInterval(() => {
      nowMs.value = Date.now()
    }, 1000)
    statusSlowTimer = setInterval(() => {
      slowNowMs.value = Date.now()
      syncLatencyDisplay(true)
    }, LATENCY_REFRESH_MS)
  })

  onBeforeUnmount(() => {
    if (statusClockTimer) {
      clearInterval(statusClockTimer)
      statusClockTimer = null
    }
    if (statusSlowTimer) {
      clearInterval(statusSlowTimer)
      statusSlowTimer = null
    }
    if (reconnectResetTimer) {
      clearTimeout(reconnectResetTimer)
      reconnectResetTimer = null
    }
  })

  const connSummary = computed(() => {
    if (!isLoggedIn.value) {
      return { tone: 'neutral', headline: '游客模式（未登录消息同步）' }
    }
    const st = conn.value.state
    if (st === 'ok') return { tone: 'success', headline: '所有服务运行正常' }
    if (st === 'connecting') return { tone: 'brand', headline: '正在建立连接...' }
    if (st === 'reconnecting') return { tone: 'warning', headline: '连接波动，正在尝试重连' }
    if (st === 'rejected') return { tone: 'danger', headline: '会话已失效或请求被拒绝' }
    if (st === 'offline' || conn.value.online === false || store.online === false) {
      return { tone: 'danger', headline: '网络连接已断开' }
    }
    if (store.netError) return { tone: 'warning', headline: '服务器响应异常' }
    return { tone: 'success', headline: '连接就绪' }
  })

  const sessionTile = computed(() => {
    if (!isLoggedIn.value) return { tone: 'neutral', text: '未登录' }
    if (conn.value.sessionValid === true) return { tone: 'success', text: '有效' }
    if (conn.value.sessionValid === false) return { tone: 'danger', text: '已失效' }
    return { tone: 'neutral', text: '待确认' }
  })

  const serverTile = computed(() => {
    if (conn.value.online === false || store.online === false) return { tone: 'danger', text: '网络离线' }
    if (conn.value.apiReachable === true) return { tone: 'success', text: '可达' }
    if (conn.value.apiReachable === false) return { tone: 'danger', text: '不可达' }
    return { tone: 'neutral', text: store.online ? '在线' : '离线' }
  })

  const latencyText = computed(() => {
    const ms = Number(displayLatencyMs.value)
    if (!Number.isFinite(ms) || ms < 0) return '—'
    return `${Math.round(ms)} ms`
  })

  const lastSyncText = computed(() => {
    const ts = Math.max(normalizeTsMs(conn.value.lastSyncAt), normalizeTsMs(conn.value.lastInfoAt))
    if (!ts) return '尚未同步'
    const d = new Date(ts)
    const pad = (x) => String(x).padStart(2, '0')
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    const diffSec = Math.max(0, Math.floor((nowMs.value - ts) / 1000))
    if (diffSec < 10) return `${hm} · 刚刚`
    if (diffSec < 60) return `${hm} · ${diffSec}s 前`
    const diffMin = Math.floor(diffSec / 60)
    if (diffMin < 60) return `${hm} · ${diffMin} 分钟前`
    return hm
  })

  const cooldownText = computed(() => {
    const until = normalizeTsMs(conn.value.retryCooldownUntil)
    if (!until || until <= nowMs.value) return ''
    const leftSec = Math.ceil((until - nowMs.value) / 1000)
    const m = Math.floor(leftSec / 60)
    const s = leftSec % 60
    const span = m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`
    return `静默重试冷却中（剩余 ${span}），点击「立即重连 / 刷新」可跳过等待`
  })

  function formatClockTime(rawTs) {
    const ts = normalizeTsMs(rawTs)
    if (!ts) return ''
    const d = new Date(ts)
    const pad = (x) => String(x).padStart(2, '0')
    const now = new Date(nowMs.value)
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    return sameDay ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`
  }

  const statusHourlySlots = computed(() => {
    const buckets = getConnHourlySnapshot(STATUS_HOURS, slowNowMs.value)
    return buckets.map((b) => {
      const range = formatHourRange(b.hourTs)
      if (b.totalMs <= 0) {
        return {
          hourTs: b.hourTs,
          tone: 'empty',
          tooltip: `${range} · 无运行记录`,
        }
      }
      const pct = b.uptimePct ?? 0
      const pctText = pct >= 99.95 ? '100%' : `${pct.toFixed(1)}%`
      let tone = 'success'
      let gradeClass = ''
      if (pct >= 99.95) {
        tone = 'success'
      } else if (pct >= 80) {
        tone = 'success'
        gradeClass = pct >= 90 ? 'is-green-1' : 'is-green-2'
      } else {
        tone = 'danger'
        // 0–80% 按每 10% 分 8 档：70–80% 为很浅红 (is-red-1) → 0–10% 为深红 (is-red-8)
        const redTier = Math.min(8, Math.max(1, 8 - Math.floor(Math.max(0, pct) / 10)))
        gradeClass = `is-red-${redTier}`
      }

      const parts = [`正常 ${formatDurationShort(b.okMs)}`]
      if (b.degradedMs >= 1000) parts.push(`波动 ${formatDurationShort(b.degradedMs)}`)
      if (b.downMs >= 1000) parts.push(`断线 ${formatDurationShort(b.downMs)}`)
      const lat = b.avgLatencyMs != null ? ` · 均延 ${b.avgLatencyMs} ms` : ''
      return {
        hourTs: b.hourTs,
        tone,
        gradeClass,
        tooltip: `${range} · 可用率 ${pctText}（${parts.join(' / ')}）${lat}`,
      }
    })
  })

  const hoveredHourTs = ref(null)
  const hoveredSlotIdx = ref(-1)

  function onHoverSlot(hourTs, idx) {
    hoveredHourTs.value = hourTs
    hoveredSlotIdx.value = idx
  }

  function onBlurSlot(hourTs) {
    if (hoveredHourTs.value === hourTs) clearHoveredSlot()
  }

  function clearHoveredSlot() {
    hoveredHourTs.value = null
    hoveredSlotIdx.value = -1
  }

  const hoveredSlotInfo = computed(() => {
    if (hoveredHourTs.value == null) return null
    return statusHourlySlots.value.find((s) => s.hourTs === hoveredHourTs.value) || null
  })

  const hoveredSlotLeft = computed(() => {
    const idx = hoveredSlotIdx.value
    if (idx < 0) return '50%'
    return `${((idx + 0.5) / STATUS_HOURS) * 100}%`
  })

  const hoveredSlotAlignClass = computed(() => {
    const idx = hoveredSlotIdx.value
    if (idx >= 0 && idx <= 6) return 'is-align-left'
    if (idx >= STATUS_HOURS - 7) return 'is-align-right'
    return ''
  })

  const statusUptimeSummary = computed(() => {
    const buckets = getConnHourlySnapshot(STATUS_HOURS, slowNowMs.value)
    let okMs = 0
    let totalMs = 0
    for (const b of buckets) {
      okMs += b.okMs
      totalMs += b.totalMs
    }
    if (totalMs <= 0) return isLoggedIn.value ? '刚开始统计…' : '未登录'
    const pct = Math.min(100, (okMs / totalMs) * 100)
    const pctText = pct >= 99.95 ? '100%' : `${pct.toFixed(1)}%`
    return `可用率 ${pctText} · 已监测 ${formatDurationShort(totalMs)}`
  })

  const statusAxisStart = computed(() => {
    const buckets = getConnHourlySnapshot(STATUS_HOURS, slowNowMs.value)
    if (!buckets.length) return '24 小时前'
    const d = new Date(buckets[0].hourTs)
    const pad = (x) => String(x).padStart(2, '0')
    return `${pad(d.getHours())}:00`
  })

  const statusRecentEvents = computed(() => {
    const events = Array.isArray(conn.value.events) ? conn.value.events : []
    return events.slice(0, 6).map((evt) => {
      const info = stateToneAndLabel(evt.state)
      return {
        ts: evt.ts,
        tone: info.tone,
        timeText: formatClockTime(evt.ts),
        title: evt.title || info.label,
        detail: evt.detail || '',
      }
    })
  })

  const reconnectBusy = ref(false)
  function onReconnectClick() {
    if (reconnectBusy.value || !isLoggedIn.value) return
    reconnectBusy.value = true
    onReconnect()
    if (reconnectResetTimer) clearTimeout(reconnectResetTimer)
    reconnectResetTimer = setTimeout(() => {
      reconnectResetTimer = null
      reconnectBusy.value = false
      slowNowMs.value = Date.now()
      syncLatencyDisplay(true)
    }, 800)
  }

  return {
    conn,
    nowMs,
    connSummary,
    sessionTile,
    serverTile,
    latencyText,
    lastSyncText,
    cooldownText,
    statusHourlySlots,
    hoveredHourTs,
    hoveredSlotInfo,
    hoveredSlotLeft,
    hoveredSlotAlignClass,
    onHoverSlot,
    onBlurSlot,
    clearHoveredSlot,
    statusUptimeSummary,
    statusAxisStart,
    statusRecentEvents,
    reconnectBusy,
    onReconnectClick,
  }
}
