<template>
  <PanelShell title="工具商店" icon="fas fa-store" :backable="true" :scrollable="false" @back="emit('back')">
    <template #header-actions>
      <UiBadge v-if="isCatalogCached" size="sm" variant="warning" title="当前展示本地缓存商店目录">
        离线缓存
      </UiBadge>
      <span
        v-if="updatedAtText"
        class="tools-updated u-tabular-nums"
        :title="manifestBuiltAtText ? '远端清单构建于 ' + manifestBuiltAtText : ''"
      >
        更新于 {{ updatedAtText }}
      </span>
      <UiButton
        v-if="batchUpdateCount > 0"
        variant="soft"
        size="sm"
        icon="fas fa-arrow-up"
        :loading="batchRunning"
        :disabled="batchRunning || loading"
        @click="() => batchInstall('update')"
      >
        {{ batchRunning ? `处理中 ${batchDone}/${batchTotal}` : `一键更新 (${batchUpdateCount})` }}
      </UiButton>
      <UiButton
        v-if="batchDownloadCount > 0"
        variant="primary"
        size="sm"
        icon="fas fa-download"
        :loading="batchRunning"
        :disabled="batchRunning || loading"
        @click="() => batchInstall('download')"
      >
        {{ batchRunning ? `处理中 ${batchDone}/${batchTotal}` : `一键下载 (${batchDownloadCount})` }}
      </UiButton>
      <UiButton
        variant="secondary"
        size="sm"
        icon="fas fa-rotate-right"
        :loading="loading"
        :disabled="loading || batchRunning"
        @click="() => refresh()"
      >
        {{ loading ? '刷新中' : '刷新商店' }}
      </UiButton>
    </template>

    <div class="tools-body">
      <div class="tools-filter-bar" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:4px;">
        <UiSearchInput
          v-model="searchQuery"
          placeholder="搜索工具名称、简介或作者…"
          style="flex:1;min-width:180px;"
        />
        <div
          v-if="categories.length > 2"
          class="tools-category-filter"
          role="group"
          aria-label="按分类筛选工具"
          style="display:flex;gap:6px;flex-wrap:wrap;"
        >
          <UiButton
            v-for="cat in categories"
            :key="cat"
            size="sm"
            :variant="selectedCategory === cat ? 'primary' : 'ghost'"
            :aria-pressed="selectedCategory === cat ? 'true' : 'false'"
            :title="cat === 'all' ? '显示全部工具' : `只看「${cat}」分类`"
            @click="selectedCategory = cat"
          >
            {{ cat === 'all' ? '全部' : cat }}
          </UiButton>
        </div>
        <UiDropdown
          :model-value="sortBy"
          :options="sortOptions"
          aria-label="商店排序"
          @update:model-value="sortBy = $event"
        />
      </div>

      <UiBanner v-if="errorText" variant="danger" class="tools-error-bar">
        <template #default>{{ errorText }}</template>
        <template #action>
          <UiButton v-if="canRetry" variant="ghost" size="sm" @click="() => refresh()">重试</UiButton>
          <UiButton v-else variant="ghost" size="sm" @click="dismissError">关闭</UiButton>
        </template>
      </UiBanner>

      <div v-if="loading && filteredCards.length === 0 && !errorText" class="tools-loading">
        <UiSpinner size="md" />
        <span>正在获取官方商店目录…</span>
      </div>

      <div v-else-if="filteredCards.length > 0" class="tools-grid">
        <ToolCard
          v-for="card in filteredCards"
          :key="'store-' + card.id"
          :card="card"
          mode="store"
          @install="installTool"
          @detail="detailTool = $event"
        />
      </div>

      <UiEmptyState
        v-else
        class="tools-empty"
        icon="fas fa-store-slash"
        :title="hasActiveFilter ? '暂无匹配商店工具' : '商店暂无可用工具'"
        :description="
          hasActiveFilter
            ? '当前搜索词或分类没有结果，可清除筛选后重试。'
            : '商店目录还没有可用工具，可点击右上角「刷新商店」重新获取。'
        "
      >
        <template v-if="hasActiveFilter" #action>
          <UiButton variant="secondary" size="sm" @click="clearFilters">清除筛选</UiButton>
        </template>
      </UiEmptyState>
    </div>

    <!-- 工具详情弹窗 -->
    <UiModal
      :open="!!detailTool"
      :title="detailTool ? (detailTool.name || detailTool.id) : '工具详情'"
      @update:open="!$event && (detailTool = null)"
    >
      <div v-if="detailTool" style="display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:1.6;">
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
          <UiBadge v-if="detailTool.isOfficial" size="sm" variant="info">官方 (991)</UiBadge>
          <UiBadge v-else-if="detailTool.source === 'local'" size="sm" variant="warning">本地导入</UiBadge>
          <span>版本：v{{ detailTool.version || '?' }}</span>
          <span v-if="detailTool.authorName">· 作者：{{ detailTool.authorName }}</span>
          <span v-if="formatSize(detailTool.size)">· 大小：{{ formatSize(detailTool.size) }}</span>
          <span v-if="detailTool.downloads > 0">· 下载：{{ detailTool.downloads }}</span>
        </div>

        <p style="margin:0;">{{ detailTool.description || detailTool.summary || detailTool.desc || '暂无详细介绍' }}</p>

        <div style="padding:10px 12px;border-radius:8px;background:var(--bg-sidebar);white-space:pre-line;">
          {{ formatPermissionSummary(detailTool) }}
        </div>

        <div v-if="detailTool.changelog" style="padding:10px 12px;border-radius:8px;background:var(--bg-sidebar);">
          <strong>更新说明：</strong>
          <div style="white-space:pre-line;margin-top:4px;">{{ detailTool.changelog }}</div>
        </div>
      </div>

      <template #footer>
        <div v-if="detailTool" style="display:flex;gap:8px;justify-content:flex-end;">
          <UiButton variant="ghost" size="sm" @click="detailTool = null">关闭</UiButton>
          <UiButton
            v-if="detailTool.state === 'not-installed' || detailTool.state === 'outdated'"
            variant="primary"
            size="sm"
            @click="installTool(detailTool)"
          >
            {{ detailTool.state === 'outdated' ? '更新' : '安装' }}
          </UiButton>
        </div>
      </template>
    </UiModal>
  </PanelShell>
