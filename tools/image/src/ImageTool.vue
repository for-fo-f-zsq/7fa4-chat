<template>
  <ToolWorkspaceShell
    class="img-tool-wrap"
    @dragover.prevent="onDragOver"
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
  >
    <template #header>
      <ImageHeaderBar
        :current-name="currentName"
        :width="width"
        :height="height"
        :mime="mime"
        :dirty="dirty"
        :saved-name="savedName"
        :saved-path="savedPath"
        :saving="saving"
        :loading="loading"
        :canvas-ready="canvasReady"
        @open="openImage"
        @new="newCanvas"
        @save="save"
        @save-as="saveAs"
        @send="sendToChat"
      />
    </template>

    <div :class="['img-editor', { 'is-drag-over': isDragOver }]">
      <div v-if="isDragOver" class="img-drop-overlay" aria-hidden="true">
        <i class="fas fa-file-import"></i>
        <span>松开鼠标以载入图片</span>
      </div>

      <ImageToolbar
        v-model:tool="tool"
        v-model:color="color"
        v-model:size="size"
        :can-undo="canUndo"
        :can-redo="canRedo"
        @undo="undo"
        @redo="redo"
        @rotate-c-w="rotate90CW"
        @rotate-c-c-w="rotate90CCW"
        @flip-h="flipHorizontal"
        @flip-v="flipVertical"
        @clear="clearCanvas"
      />

      <ImageCanvasStage
        :set-wrap-el="(el) => { wrapEl = el }"
        :set-canvas-el="(el) => { canvasEl = el }"
        :set-text-ref="(el) => { textRef = el }"
        :canvas-style-w="canvasStyleW"
        :canvas-style-h="canvasStyleH"
        :zoom-scale="zoomScale"
        :loading="loading"
        :load-error="loadError"
        :text-draft="textDraft"
        :text-box-left="textBoxLeft"
        :text-box-top="textBoxTop"
        v-model:font-size="fontSize"
        v-model:color="color"
        :is-panning="isPanning"
        :is-space-pressed="isSpacePressed"
        :resizable="canvasReady"
        :resize-preview="resizePreview"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @resize-start="onResizeStart"
        @commit-text="commitText"
        @cancel-text="cancelText"
      />
    </div>

    <template v-if="canvasReady" #footer>
      <div class="p-status-bar img-footer">
        <span class="img-meta">
          {{ currentName || '未命名.png' }} · {{ width }} × {{ height }}px{{ mime === 'image/jpeg' ? ' · JPEG' : mime === 'image/png' ? ' · PNG' : mime === 'image/webp' ? ' · WEBP' : ' · 保存时将转为 PNG' }}
        </span>
        <div class="img-footer-zoom" title="缩放画布（5% - 800%）">
          <UiIconButton
            size="sm"
            icon="fas fa-search-minus"
            title="缩小"
            aria-label="缩小"
            @click="zoomOut"
          />
          <UiSlider
            class="img-zoom-slider"
            :model-value="Math.round(zoomScale * 100)"
            :min="5"
            :max="800"
            :step="5"
            :show-value="false"
            size="sm"
            aria-label="缩放比例"
            @update:model-value="zoomTo($event / 100)"
          />
          <UiIconButton
            size="sm"
            icon="fas fa-search-plus"
            title="放大"
            aria-label="放大"
            @click="zoomIn"
          />
          <UiButton
            size="sm"
            variant="text"
            class="img-zoom-value"
            title="点击恢复 100%"
            @click="zoomReset"
          >
            {{ Math.round(zoomScale * 100) }}%
          </UiButton>
          <UiIconButton
            size="sm"
            icon="fas fa-expand"
            title="适配窗口"
            aria-label="适配窗口"
            @click="zoomFit"
          />
        </div>
        <span class="img-footer-hint">支持拖拽/粘贴图片 · 拖动四边/四角调整画布 · 滚轮缩放 · 空格拖拽平移</span>
      </div>
    </template>
  </ToolWorkspaceShell>
</template>

