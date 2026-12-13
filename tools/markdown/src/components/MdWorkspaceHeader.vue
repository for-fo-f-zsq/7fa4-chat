<template>
  <div class="p-toolbar md-workspace-bar">
    <div class="md-workspace-file">
      <i class="fas fa-file-lines md-workspace-icon" aria-hidden="true"></i>
      <UiInput
        v-if="editingName"
        ref="nameInputRef"
        :autofocus="true"
        class="md-name-input"
        size="sm"
        :model-value="fileNameDraft"
        spellcheck="false"
        @update:model-value="fileNameDraft = $event"
        @keydown.enter="commitName"
        @keydown.esc="cancelName"
        @blur="commitName"
      />
      <button
        v-else
        type="button"
        class="md-workspace-path md-name-edit"
        :title="'点击修改文件名' + (fileName ? '：' + fileName : '')"
        @click="startEditName"
      >
        <span class="md-name-text">{{ fileName || '未命名.md' }}</span>
        <i class="fas fa-pen md-name-edit-icon" aria-hidden="true"></i>
      </button>
      <span v-if="dirty" class="md-dirty-pill" title="存在未保存的更改">未保存</span>
      <span v-else-if="saveState === 'saved'" class="md-saved-pill" title="已保存">已保存</span>
    </div>

    <div class="md-workspace-actions">
      <UiButton
        size="sm"
        variant="secondary"
        icon="fas fa-folder-open"
        title="打开本地 Markdown / 文本文件"
        @click="$emit('open')"
      >
        打开文件
      </UiButton>
      <UiButton
        size="sm"
        variant="secondary"
        icon="fas fa-file-circle-plus"
        title="新建空白文档"
        @click="$emit('new')"
      >
        新建
      </UiButton>
      <UiButton
        size="sm"
        :variant="dirty ? 'primary' : 'secondary'"
        icon="fas fa-floppy-disk"
        :loading="saving"
        :disabled="saving"
        title="保存 (Ctrl+S)：首次选择位置，之后直接覆盖原文件"
        @click="$emit('save')"
      >
        保存
      </UiButton>
      <UiButton
        size="sm"
        variant="secondary"
        icon="fas fa-file-export"
        :disabled="saving"
        title="另存为新文件 (Ctrl+Shift+S)"
        @click="$emit('saveAs')"
      >
        另存为
      </UiButton>

      <div ref="exportWrapRef" class="md-export-wrap">
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-share-from-square"
          :loading="exporting"
          :disabled="exporting"
          aria-haspopup="menu"
          :aria-expanded="exportMenuOpen ? 'true' : 'false'"
          title="导出文档"
          @click="toggleExportMenu"
        >
          导出
          <template #trailing>
            <i class="fas fa-chevron-down md-export-caret" aria-hidden="true"></i>
          </template>
        </UiButton>

        <div v-if="exportMenuOpen" class="md-export-menu" role="menu">
          <button type="button" class="md-export-item" role="menuitem" @click="runExport('exportHtml')">
            <i class="fas fa-file-code" aria-hidden="true"></i>
            <span>导出为 HTML 文件</span>
          </button>
          <button type="button" class="md-export-item" role="menuitem" @click="runExport('exportPng')">
            <i class="fas fa-image" aria-hidden="true"></i>
            <span>导出为图片 (PNG)</span>
          </button>
          <button type="button" class="md-export-item" role="menuitem" @click="runExport('copyHtml')">
            <i class="fas fa-copy" aria-hidden="true"></i>
            <span>复制 HTML 代码</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { UiButton, UiInput } from '@/ui'

const props = defineProps({
  fileName: { type: String, default: '' },
  saving: { type: Boolean, default: false },
  exporting: { type: Boolean, default: false },
  dirty: { type: Boolean, default: false },
  saveState: { type: String, default: 'idle' },
})

const emit = defineEmits([
  'update:fileName',
  'open',
  'new',
  'save',
  'saveAs',
  'exportPng',
  'copyHtml',
  'exportHtml',
])

const editingName = ref(false)
const fileNameDraft = ref('')
const nameInputRef = ref(null)

const exportMenuOpen = ref(false)
const exportWrapRef = ref(null)

function startEditName() {
  fileNameDraft.value = props.fileName
  editingName.value = true
  nextTick(() => {
    nameInputRef.value?.focus()
    nameInputRef.value?.select()
  })
}

function commitName() {
  if (!editingName.value) return
  editingName.value = false
  const name = fileNameDraft.value.trim()
  if (name) emit('update:fileName', name)
}

function cancelName() {
  editingName.value = false
}

function toggleExportMenu() {
  exportMenuOpen.value = !exportMenuOpen.value
}

function runExport(evtName) {
  exportMenuOpen.value = false
  emit(evtName)
}

function onDocClick(e) {
  if (!exportMenuOpen.value) return
  if (exportWrapRef.value && !exportWrapRef.value.contains(e.target)) {
    exportMenuOpen.value = false
  }
}

onMounted(() => {
  if (typeof document !== 'undefined') document.addEventListener('click', onDocClick)
})

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') document.removeEventListener('click', onDocClick)
})
</script>

<style scoped>
.md-workspace-bar {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
  min-height: 0;
  padding: 0;
  border-bottom: 0;
  background: transparent;
  font-size: var(--text-sm);
  color: var(--fg-muted);
}

.md-workspace-file {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 200px;
  min-width: 0;
}

.md-workspace-icon {
  flex-shrink: 0;
  color: var(--brand);
  font-size: 15px;
}

.md-workspace-path {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  background: var(--surface-2);
  border: var(--border-width) solid var(--line-hairline);
  border-radius: var(--radius-md);
  padding: 4px 10px;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  transition:
    border-color var(--motion-dur-fast) var(--motion-ease-standard),
    background-color var(--motion-dur-fast) var(--motion-ease-standard);
}

.md-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.md-name-edit {
  cursor: text;
}

@media (hover: hover) {
  .md-name-edit:hover {
    border-color: var(--brand-line);
    background: var(--surface-hover);
  }
}

.md-name-edit-icon {
  flex-shrink: 0;
  font-size: 10px;
  opacity: 0.55;
}

.md-name-input {
  flex: 1;
  min-width: 120px;
  max-width: 280px;
}

.md-dirty-pill,
.md-saved-pill {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
}

.md-dirty-pill {
  color: var(--warning, #d97706);
  background: rgba(245, 158, 11, 0.14);
}

.md-saved-pill {
  color: var(--success, #16a34a);
  background: rgba(22, 163, 74, 0.12);
}

.md-workspace-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex-shrink: 0;
}

.md-export-wrap {
  position: relative;
}

.md-export-caret {
  font-size: 10px;
  margin-left: 2px;
  opacity: 0.75;
}

.md-export-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  min-width: 176px;
  padding: 6px;
  border-radius: 10px;
  border: 1px solid var(--border-light, rgba(0, 0, 0, 0.12));
  background: var(--surface-1, var(--bg-panel, #ffffff));
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.16);
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 40;
}

.md-export-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--fg, inherit);
  font-size: 13px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background-color 120ms ease;
}

.md-export-item i {
  width: 15px;
  text-align: center;
  color: var(--brand);
}

.md-export-item:hover {
  background: var(--surface-hover, rgba(0, 0, 0, 0.06));
}

@media (max-width: 720px) {
  .md-workspace-bar {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }

  .md-workspace-file {
    flex: 1 1 auto;
  }

  .md-workspace-actions {
    width: 100%;
    flex-wrap: wrap;
    gap: 5px;
  }

  .md-workspace-actions > * {
    flex-shrink: 0;
  }
}
</style>
