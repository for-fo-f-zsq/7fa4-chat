<template>
  <PanelShell title="设置" icon="fas fa-cog" :scrollable="false">
    <div class="settings-layout">
      <div
        v-if="navDrawerOpen"
        class="settings-nav-backdrop"
        aria-hidden="true"
        @click="navDrawerOpen = false"
      ></div>

      <aside
        class="settings-nav"
        :class="{ 'is-drawer-open': navDrawerOpen }"
        role="tablist"
        aria-label="设置目录"
        @keydown="onCategoryKeydown"
      >
        <div class="settings-nav-mobile-head">
          <span>设置目录</span>
          <button type="button" class="settings-nav-close" aria-label="关闭目录" @click="navDrawerOpen = false">
            <i class="fas fa-times" aria-hidden="true"></i>
          </button>
        </div>
        <button
          v-for="cat in categories"
          :id="`settings-tab-${cat.key}`"
          :key="cat.key"
          ref="tabRefs"
          type="button"
          role="tab"
          class="settings-nav-item"
          :class="{ 'is-active': activeCategory === cat.key }"
          :aria-selected="activeCategory === cat.key"
          :aria-controls="`settings-sec-${cat.key}`"
          :tabindex="activeCategory === cat.key ? 0 : -1"
          @click="selectCategory(cat.key)"
        >
          <i :class="cat.icon" class="settings-nav-icon" aria-hidden="true"></i>
          <span class="settings-nav-label">{{ cat.label }}</span>
        </button>
      </aside>

      <div class="settings-main-wrap">
        <div class="settings-mobile-bar">
          <button
            type="button"
            class="settings-mobile-menu-btn"
            aria-label="展开设置目录"
            @click="navDrawerOpen = !navDrawerOpen"
          >
            <i class="fas fa-bars" aria-hidden="true"></i>
            <span>目录</span>
          </button>
          <span class="settings-mobile-current">{{ activeCategoryLabel }}</span>
        </div>

        <div
          id="settings-scroll-panel"
          ref="contentRef"
          class="settings-content"
          @scroll="onSettingsScroll"
        >
          <SettingsAccountSection
            :self="self"
            :logged-in="isLoggedIn"
            :setting="setting"
            @user-action="emit('userAction', $event)"
            @setting-change="emit('settingChange', $event)"
          />

          <SettingsConnectionSection
            v-if="!isWeb"
            part="server"
            :setting="setting"
            :logged-in="isLoggedIn"
            @setting-change="emit('settingChange', $event)"
          />

          <SettingsAppearanceSection
            :setting="setting"
            @setting-change="emit('settingChange', $event)"
            @open-shortcut-modal="emit('openShortcutModal')"
          />

          <SettingsNotifySection
            :setting="setting"
            :is-web="isWeb"
            :supports-system-notification="supportsSystemNotification"
            :now-ms="connView.nowMs"
            :site-notice-badge="SITE_NOTICE_LOCKED_BADGE"
            @setting-change="emit('settingChange', $event)"
            @send-site-test-notice="onSendSiteTestNotice"
          />

          <SettingsConnectionSection
            part="messaging"
            :setting="setting"
            :logged-in="isLoggedIn"
            :status="connViewReactive"
            @setting-change="emit('settingChange', $event)"
          />

          <div v-if="hasTools" id="settings-sec-tools" class="settings-group" data-cat="tools" role="tabpanel" aria-labelledby="settings-tab-tools">
            <SettingsToolsPanel
              :setting="setting"
              :self="self"
              @setting-change="onSettingChange"
              @open-store="emit('openStore')"
            />
          </div>

          <SettingsStorageSection
            :setting="setting"
            :is-web="isWeb"
            :has-local-db="!!host.localDb"
            :has-tools="hasTools"
            :has-desktop-chrome="hasDesktopChrome"
            @setting-change="emit('settingChange', $event)"
            @select-category="selectCategory"
          />
        </div>
      </div>
    </div>
  </PanelShell>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useCapabilities } from '@/platform/capabilities.js'
