<template>
  <div id="settings-sec-notifications" class="settings-group" data-cat="notifications" role="tabpanel" aria-labelledby="settings-tab-notifications">
    <section v-if="supportsSystemNotification" class="p-panel-section">
      <h3 class="p-panel-section__title">系统通知</h3>
      <p class="settings-section-desc">{{ isWeb ? '浏览器在页面退到后台时通过网页通知提醒新消息；需先允许浏览器通知权限（iOS 请先「添加到主屏幕」）。' : '窗口未聚焦或退到后台时，通过操作系统原生通知提醒新消息。' }}</p>

      <SettingRow
        label="新消息提醒"
        description="窗口未聚焦或最小化时发送系统原生通知；网页端需开启浏览器通知权限"
      >
        <UiSwitch
          :model-value="setting.notifDesktop !== false"
          aria-label="新消息提醒"
          @update:model-value="onSettingChange('notifDesktop', $event)"
        />
      </SettingRow>

      <SettingRow
        label="隐藏消息内容"
        description="系统通知里只显示「收到一条新消息」，不显示消息正文；仍会显示会话名与发送者，便于判断是谁在找你"
      >
        <UiSwitch
          :model-value="!!setting.notifPrivacy"
          aria-label="隐藏消息内容"
          @update:model-value="onSettingChange('notifPrivacy', $event)"
        />
      </SettingRow>

      <SettingRow
        label="发送测试通知"
        :description="isCurrentlyInDnd ? '当前处于免打扰时段，无法发送测试通知' : '立刻发送一条系统测试通知并播放提示音，用来确认系统通知权限与音量是否合适'"
        clickable
        @activate="onSendTestNotification"
      >
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-paper-plane"
          :loading="testNotifBusy"
          :disabled="isCurrentlyInDnd"
          aria-label="发送测试通知"
          @click.stop="onSendTestNotification"
        >
          {{ isCurrentlyInDnd ? '免打扰中' : '发送测试' }}
        </UiButton>
      </SettingRow>
    </section>

    <section class="p-panel-section">
      <h3 class="p-panel-section__title">站点通知</h3>
      <p class="settings-section-desc">
        自动轮询 OJ 站点未读通知。收到未读通知时将在屏幕右下角强制置顶弹出，不设定时自动关闭，可分别手动点击「确认」或「已读」。
      </p>

      <SettingRow
        label="右下角强制通知"
        description="站点通知功能始终开启，不可关闭"
      >
        <UiBadge size="sm" variant="brand">{{ siteNoticeBadge }}</UiBadge>
      </SettingRow>

      <SettingRow
        label="发送测试通知"
        description="立即在屏幕右下角弹出一条测试站点通知，用于验证强提示弹窗与「确认」/「已读」交互"
        clickable
        @activate="emit('sendSiteTestNotice')"
      >
        <UiButton
          size="sm"
          variant="secondary"
          icon="fas fa-bell"
          aria-label="发送测试通知"
          @click.stop="emit('sendSiteTestNotice')"
        >
          发送测试通知
        </UiButton>
      </SettingRow>
    </section>

    <section class="p-panel-section">
      <h3 class="p-panel-section__title">声音与提醒</h3>
      <p class="settings-section-desc">用什么方式提示我，以及哪些消息值得打扰。</p>

      <SettingRow label="提示音" description="收到新消息时播放提示音（系统静音时听不到）">
        <UiSwitch
          :model-value="setting.notifSound !== false"
          aria-label="提示音"
          @update:model-value="onSettingChange('notifSound', $event)"
        />
      </SettingRow>

      <SettingRow label="提示音量" description="拖动即可试听当前音量（0–100）">
        <div class="slider-wrap">
          <UiSlider
            class="settings-slider"
            :model-value="setting.notifSoundVolume ?? 60"
            :min="0"
            :max="100"
            :step="5"
            :show-value="false"
            size="sm"
            :disabled="setting.notifSound === false"
            aria-label="提示音量"
            @update:model-value="onNotifVolumeChange"
          />
          <span class="slider-value u-tabular-nums">{{ setting.notifSoundVolume ?? 60 }}%</span>
        </div>
      </SettingRow>

      <SettingRow
        label="仅提醒提及我的"
        description="私聊照常提醒；群聊只在 @我 或 @全体成员 时提醒"
      >
        <UiSwitch
          :model-value="!!setting.notifMentionOnly"
          aria-label="仅提醒提及我的"
          @update:model-value="onSettingChange('notifMentionOnly', $event)"
        />
      </SettingRow>

      <SettingRow
        v-if="!isWeb"
        label="未读角标"
        description="任务栏 / 托盘图标上显示未读消息总数"
      >
        <UiSwitch
          :model-value="setting.notifBadge !== false"
          aria-label="未读角标"
          @update:model-value="onSettingChange('notifBadge', $event)"
        />
      </SettingRow>
    </section>

    <section class="p-panel-section">
      <h3 class="p-panel-section__title">免打扰</h3>
      <p class="settings-section-desc">
        免打扰优先于以上所有提醒；单个会话的「消息免打扰」始终生效，开启后只计数、不提醒。
      </p>

      <SettingRow label="免打扰" description="开启后不再弹出任何新消息通知（消息照常接收，只是不提醒）">
        <UiSwitch
          :model-value="!!setting.dndEnabled"
          aria-label="免打扰"
          @update:model-value="onSettingChange('dndEnabled', $event)"
        />
      </SettingRow>

      <SettingRow
        label="上课时间免打扰"
        description="自动屏蔽 12 个上课时段（07:25-12:15、14:00-17:40、18:30-22:00，课间除外）的新消息提醒"
      >
        <div style="display:flex;align-items:center;gap:8px;">
          <UiBadge v-if="isCurrentlyInDnd" size="sm" variant="warning">免打扰中</UiBadge>
          <UiSwitch
            :model-value="!!setting.dndClassSchedule"
            aria-label="上课时间免打扰"
            @update:model-value="onSettingChange('dndClassSchedule', $event)"
          />
        </div>
      </SettingRow>
    </section>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { UiBadge, UiButton, UiSlider, UiSwitch } from '@/ui'
