<template>
  <div
    v-show="shown"
    ref="overlayEl"
    class="preview-overlay"
    :class="{ 'is-fullscreen': isFullscreen }"
    role="dialog"
    aria-modal="true"
    aria-label="图片预览"
    tabindex="-1"
  >
    <div
      ref="stageEl"
      class="image-stage"
      style="touch-action: none"
      @mousedown.self="emit('requestClose')"
      @pointerdown="onPointerDown"
      @wheel.prevent="onWheel"
    >
      <img
        ref="imgEl"
        :src="src"
        alt="图片预览"
        class="preview-image-zoom"
        :class="{ 'is-dragging': !!dragging, 'is-switching': suppressTransition }"
        :style="imgStyle"
        draggable="false"
        @dblclick="toggleZoom"
      />
    </div>
    <UiIconButton
      v-if="canShowPrev"
      class="preview-nav preview-nav--prev"
      variant="overlay"
      round
      icon="fas fa-chevron-left"
      :aria-label="prevLabel"
      :title="prevTitle"
      :disabled="!canPrev"
      @click="emit('prev')"
    />
    <UiIconButton
      v-if="galleryTotal > 1"
      class="preview-nav preview-nav--next"
      variant="overlay"
      round
      icon="fas fa-chevron-right"
      aria-label="下一张"
      title="下一张 (→)"
      :disabled="!canNext"
      @click="emit('next')"
    />
    <div class="image-toolbar motion-fade-up-in">
      <template v-if="galleryTotal > 1">
        <span class="image-zoom-label u-tabular-nums">{{ galleryCurrent }} / {{ galleryTotal }}</span>
        <span class="image-toolbar-sep" aria-hidden="true"></span>
      </template>
      <UiIconButton variant="overlay" round icon="fas fa-search-minus" aria-label="缩小" title="缩小" :disabled="scale <= MIN_SCALE" @click="zoomStep(-0.25)" />
      <span class="image-zoom-label u-tabular-nums">{{ Math.round(scale * 100) }}%</span>
      <UiIconButton variant="overlay" round icon="fas fa-search-plus" aria-label="放大" title="放大" :disabled="scale >= MAX_SCALE" @click="zoomStep(0.25)" />
      <span class="image-toolbar-sep" aria-hidden="true"></span>
      <UiIconButton variant="overlay" round icon="fas fa-redo-alt" aria-label="旋转 90°" title="旋转 90°" @click="rotateStep" />
      <span class="image-toolbar-sep" aria-hidden="true"></span>
      <UiIconButton
        variant="overlay"
        round
        :icon="isFullscreen ? 'fas fa-compress' : 'fas fa-expand'"
        :aria-label="isFullscreen ? '退出全屏' : '全屏'"
        :title="isFullscreen ? '退出全屏' : '全屏'"
        @click="toggleFullscreen"
      />
      <span class="image-toolbar-sep" aria-hidden="true"></span>
      <UiIconButton
        variant="overlay"
        round
        :icon="downloading ? 'fas fa-spinner fa-spin' : 'fas fa-download'"
        aria-label="下载"
        title="下载"
        :disabled="downloading"
        @click="emit('download')"
      />
      <template v-if="showEdit">
        <span class="image-toolbar-sep" aria-hidden="true"></span>
        <UiIconButton variant="overlay" round icon="fas fa-edit" aria-label="用图片编辑器打开" title="用图片编辑器打开" @click="emit('edit')" />
      </template>
      <span class="image-toolbar-sep" aria-hidden="true"></span>
      <UiIconButton variant="overlay" round class="preview-close" icon="fas fa-times" aria-label="关闭" title="关闭" @click="emit('requestClose')" />
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { UiIconButton } from '@/ui'

const props = defineProps({
  src: { type: String, default: '' },
  shown: { type: Boolean, default: true },
  downloading: { type: Boolean, default: false },
  showEdit: { type: Boolean, default: true },
  canPrev: { type: Boolean, default: false },
  canNext: { type: Boolean, default: false },
  galleryCurrent: { type: Number, default: 0 },
  galleryTotal: { type: Number, default: 0 },
})

const emit = defineEmits(['requestClose', 'download', 'edit', 'prev', 'next'])

const MIN_SCALE = 0.25
const MAX_SCALE = 8
const scale = ref(1)
const rot = ref(0)
const panX = ref(0)
const panY = ref(0)
const overlayEl = ref(null)
const stageEl = ref(null)
const imgEl = ref(null)
const dragging = ref(null)
const suppressTransition = ref(false)
const isFullscreen = ref(false)
let restoreEl = null

const imgStyle = computed(() => ({
  transform: `translate(${panX.value}px, ${panY.value}px) rotate(${rot.value}deg) scale(${scale.value})`,
  cursor: dragging.value ? 'grabbing' : scale.value > 1 ? 'grab' : 'zoom-in',
  touchAction: 'none',
}))

