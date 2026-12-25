<template>
  <div v-if="hasLocalDb" id="settings-sec-storage" class="settings-group" data-cat="storage" role="tabpanel" aria-labelledby="settings-tab-storage">
    <section class="p-panel-section">
      <h3 class="p-panel-section__title">数据与存储</h3>
      <SettingRow
        label="备份聊天数据"
        description="把本机的聊天记录、群与设置全部导出为一个文件"
        clickable
        @activate="exportData"
      >
        <div class="settings-entry-right">
          <span class="settings-entry-hint">导出到文件</span>
          <i class="fas fa-download settings-arrow" aria-hidden="true"></i>
        </div>
      </SettingRow>

      <SettingRow
        label="恢复聊天数据"
        description="从备份文件恢复聊天记录与设置；会写入并覆盖本机对应数据"
        clickable
        @activate="importData"
      >
        <div class="settings-entry-right">
          <span class="settings-entry-hint">从文件导入</span>
          <i class="fas fa-upload settings-arrow" aria-hidden="true"></i>
        </div>
      </SettingRow>

      <SettingRow
        v-if="cacheSize !== null"
        label="缓存管理"
        description="本机聊天数据的占用空间；点击清理会删除本地缓存并从服务器重新拉取"
        clickable
        @activate="clearCache"
      >
        <div class="settings-entry-right">
          <span class="settings-entry-hint u-tabular-nums">{{ formatSize(cacheSize) }} · 点击清理</span>
          <i class="fas fa-trash settings-arrow" aria-hidden="true"></i>
        </div>
      </SettingRow>

      <div v-if="storageCategories.length > 0" class="settings-storage-card">
        <div class="settings-storage-header">
          <div class="settings-storage-title">
            <span>存储空间分布与定向清理</span>
            <span class="settings-storage-sub">按模块统计并可勾选清理</span>
          </div>
          <div class="settings-storage-actions">
            <span class="settings-storage-total u-tabular-nums">
              总计 {{ formatSize(storageTotalSize) }}
            </span>
            <UiButton
              v-if="selectedStorageKeys.length > 0"
              size="sm"
              variant="danger"
              @click="onClearSelectedStorage"
            >
              清理所选 ({{ selectedStorageKeys.length }})
            </UiButton>
          </div>
        </div>

        <div class="settings-storage-bar" role="img" aria-label="存储空间分布条形图">
          <div
            v-for="item in storageSegments"
            :key="item.key"
            class="settings-storage-seg"
            :style="{
              width: `${item.widthPct}%`,
              backgroundColor: item.color,
            }"
            :title="`${item.label}：${formatSize(item.size)} (${item.pctText})`"
          ></div>
        </div>

        <div class="settings-storage-legend">
          <label v-for="item in storageSegments" :key="item.key" class="settings-storage-item" :class="{ 'is-clearable': item.clearable }">
            <input
              v-if="item.clearable"
              v-model="selectedStorageKeys"
              type="checkbox"
              class="settings-storage-check"
              :value="item.key"
            />
            <span v-else class="settings-storage-check-placeholder"></span>
            <span class="settings-storage-dot" :style="{ backgroundColor: item.color }"></span>
            <span class="settings-storage-name">{{ item.label }}</span>
            <span class="settings-storage-val u-tabular-nums">
              {{ formatSize(item.size) }}
              <span class="settings-storage-pct">({{ item.pctText }})</span>
            </span>
            <button
              v-if="item.clearable && item.size > 0"
              type="button"
              class="settings-storage-one-btn"
              title="清理此项"
              @click.prevent="onClearSingleStorage(item.key)"
            >
              清理
            </button>
            <button
              v-else-if="item.key === 'tools-pkg' && hasTools"
              type="button"
              class="settings-storage-one-btn"
              title="跳转到工具与扩展管理"
              @click.prevent="emit('selectCategory', 'tools')"
            >
              管理
            </button>
          </label>
        </div>
      </div>
    </section>
  </div>

  <div v-if="hasDesktopChrome" id="settings-sec-desktop" class="settings-group" data-cat="desktop" role="tabpanel" aria-labelledby="settings-tab-desktop">
    <section class="p-panel-section">
      <h3 class="p-panel-section__title">窗口与更新</h3>
      <p class="settings-section-desc">开机启动、关闭窗口后是否留在托盘，以及新版本如何获取。</p>

      <SettingRow
        label="开机自启动"
        description="登录系统后自动启动 7FA4 Chat（若开启「保持后台运行」，将静默启动到系统托盘）"
      >
        <UiSwitch
          :model-value="setting.launchAtStartup !== false"
          aria-label="开机自启动"
          @update:model-value="onSettingChange('launchAtStartup', $event)"
        />
      </SettingRow>

      <SettingRow
        label="保持后台运行"
        description="关闭主窗口后隐藏到系统托盘并继续接收消息；需要彻底退出时用托盘菜单的「退出」"
      >
        <UiSwitch
          :model-value="setting.minimizeToTray !== false"
          aria-label="保持后台运行"
          @update:model-value="onSettingChange('minimizeToTray', $event)"
        />
      </SettingRow>

      <SettingRow
        label="自动更新"
        description="启动后自动检查并下载新版本"
      >
        <UiSwitch
          :model-value="setting.autoUpdate !== false"
          aria-label="自动更新"
          @update:model-value="onSettingChange('autoUpdate', $event)"
        />
      </SettingRow>
    </section>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { UiButton, UiSwitch } from '@/ui'