<script setup>
import { ref, watch, onMounted, onUnmounted } from 'vue'
import { UiButton, UiIconButton, UiSlider } from '@/ui'
import { useDialog } from '@shared/composables/useDialog.js'
import { useToast } from '@shared/composables/useToast.js'
import { useToolDraftCache } from '@shared/composables/useToolDraftCache.js'
import { toolOpenFile, toolSaveFile } from '@shared/composables/useToolFile.js'
import ToolWorkspaceShell from '@shared/ui/ToolWorkspaceShell.vue'
import { useImageCanvas } from './useImageCanvas.js'
import ImageHeaderBar from './components/ImageHeaderBar.vue'
import ImageToolbar from './components/ImageToolbar.vue'
import ImageCanvasStage from './components/ImageCanvasStage.vue'

const DEFAULT_CANVAS_NAME = '未命名.png'
const DEFAULT_CANVAS_WIDTH = 800
const DEFAULT_CANVAS_HEIGHT = 600

const emit = defineEmits(['back', 'sendImage'])

const dialog = useDialog()
const toast = useToast()

const dirty = ref(false)
const currentName = ref(DEFAULT_CANVAS_NAME)
const savedName = ref('')
const savedPath = ref('')
const saving = ref(false)
const isDragOver = ref(false)

const {
  canvasEl,
  wrapEl,
  textRef,
  tool,
  color,
  size,
  loading,
  loadError,
  canUndo,
  canRedo,
  textDraft,
  textBoxLeft,
  textBoxTop,
  fontSize,
  width,
  height,
  mime,
  zoomScale,
  canvasReady,
  canvasStyleW,
  canvasStyleH,
  isPanning,
  isSpacePressed,
  isDrawing,
  hasCanvas,
  initLayers,
  onWheel,
  zoomTo,
  zoomIn,
  zoomOut,
  zoomReset,
  zoomFit,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  cancelText,
  commitText,
  undo,
  redo,
  clearCanvas,
  resizePreview,
  startResize,
  cancelResize,
  rotate90CW,
  rotate90CCW,
  flipHorizontal,
  flipVertical,
  loadImageData,
  flatten
} = useImageCanvas({ dialog, dirty, currentName, saving })

function baseNameOf(filePath, fallback = DEFAULT_CANVAS_NAME) {
  if (!filePath) return fallback
  return String(filePath).split(/[\\/]/).pop() || fallback
}

function setSavedMeta({ name = '', path = '' } = {}) {
  const resolved = name || baseNameOf(path, DEFAULT_CANVAS_NAME)
  currentName.value = resolved
  savedName.value = path ? resolved : name
  savedPath.value = path || ''
}

function resetMeta(nextName = DEFAULT_CANVAS_NAME) {
  currentName.value = nextName
  savedName.value = ''
  savedPath.value = ''
}

const draftCache = useToolDraftCache({
  key: 'image:last-canvas',
  delayMs: 500,
  serialize: () => {
    if (!canvasReady.value || !hasCanvas()) return null
    try {
      const f = flatten()
      if (!f || !f.base64) return null
      return {
        data: f.base64,
        mime: f.mime || 'image/png',
        name: currentName.value || f.name || DEFAULT_CANVAS_NAME,
        savedName: savedName.value || '',
        savedPath: savedPath.value || '',
        dirty: Boolean(dirty.value),
        width: width.value,
        height: height.value
      }
    } catch {
      return null
    }
  }
})

let draftRestored = false

async function confirmDiscard(msg) {
  if (!dirty.value) return true
  return await dialog.confirm(msg)
}

async function openImage() {
  if (!(await confirmDiscard('当前有未保存的绘制，确定放弃并打开新图片？'))) return
  const r = await toolOpenFile({
    mode: 'image',
    accept: 'image/*',
    title: '打开图片',
    filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
  })
  if (!r || !r.success) {
    if (r && !r.canceled && r.error) {
      toast.showToast(`打开图片失败：${r.error}`, 'error', 2600)
    }
    return
  }
  const nextName = r.name || baseNameOf(r.path, DEFAULT_CANVAS_NAME)
  const ok = await loadImageData(r.base64, r.mime || 'image/png', nextName)
  if (!ok) {
    toast.showToast('载入图片失败，请检查文件格式', 'error', 2600)
    return
  }
  setSavedMeta({ name: nextName, path: r.path || '' })
  dirty.value = false
  await draftCache.saveNow()
  toast.showToast(`已打开 ${nextName}`, 'success', 1800)
}