</template>

<script setup>
import { computed, watch } from 'vue'
import {
  UiBadge,
  UiBanner,
  UiButton,
  UiDropdown,
  UiEmptyState,
  UiModal,
  UiSearchInput,
  UiSpinner,
} from '@/ui'
import PanelShell from '@/components/common/PanelShell.vue'
import ToolCard from '@/components/tools/ToolCard.vue'
import { formatSize } from '@/utils.js'
import { formatPermissionSummary, useToolsManager } from '@/composables/modals/useToolsManager.js'

const emit = defineEmits(['back', 'openTool'])

const sortOptions = [
  { label: '推荐排序', value: 'recommended' },
  { label: '按下载量', value: 'downloads' },
  { label: '最近更新', value: 'recent' },
]

const {
  loading,
  errorText,
  canRetry,
  filteredCards,
  categories,
  searchQuery,
  selectedCategory,
  sortBy,
  detailTool,
  isCatalogCached,
  updatedAtText,
  manifestBuiltAtText,
  batchRunning,
  batchDone,
  batchTotal,
  batchDownloadCount,
  batchUpdateCount,
  batchInstall,
  refresh,
  installTool,
  dismissError,
} = useToolsManager((payload) => emit('openTool', payload))

const hasActiveFilter = computed(
  () => searchQuery.value.trim() !== '' || selectedCategory.value !== 'all',
)

function clearFilters() {
  searchQuery.value = ''
  selectedCategory.value = 'all'
}

// 目录刷新后原分类可能已消失（空分类），回落到「全部」，避免筛出空列表却看不到回归入口。
watch(categories, (list) => {
  if (!Array.isArray(list) || !list.includes(selectedCategory.value)) {
    selectedCategory.value = 'all'
  }
})
</script>

<style src="../css/components/tools.css"></style>