import { formatSize } from '@/utils.js'
import { useDataBackup } from '@/composables/modals/useDataBackup.js'
import SettingRow from '@/components/common/SettingRow.vue'

const props = defineProps({
  setting: Object,
  isWeb: { type: Boolean, default: false },
  hasLocalDb: { type: Boolean, default: false },
  hasTools: { type: Boolean, default: false },
  hasDesktopChrome: { type: Boolean, default: false },
})

const emit = defineEmits(['settingChange', 'selectCategory'])

const { cacheSize, storageTotalSize, storageCategories, clearCache, clearCacheCategories, exportData, importData } = useDataBackup(
  () => props.setting,
  (patch) => emit('settingChange', patch),
  props.isWeb
)

const selectedStorageKeys = ref([])

const storageLabelsMap = computed(() => {
  const m = {}
  for (const c of storageCategories.value || []) m[c.key] = c.label
  return m
})

async function onClearSelectedStorage() {
  const ok = await clearCacheCategories(selectedStorageKeys.value, storageLabelsMap.value)
  if (ok) selectedStorageKeys.value = []
}

async function onClearSingleStorage(key) {
  const ok = await clearCacheCategories([key], storageLabelsMap.value)
  if (ok) {
    selectedStorageKeys.value = selectedStorageKeys.value.filter((k) => k !== key)
  }
}

const storageSegments = computed(() => {
  const total = Math.max(0, Number(storageTotalSize.value) || 0)
  return (storageCategories.value || []).map((cat) => {
    const sz = Math.max(0, Number(cat.size) || 0)
    const rawPct = total > 0 ? (sz / total) * 100 : 0
    const widthPct = sz > 0 ? Math.max(2, rawPct) : 0
    const pctText = rawPct >= 99.95 ? '100%' : rawPct < 0.1 && sz > 0 ? '<0.1%' : `${rawPct.toFixed(1)}%`
    return {
      ...cat,
      size: sz,
      widthPct,
      pctText,
    }
  })
})

function onSettingChange(key, value) {
  emit('settingChange', { [key]: value })
}
</script>

<style scoped>
@media (hover: hover) {
  :deep(.p-setting-row:hover) .settings-arrow {
    color: var(--brand);
    transform: translateX(2px);
  }
}
</style>
