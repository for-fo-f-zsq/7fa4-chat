<template>
  <PanelShell title="版本更新" icon="fas fa-sync-alt" :backable="true" :scrollable="false" @back="emit('back')">
    <div class="update-view-body">
      <UiCard class="update-status-card" size="md">
        <div class="update-status-row">
          <span class="label">当前版本</span>
          <span class="value u-tabular-nums">v{{ version }}</span>
        </div>
        <div class="update-status-row">
          <span class="label">更新状态</span>
          <span class="update-status-text" :class="updateStatusClass">
            <i :class="updateStatusIcon" aria-hidden="true"></i>
            {{ updateStatusText }}
          </span>
          <UiIconButton
            class="update-refresh-btn"
            size="sm"
            icon="fas fa-sync-alt"
            aria-label="检查更新"
            :loading="updateStatus === 'checking'"
            :disabled="updateStatus === 'downloading'"
            @click="checkForUpdate"
          />
        </div>
        <div v-if="updateStatus === 'downloading'" class="update-progress">
          <UiProgress class="update-progress-bar" :value="downloadProgress" size="md" label="下载进度" />
          <span class="update-progress-text u-tabular-nums">{{ downloadProgress.toFixed(1) }}%</span>
        </div>
        <div class="update-actions">
          <UiButton v-if="updateStatus === 'available'" variant="secondary" size="sm" icon="fas fa-download" @click="downloadUpdate">
            下载更新
          </UiButton>
          <UiButton v-if="updateStatus === 'downloaded'" variant="primary" size="sm" icon="fas fa-sync-alt" @click="installUpdate">
            安装并重启
          </UiButton>
        </div>
      </UiCard>

      <div class="update-log">
        <div class="changelog-header"><span>更新日志</span></div>
        <div class="update-log-scroll">
          <ChangelogViewer :auto-load="true" />
        </div>
      </div>
    </div>
  </PanelShell>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { UiButton, UiCard, UiIconButton, UiProgress } from '@/ui'
import { compareVersion } from '@/utils.js'
import { hasCap } from '@/platform/capabilities.js'
import ChangelogViewer from '@/components/common/ChangelogViewer.vue'
import PanelShell from '@/components/common/PanelShell.vue'

const props = defineProps({ version: { type: String, default: '' } })
const emit = defineEmits(['back'])

const version = ref(props.version || '')
const updateStatus = ref('idle')
const updateInfo = ref(null)
const latestVersion = ref('')
const downloadProgress = ref(0)
const updateError = ref('')

const updateStatusText = computed(() => {
  const showLatest = latestVersion.value && compareVersion(latestVersion.value, version.value) >= 0
  switch (updateStatus.value) {
    case 'idle':
      return '未检查'
    case 'checking':
      return '正在检查...'
    case 'available':
      return `检测到新版本 v${updateInfo.value?.version || ''}`
    case 'not-available':
      return showLatest ? `已是最新版本（v${latestVersion.value}）` : '已是最新版本'
    case 'downloading':
      return `正在下载 ${downloadProgress.value.toFixed(1)}%`
    case 'downloaded':
      return `v${updateInfo.value?.version || ''} 已就绪`
    case 'error':
      return `更新失败: ${updateError.value}`
    case 'not-packaged':
      return '开发模式不检查更新'
    default:
      return '未知'
  }
})

const STATUS_ICONS = {
  checking: 'fas fa-spinner fa-spin',
  available: 'fas fa-cloud-upload-alt',
  downloading: 'fas fa-download',
  downloaded: 'fas fa-check-circle',
  'not-available': 'fas fa-check-circle',
  'not-packaged': 'fas fa-info-circle',
  error: 'fas fa-times-circle',
}

const updateStatusIcon = computed(() => STATUS_ICONS[updateStatus.value] || 'fas fa-question-circle')

const updateStatusClass = computed(() => ({
  'status-idle': updateStatus.value === 'idle',
  'status-checking': updateStatus.value === 'checking',
  'status-available': updateStatus.value === 'available',
  'status-latest': updateStatus.value === 'not-available',
  'status-downloading': updateStatus.value === 'downloading',
  'status-downloaded': updateStatus.value === 'downloaded',
  'status-error': updateStatus.value === 'error',
}))

function handleUpdateStatus(data) {
  if (!data || typeof data !== 'object' || !data.status) return
  const status = data.status
  updateStatus.value = status
  // 桌面/安卓两种壳的载荷形状不同：桌面是 {status,info}，安卓自更新壳是扁平 {status,version,url,notes}。
  const info = data.info || (data.version ? { version: data.version, url: data.url, notes: data.notes } : null)
  if (info) updateInfo.value = info
  if (data.progress) downloadProgress.value = data.progress.percent
  if (status === 'error') updateError.value = data.error || '未知错误'
  if (status === 'not-available') latestVersion.value = (info && info.version) || ''
}

async function checkForUpdate() {
  updateStatus.value = 'checking'
  updateError.value = ''
  try {
    // 没有原生自动更新的壳（网页版与 Android）：读 GitLab 最新 release 做版本比对
    //（基址是 <主机名>:9080，与公开站点 :8888 区分开；不要再拼成 :8888:9080）。
    if (!hasCap('hasAutoUpdate') && typeof window.api?.fetchVersionInfo === 'function') {
      const r = await window.api.fetchVersionInfo()
      if (!r || !r.success) {
        updateStatus.value = 'error'
        updateError.value = (r && r.error) || '获取最新版本失败'
        return
      }
      latestVersion.value = r.latestVersion || ''
      const current = version.value || ((await window.api.getVersion().catch(() => '')) || '')
      if (!version.value && current) version.value = current
      const hasUpdate = !!r.latestVersion && compareVersion(r.latestVersion, current) > 0
      if (hasUpdate) {
        updateStatus.value = 'available'
        updateInfo.value = { version: r.latestVersion }
      } else {
        updateStatus.value = 'not-available'
      }
      return
    }
    const res = await window.api.checkForUpdate()
    // 不再只等 update-status 事件：RPC 的返回值本身就带最终状态，
    // 事件通道在安卓自更新壳上可能延迟/丢失，直接消费可避免「一直正在检查」。
    if (res && typeof res === 'object' && res.status && res.status !== 'checking') handleUpdateStatus(res)
  } catch (e) {
    updateStatus.value = 'error'
    updateError.value = e.message
  }
}

async function downloadUpdate() {
  try {
    await window.api.downloadUpdate()
  } catch (e) {
    updateStatus.value = 'error'
    updateError.value = e.message
  }
}

function installUpdate() {
  window.api.installUpdate()
}

let unsubscribeUpdateStatus = null

onMounted(async () => {
  checkForUpdate()
  if (!version.value) {
    window.api.getVersion().then((v) => {
      if (v) version.value = v
    }).catch(() => {})
  }
  if (typeof window.api?.onUpdateStatus === 'function') {
    unsubscribeUpdateStatus = window.api.onUpdateStatus(handleUpdateStatus)
  }
})

onUnmounted(() => {
  if (typeof unsubscribeUpdateStatus === 'function') {
    unsubscribeUpdateStatus()
    unsubscribeUpdateStatus = null
  }
})
</script>

<style scoped src="../../css/components/update-panel.css"></style>
