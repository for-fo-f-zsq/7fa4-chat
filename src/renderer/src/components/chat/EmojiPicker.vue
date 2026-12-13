<template>
  <Transition name="dropdown">
    <div class="emoji-picker" v-if="visible" ref="pickerEl" data-placement="top" :style="pickerStyle">
      <div class="emoji-drag-bar" title="上下拖动调整高度" @mousedown.prevent="onDragStart"><i></i></div>
      <UiSegmented class="emoji-mode-switch" v-model="mode" size="sm" :items="modeItems" aria-label="表情类型" />
      <div v-if="allowQqface && mode === 'emoji'" class="emoji-search">
        <UiSearchInput
          ref="searchInput"
          v-model="search"
          size="sm"
          placeholder="搜索 QQ 表情（输入 /微笑 或 /wx）..."
          :autofocus="true"
        />
      </div>
      <template v-if="allowQqface && mode === 'emoji'">
        <div class="emoji-grid qqface-grid">
          <img
            v-for="f in filteredQqfaces"
            :key="f.id"
            :src="qqfaceUrl(f.file)"
            :alt="f.name"
            :title="faceTitle(f)"
            loading="lazy"
            decoding="async"
            class="emoji-item qqface-item"
            @click="emit('select', f)"
          />
        </div>
        <UiEmptyState v-if="filteredQqfaces.length === 0" size="sm" icon="fas fa-face-meh" title="无匹配表情" />
      </template>
      <template v-else-if="mode === 'unicode'">
        <div class="unicode-cats" role="tablist" aria-label="emoji 分类">
          <button
            v-for="(g, i) in unicodeGroups"
            :key="g.id"
            type="button"
            role="tab"
            class="unicode-cat"
            :class="{ active: i === unicodeCat }"
            :aria-selected="i === unicodeCat"
            @click="unicodeCat = i"
          >{{ g.name }}</button>
        </div>
        <div class="emoji-grid unicode-grid">
          <div class="unicode-group-title">{{ activeUnicodeGroup.name }}</div>
          <button
            v-for="e in activeUnicodeGroup.items"
            :key="e.c"
            type="button"
            class="emoji-item unicode-item"
            :title="e.n"
            @click="emit('selectUnicode', e.c)"
          >{{ e.c }}</button>
        </div>
      </template>
      <template v-if="mode === 'sticker'">
        <div class="sticker-toolbar">
          <UiButton size="sm" variant="secondary" icon="fas fa-plus" @click="emit('addSticker')">添加表情</UiButton>
        </div>
        <div class="sticker-grid">
          <UiEmptyState
            v-if="!stickers || stickers.length === 0"
            class="sticker-empty"
            size="sm"
            icon="fas fa-images"
            title="暂无自定义表情"
            description="点击上方按钮添加"
          />
          <div
            v-for="(s, i) in stickers"
            :key="i"
            class="sticker-item"
            :title="s.name + '（点击发送 · 右键放大预览）'"
            @click="emit('selectSticker', s)"
            @contextmenu.prevent="emit('previewSticker', s)"
          >
            <img :src="s.data && s.mime ? 'data:' + s.mime + ';base64,' + s.data : ''" :alt="s.name" />
            <UiIconButton
              class="sticker-del-btn"
              icon="fas fa-times"
              size="sm"
              round
              aria-label="删除"
              title="删除"
              @click.stop="emit('removeSticker', i)"
            />
          </div>
        </div>
      </template>
    </div>
  </Transition>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { QQFACES, qqfaceUrl } from '../../qqface-data.js'
import { UNICODE_EMOJI, UNICODE_EMOJI_GROUPS } from '../../unicode-emoji-data.js'
import { UiButton, UiEmptyState, UiIconButton, UiSearchInput, UiSegmented } from '@/ui'

const MODE_ITEMS = [
  { value: 'emoji', label: 'QQ 表情' },
  { value: 'unicode', label: 'emoji 表情' },
  { value: 'sticker', label: '自定义表情' }
]

