import { ref, computed, nextTick, watch, getCurrentInstance, onUnmounted } from 'vue'
import { store } from '../../store.js'
import {
  applyChatToStore,
  sendChatMessage,
  compressImage,
  compressBase64Image,
  getMaxMsgLength,
} from '../../utils.js'
import { QUANCODE, qqfaceShortCode } from '../../qqface-data.js'
import { showToast } from '../useToast.js'

// Opus 码率：16kbps（约 2KB/s，base64 后约 2.67KB/s）；
// 可录时长完全依据 /chat/info 返回的 limit.length_limit（getMaxMsgLength()）动态计算。
const VOICE_BITS_PER_SECOND = 16000
const VOICE_CHUNK_MS = 250
// JSON 外壳（name/size/mime/duration 等）与 final base64 取整的保守余量。
const VOICE_PAYLOAD_RESERVE = 2048
// MediaRecorder.stop() 后 onstop 在个别设备上可能丢失：兜底直接取已收 chunk。
const VOICE_STOP_FALLBACK_MS = 2000

function isImageFile(name) {
  return /\.(jpg|jpeg|png|gif|bmp|webp|ico)$/i.test(name || '')
}

/**
 * 输入区附件/图片粘贴/拖拽文件/系统相机拍照/自定义表情管理。
 */
