import { ref, computed } from 'vue'
import { markVoiceHeard } from '../../utils.js'
import { showToast } from '../useToast.js'

const MAX_AUDIO_BLOB_CACHE = 60

// 单例响应式播放器状态：所有消息气泡共享同一份活跃播放状态，确保同时只播一条。
const playingMsgId = ref(null)
const isPlaying = ref(false)
const currentTime = ref(0)
const duration = ref(0)
const loading = ref(false)
const error = ref('')
const playbackRate = ref(1)

const progress = computed(() => {
  if (!duration.value || !Number.isFinite(duration.value) || duration.value <= 0) return 0
  return Math.min(1, Math.max(0, currentTime.value / duration.value))
})

// 内存 Blob URL 缓存（针对 url 型远端语音，避免反复请求与离线回放失败）
const audioBlobCache = new Map()

let activeAudio = null
let activeEl = null
let activeContainerEl = null
let lastOptions = null
let playSeq = 0

function syncElState() {
  if (!activeEl) return
  activeEl.classList.toggle('is-playing', isPlaying.value)
  activeEl.classList.toggle('is-loading', loading.value)
  activeEl.classList.toggle('is-error', !!error.value)
  const pct = `${(progress.value * 100).toFixed(1)}%`
  activeEl.style.setProperty('--audio-progress', pct)
}

function resetElVisuals(el) {
  if (!el) return
  el.classList.remove('is-playing', 'is-loading', 'is-error')
  el.style.setProperty('--audio-progress', '0%')
}

function evictOldestBlob() {
  while (audioBlobCache.size >= MAX_AUDIO_BLOB_CACHE) {
    const oldestKey = audioBlobCache.keys().next().value
    const oldestUrl = audioBlobCache.get(oldestKey)
    audioBlobCache.delete(oldestKey)
    if (oldestUrl && oldestUrl.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(oldestUrl) } catch {}
    }
  }
}

async function resolvePlayableSrc(src) {
  if (!src) return ''
  if (/^(blob:|data:)/i.test(src)) return src
  const hit = audioBlobCache.get(src)
  if (hit) {
    // LRU: 重新插入到末尾
    audioBlobCache.delete(src)
    audioBlobCache.set(src, hit)
    return hit
  }
  if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return src
  }
  try {
    const res = await fetch(src, { credentials: 'include' })
    if (!res.ok) return src
    const blob = await res.blob()
    if (!blob || blob.size === 0) return src
    const blobUrl = URL.createObjectURL(blob)
    evictOldestBlob()
    audioBlobCache.set(src, blobUrl)
    return blobUrl
  } catch {
    return src
  }
}

function detachAudio() {
  if (activeAudio) {
    try {
      activeAudio.pause()
      activeAudio.src = ''
    } catch {}
    activeAudio = null
  }
}

function stop() {
  playSeq += 1
  detachAudio()
  resetElVisuals(activeEl)
  activeEl = null
  playingMsgId.value = null
  isPlaying.value = false
  loading.value = false
  currentTime.value = 0
  duration.value = 0
  error.value = ''
}

function pause() {
  if (!activeAudio) return
  try { activeAudio.pause() } catch {}
  isPlaying.value = false
  syncElState()
}

function resume() {
  if (!activeAudio) return
  activeAudio.playbackRate = playbackRate.value
  activeAudio.play()
    .then(() => {
      isPlaying.value = true
      error.value = ''
      syncElState()
    })
    .catch((e) => {
      isPlaying.value = false
      error.value = e?.message || '语音播放失败'
      syncElState()
    })
}

function seek(ratio) {
  if (!activeAudio) return
  const clamped = Math.min(1, Math.max(0, Number(ratio) || 0))
  const dur = Number.isFinite(activeAudio.duration) && activeAudio.duration > 0
    ? activeAudio.duration
    : duration.value
  if (dur > 0) {
    try {
      activeAudio.currentTime = clamped * dur
      currentTime.value = activeAudio.currentTime
      syncElState()
    } catch {}
  }
}

function setPlaybackRate(rate) {
  const n = Number(rate)
  const safe = Number.isFinite(n) && n >= 0.5 && n <= 3 ? n : 1
  playbackRate.value = safe
  if (activeAudio) {
    try { activeAudio.playbackRate = safe } catch {}
  }
}