const props = defineProps({
  visible: Boolean,
  stickers: { type: Array, default: () => [] },
  allowQqface: { type: Boolean, default: true },
})
const emit = defineEmits(['select', 'selectUnicode', 'selectSticker', 'addSticker', 'removeSticker', 'previewSticker'])

const modeItems = computed(() =>
  props.allowQqface ? MODE_ITEMS : MODE_ITEMS.filter((item) => item.value !== 'emoji')
)

const mode = ref(props.allowQqface ? 'emoji' : 'unicode')
watch(
  () => props.allowQqface,
  (allowed) => {
    if (!allowed && mode.value === 'emoji') mode.value = 'unicode'
  },
  { immediate: true },
)
const search = ref('')
const searchInput = ref(null)
const unicodeCat = ref(0)

function faceTitle(f) {
  const parts = [f.name + '　' + f.code]
  if (f.pinyin && '/' + f.pinyin !== f.code.toLowerCase()) parts.push('/' + f.pinyin)
  if (f.alias?.length) parts.push(...f.alias.map((a) => '/' + a))
  return parts.join(' ')
}

const filteredQqfaces = computed(() => {
  const rawQ = search.value.trim().toLowerCase()
  if (!rawQ) return QQFACES
  const q = rawQ.replace(/^\/+/, '')
  return QQFACES.filter((f) =>
    f.code.toLowerCase().includes(rawQ) ||
    (q && (
      f.name.toLowerCase().includes(q) ||
      f.pinyin.includes(q) ||
      (f.alias && f.alias.some((a) => a.includes(q)))
    ))
  )
})

// unicode 面板：按分组展示，顶部一级分类标题切换（不提供搜索）
const unicodeGroups = computed(() => {
  const groups = UNICODE_EMOJI_GROUPS.map((g) => ({ id: g.id, name: g.name, items: [] }))
  for (const e of UNICODE_EMOJI) groups[e.g].items.push(e)
  return groups
})
const activeUnicodeGroup = computed(() => unicodeGroups.value[unicodeCat.value] || unicodeGroups.value[0])

function onFocusEmojiSearch() {
  if (mode.value === 'sticker') mode.value = 'emoji'
  searchInput.value?.focus()
}

const DRAG_MIN = 160
const DRAG_MAX = 480
const DRAG_KEY = '7fa4_emoji_picker_h'
const pickerEl = ref(null)
const pickerHeight = ref(null)
let dragState = null

const pickerStyle = computed(() => (pickerHeight.value
  ? { height: pickerHeight.value + 'px', maxHeight: DRAG_MAX + 'px', flex: 'none' }
  : {}))

function restorePickerHeight() {
  try {
    const v = parseInt(localStorage.getItem(DRAG_KEY) || '', 10)
    if (Number.isFinite(v) && v >= DRAG_MIN && v <= DRAG_MAX) pickerHeight.value = v
  } catch {}
}

function onDragStart(e) {
  const el = pickerEl.value
  if (!el) return
  dragState = { startH: el.offsetHeight, startY: e.clientY }
  document.addEventListener('mousemove', onDragMove)
  document.addEventListener('mouseup', onDragEnd)
  document.body.style.cursor = 'ns-resize'
  document.body.style.userSelect = 'none'
}

function onDragMove(e) {
  if (!dragState) return
  const h = Math.round(Math.max(DRAG_MIN, Math.min(DRAG_MAX, dragState.startH + (dragState.startY - e.clientY))))
  pickerHeight.value = h
  try { localStorage.setItem(DRAG_KEY, String(h)) } catch {}
}

function onDragEnd() {
  dragState = null
  document.removeEventListener('mousemove', onDragMove)
  document.removeEventListener('mouseup', onDragEnd)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
}

onMounted(() => {
  document.addEventListener('focus-emoji-search', onFocusEmojiSearch)
  restorePickerHeight()
})
onUnmounted(() => {
  document.removeEventListener('focus-emoji-search', onFocusEmojiSearch)
  onDragEnd()
})
</script>

<style scoped src="../../css/components/emoji-picker.css"></style>
