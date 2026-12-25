import { ref, computed, watch, getCurrentInstance, onUnmounted } from 'vue'
import { store } from '../../store.js'
import { applyChatToStore, sendChatMessage, getMaxMsgLength } from '../../utils.js'
import { isEngineMode, engineUploadFile } from '../../engine/bridge.js'
import { hasCap } from '../../platform/capabilities.js'
import { showToast } from '../useToast.js'
import {
  VOICE_BITS_PER_SECOND,
  VOICE_CHUNK_MS,
  VOICE_STOP_FALLBACK_MS,
  VOICE_MIN_BYTES,
  VOICE_WAVEFORM_BARS,
  VOICE_DEFAULT_FILE_LIMIT,
  VOICE_ERROR_MESSAGES,
  pickVoiceMime,
  cleanVoiceMime,
  extFromVoiceMime,
  downsampleWaveform,
  classifyMicError,
  computeVoiceBudget,
  convoKey,
  readBlobBase64,
  buildInlineVoicePayload,
  stopMediaTracks,
  stopRecorderSafely,
  stopRecorderToBlob,
  createWaveformSampler,
} from '../../utils/voice.js'

export {
  VOICE_BITS_PER_SECOND,
  VOICE_CHUNK_MS,
  VOICE_PAYLOAD_RESERVE,
  VOICE_STOP_FALLBACK_MS,
  VOICE_MIN_BYTES,
  VOICE_WAVEFORM_BARS,
  VOICE_DEFAULT_FILE_LIMIT,
  VOICE_UPLOAD_MAX_SECONDS,
  VOICE_MIME_CANDIDATES,
  VOICE_ERROR_MESSAGES,
  pickVoiceMime,
  cleanVoiceMime,
  extFromVoiceMime,
  downsampleWaveform,
  classifyMicError,
  computeVoiceBudget,
} from '../../utils/voice.js'

/**
 * 跨平台语音录制状态机（支持波形采样、files/inline 双传输与按会话暂存待重发语音）。
 * 状态：idle -> requesting_permission -> recording -> stopping -> preview -> uploading -> sending -> error
 */
