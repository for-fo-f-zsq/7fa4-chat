import { computed, onBeforeUnmount, ref, watch } from 'vue'

const PULL_CANCEL_PX = 40
const HOLD_MS = 260

export function formatVoiceClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/**
 * 语音模式下的按住说话 / 点击录制 / 上滑取消手势跟踪与状态文案。
 */
export function useVoiceGesture({
  msgFmt,
  sending,
  inputDisabled,
  voiceState,
  voiceBusy,
  voiceRecording,
  startVoiceRecord,
  cancelVoiceRecord,
  finishAndSendVoice,
  onEnterVoiceMode,
}) {
  const voicePullCancel = ref(false)
  let voiceGestureCleanup = null

  function stopVoiceGestureTracking() {
    if (voiceGestureCleanup) {
      voiceGestureCleanup()
      voiceGestureCleanup = null
    }
    voicePullCancel.value = false
  }

  const voiceStateLabel = computed(() => {
    switch (voiceState.value) {
      case 'requesting_permission': return '正在请求麦克风权限…'
      case 'stopping': return '正在处理录音…'
      case 'uploading': return '正在上传语音…'
      case 'sending': return '正在发送语音…'
      default: return '正在处理语音…'
    }
  })

  watch(msgFmt, (mode) => {
    if (mode !== 'voice') {
      stopVoiceGestureTracking()
      if (voiceRecording.value) cancelVoiceRecord()
    } else if (typeof onEnterVoiceMode === 'function') {
      onEnterVoiceMode()
    }
  })

  onBeforeUnmount(stopVoiceGestureTracking)

  function startVoiceGesture(e, { startNew }) {
    if (sending.value || inputDisabled() || voiceBusy.value) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    stopVoiceGestureTracking()
    const activePointerId = e.pointerId
    const startY = e.clientY
    const startAt = Date.now()
    let canceled = false

    if (startNew) startVoiceRecord()

    const isSamePointer = (ev) => activePointerId == null || ev?.pointerId == null || ev.pointerId === activePointerId

    const onMove = (ev) => {
      if (!isSamePointer(ev)) return
      const dy = startY - ev.clientY
      voicePullCancel.value = dy >= PULL_CANCEL_PX
    }

    const finish = (ev, aborted) => {
      if (ev && !isSamePointer(ev)) return
      const dy = ev ? (startY - ev.clientY) : 0
      const shouldCancel = aborted || voicePullCancel.value || dy >= PULL_CANCEL_PX
      const heldMs = Date.now() - startAt
      stopVoiceGestureTracking()
      if (canceled) return
      canceled = true
      if (shouldCancel) {
        cancelVoiceRecord()
      } else if (startNew && heldMs >= HOLD_MS) {
        finishAndSendVoice()
      }
    }

    const onUp = (ev) => finish(ev, false)
    const onCancel = (ev) => finish(ev, true)
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    voiceGestureCleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
    }
  }

  function onVoicePointerDown(e) {
    if (voiceRecording.value) return
    startVoiceGesture(e, { startNew: true })
  }

  function onRecordingPointerDown(e) {
    if (!voiceRecording.value) return
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return
    startVoiceGesture(e, { startNew: false })
  }

  return {
    voicePullCancel,
    voiceStateLabel,
    formatVoiceClock,
    stopVoiceGestureTracking,
    onVoicePointerDown,
    onRecordingPointerDown,
  }
}
