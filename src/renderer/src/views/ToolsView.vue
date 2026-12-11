<template>
  <PanelShell title="工具中心" icon="fas fa-toolbox" :scrollable="false">
    <template #header-actions>
      <UiButton
        variant="secondary"
        size="sm"
        icon="fas fa-store"
        @click="openToolStore"
      >
        工具商店
      </UiButton>
      <UiButton
        variant="secondary"
        size="sm"
        icon="fas fa-sliders"
        @click="openManageTools"
      >
        管理工具
      </UiButton>
      <span v-if="updatedAtText" class="tools-updated u-tabular-nums" :title="'上次刷新：' + updatedAtText">
        更新于 {{ updatedAtText }}
      </span>
      <UiButton
        variant="secondary"
        size="sm"
        :loading="loading"
        :disabled="loading"
        title="刷新工具列表"
        icon="fas fa-rotate-right"
        @click="() => refresh()"
      >
        {{ loading ? '刷新中' : '刷新' }}
      </UiButton>
    </template>

    <div class="tools-body">
      <div v-if="installedCards.length > 0" class="tools-filter-bar" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:4px;">
        <UiSearchInput
          v-model="searchQuery"
          placeholder="搜索已安装工具…"
          style="flex:1;min-width:180px;"
        />
        <span class="tools-drag-hint" style="font-size:12px;color:var(--fg-subtle);white-space:nowrap;">
          <i class="fas fa-grip-vertical" aria-hidden="true"></i> 按住卡片拖动可排序
        </span>
      </div>

      <UiBanner v-if="errorText" variant="danger" class="tools-error-bar">
        <template #default>{{ errorText }}</template>
        <template #action>
          <UiButton v-if="canRetry" variant="ghost" size="sm" @click="() => refresh()">重试</UiButton>
          <UiButton v-else variant="ghost" size="sm" @click="dismissError">关闭</UiButton>
        </template>
      </UiBanner>

      <div v-if="loading && installedCards.length === 0 && !errorText" class="tools-loading">
        <UiSpinner size="md" />
        <span>正在加载已安装工具…</span>
      </div>

      <div v-else-if="visibleInstalledCards.length > 0" ref="gridRef" class="tools-grid">
        <div
          v-for="card in visibleInstalledCards"
          :key="'tool-' + card.id"
          :data-tool-id="card.id"
          class="tool-drag-item"
          :class="{
            'is-dragging': dragId === card.id,
            'is-drop-before': dropTarget && dropTarget.id === card.id && dropTarget.pos === 'before' && dragId !== card.id,
            'is-drop-after': dropTarget && dropTarget.id === card.id && dropTarget.pos === 'after' && dragId !== card.id,
          }"
          @pointerdown="onPointerDown(card.id, $event)"
        >
          <ToolCard
            :card="card"
            mode="launcher"
            @open="openRemote"
            @stop="stopBackground"
          />
        </div>
      </div>

      <UiEmptyState
        v-else
        class="tools-empty"
        icon="fas fa-box-open"
        :title="installedCards.length === 0 ? '暂未安装任何工具' : '暂无匹配工具'"
        :description="installedCards.length === 0 ? '前往「工具商店」下载官方工具，或前往「管理工具」导入本地包。' : '尝试调整搜索词。'"
      >
        <template v-if="installedCards.length === 0" #action>
          <UiButton variant="primary" size="sm" icon="fas fa-store" @click="openToolStore">
            前往工具商店
          </UiButton>
        </template>
      </UiEmptyState>
    </div>
  </PanelShell>
</template>

<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'
import { UiBanner, UiButton, UiEmptyState, UiSearchInput, UiSpinner } from '@/ui'
import PanelShell from '@/components/common/PanelShell.vue'
import ToolCard from '@/components/tools/ToolCard.vue'
import { useToolsManager } from '@/composables/modals/useToolsManager.js'

const emit = defineEmits(['openTool', 'openStore', 'manageTools'])

function openToolStore() {
  emit('openStore')
}

function openManageTools() {
  if (typeof window !== 'undefined') {
    window.__pendingSettingsCategory = 'tools'
    window.dispatchEvent(new CustomEvent('open-settings', { detail: { category: 'tools' } }))
  }
  emit('manageTools')
}

