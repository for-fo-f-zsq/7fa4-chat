<template>
  <div id="settings-sec-appearance" class="settings-group" data-cat="appearance" role="tabpanel" aria-labelledby="settings-tab-appearance">
    <section class="p-panel-section">
      <h3 class="p-panel-section__title">交互与显示</h3>
      <SettingRow
        label="特效"
        description="界面动效强度：性能（无粒子与鼠标渐变）/ 效率（无粒子）/ 精美（全部效果）"
      >
        <UiDropdown
          class="settings-select"
          :model-value="effectValue"
          :options="effectOptions"
          aria-label="特效强度"
          @update:model-value="selectEffect"
        />
      </SettingRow>

      <SettingRow
        label="字体大小"
        description="聊天与界面文字的字号（12–20 px），调整后立即生效"
      >
        <div class="slider-wrap">
          <UiSlider
            class="settings-slider"
            :model-value="setting.fontSize || 14"
            :min="12"
            :max="20"
            :step="1"
            :show-value="false"
            size="sm"
            aria-label="字体大小"
            @update:model-value="onFontSizeChange"
          />
          <span class="slider-value u-tabular-nums">{{ setting.fontSize || 14 }}px</span>
        </div>
      </SettingRow>

      <SettingRow
        label="快捷键"
        description="自定义页面切换与常用操作的键盘快捷键"
        clickable
        @activate="emit('openShortcutModal')"
      >
        <div class="settings-entry-right">
          <span class="settings-entry-hint">自定义</span>
          <i class="fas fa-chevron-right settings-arrow" aria-hidden="true"></i>
        </div>
      </SettingRow>
    </section>

    <section class="p-panel-section settings-grade-section">
      <div class="settings-grade-header">
        <div>
          <h3 class="p-panel-section__title settings-theme-title">年级颜色</h3>
          <p class="settings-section-desc">自定义聊天消息与好友列表中各年级名称牌与标识的颜色</p>
        </div>
        <UiButton
          variant="secondary"
          size="sm"
          icon="fas fa-rotate-left"
          @click="resetGradeColors"
        >
          重置默认
        </UiButton>
      </div>

      <div class="grade-color-grid">
        <div v-for="k in COLOR_KEYS" :key="k" class="grade-card">
          <div class="grade-card-top">
            <span class="grade-preview-name" :style="{ color: getGradeColorValue(k) }">
              {{ GRADE_LABELS[k] || k }}
            </span>
            <label class="grade-picker-wrap" :title="`选择「${GRADE_LABELS[k] || k}」颜色`">
              <span class="grade-color-chip" :style="{ background: getGradeColorValue(k) }"></span>
              <input
                type="color"
                :value="getGradeColorValue(k)"
                :aria-label="`选择${GRADE_LABELS[k] || k}颜色`"
                @input="onGradeColorChange(k, $event.target.value)"
              />
            </label>
          </div>
          <UiInput
            :model-value="getGradeColorValue(k)"
            class="grade-hex-input u-tabular-nums"
            size="sm"
            monospace
            :aria-label="`${GRADE_LABELS[k] || k}颜色十六进制值`"
            @update:model-value="onGradeColorHexChange(k, $event)"
          />
        </div>
      </div>
    </section>

    <section class="p-panel-section settings-theme-section" :class="{ 'is-wide': themeTab === 'custom' }">
      <div class="settings-theme-header">
        <h3 class="p-panel-section__title settings-theme-title">主题</h3>
        <div class="theme-current" :title="currentThemeLabel">
          <UiBadge dot :color="currentThemeColor" :title="currentThemeLabel" />
          <span>{{ currentThemeLabel }}</span>
        </div>
      </div>

      <UiTabs v-model="themeTab" :items="themeTabs" variant="pill" size="sm" class="theme-tabs">
        <ThemePresetGrid
          v-if="themeTab === 'preset'"
          :themes="THEMES"
          :current-theme="currentTheme"
          :vars-of="themeVarsOf"
          :is-dark-theme="isDarkTheme"
          @select="selectTheme"
          @preview="previewTheme"
          @restore="restoreTheme"
        />
        <ThemeCustomEditor
          v-else
          :custom-vars="customVars"
          :selected-preset-base="selectedPresetBase"
          :is-custom-dark="isCustomDark"
          :dirty="hasUnsavedChanges"
          @export="exportTheme"
          @import-text="importThemeText"
          @reset-custom="resetCustom"
          @apply="applyCustom"
          @load-preset="loadPresetIntoCustom"
          @update-var="updateCustomVar"
        />
      </UiTabs>
    </section>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { UiBadge, UiButton, UiDropdown, UiInput, UiSlider, UiTabs } from '@/ui'
