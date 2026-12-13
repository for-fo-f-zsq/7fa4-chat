<template>
  <UiMenu
    class="msg-ctx"
    :open="visible"
    :anchor="{ x: x ?? 0, y: y ?? 0 }"
    :offset="2"
    :items="menuItems"
    @select="onSelect"
    @close="$emit('close')"
  >
    <template #header>
      <div class="msg-react-bar" @click.stop>
        <button
          v-for="face in quickFaces"
          :key="face.code"
          type="button"
          class="msg-react-btn"
          :title="face.name"
          :aria-label="'扣表情 ' + face.name"
          @click="pickReaction(face.code)"
        >
          <img class="qqface" :src="face.url" :alt="face.name" decoding="async" />
        </button>
        <button
          type="button"
          class="msg-react-btn msg-react-more"
          :class="{ 'is-open': showAllFaces }"
          title="更多 QQ 表情"
          aria-label="更多 QQ 表情"
          @click.stop="showAllFaces = !showAllFaces"
        >
          <i class="fas" :class="showAllFaces ? 'fa-chevron-up' : 'fa-plus'" aria-hidden="true"></i>
        </button>
      </div>
      <div v-if="showAllFaces" class="msg-react-grid" @click.stop>
        <button
          v-for="face in allFaces"
          :key="face.code"
          type="button"
          class="msg-react-btn"
          :title="face.name"
          :aria-label="'扣表情 ' + face.name"
          @click="pickReaction(face.code)"
        >
          <img class="qqface" :src="face.url" :alt="face.name" loading="lazy" decoding="async" />
        </button>
      </div>
      <div class="ui-menu__divider" role="separator" aria-hidden="true"></div>
    </template>
  </UiMenu>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { UiMenu } from '@/ui'
import { QQFACES, qqfaceUrl } from '../../qqface-data.js'
import { DEFAULT_QUICK_REACTIONS, resolveQqface } from '../../utils/reaction.js'

const props = defineProps({
  visible: { type: Boolean, default: true },
  x: Number,
  y: Number,
  canDownload: Boolean,
  canOpenFolder: Boolean,
  canCollect: Boolean,
  isOwn: { type: Boolean, default: false },
})

const emit = defineEmits(['copy', 'forward', 'download', 'openFolder', 'reply', 'collect', 'react', 'close', 'multiselect'])

const showAllFaces = ref(false)
watch(() => props.visible, (v) => {
  if (!v) showAllFaces.value = false
})

const quickFaces = computed(() =>
  DEFAULT_QUICK_REACTIONS
    .map((code) => resolveQqface(code))
    .filter(Boolean)
    .map((f) => ({ code: f.code, name: f.name, url: qqfaceUrl(f.file) }))
)

const allFaces = computed(() =>
  QQFACES.map((f) => ({ code: f.code, name: f.name, url: qqfaceUrl(f.file) }))
)

function pickReaction(code) {
  showAllFaces.value = false
  emit('react', code)
}

const menuItems = computed(() => {
  const items = [
    { key: 'reply', label: '引用', icon: 'fas fa-quote-left' },
    { key: 'copy', label: '复制', icon: 'fas fa-copy' },
    { key: 'forward', label: '转发', icon: 'fas fa-share' },
  ]
  if (props.canCollect) {
    items.push({ key: 'collect', label: '添加表情', icon: 'fas fa-star' })
  }
  if (props.canDownload) {
    items.push({ key: 'download', label: '另存为…', icon: 'fas fa-save' })
  }
  if (props.canOpenFolder) {
    items.push({ key: 'openFolder', label: '打开所在文件夹', icon: 'fas fa-folder-open' })
  }
  items.push({ divider: true })
  items.push({ key: 'multiselect', label: '多选', icon: 'fas fa-check-double' })
  return items
})

function onSelect(key) {
  if (key) emit(key)
}
</script>