import { sendTestSiteNotice } from '@/composables/chat/useNotices.js'
import { useConnectionStatus } from '@/composables/settings/useConnectionStatus.js'
import PanelShell from '@/components/common/PanelShell.vue'
import SettingsToolsPanel from './SettingsToolsPanel.vue'
import SettingsAccountSection from './settings/SettingsAccountSection.vue'
import SettingsAppearanceSection from './settings/SettingsAppearanceSection.vue'
import SettingsNotifySection from './settings/SettingsNotifySection.vue'
import SettingsConnectionSection from './settings/SettingsConnectionSection.vue'
import SettingsStorageSection from './settings/SettingsStorageSection.vue'

const SITE_NOTICE_LOCKED_BADGE = '不可关闭'

const props = defineProps({
  self: { type: Object, default: () => ({}) },
  loggedIn: { type: Boolean, default: false },
  setting: Object,
  connStatus: { type: Object, default: null },
})

const emit = defineEmits(['userAction', 'settingChange', 'openShortcutModal', 'reconnect', 'openStore'])

const { profile, host, hasTools, hasDesktopChrome } = useCapabilities()
// 网页版没有窗口/托盘/自动更新，也没有工具中心，相关分类整体隐藏。
const isWeb = !profile.isNative
// 网页端并非所有浏览器都支持 Web Notification（例如未安装到主屏的 iOS Safari）：
// 不支持时隐藏「系统通知」整段，但站点通知、声音和免打扰仍可正常使用。
const supportsSystemNotification = host.nativeNotifications || (typeof window !== 'undefined' && 'Notification' in window)

const isLoggedIn = computed(() => Boolean(props.loggedIn))

const connView = useConnectionStatus({
  isLoggedIn,
  connStatus: () => props.connStatus,
  onReconnect: () => emit('reconnect'),
})
const connViewReactive = reactive(connView)

// 分类按「看界面 / 通知 / 网络 / 账号 / 桌面能力 / 数据」拆分：
// 旧版把账号卡片、通知、托盘、更新全塞在「消息与账号」里，找任何一项都要通读整页。
const categories = computed(() => {
  const list = [
    { key: 'account', label: '账号与安全', icon: 'fas fa-user-shield' },
    { key: 'server', label: '后端与服务', icon: 'fas fa-server' },
    { key: 'appearance', label: '外观与主题', icon: 'fas fa-palette' },
    { key: 'notifications', label: '通知与提醒', icon: 'fas fa-bell' },
    { key: 'messaging', label: '消息与网络', icon: 'fas fa-comments' },
    { key: 'tools', label: '工具与扩展', icon: 'fas fa-toolbox' },
    { key: 'storage', label: '数据与存储', icon: 'fas fa-database' },
    { key: 'desktop', label: '桌面与系统', icon: 'fas fa-desktop' },
  ]
  // 网页版：没有本地聊天库（导出/导入/清理缓存/存储分布都依赖桌面主进程；清理工具草稿等也在该分类里）
  // 连同工具中心、后端切换、桌面窗口/更新一起隐藏；账号里的「个人资料」已在网页端放开并接通 RPC。
  return list.filter((c) => {
    if (c.key === 'server' && isWeb) return false
    if (c.key === 'tools' && !hasTools.value) return false
    if (c.key === 'storage' && !host.localDb) return false
    if (c.key === 'desktop' && !hasDesktopChrome.value) return false
    return true
  })
})

const activeCategory = ref('account')
const navDrawerOpen = ref(false)
const contentRef = ref(null)
const tabRefs = ref([])
let scrollSpyLockUntil = 0

const activeCategoryLabel = computed(() => {
  return categories.value.find((c) => c.key === activeCategory.value)?.label || '设置'
})

