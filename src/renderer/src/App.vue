<template>
  <!-- 使用系统原生标题栏（frame: true），确保任何通知、弹层与模态框都不会覆盖窗口标题栏与控制按钮。 -->
  <div class="app-stage">
    <Transition name="page" mode="out-in">
      <div class="app-view" :key="viewKey">
        <LoginView
          v-if="(!isWeb || selfHostedWeb) && !store.logined && !store.guestMode"
          @login="onLogin"
          @guest="onGuest"
        />
        <ChatView v-else :key="'chat-' + loginSeq" />
      </div>
    </Transition>
  </div>

  <Transition name="overlay" appear>
    <WelcomeIntro v-if="showWelcome" @finish="finishWelcome" />
  </Transition>
  <Transition name="fade">
    <Onboarding v-if="showOnboarding" @close="closeOnboarding" />
  </Transition>
  <AnnouncementModal v-if="showAnnouncement" :visible="showAnnouncement" @close="closeAnnouncement" />
  <FeedbackModal :open="showFeedback" @close="showFeedback = false" />

  <Transition name="fade">
    <div v-if="store.initializing && store.logined" class="init-loading">
      <div class="init-card" :class="{ 'is-expanded': detailsOpen }">
        <div class="init-head">
          <div class="init-brand">
            <div class="init-spinner-wrap" aria-hidden="true">
              <div class="init-spinner motion-spin"></div>
            </div>
            <div class="init-head-text">
              <div class="init-text">正在同步消息</div>
              <div class="init-stage">{{ diagnostics.stage }}</div>
            </div>
          </div>
          <span class="init-status-badge" :class="'is-' + engineStatusBadge.tone">
            <span class="init-status-dot" aria-hidden="true"></span>
            {{ engineStatusBadge.label }}
          </span>
        </div>

        <div class="init-progress" role="progressbar" aria-label="消息同步进度">
          <div class="init-progress-bar"></div>
        </div>

        <div class="init-meta-row">
          <div class="init-steps" aria-label="同步阶段">
            <div
              v-for="(step, idx) in crawlSteps"
              :key="step"
              class="init-step"
              :class="{ 'is-done': idx < crawlStepIndex, 'is-active': idx === crawlStepIndex }"
            >
              <span class="init-step-dot" aria-hidden="true">{{ idx < crawlStepIndex ? '✓' : idx + 1 }}</span>
              <span class="init-step-label">{{ step }}</span>
            </div>
          </div>
          <div class="init-sub u-tabular-nums">已获取 <strong>{{ store.fetchNewCount }}</strong> 条</div>
        </div>

        <button type="button" class="init-details-toggle" @click="detailsOpen = !detailsOpen">
          {{ detailsOpen ? '收起详细信息' : '查看详细信息' }}
        </button>

        <div v-if="detailsOpen" class="init-details">
          <div class="init-details-grid">
            <div class="init-details-row">
              <span class="init-details-label">当前阶段</span>
              <span class="init-details-value">{{ diagnostics.stage }}</span>
            </div>
            <div class="init-details-row">
              <span class="init-details-label">引擎状态</span>
              <span class="init-details-value">{{ engineStatusText }}</span>
            </div>
          </div>

          <div class="init-details-section">
            <div class="init-details-title">引擎事件（最近 {{ recentEvents.length }} 条）</div>
            <div class="init-details-list">
              <div v-for="(ev, i) in recentEvents" :key="'ev-' + i" class="init-event-line">
                <span class="init-details-time u-tabular-nums">{{ formatClock(ev.at) }}</span>
                <span class="init-event-name">{{ ev.name }}</span>
                <span class="init-event-summary">{{ ev.summary || '-' }}</span>
              </div>
              <div v-if="!recentEvents.length" class="init-details-empty">等待引擎事件…</div>
            </div>
          </div>

          <div class="init-details-section">
            <div class="init-details-title">RPC 调用（最近 {{ recentRpc.length }} 条）</div>
            <div class="init-details-list">
              <div v-for="(r, i) in recentRpc" :key="'rpc-' + i" class="init-rpc-line">
                <span class="init-details-time u-tabular-nums">{{ formatClock(r.at) }}</span>
                <span class="init-details-method">{{ r.method }}</span>
                <span class="init-details-ms u-tabular-nums">{{ r.ms }}ms</span>
                <span class="init-details-ok" :class="r.ok ? 'is-ok' : 'is-fail'">{{ r.ok ? '成功' : r.error || '失败' }}</span>
              </div>
              <div v-if="!recentRpc.length" class="init-details-empty">还没有 RPC 调用</div>
            </div>
          </div>

          <div class="init-details-actions">
            <button type="button" class="init-details-btn" @click="copyDiagnostics">{{ copied ? '已复制诊断信息' : '复制诊断信息' }}</button>
            <button type="button" class="init-details-btn" @click="reloadApp">重新加载</button>
          </div>
        </div>
      </div>
    </div>
  </Transition>

  <canvas ref="canvasEl" v-if="showParticles" class="particle-canvas"></canvas>

  <UiDialogHost />
  <UiToastHost />
</template>

<script setup>
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import { UiDialogHost, UiToastHost } from '@/ui'
import { store } from './store.js'
import { loadUsersDb } from './utils.js'
import { engineWebstoreExport, isEngineMode } from './engine/bridge.js'
import { diagnostics, diagnosticsText } from './engine/diagnostics.js'
import { useAppEffects } from './composables/app/useAppEffects.js'
import { useAppOverlays } from './composables/app/useAppOverlays.js'
import { getRuntimeProfile } from './platform/capabilities.js'
import LoginView from './views/LoginView.vue'
import ChatView from './views/ChatView.vue'
const AnnouncementModal = defineAsyncComponent(() => import('./components/modals/AnnouncementModal.vue'))
const FeedbackModal = defineAsyncComponent(() => import('./components/modals/FeedbackModal.vue'))
const Onboarding = defineAsyncComponent(() => import('./components/onboarding/Onboarding.vue'))
const WelcomeIntro = defineAsyncComponent(() => import('./components/onboarding/WelcomeIntro.vue'))