import { THEMES } from '@/composables/constants.js'
import { applyFontSize, COLOR_KEYS, GRADE_LABELS } from '@/utils.js'
import { useThemeEditor } from '@/composables/modals/useThemeEditor.js'
import SettingRow from '@/components/common/SettingRow.vue'
import ThemePresetGrid from '@/components/modals/theme/ThemePresetGrid.vue'
import ThemeCustomEditor from '@/components/modals/theme/ThemeCustomEditor.vue'

const props = defineProps({
  setting: Object,
})

const emit = defineEmits(['settingChange', 'openShortcutModal'])

const effectOptions = [
  { value: 'performance', label: '性能', desc: '无粒子和鼠标渐变', icon: 'fas fa-bolt' },
  { value: 'efficiency', label: '效率', desc: '无粒子效果', icon: 'fas fa-feather' },
  { value: 'fancy', label: '精美', desc: '全部效果', icon: 'fas fa-magic' },
]

const effectValue = computed(() => props.setting?.effectLevel || 'efficiency')

function selectEffect(value) {
  emit('settingChange', { effectLevel: value })
}

function onFontSizeChange(val) {
  const size = Number(val)
  emit('settingChange', { fontSize: size })
  applyFontSize(size)
}

const themeTab = ref('preset')
const themeTabs = [
  { key: 'preset', label: '预设主题' },
  { key: 'custom', label: '自定义主题' },
]

const {
  customVars,
  selectedPresetBase,
  isCustomDark,
  hasUnsavedChanges,
  themeVarsOf,
  isDarkTheme,
  initVars,
  loadPresetIntoCustom,
  updateCustomVar,
  selectTheme,
  previewTheme,
  restoreTheme,
  applyCustom,
  resetCustom,
  exportTheme,
  importThemeText,
  getGradeColorValue,
  onGradeColorChange,
  onGradeColorHexChange,
  resetGradeColors,
} = useThemeEditor(
  () => props.setting,
  (patch) => emit('settingChange', patch)
)

const currentTheme = computed(() => props.setting?.theme || 'default')
const currentThemeLabel = computed(() => {
  if (currentTheme.value === 'custom') return '自定义（Custom）'
  return THEMES.find((t) => t.value === currentTheme.value)?.label || '雾蓝（Default）'
})
const currentThemeColor = computed(() => {
  if (currentTheme.value === 'custom') return 'var(--brand-fill)'
  return THEMES.find((t) => t.value === currentTheme.value)?.color || 'var(--brand-fill)'
})

watch(themeTab, (next) => {
  if (next !== 'preset') restoreTheme()
})

onMounted(() => {
  initVars()
})

onBeforeUnmount(() => {
  restoreTheme()
})
</script>

<style scoped>
.grade-hex-input :deep(.ui-input) {
  --input-h: 24px;
  --input-px: var(--space-2);
  --input-fs: var(--text-2xs);
}

@media (hover: hover) {
  :deep(.p-setting-row:hover) .settings-arrow {
    color: var(--brand);
    transform: translateX(2px);
  }
}
</style>
