// 纯语音录制工具函数：MIME/扩展名映射、波形下采样、异常分类、字节预算、
// 内联载荷裁剪与 MediaRecorder/AudioContext 底层辅助。

// Opus 码率：16kbps（约 2KB/s，base64 后约 2.67KB/s）；
// 内联模式下可录时长依据 /chat/info 返回的 limit.length_limit（getMaxMsgLength()）动态计算。
export const VOICE_BITS_PER_SECOND = 16000
export const VOICE_CHUNK_MS = 250
export const VOICE_PAYLOAD_RESERVE = 2048
export const VOICE_STOP_FALLBACK_MS = 2000
export const VOICE_MIN_BYTES = 64
export const VOICE_WAVEFORM_BARS = 24
export const VOICE_DEFAULT_FILE_LIMIT = 10 * 1024 * 1024
export const VOICE_UPLOAD_MAX_SECONDS = 300

export const VOICE_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
  'audio/aac',
]

export const VOICE_ERROR_MESSAGES = {
  insecure_context: '当前页面不是安全上下文（HTTPS），无法使用麦克风',
  permission_denied: '麦克风权限被拒绝，请在系统或浏览器设置中允许访问',
  no_device: '未检测到可用的麦克风设备',
  unsupported: '当前环境不支持语音录制',
  too_short: '录音时间过短',
  upload_failed: '语音上传失败，已保留录音可重试',
  send_failed: '语音发送失败，已保留录音可重试',
  too_long: '录音过长，超出当前消息长度限制',
  no_target: '请先选择一个会话再录音',
  record_error: '录音出错，已保留已录内容并尝试发送',
}

/** 从候选列表中挑选当前环境首个支持的录音 MIME 类型。 */
export function pickVoiceMime(isTypeSupported) {
  if (typeof isTypeSupported !== 'function') return ''
  for (const mime of VOICE_MIME_CANDIDATES) {
    try {
      if (isTypeSupported(mime)) return mime
    } catch {}
  }
  return ''
}

/** 将 MIME 规整为不含 codecs 参数的基础类型。 */
export function cleanVoiceMime(mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase()
  return base || 'audio/webm'
}

/** 根据 MIME 推断安全的音频文件扩展名（跨 Chrome/Safari/Android）。 */
export function extFromVoiceMime(mime) {
  const clean = cleanVoiceMime(mime)
  if (clean.includes('ogg')) return 'ogg'
  if (clean.includes('mp4') || clean.includes('m4a') || clean.includes('x-m4a')) return 'm4a'
  if (clean.includes('aac')) return 'aac'
  if (clean.includes('mpeg') || clean.includes('mp3')) return 'mp3'
  if (clean.includes('wav')) return 'wav'
  return 'webm'
}

/** 将原始振幅样本（0..1）下采样并归一化为固定柱数的波形数组。 */
export function downsampleWaveform(samples, barCount = VOICE_WAVEFORM_BARS) {
  const count = Math.max(1, Math.floor(Number(barCount) || VOICE_WAVEFORM_BARS))
  if (!Array.isArray(samples) || samples.length === 0) return []
  const out = []
  const step = samples.length / count
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * step)
    const end = Math.max(start + 1, Math.floor((i + 1) * step))
    let peak = 0
    for (let j = start; j < end && j < samples.length; j++) {
      const v = Number(samples[j])
      if (Number.isFinite(v) && v > peak) peak = v
    }
    out.push(Number(Math.min(1, Math.max(0.12, peak)).toFixed(2)))
  }
  return out
}

/** 将 getUserMedia / MediaRecorder 异常映射为显式错误码。 */
export function classifyMicError(err) {
  const name = String(err?.name || '')
  const msg = String(err?.message || '').toLowerCase()
  if (name === 'SecurityError' || msg.includes('secure context') || msg.includes('only secure origins')) {
    return 'insecure_context'
  }
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || msg.includes('permission') || msg.includes('denied')) {
    return 'permission_denied'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || msg.includes('no device') || msg.includes('not found')) {
    return 'no_device'
  }
  if (name === 'NotSupportedError' || msg.includes('not supported') || msg.includes('unsupported')) {
    return 'unsupported'
  }
  return 'permission_denied'
}

