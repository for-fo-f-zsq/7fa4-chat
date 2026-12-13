<template>
  <UiCard :interactive="!card.blocked" class="tool-card" :class="{ 'is-disabled': card.blocked }">
    <div class="tool-card-top">
      <div class="tool-card-icon-wrap" aria-hidden="true" @click="mode === 'store' && emit('detail', card)">
        <i class="tool-card-icon" :class="toolIcon(card)"></i>
      </div>
      <div class="tool-card-badges">
        <UiBadge v-if="card.isOfficial" size="sm" variant="info">官方</UiBadge>
        <UiBadge v-else-if="card.source === 'local'" size="sm" variant="warning">本地</UiBadge>
        <UiBadge v-if="card.delisted" size="sm" variant="warning">已下架</UiBadge>
        <UiBadge v-if="card.isRunningBackground" size="sm" variant="success">后台运行中</UiBadge>
        <UiBadge v-if="mode === 'store'" class="tool-card-status" size="sm" :variant="statusVariant">
          {{ card.busy === 'install' && !card.progress ? '安装中' : statusText(card.state) }}
        </UiBadge>
      </div>
    </div>

    <div
      class="tool-card-info"
      :style="mode === 'store' ? 'cursor: pointer' : undefined"
      @click="mode === 'store' && emit('detail', card)"
    >
      <div class="tool-card-name" :title="card.name || card.id">{{ card.name || card.id }}</div>
      <div class="tool-card-desc u-line-clamp-2">{{ card.summary || card.desc || card.description || '独立工具插件' }}</div>
    </div>

    <div class="tool-card-meta u-tabular-nums">
      <span class="tool-meta-inline">
        <span>v{{ card.version || '?' }}</span>
        <template v-if="card.authorName">
          <span class="tool-meta-sep" aria-hidden="true">·</span>
          <span>{{ card.authorName }}</span>
        </template>
        <template v-if="formatSize(card.size)">
          <span class="tool-meta-sep" aria-hidden="true">·</span>
          <span>{{ formatSize(card.size) }}</span>
        </template>
        <template v-if="card.downloads > 0">
          <span class="tool-meta-sep" aria-hidden="true">·</span>
          <span>{{ card.downloads }} 次下载</span>
        </template>
      </span>
      <span v-if="card.state === 'outdated' && card.installedInfo" class="tool-meta-outdated">
        {{ card.storeVersion && card.storeVersion !== card.version ? ('可更新至 v' + card.storeVersion) : ('已装 v' + (card.installedInfo.version || '?')) }}
      </span>
    </div>

    <div v-if="card.progress" class="tool-progress-block">
      <UiProgress
        class="tool-progress"
        size="sm"
        :value="progressPercent(card)"
        :label="'下载进度 ' + progressPercent(card) + '%'"
      />
      <div class="tool-progress-text u-tabular-nums">
        <span class="u-ellipsis">{{ progressFile(card) }}</span>
        <span>{{ progressPercent(card) }}%</span>
      </div>
    </div>

    <div v-if="card.blocked" class="tool-blocked-hint">
      <i class="fas fa-circle-exclamation" aria-hidden="true"></i>
      <span>需要应用版本 ≥ v{{ card.minAppVersion }}</span>
    </div>

    <template #footer>
      <div class="tool-card-footer">
        <template v-if="mode === 'launcher'">
          <UiButton
            variant="soft"
            size="sm"
            class="tool-open-btn"
            :disabled="!!card.busy"
            @click="emit('open', card)"
          >
            {{ card.busy === 'open' ? '打开中…' : '打开' }}
            <template #trailing>
              <i class="fas fa-arrow-right tool-open-arrow" aria-hidden="true"></i>
            </template>
          </UiButton>
          <UiButton
            v-if="card.isRunningBackground"
            variant="secondary"
            size="sm"
            icon="fas fa-stop"
            @click="emit('stop', card)"
          >
            停止
          </UiButton>
        </template>

        <template v-else>
          <UiButton v-if="card.blocked" size="sm" variant="secondary" disabled>请先更新应用</UiButton>

          <UiButton v-else-if="card.state === 'downloading'" size="sm" variant="soft" disabled>
            {{ card.busy === 'install' ? '安装中…' : '下载中…' }}
          </UiButton>

          <UiButton
            v-else-if="card.state === 'not-installed'"
            variant="primary"
            size="sm"
            icon="fas fa-download"
            class="tool-install-btn"
            :disabled="!!card.busy"
            @click="emit('install', card)"
          >
            {{ card.busy === 'install' ? '安装中…' : '获取工具' }}
          </UiButton>

          <UiButton
            v-else-if="card.state === 'outdated'"
            variant="primary"
            size="sm"
            icon="fas fa-download"
            :disabled="!!card.busy"
            @click="emit('install', card)"
          >
            {{ card.busy === 'install' ? '更新中…' : '更新' }}
          </UiButton>

          <UiButton v-else variant="soft" size="sm" disabled>
            已最新
          </UiButton>

          <UiButton variant="ghost" size="sm" @click="emit('detail', card)">详情</UiButton>
        </template>
      </div>
    </template>
  </UiCard>
</template>

<script setup>
import { computed } from 'vue'
import { UiBadge, UiButton, UiCard, UiProgress } from '@/ui'
import { formatSize } from '@/utils.js'
import { progressFile, progressPercent, statusText, toolIcon } from '@/composables/modals/useToolsManager.js'

const props = defineProps({
  card: { type: Object, required: true },
  mode: { type: String, default: 'store' },
})

const emit = defineEmits(['install', 'open', 'remove', 'stop', 'detail'])

const statusVariant = computed(() => {
  if (props.card.blocked) return 'danger'
  switch (props.card.state) {
    case 'installed':
      return 'success'
    case 'outdated':
      return 'warning'
    case 'delisted':
      return 'warning'
    case 'downloading':
      return 'info'
    default:
      return 'neutral'
  }
})
</script>
