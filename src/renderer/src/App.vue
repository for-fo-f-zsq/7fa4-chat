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
  <AnnouncementModal :visible="showAnnouncement" @close="closeAnnouncement" />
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
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { UiDialogHost, UiToastHost } from '@/ui'
import { store } from './store.js'
import { loadUsersDb } from './utils.js'
import { engineWebstoreExport, isEngineMode } from './engine/bridge.js'
import { diagnostics, diagnosticsText } from './engine/diagnostics.js'
import { useAppEffects } from './composables/app/useAppEffects.js'
import { useAppOverlays } from './composables/app/useAppOverlays.js'
import { isWebBrowser, isSelfHostedWeb } from './utils/env.js'
import LoginView from './views/LoginView.vue'
import ChatView from './views/ChatView.vue'
import AnnouncementModal from './components/modals/AnnouncementModal.vue'
import FeedbackModal from './components/modals/FeedbackModal.vue'
import Onboarding from './components/onboarding/Onboarding.vue'
import WelcomeIntro from './components/onboarding/WelcomeIntro.vue'

const canvasEl = ref(null)

// 网页版没有应用内登录：身份完全由 OJ 域下的 cookie 决定，登录/退出都在 OJ 完成。
// 所以网页版永远直接进聊天界面（会话失效由引擎状态机提示「去登录」跳 OJ）。
const isWeb = isWebBrowser()
// 自建后端网页版没有 OJ 的 /login 页面，改用应用内登录页（LoginView 走同源 /api/login）。
const selfHostedWeb = isSelfHostedWeb()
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
} = useAppOverlays(isWebBrowser())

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

async function initUpdateCheck() {
  try {
    const s = await window.api.loadSetting()
    if (s && !store.setting) store.setting = s
  } catch {
    /* ignore */
  }
}

function handleBeforeUnload() {
  engineWebstoreExport()
}

onMounted(() => {
  document.documentElement.classList.remove('has-titlebar')
  loadUsersDb()
  initUpdateCheck()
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

<style scoped>
.app-stage,
.app-view {
  width: 100%;
  height: 100%;
}

/* 网页版未登录引导（应用内没有登录表单，身份由 OJ cookie 决定）。 */
.web-login-hint {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-0);
}

.web-login-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-6) var(--space-8);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface-raised, var(--surface-0));
  text-align: center;
}

.web-login-title {
  font-size: var(--font-size-lg, 18px);
  font-weight: 600;
  color: var(--fg);
}

.web-login-sub {
  max-width: 24em;
  font-size: var(--font-size-sm, 13px);
  line-height: 1.6;
  color: var(--fg-muted);
}

.web-login-btn {
  margin-top: var(--space-2);
  padding: 0 var(--space-4);
  height: var(--control-height, 32px);
  border: 1px solid var(--accent);
  border-radius: var(--radius-pill, 999px);
  background: var(--accent);
  color: var(--text-on-accent, #fff);
  font-size: var(--font-size-sm, 13px);
  cursor: pointer;
  transition: background var(--motion-dur-fast, 120ms) ease;
}

.web-login-btn:hover {
  background: var(--accent-hover, var(--accent));
}

/* 启动遮罩：全屏常驻到首屏就绪，是全站面积最大的一块毛玻璃（整屏 blur），
   而它底下压着的是尚未渲染完成的内容，模糊没有信息价值。改不透明 --surface-0：
   启动期不再每帧对整屏做一次 blur 采样，视觉上仍是「干净的底色 + 卡片」。 */
.init-loading {
  position: fixed;
  /* 顶部留出标题栏高度（.title-bar 32px）：启动加载期间窗口仍显示自定义标题栏，
     否则无边框窗口在加载阶段没有可拖动区域、也没有最小化/关闭按钮。 */
  top: 32px;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: var(--z-max);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-0);
}

/* 网页版/安卓没有自绘标题栏，遮罩从视口顶部开始（否则顶部会留出 32px 空隙）。 */
.init-loading:not(.with-titlebar) {
  top: 0;
}

.init-card {
  width: min(460px, 90vw);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-5) var(--space-6);
  border-radius: var(--radius-2xl);
  background: var(--surface-raised);
  border: var(--border-width) solid var(--line-hairline);
  box-shadow: var(--elev-2);
  transition: width var(--motion-dur-fast) var(--ease-out);
}

.init-card.is-expanded {
  width: min(560px, 92vw);
}

.init-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.init-brand {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
}

.init-spinner-wrap {
  width: 36px;
  height: 36px;
  border-radius: var(--radius-lg);
  background: var(--brand-soft);
  display: grid;
  place-items: center;
  flex-shrink: 0;
}

.init-spinner {
  width: 20px;
  height: 20px;
  border: 2.5px solid var(--line-hairline);
  border-top-color: var(--brand);
  border-radius: var(--radius-pill);
}

.init-head-text {
  min-width: 0;
}

.init-text {
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: var(--weight-semibold, 600);
  letter-spacing: var(--tracking-wide);
}