/** 计算 UTF-8 字节长度（不依赖 Node Buffer）。 */
export function utf8ByteLength(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(str)).length
  return unescape(encodeURIComponent(String(str))).length
}

/**
 * 依据当前「单条消息长度上限」与传输模式动态推算可录字节数与秒数预算。
 * - 内联模式：语音消息体 = JSON 外壳 + base64 音频（按 UTF-8 字节预算保守计算）
 * - 上传模式：受 store.fileLimit 与 VOICE_UPLOAD_MAX_SECONDS 双重约束
 */
export function computeVoiceBudget({
  lengthLimit,
  fallbackLimit = 102400,
  fileUpload = false,
  fileLimit = VOICE_DEFAULT_FILE_LIMIT,
  mime = 'audio/webm',
  ext,
} = {}) {
  const bytesPerSecond = VOICE_BITS_PER_SECOND / 8
  if (fileUpload) {
    const safeFileLimit = Number.isFinite(Number(fileLimit)) && Number(fileLimit) > 0
      ? Math.floor(Number(fileLimit))
      : VOICE_DEFAULT_FILE_LIMIT
    // 留 64KB 余量防止容器头部与编码波动超限
    const maxBytes = Math.max(4096, safeFileLimit - 65536)
    const maxSeconds = Math.max(1, Math.min(VOICE_UPLOAD_MAX_SECONDS, Math.floor(maxBytes / bytesPerSecond)))
    return { maxBytes, maxSeconds, maxLen: safeFileLimit, mode: 'upload' }
  }
  const rawLimit = Number(lengthLimit)
  const fallback = Number.isFinite(Number(fallbackLimit)) && Number(fallbackLimit) >= 1024
    ? Math.floor(Number(fallbackLimit))
    : 102400
  const maxLen = Number.isFinite(rawLimit) && rawLimit >= 1024 ? Math.floor(rawLimit) : fallback
  const safeMime = cleanVoiceMime(mime)
  const safeExt = ext || extFromVoiceMime(safeMime)
  const sample = {
    type: 'file',
    name: `voice_${Date.now()}.${safeExt}`,
    size: 0,
    data: '',
    mime: safeMime,
    duration: 9999,
    waveform: new Array(VOICE_WAVEFORM_BARS).fill(0.99),
  }
  const overhead = utf8ByteLength(JSON.stringify(sample))
  const budgetChars = Math.max(1024, maxLen - overhead - VOICE_PAYLOAD_RESERVE)
  const maxBytes = Math.floor((budgetChars * 3) / 4)
  return {
    maxBytes,
    maxSeconds: Math.max(1, Math.floor(maxBytes / bytesPerSecond)),
    maxLen,
    mode: 'inline',
  }
}

export function convoKey(type, id) {
  if (!type || id == null || id === '') return ''
  return `${type}:${id}`
}

export function isStreamableVoiceMime(mime) {
  const clean = cleanVoiceMime(mime)
  return clean === 'audio/webm' || clean === 'audio/ogg'
}

export function readBlobBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '')
    reader.onerror = () => reject(reader.error || new Error('读取音频失败'))
    reader.readAsDataURL(blob)
  })
}

