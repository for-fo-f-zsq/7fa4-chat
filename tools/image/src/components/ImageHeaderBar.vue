<template>
  <div class="p-toolbar img-header-bar">
    <div class="img-header-left">
      <div class="img-brand-mark" aria-hidden="true">
        <i class="fas fa-image"></i>
      </div>

      <div class="img-title-group">
        <div class="img-filename-pill" :title="savedPath || currentName || '未命名.png'">
          <i class="far fa-file-image pill-icon" aria-hidden="true"></i>
          <span class="pill-text">{{ currentName || '未命名.png' }}</span>
        </div>

        <ToolSaveBadge
          :has-file="!!savedName"
          :dirty="dirty"
          :saved-path="savedPath"
          :saved-name="savedName"
        />
      </div>

      <div v-if="canvasReady" class="img-dim-badge" title="当前画布尺寸与格式">
        <span>{{ width }} × {{ height }} px</span>
        <span class="img-format-tag">{{ formatTag }}</span>
      </div>
    </div>

    <div class="img-header-actions" role="toolbar" aria-label="画布文件操作">
      <div class="img-action-group">
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-folder-open"
          title="打开图片 (Ctrl+O)"
          aria-label="打开文件"
          @click="$emit('open')"
        >
          <span class="img-btn-label img-btn-label--full">打开文件</span>
          <span class="img-btn-label img-btn-label--short">打开</span>
        </UiButton>
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-plus"
          title="新建空白画布 (Ctrl+N)"
          aria-label="新建画布"
          @click="$emit('new')"
        >
          <span class="img-btn-label img-btn-label--full">新建画布</span>
          <span class="img-btn-label img-btn-label--short">新建</span>
        </UiButton>
      </div>

      <div class="img-action-divider" aria-hidden="true"></div>

      <div class="img-action-group">
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-save"
          :title="savedPath ? '保存到当前文件 (Ctrl+S)' : '保存 (Ctrl+S)'"
          aria-label="保存"
          :disabled="!canvasReady || saving"
          @click="$emit('save')"
        >
          <span class="img-btn-label img-btn-label--full">{{ saving ? '保存中…' : '保存' }}</span>
          <span class="img-btn-label img-btn-label--short">{{ saving ? '…' : '保存' }}</span>
        </UiButton>
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-file-export"
          title="另存为新文件 (Ctrl+Shift+S)"
          aria-label="另存为"
          :disabled="!canvasReady || saving"
          @click="$emit('saveAs')"
        >
          <span class="img-btn-label img-btn-label--full">另存为</span>
          <span class="img-btn-label img-btn-label--short">另存</span>
        </UiButton>
      </div>

      <div class="img-action-divider" aria-hidden="true"></div>

      <UiButton
        size="sm"
        variant="primary"
        icon="fas fa-paper-plane"
        title="发送到聊天（选择接收方）"
        aria-label="发送到聊天"
        :disabled="!canvasReady || loading"
        @click="$emit('send')"
      >
        <span class="img-btn-label img-btn-label--full">发送到聊天</span>
        <span class="img-btn-label img-btn-label--short">发送</span>
      </UiButton>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { UiButton } from '@/ui'
import ToolSaveBadge from '@shared/ui/ToolSaveBadge.vue'

const props = defineProps({
  currentName: { type: String, default: '' },
  width: { type: Number, default: 0 },
  height: { type: Number, default: 0 },
  mime: { type: String, default: 'image/png' },
  dirty: { type: Boolean, default: false },
  savedName: { type: String, default: '' },
  savedPath: { type: String, default: '' },
  saving: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
  canvasReady: { type: Boolean, default: false }
})

defineEmits(['open', 'new', 'save', 'saveAs', 'send'])

const formatTag = computed(() => {
  if (props.mime === 'image/jpeg') return 'JPEG'
  if (props.mime === 'image/webp') return 'WEBP'
  return 'PNG'
})
</script>

<style scoped>
.img-header-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  width: 100%;
  min-width: 0;
  padding: 2px 0;
  border-bottom: 0;
  background: transparent;
  gap: var(--space-2);
}

.img-header-left {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  flex: 1 1 200px;
}

.img-brand-mark {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-md);
  background: var(--brand-soft);
  color: var(--brand);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: var(--text-sm);
}

.img-title-group {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  flex: 0 1 auto;
}

.img-title-group :deep(.tool-save-badge),
.img-title-group :deep(.tool-save-state) {
  white-space: nowrap;
  flex-shrink: 0;
}

.img-filename-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 220px;
  background: var(--surface-1);
  border: var(--border-width) solid var(--line-hairline);
  border-radius: var(--radius-pill);
  padding: 3px 10px;
  font-size: var(--text-xs);
  color: var(--fg);
  font-weight: var(--weight-medium);
  overflow: hidden;
  box-shadow: var(--elev-inset);
}

.pill-icon {
  color: var(--fg-muted);
  font-size: var(--text-2xs);
  flex-shrink: 0;
}

.pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.img-dim-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--surface-2);
  border: var(--border-width) solid var(--line-hairline);
  border-radius: var(--radius-sm);
  padding: 3px 8px;
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.img-format-tag {
  background: var(--brand-soft);
  color: var(--brand);
  font-weight: var(--weight-semibold);
  padding: 0 5px;
  border-radius: var(--radius-xs);
}

.img-header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  flex-shrink: 0;
}

.img-action-group {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.img-action-divider {
  width: 1px;
  height: 18px;
  background: var(--line-hairline);
  flex-shrink: 0;
}

.img-btn-label--short {
  display: none;
}

@media (max-width: 960px) {
  .img-dim-badge {
    display: none;
  }
}

@media (max-width: 720px) {
  .img-header-bar {
    flex-direction: column;
    align-items: stretch;
    gap: 5px;
    flex-wrap: nowrap;
  }
  .img-header-left {
    flex: 0 0 auto;
    width: 100%;
  }
  .img-action-divider {
    display: none;
  }
  .img-filename-pill {
    max-width: 200px;
  }
  .img-btn-label--full {
    display: none;
  }
  .img-btn-label--short {
    display: inline;
  }
  .img-header-actions {
    width: 100%;
    flex-wrap: wrap;
    justify-content: flex-start;
    gap: 4px;
  }
  .img-action-group {
    gap: 4px;
  }
  .img-header-actions :deep(.ui-btn) {
    --btn-px: 7px;
    font-size: var(--text-xs);
    gap: 4px;
    flex-shrink: 0;
    white-space: nowrap;
  }
}

@media (max-width: 390px) {
  .img-btn-label--short {
    display: none;
  }
  .img-header-actions :deep(.ui-btn) {
    --btn-px: 9px;
    min-width: 32px;
    justify-content: center;
  }
}
</style>
