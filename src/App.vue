<template>
  <!-- 桌面窗口的自绘标题栏放在应用最外层：登录页、新手教程、公告等所有页面/弹层都共用它。 -->
  <WindowTitleBar v-if="desktopShell" title="7FA4 Chat" />
  <div class="app-stage" :style="desktopShell ? { height: 'calc(100% - 32px)' } : null">
    <Transition name="page" mode="out-in">
      <div class="app-view" :key="viewKey">
        <LoginView
          v-if="!isWeb && !store.logined && !store.guestMode"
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
    <div v-if="store.initializing && store.logined" class="init-loading" :class="{ 'with-titlebar': desktopShell }">
      <div class="init-card">
        <div class="init-spinner motion-spin" aria-hidden="true"></div>
        <div class="init-text">正在加载消息…</div>
        <div class="init-sub u-tabular-nums">本轮已获取 {{ store.fetchNewCount }} 条新消息</div>
        <button type="button" class="init-details-toggle" @click="detailsOpen = !detailsOpen">
          {{ detailsOpen ? '收起详情' : '查看详情' }}
        </button>
        <div v-if="detailsOpen" class="init-details">
          <div class="init-details-row">
            <span class="init-details-label">当前阶段</span>
            <span class="init-details-value">{{ diagnostics.stage }}</span>
          </div>
          <div class="init-details-row">
            <span class="init-details-label">引擎状态</span>
            <span class="init-details-value">{{ engineStatusText }}</span>
          </div>
          <div class="init-details-title">RPC 调用（最近 12 条）</div>
          <div class="init-details-table">
            <div v-for="(r, i) in recentRpc" :key="'rpc-' + i" class="init-details-line">
              <span class="init-details-time u-tabular-nums">{{ formatClock(r.at) }}</span>
              <span class="init-details-method">{{ r.method }}</span>
              <span class="init-details-ms u-tabular-nums">{{ r.ms }}ms</span>
              <span class="init-details-ok" :class="r.ok ? 'is-ok' : 'is-fail'">{{ r.ok ? 'ok' : r.error || 'fail' }}</span>
            </div>
            <div v-if="!recentRpc.length" class="init-details-empty">还没有 RPC 调用</div>
          </div>
          <div class="init-details-actions">
            <button type="button" class="init-details-btn" @click="copyDiagnostics">{{ copied ? '已复制' : '复制诊断信息' }}</button>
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
import { isDesktopShell, isWebBrowser } from './utils/env.js'
import LoginView from './views/LoginView.vue'
import ChatView from './views/ChatView.vue'
import AnnouncementModal from './components/modals/AnnouncementModal.vue'
import FeedbackModal from './components/modals/FeedbackModal.vue'
import Onboarding from './components/onboarding/Onboarding.vue'
import WelcomeIntro from './components/onboarding/WelcomeIntro.vue'
import WindowTitleBar from './components/common/WindowTitleBar.vue'

const canvasEl = ref(null)

// 网页版没有应用内登录：身份完全由 OJ 域下的 cookie 决定，登录/退出都在 OJ 完成。
// 所以网页版永远直接进聊天界面（会话失效由引擎状态机提示「去登录」跳 OJ）。
const isWeb = isWebBrowser()
// 桌面窗口才有自绘标题栏（32px）；网页版/安卓没有，启动遮罩不能留这条空隙。
const desktopShell = isDesktopShell()
const loginSeq = ref(0)
const viewKey = computed(() => `${store.logined || store.guestMode ? 'chat' : 'login'}-${loginSeq.value}`)

// 加载页「查看详情」：把启动阶段 / 引擎状态 / 最近 RPC 耗时摊开给用户，
// 卡住时能直接看出停在哪一步、哪个请求慢或失败（只展示元信息，不含消息内容）。
const detailsOpen = ref(false)
const copied = ref(false)
let copiedTimer = null
const recentRpc = computed(() => diagnostics.rpc.slice(-12))
const engineStatusText = computed(() => {
  const s = diagnostics.status
  if (!s) return '未知'
  const parts = []
  if (s.state) parts.push(String(s.state))
  if (s.online === false) parts.push('离线')
  if (s.sessionValid === false) parts.push('会话失效')
  if (s.failCount) parts.push(`失败 ${s.failCount} 次`)
  if (s.lastError) parts.push(String(s.lastError))
  return parts.length ? parts.join(' · ') : '正常'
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
  if (isWeb || localStorage.getItem('7fa4_logined') === '1') {
    store.guestMode = false
    store.logined = true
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
  // 所有桌面平台（Windows/Linux/macOS）都有 32px 自绘标题栏：全屏遮罩据此避让，不要盖住标题栏。
  if (desktopShell) document.documentElement.classList.add('has-titlebar')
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
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-6) var(--space-8);
  border-radius: var(--radius-2xl);
  background: var(--surface-raised);
  border: var(--border-width) solid var(--line-hairline);
  box-shadow: var(--elev-2);
}

.init-spinner {
  width: 38px;
  height: 38px;
  border: 3px solid var(--brand-soft);
  border-top-color: var(--brand);
  border-radius: var(--radius-pill);
}

.init-text {
  color: var(--fg);
  font-size: var(--text-base);
  font-weight: var(--weight-medium);
  letter-spacing: var(--tracking-wide);
}

.init-sub {
  margin-top: calc(-1 * var(--space-2));
  color: var(--fg-muted);
  font-size: var(--text-xs);
  letter-spacing: var(--tracking-wide);
}

/* 「查看详情」：贴在加载卡片里，展开后是一张窄面板，展示启动阶段 + 最近 RPC。 */
.init-details-toggle {
  margin-top: var(--space-2);
  padding: 2px 10px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--fg-muted);
  font-size: var(--text-xs);
  cursor: pointer;
  transition: color var(--motion-dur-fast) var(--ease-out), border-color var(--motion-dur-fast) var(--ease-out);
}

.init-details-toggle:hover {
  color: var(--fg);
  border-color: var(--line-strong);
}

.init-details {
  width: min(420px, 78vw);
  margin-top: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  background: var(--surface-sunken);
  text-align: left;
}

.init-details-row {
  display: flex;
  gap: var(--space-2);
  font-size: var(--text-xs);
  line-height: 1.7;
}

.init-details-label {
  flex: 0 0 56px;
  color: var(--fg-muted);
}

.init-details-value {
  flex: 1;
  min-width: 0;
  color: var(--fg);
  word-break: break-all;
}

.init-details-title {
  margin-top: var(--space-2);
  padding-top: var(--space-2);
  border-top: 1px dashed var(--border-light);
  color: var(--fg-muted);
  font-size: var(--text-xs);
}

.init-details-table {
  max-height: 168px;
  margin-top: var(--space-1);
  overflow-y: auto;
}

.init-details-line {
  display: grid;
  grid-template-columns: 70px 1fr 52px 1fr;
  gap: var(--space-2);
  align-items: baseline;
  padding: 2px 0;
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  color: var(--fg-muted);
}

.init-details-time {
  color: var(--fg-muted);
}

.init-details-method {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.init-details-ms {
  text-align: right;
  color: var(--fg-muted);
}

.init-details-ok {
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