// 左箭头（键盘 ←）在首张/单张时会去加载更早的图片；鼠标与触摸也必须能触达同一入口。
// 单张图片时原先整批隐藏左右按钮，导致只能盲按键盘。
const canShowPrev = computed(() => props.canPrev || props.galleryTotal > 1)
const prevLoadsEarlier = computed(() => props.galleryTotal <= 1 || props.galleryCurrent <= 1)
const prevLabel = computed(() => (prevLoadsEarlier.value ? '加载更早的图片' : '上一张'))
const prevTitle = computed(() => (prevLoadsEarlier.value ? '加载更早的图片 (←)' : '上一张 (←)'))

function clampPan() {
  const stage = stageEl.value
  const img = imgEl.value
  if (!stage || !img) return
  const rotated = rot.value % 180 !== 0
  const visualW = (rotated ? img.clientHeight : img.clientWidth) * scale.value
  const visualH = (rotated ? img.clientWidth : img.clientHeight) * scale.value
  const cs = getComputedStyle(stage)
  const availW = Math.max(0, stage.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0))
  const availH = Math.max(0, stage.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0))
  const maxX = Math.max(0, (visualW - availW) / 2 + 40)
  const maxY = Math.max(0, (visualH - availH) / 2 + 40)
  panX.value = Math.max(-maxX, Math.min(maxX, panX.value))
  panY.value = Math.max(-maxY, Math.min(maxY, panY.value))
}

function zoomStep(delta) {
  scale.value = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.round((scale.value + delta) * 100) / 100))
  clampPan()
}

function onFullscreenChange() {
  const active = !!overlayEl.value && document.fullscreenElement === overlayEl.value
  isFullscreen.value = active
}

async function exitFullscreenIfNeeded() {
  if (typeof document !== 'undefined' && document.fullscreenElement && overlayEl.value && document.fullscreenElement === overlayEl.value) {
    try { await document.exitFullscreen() } catch {}
  }
  isFullscreen.value = false
}

async function toggleFullscreen() {
  const el = overlayEl.value
  if (!el) return
  if (isFullscreen.value || (typeof document !== 'undefined' && document.fullscreenElement === el)) {
    await exitFullscreenIfNeeded()
    return
  }
  if (typeof el.requestFullscreen === 'function') {
    try {
      await el.requestFullscreen()
      isFullscreen.value = true
      return
    } catch {}
  }
  isFullscreen.value = true
}

function rotateStep() {
  rot.value += 90
  clampPan()
}

let lastHorizWheelAt = 0
function onWheel(e) {
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 12 && scale.value <= 1.05) {
    const now = Date.now()
    if (now - lastHorizWheelAt < 280) return
    lastHorizWheelAt = now
    if (e.deltaX < 0) emit('prev')
    else if (props.canNext) emit('next')
    return
  }
  const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1
  scale.value = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale.value * factor))
  clampPan()
}

const activePointers = new Map()
let pinchState = null
let panState = null
let swipeState = null
let pointerListenersBound = false
const SWIPE_THRESHOLD = 50

function bindPointerListeners() {
  if (pointerListenersBound) return
  pointerListenersBound = true
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerUp)
  document.body.style.userSelect = 'none'
}

function unbindPointerListeners() {
  if (!pointerListenersBound) return
  pointerListenersBound = false
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerUp)
  document.body.style.userSelect = ''
}

function clearPointerState() {
  activePointers.clear()
  pinchState = null
  panState = null
  swipeState = null
  dragging.value = null
  unbindPointerListeners()
}

function getTwoPointerMetrics() {
  const pts = Array.from(activePointers.values())
  if (pts.length < 2) return null
  const a = pts[0]
  const b = pts[1]
  return {
    dist: Math.hypot(b.x - a.x, b.y - a.y),
    midX: (a.x + b.x) / 2,
    midY: (a.y + b.y) / 2,
  }
}

function onPointerDown(e) {
  if (e.pointerType === 'mouse' && e.button !== 0) return
  const onImg = e.target === imgEl.value
  if (e.pointerType === 'mouse' && !onImg) return

  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType })
  bindPointerListeners()

  if (activePointers.size >= 2) {
    const metrics = getTwoPointerMetrics()
    if (metrics) {
      pinchState = {
        dist: metrics.dist,
        midX: metrics.midX,
        midY: metrics.midY,
        scale: scale.value,
        panX: panX.value,
        panY: panY.value,
      }
      panState = null
      swipeState = null
      dragging.value = 'pinch'
    }
    return
  }

  if (e.pointerType === 'mouse') {
    e.preventDefault()
    panState = { x: e.clientX - panX.value, y: e.clientY - panY.value }
    swipeState = null
    dragging.value = 'pan'
  } else if (scale.value > 1.05) {
    panState = { x: e.clientX - panX.value, y: e.clientY - panY.value }
    swipeState = null
    dragging.value = 'pan'
  } else {
    swipeState = { startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY }
    panState = null
    dragging.value = null
  }
}