async function newCanvas() {
  if (!(await confirmDiscard('当前有未保存的绘制，确定新建空白画布？'))) return
  resetMeta(DEFAULT_CANVAS_NAME)
  await loadImageData(null, 'image/png', DEFAULT_CANVAS_NAME, DEFAULT_CANVAS_WIDTH, DEFAULT_CANVAS_HEIGHT)
  dirty.value = false
  await draftCache.saveNow()
  toast.showToast(`已新建空白画布（${DEFAULT_CANVAS_WIDTH}×${DEFAULT_CANVAS_HEIGHT}）`, 'info', 1800)
}

async function performSave({ forceDialog = false } = {}) {
  if (saving.value) return
  if (!canvasReady.value || !hasCanvas()) {
    toast.showToast('当前没有可保存的画面', 'info', 2000)
    return
  }
  if (!forceDialog && !dirty.value && savedPath.value) {
    toast.showToast('没有需要保存的改动', 'info', 1600)
    return
  }
  saving.value = true
  try {
    const f = flatten()
    const targetName = currentName.value || f.name || DEFAULT_CANVAS_NAME
    const r = await toolSaveFile({
      name: targetName,
      savedPath: forceDialog ? '' : savedPath.value,
      base64: f.base64,
      mime: f.mime || 'image/png'
    })
    if (!r || !r.success) {
      if (r && r.canceled) {
        return
      }
      toast.showToast(`保存失败：${(r && r.error) || '未知错误'}`, 'error', 2800)
      return
    }
    const nextPath = r.path || (forceDialog ? '' : savedPath.value)
    const nextName = baseNameOf(nextPath, r.name || targetName)
    setSavedMeta({ name: nextName, path: nextPath })
    dirty.value = false
    await draftCache.saveNow()
    toast.showToast(
      forceDialog ? `已另存为 ${nextName}` : nextPath ? `已保存 ${nextName}` : `已导出 ${nextName}`,
      'success',
      1800
    )
  } finally {
    saving.value = false
  }
}

function save() {
  return performSave({ forceDialog: false })
}

function saveAs() {
  return performSave({ forceDialog: true })
}

async function sendToChat() {
  if (loading.value || !canvasReady.value || !hasCanvas()) return
  const f = flatten()
  emit('sendImage', { data: f.base64, mime: f.mime, name: currentName.value || f.name || DEFAULT_CANVAS_NAME })
}

async function imageOpen(base64Data, imgMime, name) {
  if (!(await confirmDiscard('当前有未保存的绘制，确定丢弃并载入新图片？'))) return false
  const nextName = name || DEFAULT_CANVAS_NAME
  resetMeta(nextName)
  saving.value = false
  const ok = await loadImageData(base64Data, imgMime || 'image/png', nextName)
  if (ok) {
    dirty.value = false
    await draftCache.saveNow()
  }
  return Boolean(ok)
}

function onResizeStart({ handle, event }) {
  startResize(handle, event)
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result || '')
      const commaIdx = dataUrl.indexOf(',')
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl
      const fileMime = file.type || 'image/png'
      resolve({ base64, mime: fileMime, name: file.name })
    }
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

function onDragOver(e) {
  if (e.dataTransfer && e.dataTransfer.types.includes('Files')) {
    isDragOver.value = true
  }
}

function onDragLeave(e) {
  if (!e.currentTarget || !e.currentTarget.contains(e.relatedTarget)) {
    isDragOver.value = false
  }
}

async function onDrop(e) {
  isDragOver.value = false
  const files = e.dataTransfer?.files
  if (!files || files.length === 0) return
  const file = files[0]
  if (!file.type.startsWith('image/')) {
    toast.showToast('请拖入有效的图片文件', 'warning', 2000)
    return
  }
  try {
    const { base64, mime: fileMime, name } = await readFileAsBase64(file)
    const ok = await imageOpen(base64, fileMime, name)
    if (ok) toast.showToast(`已载入 ${name}`, 'success', 1800)
  } catch (err) {
    toast.showToast('载入图片失败: ' + (err?.message || err), 'error', 2500)
  }
}