/** 构造内联语音消息载荷；流式格式（webm/ogg）超长时按 4 字节对齐截断。 */
export function buildInlineVoicePayload(entry, maxLen) {
  const baseObj = {
    type: 'file',
    name: entry.name,
    size: entry.size,
    data: entry.data,
    mime: entry.mime,
    duration: entry.duration,
    ...(entry.waveform && entry.waveform.length ? { waveform: entry.waveform } : {}),
  }
  let content = JSON.stringify(baseObj)
  if (utf8ByteLength(content) <= maxLen) return { msgObj: baseObj, ok: true, truncated: false }
  if (!isStreamableVoiceMime(entry.mime)) {
    return { msgObj: baseObj, ok: false, truncated: false, reason: 'too_long', length: utf8ByteLength(content), maxLen }
  }
  const overhead = utf8ByteLength(JSON.stringify({ ...baseObj, data: '' }))
  const allowed = Math.max(0, maxLen - overhead)
  const keep = allowed - (allowed % 4)
  if (keep >= 4) {
    const truncated = {
      ...baseObj,
      data: entry.data.slice(0, keep),
      size: Math.floor((keep * 3) / 4),
    }
    content = JSON.stringify(truncated)
    if (utf8ByteLength(content) <= maxLen) {
      return { msgObj: truncated, ok: true, truncated: true }
    }
  }
  return { msgObj: baseObj, ok: false, truncated: false, reason: 'too_long', length: utf8ByteLength(content), maxLen }
}

export function stopMediaTracks(stream) {
  if (!stream) return
  try { stream.getTracks().forEach((t) => t.stop()) } catch {}
}

export function stopRecorderSafely(rec, { stop = false } = {}) {
  if (!rec) return
  try {
    rec.ondataavailable = null
    rec.onstop = null
    rec.onerror = null
    if (stop && rec.state !== 'inactive') rec.stop()
  } catch {}
}

export function stopRecorderToBlob(rec, chunks, recMime, fallbackMs = VOICE_STOP_FALLBACK_MS) {
  return new Promise((resolve) => {
    let settled = false
    let fallbackTimer = null
    const settle = () => {
      if (settled) return
      settled = true
      if (fallbackTimer) clearTimeout(fallbackTimer)
      resolve(new Blob(chunks, { type: recMime }))
    }
    fallbackTimer = setTimeout(settle, fallbackMs)
    try {
      if (!rec || rec.state === 'inactive') {
        settle()
        return
      }
      rec.onstop = settle
      rec.onerror = settle
      rec.stop()
    } catch {
      settle()
    }
  })
}

/** 创建基于 Web Audio AnalyserNode 的实时波形采样器。 */
export function createWaveformSampler() {
  let audioContext = null
  let analyserNode = null
  let waveSourceNode = null
  let waveRafId = null
  let waveTimerId = null

  function stop() {
    if (waveRafId != null && typeof cancelAnimationFrame === 'function') {
      try { cancelAnimationFrame(waveRafId) } catch {}
      waveRafId = null
    }
    if (waveTimerId != null) {
      clearInterval(waveTimerId)
      waveTimerId = null
    }
    if (waveSourceNode) {
      try { waveSourceNode.disconnect() } catch {}
      waveSourceNode = null
    }
    analyserNode = null
    if (audioContext) {
      try {
        if (typeof audioContext.close === 'function' && audioContext.state !== 'closed') {
          audioContext.close().catch(() => {})
        }
      } catch {}
      audioContext = null
    }
  }

  function start(stream, isActive, onLevel) {
    stop()
    const AudioCtx = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null
    if (!AudioCtx || !stream) return
    try {
      const ctx = new AudioCtx()
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        ctx.resume().catch(() => {})
      }
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.72
      source.connect(analyser)
      audioContext = ctx
      waveSourceNode = source
      analyserNode = analyser
      const data = new Uint8Array(analyser.frequencyBinCount)

      const sampleOnce = () => {
        if (!isActive() || !analyserNode) return
        try {
          analyserNode.getByteFrequencyData(data)
          let sum = 0
          for (let i = 0; i < data.length; i++) sum += data[i]
          const avg = data.length ? sum / (data.length * 255) : 0
          const level = Math.min(1, Math.max(0.08, avg * 2.4))
          onLevel(level)
        } catch {}
      }

      if (typeof setInterval === 'function') {
        waveTimerId = setInterval(sampleOnce, 80)
      }
    } catch {
      stop()
    }
  }

  return { start, stop }
}