const canvasEl = ref(null)

// 网页版没有应用内登录：身份完全由 OJ 域下的 cookie 决定，登录/退出都在 OJ 完成。
// 所以网页版永远直接进聊天界面（会话失效由引擎状态机提示「去登录」跳 OJ）。
const runtimeProfile = getRuntimeProfile()
const isWeb = !runtimeProfile.isNative
// 自建后端网页版没有 OJ 的 /login 页面，改用应用内登录页（LoginView 走同源 /api/login）。
const selfHostedWeb = runtimeProfile.authMode === 'self-hosted-cookie'
const loginSeq = ref(0)
const viewKey = computed(() => `${store.logined || store.guestMode ? 'chat' : 'login'}-${loginSeq.value}`)

// 加载页「查看详情」：把启动阶段 / 引擎状态 / 最近 RPC 耗时摊开给用户，
// 卡住时能直接看出停在哪一步、哪个请求慢或失败（只展示元信息，不含消息内容）。
const detailsOpen = ref(false)
const copied = ref(false)
let copiedTimer = null
const crawlSteps = ['建立连接', '拉取历史消息', '准备就绪']
const recentRpc = computed(() => diagnostics.rpc.slice(-10))
const recentEvents = computed(() => diagnostics.events.slice(-8))
const STATE_LABELS = {
  ok: '已连接',
  online: '已连接',
  connecting: '连接中',
  reconnecting: '重连中',
  relogin: '需重登',
  offline: '离线',
}
const engineStatusBadge = computed(() => {
  const s = diagnostics.status
  if (!s) return { label: '连接中', tone: 'info' }
  if (s.sessionValid === false || s.state === 'rejected') return { label: '需重登', tone: 'err' }
  if (s.online === false || s.state === 'offline') return { label: '离线', tone: 'err' }
  if (s.state === 'reconnecting' || (s.failCount && s.failCount > 0)) return { label: '重连中', tone: 'warn' }
  if (s.state === 'ok' || s.state === 'online') return { label: '已连接', tone: 'ok' }
  return { label: STATE_LABELS[s.state] || '连接中', tone: 'info' }
})
const crawlStepIndex = computed(() => {
  const st = String(diagnostics.stage || '')
  if (st.includes('完成') || st.includes('就绪')) return 2
  if (st.includes('同步历史消息') || st.includes('同步消息')) return 1
  return 0
})
const engineStatusText = computed(() => {
  const s = diagnostics.status
  if (!s) return '连接中'
  const parts = []
  if (s.state) parts.push(STATE_LABELS[s.state] || String(s.state))
  if (s.online === false) parts.push('网络离线')
  if (s.sessionValid === false) parts.push('会话失效')
  if (s.failCount) parts.push(`连续失败 ${s.failCount} 次`)
  if (s.latencyMs) parts.push(`延迟 ${s.latencyMs}ms`)
  if (s.lastError) parts.push(String(s.lastError))
  return parts.length ? parts.join(' · ') : '已连接'
})
function formatClock(t) {
  const d = new Date(Number(t) || Date.now())
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}
async function copyDiagnostics() {
  try {
    await navigator.clipboard.writeText(diagnosticsText())
    copied.value = true
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copied.value = false
    }, 2000)
  } catch {
    copied.value = false
  }
}
function reloadApp() {
  try {
    location.reload()
  } catch {
    /* ignore */
  }
}

/** 网页版「未登录」引导：跳到 OJ 登录页，登录成功后回到当前地址。 */
function goOjLogin() {
  try {
    const here = location.pathname + location.search + location.hash
    location.href = `/login?url=${encodeURIComponent(here)}`
  } catch {
    /* ignore */
  }
}

const { showParticles } = useAppEffects(canvasEl)
const {
  showWelcome,
  showOnboarding,
  showAnnouncement,
  showFeedback,
  finishWelcome,
  closeOnboarding,
  closeAnnouncement,
} = useAppOverlays(isWeb)

try {
  const rememberedLogin = localStorage.getItem('7fa4_logined') === '1'
  if (selfHostedWeb) {
    // 首次访问/未记住登录：先显示应用内登录页；记住过登录的继续进主界面，由引擎校验 cookie。
    store.guestMode = false
    store.logined = rememberedLogin
  } else if (isWeb || rememberedLogin) {
    store.guestMode = false
    store.logined = true
  } else if (localStorage.getItem('7fa4_auto_login') === '1') {
    store.guestMode = false
    store.logined = false
  }
} catch {
  /* ignore */
}

function onGuest() {
  store.guestMode = true
  loginSeq.value++
}

function onLogin() {
  store.guestMode = false
  store.logined = true
  loginSeq.value++
}

function handleBeforeUnload() {
  engineWebstoreExport()
}

onMounted(() => {
  document.documentElement.classList.remove('has-titlebar')
  loadUsersDb()
  if (isEngineMode()) {
    engineWebstoreExport()
    window.addEventListener('beforeunload', handleBeforeUnload)
  }
})

onUnmounted(() => {
  document.documentElement.classList.remove('has-titlebar')
  window.removeEventListener('beforeunload', handleBeforeUnload)
  if (copiedTimer) clearTimeout(copiedTimer)
})
</script>

<style scoped src="./css/components/app-shell.css"></style>