function onPointerMove(e) {
  if (!activePointers.has(e.pointerId)) return
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType })

  if (activePointers.size >= 2 && pinchState) {
    const metrics = getTwoPointerMetrics()
    if (!metrics) return
    if (pinchState.dist > 0) {
      scale.value = Math.max(MIN_SCALE, Math.min(MAX_SCALE, pinchState.scale * (metrics.dist / pinchState.dist)))
    }
    panX.value = pinchState.panX + (metrics.midX - pinchState.midX)
    panY.value = pinchState.panY + (metrics.midY - pinchState.midY)
    clampPan()
    return
  }

  if (panState) {
    panX.value = e.clientX - panState.x
    panY.value = e.clientY - panState.y
    clampPan()
    return
  }

  if (swipeState) {
    swipeState.lastX = e.clientX
    swipeState.lastY = e.clientY
  }
}

function onPointerUp(e) {
  const wasPinching = !!pinchState
  const finishingSwipe = swipeState && activePointers.size === 1 && e.type === 'pointerup' ? { ...swipeState } : null

  activePointers.delete(e.pointerId)

  if (activePointers.size >= 2) {
    const metrics = getTwoPointerMetrics()
    if (metrics) {
      pinchState = {
        dist: metrics.dist,
        midX: metrics.midX,
        midY: metrics.midY,
        scale: scale.value,
        panX: panX.value,
        panY: panY.value,
      }
    }
    return
  }

  if (activePointers.size === 1) {
    pinchState = null
    swipeState = null
    const [rem] = activePointers.values()
    if (rem && scale.value > 1.05) {
      panState = { x: rem.x - panX.value, y: rem.y - panY.value }
      dragging.value = 'pan'
    } else {
      panState = null
      dragging.value = null
    }
    return
  }

  clearPointerState()

  if (!wasPinching && finishingSwipe && scale.value <= 1.05) {
    const dx = finishingSwipe.lastX - finishingSwipe.startX
    const dy = finishingSwipe.lastY - finishingSwipe.startY
    if (Math.abs(dx) > SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy) * 1.2) {
      if (dx < 0) {
        if (props.canNext) emit('next')
      } else {
        emit('prev')
      }
    }
  }
}

function resetView() {
  scale.value = 1
  rot.value = 0
  panX.value = 0
  panY.value = 0
}

function toggleZoom() {
  if (scale.value !== 1) {
    resetView()
  } else {
    scale.value = 2
    clampPan()
  }
}

function onKeydown(e) {
  if (!props.shown) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    emit('requestClose')
    return
  }
  if (e.key === 'ArrowLeft') {
    e.preventDefault()
    e.stopPropagation()
    emit('prev')
    return
  }
  if (e.key === 'ArrowRight') {
    e.preventDefault()
    e.stopPropagation()
    if (props.canNext) emit('next')
    return
  }
  if (e.key !== 'Tab' || !overlayEl.value) return
  const focusables = Array.from(overlayEl.value.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    .filter((el) => el.getClientRects().length > 0)
  if (!focusables.length) {
    e.preventDefault()
    overlayEl.value.focus({ preventScroll: true })
    return
  }
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  const active = document.activeElement
  if (!overlayEl.value.contains(active)) {
    e.preventDefault()
    first.focus({ preventScroll: true })
  } else if (e.shiftKey && (active === first || active === overlayEl.value)) {
    e.preventDefault()
    last.focus({ preventScroll: true })
  } else if (!e.shiftKey && active === last) {
    e.preventDefault()
    first.focus({ preventScroll: true })
  }
}

function focusOnOpen() {
  restoreEl = document.activeElement
  nextTick(() => {
    const closeBtn = overlayEl.value?.querySelector('.preview-close')
    ;(closeBtn || overlayEl.value)?.focus({ preventScroll: true })
  })
}

function resetViewInstant() {
  suppressTransition.value = true
  resetView()
  nextTick(() => {
    requestAnimationFrame(() => {
      suppressTransition.value = false
    })
  })
}

watch(() => props.src, resetViewInstant)
watch(() => props.shown, (open) => {
  if (open) {
    resetViewInstant()
    focusOnOpen()
  } else {
    void exitFullscreenIfNeeded()
    if (restoreEl && document.contains(restoreEl) && typeof restoreEl.focus === 'function') {
      restoreEl.focus({ preventScroll: true })
      restoreEl = null
    }
  }
})
onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  document.addEventListener('fullscreenchange', onFullscreenChange)
  if (props.shown) focusOnOpen()
})
onUnmounted(() => {
  clearPointerState()
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  void exitFullscreenIfNeeded()
  if (restoreEl && document.contains(restoreEl) && typeof restoreEl.focus === 'function') {
    restoreEl.focus({ preventScroll: true })
  }
  restoreEl = null
})
</script>