async function onPaste(e) {
  const items = e.clipboardData?.items
  if (!items) return
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (file) {
        e.preventDefault()
        try {
          const { base64, mime: fileMime } = await readFileAsBase64(file)
          const name = '剪贴板图片_' + new Date().toLocaleTimeString().replace(/:/g, '') + '.png'
          const ok = await imageOpen(base64, fileMime, name)
          if (ok) toast.showToast('已从剪贴板粘贴图片', 'info', 1800)
        } catch {
          toast.showToast('粘贴图片失败', 'error', 2000)
        }
        break
      }
    }
  }
}

function onKeydown(e) {
  const activeEl = document.activeElement
  const isInput = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)

  if (e.key === 'Escape' && resizePreview.value) {
    e.preventDefault()
    cancelResize()
    return
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault()
    if (e.shiftKey) saveAs()
    else save()
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
    e.preventDefault()
    openImage()
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
    e.preventDefault()
    newCanvas()
    return
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault()
    if (e.shiftKey) {
      if (!isDrawing() && canvasReady.value && canRedo.value) redo()
    } else {
      if (!isDrawing() && canvasReady.value && canUndo.value) undo()
    }
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
    e.preventDefault()
    if (!isDrawing() && canvasReady.value && canRedo.value) redo()
    return
  }

  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '_' || e.key === '0')) {
    e.preventDefault()
    if (!canvasReady.value) return
    if (e.key === '0') zoomReset()
    else if (e.key === '-' || e.key === '_') zoomOut()
    else zoomIn()
    return
  }

  if (!isInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const k = e.key.toLowerCase()
    const toolMap = {
      b: 'brush',
      e: 'eraser',
      l: 'line',
      a: 'arrow',
      r: 'rect',
      o: 'ellipse',
      m: 'mosaic',
      t: 'text'
    }
    if (toolMap[k]) {
      e.preventDefault()
      tool.value = toolMap[k]
    }
  }
}

let unsubscribeOpenImage = null

watch([dirty, width, height, currentName, mime], () => {
  if (draftRestored && canvasReady.value) draftCache.scheduleSave()
})

onMounted(async () => {
  document.addEventListener('keydown', onKeydown)
  document.addEventListener('paste', onPaste)
  document.addEventListener('wheel', onWheel, { capture: true, passive: false })
  initLayers()
  if (typeof window !== 'undefined' && typeof window.__toolBridge?.onEvent === 'function') {
    unsubscribeOpenImage = window.__toolBridge.onEvent('openImage', (payload) => {
      if (!payload || typeof payload !== 'object' || !payload.data) return
      imageOpen(payload.data, payload.mime || 'image/png', payload.name || '图片.png')
    })
  }
  try {
    const cached = await draftCache.load()
    if (!canvasReady.value) {
      if (cached && cached.data) {
        const name = cached.name || DEFAULT_CANVAS_NAME
        await loadImageData(cached.data, cached.mime || 'image/png', name)
        currentName.value = name
        savedName.value = cached.savedName || ''
        savedPath.value = cached.savedPath || ''
        dirty.value = Boolean(cached.dirty)
      } else {
        await loadImageData(null, 'image/png', DEFAULT_CANVAS_NAME, DEFAULT_CANVAS_WIDTH, DEFAULT_CANVAS_HEIGHT)
        resetMeta(DEFAULT_CANVAS_NAME)
        dirty.value = false
      }
    }
  } catch {
    if (!canvasReady.value) {
      await loadImageData(null, 'image/png', DEFAULT_CANVAS_NAME, DEFAULT_CANVAS_WIDTH, DEFAULT_CANVAS_HEIGHT)
      resetMeta(DEFAULT_CANVAS_NAME)
      dirty.value = false
    }
  } finally {
    draftRestored = true
  }
})

onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown)
  document.removeEventListener('paste', onPaste)
  document.removeEventListener('wheel', onWheel, true)
  if (unsubscribeOpenImage) {
    unsubscribeOpenImage()
    unsubscribeOpenImage = null
  }
})

defineExpose({ save, saveAs, imageOpen })
</script>

<style scoped src="./image-tool.css"></style>