function findNextUnheardEl(containerEl, currentEl) {
  if (!containerEl || !currentEl || typeof containerEl.querySelectorAll !== 'function') return null
  const list = Array.from(containerEl.querySelectorAll('.audio-msg'))
  const idx = list.indexOf(currentEl)
  if (idx < 0) return null
  for (let i = idx + 1; i < list.length; i++) {
    if (list[i].classList.contains('is-unheard')) return list[i]
  }
  return null
}

async function togglePlay({ el = null, id = null, src = '', dur = 0, containerEl = null, autoNext = true } = {}) {
  const resolvedEl = el || null
  const msgId = id ?? resolvedEl?.dataset?.audioId ?? ''
  const rawSrc = src || resolvedEl?.dataset?.audioSrc || resolvedEl?.dataset?.audioUrl || ''
  const fallbackDur = Number(dur || resolvedEl?.dataset?.audioDur || 0) || 0

  if (!rawSrc) return

  // 点击同一条语音：播放中则暂停，暂停中则恢复播放
  if (msgId && playingMsgId.value === String(msgId) && activeAudio) {
    if (isPlaying.value) pause()
    else resume()
    return
  }

  if (msgId) markVoiceHeard(msgId)
  if (resolvedEl) resolvedEl.classList.remove('is-unheard')

  stop()
  const seq = ++playSeq
  activeEl = resolvedEl
  activeContainerEl = containerEl || activeContainerEl
  playingMsgId.value = msgId ? String(msgId) : rawSrc
  duration.value = fallbackDur
  currentTime.value = 0
  loading.value = true
  error.value = ''
  lastOptions = { el: resolvedEl, id: msgId, src: rawSrc, dur: fallbackDur, containerEl: activeContainerEl, autoNext }
  syncElState()

  const playableSrc = await resolvePlayableSrc(rawSrc)
  if (seq !== playSeq) return

  const audio = new Audio(playableSrc)
  audio.preload = 'auto'
  audio.playbackRate = playbackRate.value
  activeAudio = audio

  audio.addEventListener('loadedmetadata', () => {
    if (seq !== playSeq) return
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      duration.value = audio.duration
    }
    syncElState()
  })

  audio.addEventListener('timeupdate', () => {
    if (seq !== playSeq) return
    currentTime.value = audio.currentTime || 0
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      duration.value = audio.duration
    }
    syncElState()
  })

  audio.addEventListener('canplay', () => {
    if (seq !== playSeq) return
    loading.value = false
    syncElState()
  })

  audio.addEventListener('ended', () => {
    if (seq !== playSeq) return
    const finishedEl = activeEl
    const container = activeContainerEl
    stop()
    if (autoNext && finishedEl && container) {
      const nextEl = findNextUnheardEl(container, finishedEl)
      if (nextEl) {
        togglePlay({ el: nextEl, containerEl: container, autoNext: true })
      }
    }
  })

  audio.addEventListener('error', () => {
    if (seq !== playSeq) return
    loading.value = false
    isPlaying.value = false
    error.value = '语音加载或播放失败'
    syncElState()
    showToast('语音播放失败，点击可重试', 'error')
  })

  try {
    await audio.play()
    if (seq !== playSeq) return
    loading.value = false
    isPlaying.value = true
    error.value = ''
    syncElState()
  } catch (e) {
    if (seq !== playSeq) return
    loading.value = false
    isPlaying.value = false
    error.value = e?.message || '语音播放失败'
    syncElState()
    showToast('语音播放失败，点击可重试', 'error')
  }
}

function retryLast() {
  if (!lastOptions) return
  togglePlay({ ...lastOptions })
}

export function clearVoiceCache() {
  for (const url of audioBlobCache.values()) {
    if (url && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(url) } catch {}
    }
  }
  audioBlobCache.clear()
}

export function useVoicePlayer() {
  return {
    playingMsgId,
    isPlaying,
    currentTime,
    duration,
    progress,
    loading,
    error,
    playbackRate,
    togglePlay,
    pause,
    resume,
    stop,
    seek,
    setPlaybackRate,
    retryLast,
    clearVoiceCache,
  }
}