const {
  loading,
  errorText,
  canRetry,
  installedCards,
  searchQuery,
  refresh,
  updatedAtText,
  stopBackground,
  openRemote,
  reorderInstalledTools,
  dismissError,
} = useToolsManager((payload) => emit('openTool', payload))

const visibleInstalledCards = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return installedCards.value
  return installedCards.value.filter((c) => {
    const hay = [c.id, c.name, c.desc, c.authorName].filter(Boolean).join(' ').toLowerCase()
    return hay.includes(q)
  })
})

const gridRef = ref(null)
const dragId = ref('')
const dropTarget = ref(null)

let pendingDrag = null

function updateDropTarget(clientX, clientY) {
  const grid = gridRef.value
  if (!grid) return
  const items = Array.from(grid.querySelectorAll('.tool-drag-item[data-tool-id]'))
  let best = null
  let bestDist = Infinity
  for (const el of items) {
    const id = el.getAttribute('data-tool-id')
    if (!id) continue
    const rect = el.getBoundingClientRect()
    const inX = clientX >= rect.left && clientX <= rect.right
    const inY = clientY >= rect.top && clientY <= rect.bottom
    if (inX && inY) {
      best = { id, pos: clientX < rect.left + rect.width / 2 ? 'before' : 'after' }
      break
    }
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const dist = Math.hypot(clientX - cx, clientY - cy)
    if (dist < bestDist) {
      bestDist = dist
      best = { id, pos: clientX < cx ? 'before' : 'after' }
    }
  }
  dropTarget.value = best
}

// 触摸拖拽重排：手指移动时浏览器会用滚动接管手势（pointercancel），所以触屏需要
// 「长按 380ms 进入拖拽」；进入后拦掉 touchmove，避免列表跟着滚动。
const TOUCH_DRAG_HOLD_MS = 380

function blockTouchScroll(e) {
  if (e.cancelable) e.preventDefault()
}

function armTouchDrag() {
  if (!pendingDrag) return
  pendingDrag.active = true
  dragId.value = pendingDrag.id
  document.body.style.userSelect = 'none'
  window.addEventListener('touchmove', blockTouchScroll, { passive: false })
  try {
    navigator.vibrate?.(10)
  } catch {
    /* ignore */
  }
}

function onPointerMove(e) {
  if (!pendingDrag) return
  const dx = e.clientX - pendingDrag.startX
  const dy = e.clientY - pendingDrag.startY
  if (!pendingDrag.active) {
    // 触屏在长按生效前先动了手指 → 用户想滚动列表，放弃这次拖拽。
    if (pendingDrag.pointerType !== 'mouse' && Math.hypot(dx, dy) > 8) {
      cancelPendingDrag()
      return
    }
    if (Math.hypot(dx, dy) < 6) return
    pendingDrag.active = true
    dragId.value = pendingDrag.id
    document.body.style.userSelect = 'none'
  }
  updateDropTarget(e.clientX, e.clientY)
}

function cancelPendingDrag() {
  if (pendingDrag?.timer) clearTimeout(pendingDrag.timer)
  cleanupDrag()
  pendingDrag = null
}

function cleanupDrag() {
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerUp)
  window.removeEventListener('touchmove', blockTouchScroll)
  document.body.style.userSelect = ''
}

function onPointerUp() {
  if (pendingDrag?.timer) clearTimeout(pendingDrag.timer)
  cleanupDrag()
  if (pendingDrag?.active && dragId.value && dropTarget.value && dropTarget.value.id !== dragId.value) {
    reorderInstalledTools(dragId.value, dropTarget.value.id, dropTarget.value.pos)
  }
  pendingDrag = null
  dragId.value = ''
  dropTarget.value = null
}

function onPointerDown(id, e) {
  if (e.button !== 0) return
  const interactive = e.target?.closest?.('button, a, input, select, textarea, .ui-btn')
  if (interactive) return
  pendingDrag = {
    id,
    startX: e.clientX,
    startY: e.clientY,
    active: false,
    pointerType: e.pointerType || 'mouse',
    timer: null
  }
  if (pendingDrag.pointerType !== 'mouse') {
    // 触屏：先按住，不立即抢手势；长按后才进入拖拽。
    pendingDrag.timer = setTimeout(armTouchDrag, TOUCH_DRAG_HOLD_MS)
  }
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerUp)
}

onBeforeUnmount(() => {
  cleanupDrag()
})
</script>

<style src="../css/components/tools.css"></style>