let scrollAnimRaf = 0
function animateScrollTop(container, to, duration = 220) {
  if (scrollAnimRaf) {
    cancelAnimationFrame(scrollAnimRaf)
    scrollAnimRaf = 0
  }
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight)
  const targetTop = Math.max(0, Math.min(maxTop, to))
  const startTop = container.scrollTop
  const delta = targetTop - startTop
  if (!delta) return
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    container.scrollTop = targetTop
    return
  }
  const startTime = performance.now()
  function step(now) {
    const t = Math.min(1, (now - startTime) / duration)
    const eased = 1 - Math.pow(1 - t, 3)
    container.scrollTop = startTop + delta * eased
    if (t < 1) {
      scrollAnimRaf = requestAnimationFrame(step)
    } else {
      scrollAnimRaf = 0
    }
  }
  scrollAnimRaf = requestAnimationFrame(step)
}

function selectCategory(key) {
  activeCategory.value = key
  navDrawerOpen.value = false
  scrollSpyLockUntil = Date.now() + 280
  nextTick(() => {
    const container = contentRef.value
    if (!container) return
    const target = container.querySelector(`#settings-sec-${key}`)
    if (target) {
      const marginTop = parseFloat(getComputedStyle(target).scrollMarginTop) || 0
      const dest = container.scrollTop + (target.getBoundingClientRect().top - container.getBoundingClientRect().top) - marginTop
      animateScrollTop(container, dest, 220)
    }
  })
}

let settingsScrollRaf = 0
function onSettingsScroll() {
  if (settingsScrollRaf) return
  settingsScrollRaf = requestAnimationFrame(() => {
    settingsScrollRaf = 0
    if (Date.now() < scrollSpyLockUntil) return
    const container = contentRef.value
    if (!container) return
    const groups = container.querySelectorAll('.settings-group[data-cat]')
    if (!groups.length) return
    if (container.scrollTop + container.clientHeight >= container.scrollHeight - 24) {
      const lastKey = groups[groups.length - 1].getAttribute('data-cat')
      if (lastKey) activeCategory.value = lastKey
      return
    }
    const threshold = container.getBoundingClientRect().top + 80
    let current = groups[0].getAttribute('data-cat')
    for (const el of groups) {
      if (el.getBoundingClientRect().top <= threshold) {
        current = el.getAttribute('data-cat') || current
      }
    }
    if (current) activeCategory.value = current
  })
}

function onCategoryKeydown(e) {
  const list = categories.value
  const idx = list.findIndex((c) => c.key === activeCategory.value)
  if (idx < 0) return
  let nextIdx = -1
  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') nextIdx = (idx + 1) % list.length
  else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') nextIdx = (idx - 1 + list.length) % list.length
  else if (e.key === 'Home') nextIdx = 0
  else if (e.key === 'End') nextIdx = list.length - 1
  if (nextIdx < 0) return
  e.preventDefault()
  selectCategory(list[nextIdx].key)
  nextTick(() => {
    tabRefs.value[nextIdx]?.focus()
  })
}

function handleOpenSettingsEvent(ev) {
  const cat = ev?.detail?.category
  if (cat && categories.value.some((c) => c.key === cat)) {
    if (typeof window !== 'undefined') window.__pendingSettingsCategory = ''
    selectCategory(cat)
  }
}

function onSettingChange(key, value) {
  emit('settingChange', { [key]: value })
}

function onSendSiteTestNotice() {
  sendTestSiteNotice()
}

onMounted(() => {
  window.addEventListener('open-settings', handleOpenSettingsEvent)
  const pending = typeof window !== 'undefined' ? window.__pendingSettingsCategory : ''
  if (pending && categories.value.some((c) => c.key === pending)) {
    window.__pendingSettingsCategory = ''
    selectCategory(pending)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('open-settings', handleOpenSettingsEvent)
  if (scrollAnimRaf) {
    cancelAnimationFrame(scrollAnimRaf)
    scrollAnimRaf = 0
  }
  if (settingsScrollRaf) {
    cancelAnimationFrame(settingsScrollRaf)
    settingsScrollRaf = 0
  }
})
</script>

<style src="../../css/components/theme-modal.css"></style>
<style src="../../css/components/settings-panel.css"></style>
