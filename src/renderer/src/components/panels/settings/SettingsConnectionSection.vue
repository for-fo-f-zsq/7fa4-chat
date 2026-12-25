<template>
  <div
    v-if="part === 'server'"
    id="settings-sec-server"
    class="settings-group"
    data-cat="server"
    role="tabpanel"
    aria-labelledby="settings-tab-server"
  >
    <section class="p-panel-section">
      <h3 class="p-panel-section__title">后端与服务</h3>
      <p class="settings-section-desc">切换连接的聊天后端；不同后端独立隔离聊天数据库、登录态、凭据、附件缓存与工具包。</p>

      <SettingRow
        label="后端地址"
        description="jx.7fa4.cn / in.7fa4.cn 共用官方数据；其他地址按域名独立隔离"
      >
        <div style="display:flex; flex-direction:column; gap:6px; align-items:flex-end;">
          <UiDropdown
            class="settings-select"
            :model-value="apiUrlDropdownValue"
            :options="[...apiUrlOptions, { value: '__custom__', label: '自定义后端…', color: '#64748b' }]"
            aria-label="后端地址"
            @update:model-value="selectApiUrl"
          />
          <div v-if="showCustomApiInput" style="display:flex; gap:6px; align-items:center;">
            <input
              v-model="customApiDraft"
              type="text"
              class="ui-input"
              placeholder="https://chat.example.com"
              style="width:200px; height:30px; padding:0 8px; font-size:12px;"
              @keyup.enter="applyCustomApiUrl"
            />
            <UiButton size="sm" variant="secondary" @click="applyCustomApiUrl">切换</UiButton>
          </div>
        </div>
      </SettingRow>

      <SettingRow
        label="后端身份"
        :description="serverIdentityDesc"
      >
        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
          <UiBadge :variant="isOfficialBackend ? 'info' : 'success'" size="sm">
            {{ isOfficialBackend ? '官方后端' : '自建/自定义' }}
          </UiBadge>
          <UiBadge variant="default" size="sm">{{ currentServerIdLabel }}</UiBadge>
        </div>
      </SettingRow>

      <SettingRow
        label="额外能力"
        description="由当前后端在 /chat/info 的 caps 字段协商声明"
      >
        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; justify-content:flex-end;">
          <template v-if="serverCapItems.length > 0">
            <UiBadge
              v-for="cap in serverCapItems"
              :key="cap.key"
              :variant="cap.variant"
              size="sm"
              :title="cap.desc"
            >
              {{ cap.label }}
            </UiBadge>
          </template>
          <UiBadge v-else variant="default" size="sm">基础协议（无扩展能力）</UiBadge>
        </div>
      </SettingRow>
    </section>
  </div>

  <div
    v-else
    id="settings-sec-messaging"
    class="settings-group"
    data-cat="messaging"
    role="tabpanel"
    aria-labelledby="settings-tab-messaging"
  >
    <section class="p-panel-section settings-status-section">
      <div class="settings-status-head">
        <div class="settings-status-title-wrap">
          <span class="settings-status-dot" :class="`is-${status.connSummary.tone}`" aria-hidden="true"></span>
          <div>
            <h3 class="p-panel-section__title settings-theme-title">连接状态</h3>
            <p class="settings-status-headline">{{ status.connSummary.headline }}</p>
          </div>
        </div>
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-rotate"
          :loading="status.reconnectBusy"
          :disabled="!loggedIn"
          @click="status.onReconnectClick"
        >
          立即重连 / 刷新
        </UiButton>
      </div>

      <div class="settings-status-grid">
        <div class="settings-status-tile">
          <span class="settings-status-tile-label">登录会话</span>
          <span class="settings-status-tile-val" :class="`is-${status.sessionTile.tone}`">{{ status.sessionTile.text }}</span>
        </div>
        <div class="settings-status-tile">
          <span class="settings-status-tile-label">服务器连接</span>
          <span class="settings-status-tile-val" :class="`is-${status.serverTile.tone}`">{{ status.serverTile.text }}</span>
        </div>
        <div class="settings-status-tile">
          <span class="settings-status-tile-label">接口延迟</span>
          <span class="settings-status-tile-val u-tabular-nums">{{ status.latencyText }}</span>
        </div>
        <div class="settings-status-tile">
          <span class="settings-status-tile-label">最近同步</span>
          <span class="settings-status-tile-val u-tabular-nums">{{ status.lastSyncText }}</span>
        </div>
      </div>

      <div v-if="status.cooldownText || status.conn.lastError || status.conn.failCount > 0" class="settings-status-alerts">
        <div v-if="status.cooldownText" class="settings-status-alert is-warning">
          <i class="fas fa-clock" aria-hidden="true"></i>
          <span>{{ status.cooldownText }}</span>
        </div>
        <div v-if="status.conn.lastError || status.conn.failCount > 0" class="settings-status-alert is-danger">
          <i class="fas fa-circle-exclamation" aria-hidden="true"></i>
          <span>
            <template v-if="status.conn.failCount > 0">连续失败 {{ status.conn.failCount }} 次</template>
            <template v-if="status.conn.failCount > 0 && status.conn.lastError"> · </template>
            <template v-if="status.conn.lastError">{{ status.conn.lastError }}</template>
          </span>
        </div>
      </div>

      <div class="settings-status-history">
        <div class="settings-status-history-head">
          <span class="settings-status-history-title">最近 24 小时状态（按小时 · 可用率）</span>
          <span class="settings-status-history-meta u-tabular-nums">{{ status.statusUptimeSummary }}</span>
        </div>
        <div class="settings-status-bars-wrap" @mouseleave="status.clearHoveredSlot">
          <div
            v-if="status.hoveredSlotInfo"
            class="settings-status-tooltip"
            :class="status.hoveredSlotAlignClass"
            :style="{ '--tip-left': status.hoveredSlotLeft }"
            role="tooltip"
          >
            <span class="settings-status-tooltip-dot" :class="`is-${status.hoveredSlotInfo.tone}`" aria-hidden="true"></span>
            <span class="settings-status-tooltip-text u-tabular-nums">{{ status.hoveredSlotInfo.tooltip }}</span>
          </div>
          <div class="settings-status-bars" role="img" :aria-label="status.statusUptimeSummary">
            <button
              v-for="(slot, idx) in status.statusHourlySlots"
              :key="slot.hourTs"
              type="button"
              class="settings-status-bar"
              :class="[`is-${slot.tone}`, slot.gradeClass || '', { 'is-hovered': status.hoveredHourTs === slot.hourTs }]"
              :aria-label="slot.tooltip"
              @mouseenter="status.onHoverSlot(slot.hourTs, idx)"
              @focus="status.onHoverSlot(slot.hourTs, idx)"
              @blur="status.onBlurSlot(slot.hourTs)"
            >
              <span class="settings-status-bar-fill"></span>
            </button>
          </div>
        </div>
        <div class="settings-status-axis">
          <span>{{ status.statusAxisStart }}</span>
          <span class="settings-status-legend">
            <i class="is-success" aria-hidden="true"></i>正常≥99%
            <i class="is-warning" aria-hidden="true"></i>波动
            <i class="is-danger" aria-hidden="true"></i>异常
            <i class="is-empty" aria-hidden="true"></i>未运行
          </span>
          <span>当前</span>
        </div>

        <div v-if="status.statusRecentEvents.length" class="settings-status-events">
          <div
            v-for="(evt, idx) in status.statusRecentEvents"
            :key="`${evt.ts}-${idx}`"
            class="settings-status-event"
          >
            <span class="settings-status-event-dot" :class="`is-${evt.tone}`" aria-hidden="true"></span>
            <span class="settings-status-event-time u-tabular-nums">{{ evt.timeText }}</span>
            <span class="settings-status-event-title">{{ evt.title }}</span>
            <span v-if="evt.detail" class="settings-status-event-detail">{{ evt.detail }}</span>
          </div>
        </div>
      </div>
    </section>

    <section class="p-panel-section">
      <h3 class="p-panel-section__title">消息与网络</h3>
      <p class="settings-section-desc">多久拉取一次消息，以及会话列表里保留哪些好友。</p>

      <SettingRow
        label="轮询间隔"
        description="多久向服务器拉取一次新消息（1.0–10.0 秒）；越短越及时，也越耗流量与电量"
      >
        <div class="slider-wrap">
          <UiSlider
            class="settings-slider"
            :model-value="setting.pollInterval || 1000"
            :min="1000"
            :max="10000"
            :step="100"
            :show-value="false"
            size="sm"
            aria-label="轮询间隔"
            @update:model-value="onPollChange"
          />
          <span class="slider-value u-tabular-nums">{{ formatPoll(setting.pollInterval || 1000) }}</span>
        </div>
      </SettingRow>

      <SettingRow
        label="隐藏非双向好友"
        description="开启后，会话列表只保留互相关注的好友（单向关注的关系将隐藏，数据不会被删除）"
      >
        <UiSwitch
          :model-value="setting.hideNonMutual === true"
          aria-label="隐藏非双向好友"
          @update:model-value="onSettingChange('hideNonMutual', $event)"
        />
      </SettingRow>
    </section>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { UiBadge, UiButton, UiDropdown, UiSlider, UiSwitch } from '@/ui'