.init-stage {
  margin-top: 2px;
  color: var(--fg-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.init-status-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: var(--radius-pill);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  flex-shrink: 0;
  border: 1px solid var(--border-light);
  background: var(--surface-sunken);
  color: var(--fg-muted);
}

.init-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.init-status-badge.is-ok {
  color: var(--status-success);
  border-color: color-mix(in srgb, var(--status-success) 35%, transparent);
  background: color-mix(in srgb, var(--status-success) 10%, transparent);
}

.init-status-badge.is-warn {
  color: var(--status-warning, #d97706);
  border-color: color-mix(in srgb, var(--status-warning, #d97706) 35%, transparent);
  background: color-mix(in srgb, var(--status-warning, #d97706) 10%, transparent);
}

.init-status-badge.is-err {
  color: var(--status-danger);
  border-color: color-mix(in srgb, var(--status-danger) 35%, transparent);
  background: color-mix(in srgb, var(--status-danger) 10%, transparent);
}

.init-status-badge.is-info {
  color: var(--brand);
  border-color: color-mix(in srgb, var(--brand) 35%, transparent);
  background: var(--brand-soft);
}

.init-progress {
  position: relative;
  width: 100%;
  height: 4px;
  border-radius: var(--radius-pill);
  background: var(--surface-sunken);
  overflow: hidden;
}

.init-progress-bar {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 38%;
  border-radius: var(--radius-pill);
  background: var(--brand);
  animation: init-indeterminate 1.4s ease-in-out infinite;
}

@keyframes init-indeterminate {
  0% { left: -38%; }
  100% { left: 100%; }
}

.init-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.init-steps {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.init-step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-xs);
  color: var(--fg-muted);
  opacity: 0.65;
}

.init-step.is-active {
  color: var(--fg);
  font-weight: var(--weight-medium);
  opacity: 1;
}

.init-step.is-done {
  color: var(--status-success);
  opacity: 1;
}

.init-step-dot {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 10px;
  border: 1px solid currentColor;
}

.init-step.is-active .init-step-dot {
  background: var(--brand);
  border-color: var(--brand);
  color: #fff;
}

.init-sub {
  color: var(--fg-muted);
  font-size: var(--text-xs);
  letter-spacing: var(--tracking-wide);
}

.init-sub strong {
  color: var(--fg);
  font-weight: var(--weight-semibold, 600);
}

/* 「查看详细信息」：贴在加载卡片里，展开后展示阶段、引擎事件与最近 RPC。 */
.init-details-toggle {
  align-self: center;
  padding: 3px 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--fg-muted);
  font-size: var(--text-xs);
  cursor: pointer;
  transition: color var(--motion-dur-fast) var(--ease-out), border-color var(--motion-dur-fast) var(--ease-out), background var(--motion-dur-fast) var(--ease-out);
}

.init-details-toggle:hover {
  color: var(--fg);
  border-color: var(--line-strong);
  background: var(--surface-sunken);
}

.init-details {
  width: 100%;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  background: var(--surface-sunken);
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.init-details-grid {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.init-details-row {
  display: flex;
  gap: var(--space-2);
  font-size: var(--text-xs);
  line-height: 1.6;
}

.init-details-label {
  flex: 0 0 56px;
  color: var(--fg-muted);
}

.init-details-value {
  flex: 1;
  min-width: 0;
  color: var(--fg);
  word-break: break-word;
}

.init-details-section {
  padding-top: var(--space-2);
  border-top: 1px dashed var(--border-light);
}

.init-details-title {
  color: var(--fg-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  margin-bottom: 4px;
}

.init-details-list {
  max-height: 120px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.init-event-line,
.init-rpc-line {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  color: var(--fg-muted);
  line-height: 1.45;
}

.init-details-time {
  flex: 0 0 auto;
  color: var(--fg-muted);
}

.init-event-name {
  flex: 0 0 auto;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--surface-raised);
  border: 1px solid var(--border-light);
  color: var(--fg);
}

.init-event-summary {
  flex: 1;
  min-width: 0;
  color: var(--fg-muted);
  word-break: break-word;
}

.init-details-method {
  flex: 1;
  min-width: 0;
  color: var(--fg);
  word-break: break-all;
}

.init-details-ms {
  flex: 0 0 auto;
  color: var(--fg-muted);
}

.init-details-ok {
  flex: 0 0 auto;
  max-width: 45%;
  text-align: right;
  word-break: break-word;
}

.init-details-ok.is-ok {
  color: var(--status-success);
}

.init-details-ok.is-fail {
  color: var(--status-danger);
}

.init-details-empty {
  padding: 4px 0;
  color: var(--fg-muted);
  font-size: var(--text-xs);
}

.init-details-actions {
  display: flex;
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.init-details-btn {
  flex: 1;
  padding: 4px 0;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  color: var(--fg);
  font-size: var(--text-xs);
  cursor: pointer;
}

.init-details-btn:hover {
  border-color: var(--line-strong);
}

.particle-canvas {
  position: fixed;
  inset: 0;
  z-index: var(--z-max);
  width: 100%;
  height: 100%;
  pointer-events: none;
}
</style>