export function useVoiceRecorder({
  pageType,
  pageId,
  sending,
  errorMessage,
  tokenInfo,
}) {
  const voiceState = ref('idle')
  const voiceErrorCode = ref('')
  const voiceErrorText = ref('')
  const voiceSeconds = ref(0)
  const voiceWaveform = ref([])
  const pendingVersion = ref(0)

  // 按会话键保存未发送/发送失败待重试的语音，切会话时不静默丢失。
  const pendingByConvo = new Map()
  const waveformSampler = createWaveformSampler()

  let mediaRecorder = null
  let mediaStream = null
  let voiceChunks = []
  let voiceSamples = []
  let voiceTimer = null
  let voiceBytes = 0
  let voiceMaxBytes = 0
  let voiceLimitSeconds = 0
  let voiceTarget = null
  let voiceSeq = 0
  let voiceDisposed = false
  let visibilityBound = false

  function currentKey() {
    return convoKey(pageType(), pageId())
  }

  function currentPending() {
    // 读取 pendingVersion 以建立响应式依赖
    void pendingVersion.value
    const k = currentKey()
    return k ? (pendingByConvo.get(k) || null) : null
  }

  function setPending(key, entry) {
    if (!key) return
    if (entry) pendingByConvo.set(key, entry)
    else pendingByConvo.delete(key)
    pendingVersion.value += 1
  }

  function canUploadVoice() {
    return hasCap('canUploadFiles') && isEngineMode() && typeof engineUploadFile === 'function'
  }

  function currentBudget() {
    const rawLimit = Number(store.tokenLimit?.length_limit ?? store.tokenLimit?.lengthLimit)
    return computeVoiceBudget({
      lengthLimit: rawLimit,
      fallbackLimit: getMaxMsgLength(),
      fileUpload: canUploadVoice(),
      fileLimit: Number(store.fileLimit) || VOICE_DEFAULT_FILE_LIMIT,
    })
  }

  const voiceRecording = computed(() => voiceState.value === 'recording')
  const voiceBusy = computed(() => (
    voiceState.value === 'requesting_permission'
    || voiceState.value === 'stopping'
    || voiceState.value === 'uploading'
    || voiceState.value === 'sending'
  ))
  const voiceHasPending = computed(() => !!currentPending())
  const voicePendingDuration = computed(() => currentPending()?.duration || 0)
  const voiceMaxSeconds = computed(() => currentBudget().maxSeconds)

  function setError(code, customMsg) {
    voiceErrorCode.value = code || ''
    const msg = customMsg || VOICE_ERROR_MESSAGES[code] || '语音操作失败'
    voiceErrorText.value = msg
    voiceState.value = 'error'
    if (errorMessage) errorMessage.value = msg
  }

  function clearError() {
    voiceErrorCode.value = ''
    voiceErrorText.value = ''
    if (errorMessage && errorMessage.value && Object.values(VOICE_ERROR_MESSAGES).includes(errorMessage.value)) {
      errorMessage.value = ''
    }
  }

  function onVisibilityChange() {
    if (typeof document !== 'undefined' && document.hidden && voiceState.value === 'recording') {
      finishAndSendVoice()
    }
  }

  function bindVisibilityListener() {
    if (visibilityBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    document.addEventListener('visibilitychange', onVisibilityChange)
    visibilityBound = true
  }

  function unbindVisibilityListener() {
    if (!visibilityBound || typeof document === 'undefined' || typeof document.removeEventListener !== 'function') return
    document.removeEventListener('visibilitychange', onVisibilityChange)
    visibilityBound = false
  }

  function clearVoiceTimer() {
    if (voiceTimer) {
      clearInterval(voiceTimer)
      voiceTimer = null
    }
  }

  /** 单一资源清理入口：释放麦克风、AudioContext、定时器、监听器与 MediaRecorder 回调。 */
  function cleanup() {
    clearVoiceTimer()
    waveformSampler.stop()
    unbindVisibilityListener()
    stopMediaTracks(mediaStream)
    mediaStream = null
    const rec = mediaRecorder
    mediaRecorder = null
    stopRecorderSafely(rec)
  }

  function abortActiveRecording() {
    voiceSeq += 1
    stopRecorderSafely(mediaRecorder, { stop: true })
    cleanup()
    voiceChunks = []
    voiceSamples = []
    voiceBytes = 0
    voiceTarget = null
    voiceSeconds.value = 0
  }

  function cancelVoiceRecord() {
    abortActiveRecording()
    voiceWaveform.value = []
    const k = currentKey()
    if (k) setPending(k, null)
    voiceErrorCode.value = ''
    voiceErrorText.value = ''
    voiceState.value = 'idle'
  }

  function prepareInlineMsgObj(entry) {
    const maxLen = currentBudget().maxLen || getMaxMsgLength()
    const res = buildInlineVoicePayload(entry, maxLen)
    if (res.truncated) showToast('录音过长，已截断到可发送长度', 'warning')
    return res
  }

  async function tryUploadVoice(key, entry, seq) {
    voiceState.value = 'uploading'
    let up = null
    try {
      up = await engineUploadFile({
        type: entry.target.type,
        targetId: entry.target.id,
        name: entry.name,
        mime: entry.mime,
        data: entry.data,
      })
    } catch (e) {
      const code = String(e?.code || '')
      if (code === 'unsupported' || code === 'no-engine') {
        entry.forceInline = true
        return { fallback: true }
      }
      setPending(key, entry)
      setError('upload_failed', e?.message ? `语音上传失败：${e.message}` : VOICE_ERROR_MESSAGES.upload_failed)
      return { abort: true }
    }
    if (seq != null && seq !== voiceSeq) return { abort: true }
    if (up && up.success !== false && up.url) {
      return {
        msgObj: {
          type: 'file',
          name: up.name || entry.name,
          size: up.size || entry.size,
          mime: up.mime || entry.mime,
          url: up.url,
          duration: entry.duration,
          ...(entry.waveform && entry.waveform.length ? { waveform: entry.waveform } : {}),
        },
      }
    }
    const errCode = String(up?.code || '')
    if (errCode === 'unsupported' || errCode === 'no-engine') {
      entry.forceInline = true
      return { fallback: true }
    }
    setPending(key, entry)
    setError('upload_failed', up?.message ? `语音上传失败：${up.message}` : VOICE_ERROR_MESSAGES.upload_failed)
    return { abort: true }
  }

  async function sendPendingEntry(key, entry, seq) {
    if (!entry || (seq != null && seq !== voiceSeq)) return
    const target = entry.target
    let msgObj = entry.msgObj || null

    if (!msgObj) {
      if (canUploadVoice() && !entry.forceInline) {
        const upRes = await tryUploadVoice(key, entry, seq)
        if (upRes.abort) return
        if (upRes.msgObj) {
          msgObj = upRes.msgObj
          entry.msgObj = msgObj
        }
      }
      if (!msgObj) {
        const inlineRes = prepareInlineMsgObj(entry)
        if (!inlineRes.ok) {
          setPending(key, entry)
          setError('too_long', `录音过长（${inlineRes.length}/${inlineRes.maxLen} 字节），已保留录音，请缩短后重试`)
          return
        }
        msgObj = inlineRes.msgObj
        entry.msgObj = msgObj
      }
    }

    voiceState.value = 'sending'
    try {
      const r = await sendChatMessage({ type: target.type, targetId: target.id, msgObj })
      if (seq != null && seq !== voiceSeq) return
      if (!r || !r.success) {
        setPending(key, entry)
        setError('send_failed', r?.err?.message || VOICE_ERROR_MESSAGES.send_failed)
        return
      }
      clearError()
      const { tokenInfo: info } = applyChatToStore(r, target.type, target.id)
      if (tokenInfo) tokenInfo.value = info
      setPending(key, null)
      voiceWaveform.value = []
      voiceSeconds.value = 0
      voiceState.value = 'idle'
    } catch (e) {
      if (seq != null && seq !== voiceSeq) return
      setPending(key, entry)
      setError('send_failed', e?.message ? `发送语音失败：${e.message}` : VOICE_ERROR_MESSAGES.send_failed)
    }
  }

  async function startVoiceRecord() {
    if (voiceBusy.value || voiceRecording.value || sending?.value) return
    if (typeof window !== 'undefined' && window.isSecureContext === false) {
      setError('insecure_context')
      return
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      setError('unsupported')
      return
    }
    const target = { type: pageType(), id: pageId() }
    const key = convoKey(target.type, target.id)
    if (!key) {
      setError('no_target')
      return
    }

    clearError()
    const seq = ++voiceSeq
    voiceState.value = 'requesting_permission'
    try {
      const budget = currentBudget()
      voiceMaxBytes = budget.maxBytes
      voiceLimitSeconds = budget.maxSeconds
      voiceBytes = 0
      voiceChunks = []
      voiceSamples = []
      voiceWaveform.value = []
      voiceTarget = { ...target, key }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (voiceDisposed || seq !== voiceSeq || pageType() !== target.type || String(pageId()) !== String(target.id)) {
        stopMediaTracks(stream)
        if (seq === voiceSeq) voiceState.value = 'idle'
        return
      }
      mediaStream = stream
      const chosenMime = pickVoiceMime((t) => MediaRecorder.isTypeSupported?.(t))
      const options = { audioBitsPerSecond: VOICE_BITS_PER_SECOND }
      if (chosenMime) options.mimeType = chosenMime
      const rec = new MediaRecorder(mediaStream, options)
      mediaRecorder = rec
      rec.ondataavailable = (ev) => {
        if (seq !== voiceSeq) return
        if (ev.data && ev.data.size > 0) {
          voiceChunks.push(ev.data)
          voiceBytes += ev.data.size
          if (voiceBytes >= voiceMaxBytes) finishAndSendVoice()
        }
      }
      rec.onerror = () => {
        if (seq !== voiceSeq) return
        if (errorMessage) errorMessage.value = VOICE_ERROR_MESSAGES.record_error
        finishAndSendVoice()
      }
      rec.start(VOICE_CHUNK_MS)
      waveformSampler.start(stream, () => seq === voiceSeq, (level) => {
        voiceSamples.push(level)
        if (voiceSamples.length > 600) voiceSamples.splice(0, voiceSamples.length - 600)
        voiceWaveform.value = downsampleWaveform(voiceSamples.slice(-VOICE_WAVEFORM_BARS * 2), VOICE_WAVEFORM_BARS)
      })
      bindVisibilityListener()
      voiceState.value = 'recording'
      voiceSeconds.value = 0
      voiceTimer = setInterval(() => {
        if (seq !== voiceSeq) return
        voiceSeconds.value += 1
        if (voiceSeconds.value >= voiceLimitSeconds) finishAndSendVoice()
      }, 1000)
    } catch (e) {
      cleanup()
      voiceTarget = null
      setError(classifyMicError(e))
    }
  }

  async function finishAndSendVoice() {
    if (voiceBusy.value) return
    const key = currentKey()
    const existing = key ? pendingByConvo.get(key) : null
    if (existing && !mediaRecorder) {
      clearError()
      await sendPendingEntry(key, existing, voiceSeq)
      return
    }
    if (voiceState.value !== 'recording' || !mediaRecorder) return

    voiceState.value = 'stopping'
    const seq = voiceSeq
    const rec = mediaRecorder
    const dur = Math.max(1, voiceSeconds.value)
    const recMime = rec.mimeType || 'audio/webm'
    const target = voiceTarget || { type: pageType(), id: pageId(), key }
    const capturedWaveform = downsampleWaveform(voiceSamples, VOICE_WAVEFORM_BARS)
    clearVoiceTimer()
    waveformSampler.stop()
    unbindVisibilityListener()

    try {
      const blob = await stopRecorderToBlob(rec, voiceChunks, recMime, VOICE_STOP_FALLBACK_MS)
      cleanup()
      if (seq !== voiceSeq) return
      if (!blob || blob.size < VOICE_MIN_BYTES) {
        voiceChunks = []
        voiceSamples = []
        voiceSeconds.value = 0
        voiceWaveform.value = []
        setError('too_short')
        return
      }
      const b64 = await readBlobBase64(blob)
      if (seq !== voiceSeq) return
      const mime = cleanVoiceMime(recMime)
      const ext = extFromVoiceMime(mime)
      const entry = {
        name: `voice_${Date.now()}.${ext}`,
        size: blob.size,
        data: b64,
        mime,
        duration: dur,
        waveform: capturedWaveform,
        target: { type: target.type, id: target.id },
        msgObj: null,
        forceInline: false,
      }
      voiceChunks = []
      voiceSamples = []
      voiceWaveform.value = capturedWaveform
      setPending(target.key || key, entry)
      voiceState.value = 'preview'
      await sendPendingEntry(target.key || key, entry, seq)
    } catch (e) {
      if (seq === voiceSeq) {
        cleanup()
        setError('send_failed', e?.message ? `发送语音失败：${e.message}` : VOICE_ERROR_MESSAGES.send_failed)
      }
    }
  }

  function retryVoiceSend() {
    const key = currentKey()
    const existing = key ? pendingByConvo.get(key) : null
    if (!existing || voiceBusy.value) return
    clearError()
    sendPendingEntry(key, existing, voiceSeq)
  }

  function discardPendingVoice() {
    const key = currentKey()
    if (key) setPending(key, null)
    voiceWaveform.value = []
    voiceSeconds.value = 0
    clearError()
    if (!voiceRecording.value) voiceState.value = 'idle'
  }

  // 切会话时只取消正在进行的录音（释放麦克风），不静默丢弃各会话已暂存的待发送语音。
  watch(
    () => [pageType(), pageId()],
    (_next, prev) => {
      if (!prev) return
      if (voiceState.value === 'recording' || voiceState.value === 'requesting_permission' || mediaRecorder) {
        abortActiveRecording()
      }
      const p = currentPending()
      if (p) {
        voiceWaveform.value = p.waveform || []
        voiceSeconds.value = p.duration || 0
        voiceState.value = 'preview'
      } else {
        voiceWaveform.value = []
        voiceSeconds.value = 0
        voiceState.value = 'idle'
      }
      voiceErrorCode.value = ''
      voiceErrorText.value = ''
    },
  )

  if (getCurrentInstance()) {
    onUnmounted(() => {
      voiceDisposed = true
      voiceSeq += 1
      stopRecorderSafely(mediaRecorder, { stop: true })
      cleanup()
    })
  }

  return {
    voiceState,
    voiceErrorCode,
    voiceErrorText,
    voiceWaveform,
    voiceRecording,
    voiceSeconds,
    voiceHasPending,
    voicePendingDuration,
    voiceMaxSeconds,
    voiceBusy,
    startVoiceRecord,
    cancelVoiceRecord,
    finishAndSendVoice,
    retryVoiceSend,
    discardPendingVoice,
    cleanup,
  }
}