import { isInDnd, previewNotificationSound, sendTestNotification } from '@/utils/notify.js'
import SettingRow from '@/components/common/SettingRow.vue'

const props = defineProps({
  setting: Object,
  isWeb: { type: Boolean, default: false },
  supportsSystemNotification: { type: Boolean, default: true },
  nowMs: { type: Number, default: () => Date.now() },
  siteNoticeBadge: { type: String, default: '不可关闭' },
})

const emit = defineEmits(['settingChange', 'sendSiteTestNotice'])

function onSettingChange(key, value) {
  emit('settingChange', { [key]: value })
}

const isCurrentlyInDnd = computed(() => isInDnd(props.setting || {}, new Date(props.nowMs)))

// 提示音/测试通知由 utils/notify.js 提供；helper 内部已负责 toast 与播放，面板只负责触发。
const testNotifBusy = ref(false)
async function onSendTestNotification() {
  if (testNotifBusy.value || isCurrentlyInDnd.value) return
  testNotifBusy.value = true
  try {
    await sendTestNotification(props.setting || {})
  } catch {
    // helper 自己会反馈结果，这里只兜底，避免未处理的 Promise 拒绝
  } finally {
    testNotifBusy.value = false
  }
}

// 拖动滑块会连发 update，节流到 200ms 一次：既不叠成噪音，又能边拖边听到音量
let lastPreviewAt = 0
function onNotifVolumeChange(val) {
  const volume = Number(val) || 0
  emit('settingChange', { notifSoundVolume: volume })
  const now = Date.now()
  if (now - lastPreviewAt < 200) return
  lastPreviewAt = now
  // 严格遵守 notifSound 开关：关闭提示音时绝不播放试听音效
  if (props.setting?.notifSound === false) return
  previewNotificationSound(volume, true)
}
</script>