export function useInputMedia({
  pageType,
  pageId,
  sending,
  errorMessage,
  tokenInfo,
  pendingFiles,
  focusInput,
  insertAtCaret,
  onOpenPreview,
}) {
  const cameraBusy = ref(false)
  const voiceRecording = ref(false)
  const voiceSeconds = ref(0)
  const voiceHasPending = ref(false)
  const voicePendingDuration = ref(0)
  const voiceBusy = ref(false)
  let mediaRecorder = null
  let mediaStream = null
  let voiceChunks = []
  let voiceTimer = null
  let voiceBytes = 0
  let voiceMaxBytes = 0
  let voiceLimitSeconds = 0
  // 录音开始时固定投递目标：录音中切会话不能把语音发给新会话。
  let voiceTarget = null
  // 已录制/已编码、等待发送或发送失败待重试的语音（失败不丢弃）。
  let voicePending = null
  // 录音代际：取消/重新开始时自增，异步链路在 await 后据此放弃过期结果。
  let voiceSeq = 0
  // 组件是否已卸载：卸载发生在 getUserMedia await 期间时，等它返回后要立刻释放麦克风。
  let voiceDisposed = false

  function addPendingFile(name, size, data, mime) {
    const isImage = isImageFile(name)
    const thumbUrl = isImage && data && mime ? `data:${mime};base64,${data}` : ''
    pendingFiles.value.push({ name, size, data, mime, isImage, thumbUrl })
    nextTick(() => focusInput?.())
  }

  function removePendingFile(idx) {
    pendingFiles.value.splice(idx, 1)
  }

  function previewPendingFile(pf) {
    if (pf.isImage) {
      onOpenPreview({ type: 'image', title: pf.name, src: pf.thumbUrl, text: '' })
    } else if (pf.data) {
      window.api.downloadFile(pf.data, pf.name, pf.mime)
    }
  }

  function supportsFileUpload() {
    return Array.isArray(store.serverCaps) && store.serverCaps.includes('files')
  }

  function maxFileUploadBytes() {
    const n = Number(store.fileLimit)
    return Number.isFinite(n) && n > 0 ? n : 10 * 1024 * 1024
  }

  function readBlobBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const res = String(reader.result || '')
        const idx = res.indexOf(',')
        resolve(idx >= 0 ? res.slice(idx + 1) : res)
      }
      reader.onerror = () => reject(reader.error || new Error('读取文件失败'))
      reader.readAsDataURL(file)
    })
  }

  async function sendFileMessage() {
    if (sending.value) return
    sending.value = true
    try {
      const sel = await window.api.selectFile()
      if (!sel.success) return
      let data = sel.data
      let size = sel.size
      let mime = sel.mime
      if (supportsFileUpload()) {
        const limit = maxFileUploadBytes()
        if (size > limit) {
          errorMessage.value = `文件超过上限（${Math.round(limit / 1048576)}MB）`
          return
        }
        errorMessage.value = ''
        addPendingFile(sel.name, size, data, mime || 'application/octet-stream')
        return
      }
      if (mime?.startsWith('image/')) {
        const result = await compressBase64Image(data, mime)
        if (result) { data = result.data; size = result.size }
        mime = 'image/jpeg'
      }
      addPendingFile(sel.name, size, data, mime)
    } catch {
      errorMessage.value = '发送失败'
    } finally {
      sending.value = false
    }
  }

  async function onPaste(e) {
    const items = e.clipboardData?.items
    if (!items) return
    const codeText = (e.clipboardData.getData('text/plain') || '').trim()
    if (codeText && /^\/[\p{L}\p{N}_]+$/u.test(codeText) && QUANCODE.has(codeText.toLowerCase())) return
    let imgItem = null
    for (const item of items) {
      if (item.type.startsWith('image/')) { imgItem = item; break }
    }
    if (!imgItem) return
    e.preventDefault()
    const file = imgItem.getAsFile()
    if (!file) return
    sending.value = true
    try {
      if (supportsFileUpload()) {
        const limit = maxFileUploadBytes()
        if (file.size > limit) {
          errorMessage.value = `图片超过上限（${Math.round(limit / 1048576)}MB）`
          return
        }
        const data = await readBlobBase64(file)
        errorMessage.value = ''
        addPendingFile(`pasted_${Date.now()}.png`, file.size, data, file.type || 'image/png')
        return
      }
      const result = await compressImage(file)
      if (!result) return
      addPendingFile(`pasted_${Date.now()}.png`, result.size, result.data, 'image/jpeg')
    } catch {
      errorMessage.value = '粘贴图片发送失败'
    } finally {
      sending.value = false
    }
  }

  async function sendDroppedFile(file) {
    if (sending.value || !file) return
    sending.value = true
    try {
      if (supportsFileUpload()) {
        const limit = maxFileUploadBytes()
        if (file.size > limit) {
          errorMessage.value = `文件超过上限（${Math.round(limit / 1048576)}MB）`
          return
        }
        const data = await readBlobBase64(file)
        errorMessage.value = ''
        addPendingFile(file.name || 'unnamed_file', file.size, data, file.type || 'application/octet-stream')
        return
      }
      const result = await compressImage(file)
      if (!result) return
      const mime = file.type?.startsWith('image/') ? 'image/jpeg' : (file.type || 'application/octet-stream')
      addPendingFile(file.name || 'unnamed_file', result.size, result.data, mime)
    } catch (e) {
      console.error('[sendDroppedFile] 上传失败:', e)
      errorMessage.value = '上传失败: ' + (e.message || String(e))
    } finally {
      sending.value = false
    }
  }

  function onEmojiSelect(face) {
    insertAtCaret(qqfaceShortCode(face) + ' ')
  }

  function onUnicodeSelect(char) {
    if (!char) return
    insertAtCaret(char)
  }

  async function onStickerSelect(sticker) {
    const msgObj = { type: 'sticker', data: sticker.data, mime: sticker.mime, name: sticker.name }
    try {
      const r = await sendChatMessage({ type: pageType(), targetId: pageId(), msgObj })
      if (!r.success) {
        errorMessage.value = r.err?.message || '发送失败'
      } else {
        errorMessage.value = ''
        const { tokenInfo: info } = applyChatToStore(r, pageType(), pageId())
        tokenInfo.value = info
      }
    } catch {
      errorMessage.value = '发送失败'
    }
  }

  function previewSticker(sticker) {
    if (!sticker || !sticker.data) return
    const src = sticker.mime ? `data:${sticker.mime};base64,${sticker.data}` : ''
    onOpenPreview({ type: 'image', title: sticker.name || '表情', src, text: '' })
  }

  async function addSticker() {
    if (sending.value) return
    sending.value = true
    try {
      const sel = await window.api.selectImage()
      if (!sel.success) return
      let data = sel.data
      let mime = sel.mime
      if (sel.mime && !/^image\/gif$/i.test(sel.mime)) {
        const result = await compressBase64Image(data, mime)
        if (result) { data = result.data; mime = 'image/jpeg' }
      }
      store.stickers.push({ name: sel.name, data, mime })
    } catch {
      errorMessage.value = '添加表情失败'
    } finally {
      sending.value = false
    }
  }

  function removeSticker(index) {
    store.stickers.splice(index, 1)
  }

  async function cancelPhoto() {
    try { await window.api.cancelCamera() } catch {}
  }

  async function takePhoto() {
    if (cameraBusy.value) { await cancelPhoto(); return }
    cameraBusy.value = true
    errorMessage.value = ''
    try {
      const r = await window.api.launchCamera()
      if (!r || !r.success) {
        if (!r?.canceled) errorMessage.value = (r && r.error) || '打开相机失败'
        return
      }
      let data = r.data
      let size = r.size
      const compressed = await compressBase64Image(data, r.mime || 'image/jpeg')
      if (compressed) { data = compressed.data; size = compressed.size }
      addPendingFile(r.name, size, data, 'image/jpeg')
    } catch {
      errorMessage.value = '拍照失败'
    } finally {
      cameraBusy.value = false
    }
  }

  /**
   * 依据当前「单条消息长度上限」动态推算可录字节数与秒数预算。
   * 语音消息体 = 固定 JSON 外壳 + base64 音频；base64 长度 ≈ ceil(bytes/3)*4。
   */
  function computeVoiceBudget() {
    const rawLimit = Number(store.tokenLimit?.length_limit ?? store.tokenLimit?.lengthLimit)
    const maxLen = Number.isFinite(rawLimit) && rawLimit >= 1024 ? Math.floor(rawLimit) : getMaxMsgLength()
    const sample = {
      type: 'file',
      name: `voice_${Date.now()}.webm`,
      size: 0,
      data: '',
      mime: 'audio/webm',
      duration: 9999,
    }
    const overhead = JSON.stringify(sample).length
    const budgetChars = Math.max(1024, maxLen - overhead - VOICE_PAYLOAD_RESERVE)
    const maxBytes = Math.floor((budgetChars * 3) / 4)
    const bytesPerSecond = VOICE_BITS_PER_SECOND / 8
    return {
      maxBytes,
      maxSeconds: Math.max(1, Math.floor(maxBytes / bytesPerSecond)),
    }
  }

  const voiceMaxSeconds = computed(() => computeVoiceBudget().maxSeconds)

  function clearVoiceTimer() {
    if (voiceTimer) {
      clearInterval(voiceTimer)
      voiceTimer = null
    }
  }

  /** 释放麦克风与 MediaRecorder（不动已收 chunk，调用方决定保留还是清空）。 */
  function cleanupVoiceResources() {
    clearVoiceTimer()
    if (mediaStream) {
      try { mediaStream.getTracks().forEach((t) => t.stop()) } catch {}
      mediaStream = null
    }
    const rec = mediaRecorder
    mediaRecorder = null
    if (rec) {
      try {
        rec.ondataavailable = null
        rec.onstop = null
        rec.onerror = null
      } catch {}
    }
  }

  function resetVoiceState() {
    clearVoiceTimer()
    voiceChunks = []
    voiceBytes = 0
    voicePending = null
    voiceHasPending.value = false
    voicePendingDuration.value = 0
    voiceTarget = null
    voiceRecording.value = false
    voiceSeconds.value = 0
    // 取消/失败链路可能发生在 finishAndSendVoice 的 await 期间，seq 已变导致其 finally
    // 不再复原 busy；这里兜底，避免语音按钮永久禁用。
    voiceBusy.value = false
  }

  function cancelVoiceRecord() {
    voiceSeq += 1
    const rec = mediaRecorder
    if (rec && rec.state !== 'inactive') {
      try {
        rec.ondataavailable = null
        rec.onstop = null
        rec.onerror = null
        rec.stop()
      } catch {}
    }
    cleanupVoiceResources()
    resetVoiceState()
  }

  async function startVoiceRecord() {
    if (voiceRecording.value || voiceBusy.value || sending.value) return
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
      errorMessage.value = '当前环境不支持语音录制'
      return
    }
    // 录音开始时固定会话：录音中切会话由下面的 watch 直接取消，不会发错人。
    const target = { type: pageType(), id: pageId() }
    if (target.id == null) {
      errorMessage.value = '请先选择一个会话再录音'
      return
    }
    errorMessage.value = ''
    const seq = ++voiceSeq
    try {
      const budget = computeVoiceBudget()
      voiceMaxBytes = budget.maxBytes
      voiceLimitSeconds = budget.maxSeconds
      voiceBytes = 0
      voiceChunks = []
      voicePending = null
      voiceHasPending.value = false
      voicePendingDuration.value = 0
      voiceTarget = target
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true })
      // await 期间用户可能切会话/取消/关闭组件：拿到麦克风后立刻放弃，不发到旧会话。
      if (voiceDisposed || seq !== voiceSeq || pageType() !== target.type || String(pageId()) !== String(target.id)) {
        cleanupVoiceResources()
        return
      }
      const mimeTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg']
      const chosenMime = mimeTypes.find((t) => MediaRecorder.isTypeSupported?.(t)) || ''
      const options = { audioBitsPerSecond: VOICE_BITS_PER_SECOND }
      if (chosenMime) options.mimeType = chosenMime
      const rec = new MediaRecorder(mediaStream, options)
      mediaRecorder = rec
      rec.ondataavailable = (ev) => {
        if (seq !== voiceSeq) return
        if (ev.data && ev.data.size > 0) {
          voiceChunks.push(ev.data)
          voiceBytes += ev.data.size
          // 码率波动/服务端下调 limit 时也不能等满了才失败：字节预算一破就按「到时」处理并正常发送。
          if (voiceBytes >= voiceMaxBytes) finishAndSendVoice()
        }
      }
      rec.onerror = () => {
        if (seq !== voiceSeq) return
        // 录音器报错时保留已经收到的音频，尽量发出一条而不是静默丢弃。
        errorMessage.value = '录音出错，已保留已录内容并尝试发送'
        finishAndSendVoice()
      }
      rec.start(VOICE_CHUNK_MS)
      voiceRecording.value = true
      voiceSeconds.value = 0
      voiceTimer = setInterval(() => {
        if (seq !== voiceSeq) return
        voiceSeconds.value += 1
        if (voiceSeconds.value >= voiceLimitSeconds) finishAndSendVoice()
      }, 1000)
    } catch (e) {
      errorMessage.value = '无法访问麦克风：' + (e?.message || '权限被拒绝')
      cancelVoiceRecord()
    }
  }

  /** 把已编码的语音发给录音开始时固定的会话；失败保留 payload，可再次点击「发送」重试。 */
  async function sendPendingVoice(seq) {
    const pending = voicePending
    if (!pending) return
    if (seq != null && seq !== voiceSeq) return
    const target = pending.target
    try {
      const r = await sendChatMessage({ type: target.type, targetId: target.id, msgObj: pending.msgObj })
      if (seq != null && seq !== voiceSeq) return
      if (!r.success) {
        errorMessage.value = r.err?.message || '发送语音失败'
        // 发送失败：退出录音态，保留待重发语音供用户点「重发」或「丢弃」。
        voiceRecording.value = false
        voiceHasPending.value = true
        return
      }
      errorMessage.value = ''
      const { tokenInfo: info } = applyChatToStore(r, target.type, target.id)
      tokenInfo.value = info
      resetVoiceState()
    } catch (e) {
      if (seq != null && seq !== voiceSeq) return
      errorMessage.value = '发送语音失败：' + (e?.message || '未知错误')
      voiceRecording.value = false
      voiceHasPending.value = true
    } finally {
      if (seq == null || seq === voiceSeq) voiceChunks = []
    }
  }

  async function finishAndSendVoice() {
    if (voiceBusy.value) return
    // 上一次发送失败留下的 payload：直接重试，不重新录音。
    if (voicePending && !mediaRecorder) {
      voiceBusy.value = true
      try {
        await sendPendingVoice(voiceSeq)
      } finally {
        voiceBusy.value = false
      }
      return
    }
    if (!voiceRecording.value || !mediaRecorder) return
    voiceBusy.value = true
    const seq = voiceSeq
    const rec = mediaRecorder
    const dur = Math.max(1, voiceSeconds.value)
    const recMime = rec.mimeType || 'audio/webm'
    clearVoiceTimer()
    try {
      // 先把已收 chunk 固化成 Blob；onstop 丢失/超时也不能让录音丢在这里。
      const blob = await new Promise((resolve) => {
        let settled = false
        let fallbackTimer = null
        const settle = () => {
          if (settled) return
          settled = true
          if (fallbackTimer) clearTimeout(fallbackTimer)
          resolve(new Blob(voiceChunks, { type: recMime }))
        }
        fallbackTimer = setTimeout(settle, VOICE_STOP_FALLBACK_MS)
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
      cleanupVoiceResources()
      voiceRecording.value = false
      if (seq !== voiceSeq) return
      if (!blob || blob.size < 64) {
        resetVoiceState()
        errorMessage.value = '录音时间过短'
        return
      }
      const b64 = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '')
        reader.onerror = reject
        reader.readAsDataURL(blob)
      })
      if (seq !== voiceSeq) return
      const ext = recMime.includes('ogg') ? 'ogg' : 'webm'
      let msgObj = {
        type: 'file',
        name: `voice_${Date.now()}.${ext}`,
        size: blob.size,
        data: b64,
        mime: recMime.split(';')[0] || 'audio/webm',
        duration: dur,
      }
      const maxLen = getMaxMsgLength()
      let content = JSON.stringify(msgObj)
      if (content.length > maxLen) {
        // 正常路径下字节预算已保证不超限；这里只兜底「录音期间服务端下调 limit」等极端情况。
        // 按上限截断 base64 尾部（WebM 是流式容器，截断后前缀仍可播放），而不是直接丢整段录音。
        const overhead = JSON.stringify({ ...msgObj, data: '' }).length
        const allowed = Math.max(0, maxLen - overhead)
        const keep = allowed - (allowed % 4)
        if (keep >= 4) {
          msgObj = { ...msgObj, data: b64.slice(0, keep), size: Math.floor((keep * 3) / 4) }
          content = JSON.stringify(msgObj)
          showToast('录音过长，已截断到可发送长度', 'warning')
        }
      }
      if (content.length > maxLen) {
        // 极小上限等无法截断的情况：退出录音态并保留录音，给出明确提示，用户可丢弃后重录。
        voicePending = { msgObj, target: voiceTarget || { type: pageType(), id: pageId() } }
        voiceHasPending.value = true
        voicePendingDuration.value = dur
        voiceRecording.value = false
        errorMessage.value = `录音过长（${content.length}/${maxLen} 字符），已保留录音，请缩短后重试`
        return
      }
      voiceChunks = []
      voicePending = { msgObj, target: voiceTarget || { type: pageType(), id: pageId() } }
      voiceHasPending.value = true
      voicePendingDuration.value = dur
      await sendPendingVoice(seq)
    } catch (e) {
      if (seq === voiceSeq) {
        errorMessage.value = '发送语音失败：' + (e?.message || '未知错误')
        cleanupVoiceResources()
        voiceRecording.value = false
      }
    } finally {
      if (seq === voiceSeq) voiceBusy.value = false
    }
  }

  // 录音中切会话/卸载组件：直接取消录音，避免麦克风继续录到上限后自动外发到别的会话。
  watch(
    () => [pageType(), pageId()],
    (next, prev) => {
      if (!prev) return
      if (voiceRecording.value || voicePending || mediaRecorder) cancelVoiceRecord()
    },
  )
  if (getCurrentInstance()) {
    onUnmounted(() => {
      voiceDisposed = true
      if (voiceRecording.value || voicePending || mediaRecorder) cancelVoiceRecord()
    })
  }


  return {
    cameraBusy,
    voiceRecording,
    voiceSeconds,
    voiceHasPending,
    voicePendingDuration,
    voiceMaxSeconds,
    voiceBusy,
    startVoiceRecord,
    cancelVoiceRecord,
    finishAndSendVoice,
    removePendingFile,
    previewPendingFile,
    sendFileMessage,
    onPaste,
    sendDroppedFile,
    onEmojiSelect,
    onUnicodeSelect,
    onStickerSelect,
    previewSticker,
    addSticker,
    removeSticker,
    takePhoto,
  }
}