import { store } from '@/store.js'
import SettingRow from '@/components/common/SettingRow.vue'

const props = defineProps({
  part: { type: String, required: true },
  setting: Object,
  loggedIn: { type: Boolean, default: false },
  status: { type: Object, default: null },
})

const emit = defineEmits(['settingChange'])

const apiUrlOptions = [
  { value: 'https://jx.7fa4.cn', label: 'jx.7fa4.cn', color: '#E67E22' },
  { value: 'https://in.7fa4.cn', label: 'in.7fa4.cn', color: '#12B7F5' },
  { value: 'https://chat.forfof.cloud', label: 'chat.forfof.cloud', color: '#10B981' },
]

const apiUrlValue = computed(() =>
  String(props.setting?.apiUrl || 'https://jx.7fa4.cn').trim().replace(/\/+$/, '')
)
const isOfficialBackend = computed(() => /^https?:\/\/(jx|in)\.7fa4\.cn$/i.test(apiUrlValue.value))
const currentServerIdLabel = computed(() => {
  if (props.setting?.serverId) return props.setting.serverId
  if (isOfficialBackend.value) return '7fa4-oj'
  try { return new URL(apiUrlValue.value).hostname } catch { return apiUrlValue.value }
})
const serverIdentityDesc = computed(() => {
  const lim = store.tokenLimit
  if (lim && Number(lim.token_count) > 0 && Number(lim.time_limit) > 0) {
    return `限流：${lim.token_count} token / ${lim.time_limit}s`
  }
  return isOfficialBackend.value ? '7FA4 官方镜像节点' : '自定义或自建后端节点'
})
const serverCapItems = computed(() => {
  const caps = Array.isArray(store.serverCaps) ? store.serverCaps : []
  const fileMb = Number(store.fileLimit) > 0 ? `${Math.round(Number(store.fileLimit) / 1048576)} MB` : ''
  const meta = {
    files: { label: fileMb ? `文件直传 (${fileMb})` : '文件直传', variant: 'success', desc: '支持 /api/files 上传与 URL 附件下载' },
    users: { label: '全量用户列表', variant: 'info', desc: '支持 /chat/users 获取完整用户目录' },
    tools: { label: '独立工具商店', variant: 'warning', desc: '支持由当前后端独立下发工具目录与安装包' },
  }
  return caps.map((key) => meta[key] || { label: String(key), variant: 'default', desc: `扩展能力：${key}` }).map((v, i) => ({ key: String(caps[i]), ...v }))
})
const customApiDraft = ref(apiUrlValue.value)
const customApiExpanded = ref(false)
const isPresetApiUrl = computed(() => apiUrlOptions.some((o) => o.value === apiUrlValue.value))
const apiUrlDropdownValue = computed(() =>
  customApiExpanded.value || !isPresetApiUrl.value ? '__custom__' : apiUrlValue.value
)
const showCustomApiInput = computed(() => customApiExpanded.value || !isPresetApiUrl.value)

function selectApiUrl(value) {
  if (value === '__custom__') {
    customApiExpanded.value = true
    customApiDraft.value = apiUrlValue.value
    return
  }
  customApiExpanded.value = false
  emit('settingChange', { apiUrl: value })
}

function applyCustomApiUrl() {
  const raw = String(customApiDraft.value || '').trim().replace(/\/+$/, '')
  if (!raw) return
  const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  customApiExpanded.value = false
  emit('settingChange', { apiUrl: normalized })
}

function onSettingChange(key, value) {
  emit('settingChange', { [key]: value })
}

function onPollChange(val) {
  emit('settingChange', { pollInterval: Number(val) })
}

function formatPoll(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}
</script>
