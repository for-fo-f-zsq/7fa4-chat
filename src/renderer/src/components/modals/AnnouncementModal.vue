<template>
  <UiModal :open="visible" size="lg" :show-close="false" aria-label="版本公告" @close="emit('close')">
    <Transition name="fade-left" mode="out-in">
      <div v-if="page === 0" key="welcome" class="announcement-page announcement-welcome">
        <div class="announcement-welcome-inner">
          <div class="announcement-badge">
            <i class="fas fa-star" aria-hidden="true"></i>
            <span>5.0.0 · 全新架构与工具生态</span>
          </div>

          <div class="announcement-logo-stage">
            <span class="announcement-aura" aria-hidden="true"></span>
            <div class="announcement-logo">
              <img :src="iconUrl" alt="7FA4 Chat" class="announcement-logo-img" />
            </div>
          </div>

          <h1 class="announcement-version u-tabular-nums">V{{ appVersion || '5.0.0' }}</h1>
          <p class="announcement-tagline">桌面端升级到 Electron 41 与全新本地引擎；工具模块重构并公开协议，欢迎一起开发</p>

          <div class="announcement-pillars motion-stagger">
            <div v-for="pillar in PILLARS" :key="pillar.label" class="announcement-pillar">
              <i :class="pillar.icon" aria-hidden="true"></i>
              <div class="announcement-pillar-text">
                <strong>{{ pillar.label }}</strong>
                <span>{{ pillar.sub }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="page === 1" key="arch" class="announcement-page announcement-page--spec">
        <div class="announcement-head">
          <h2><i class="fas fa-rocket" aria-hidden="true"></i> 全新底座：Electron 41 + 本地引擎</h2>
          <p class="announcement-head-sub">重点：更稳的桌面外壳，同步与缓存集中到主进程</p>
        </div>

        <div class="announcement-scroll">
          <ol class="announcement-specs motion-stagger">
            <li v-for="(item, idx) in ARCH_HIGHLIGHTS" :key="idx" class="announcement-spec">
              <span class="announcement-spec-index u-tabular-nums">{{ String(idx + 1).padStart(2, '0') }}</span>
              <div class="announcement-spec-main">
                <div class="announcement-spec-top">
                  <i :class="item.icon" aria-hidden="true"></i>
                  <h3>{{ item.title }}</h3>
                  <span class="announcement-spec-tag">{{ item.tag }}</span>
                </div>
                <p>{{ item.desc }}</p>
              </div>
            </li>
          </ol>

          <div class="announcement-metrics motion-stagger">
            <div class="announcement-metric">
              <strong>Electron 41</strong>
              <span>桌面外壳</span>
            </div>
            <div class="announcement-metric">
              <strong>主进程</strong>
              <span>消息引擎</span>
            </div>
            <div class="announcement-metric">
              <strong>三端</strong>
              <span>共用核心</span>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="page === 2" key="tools" class="announcement-page announcement-page--timeline">
        <div class="announcement-head">
          <h2><i class="fas fa-cubes" aria-hidden="true"></i> 工具模块重构 · 协议公开</h2>
          <p class="announcement-head-sub">重点：公开工具协议（TP2），欢迎所有开发者参与开发</p>
        </div>

        <div class="announcement-scroll">
          <ol class="announcement-timeline motion-stagger">
            <li v-for="(item, idx) in TOOL_HIGHLIGHTS" :key="idx" class="announcement-step">
              <div class="announcement-step-dot">
                <i :class="item.icon" aria-hidden="true"></i>
              </div>
              <div class="announcement-step-body">
                <div class="announcement-step-top">
                  <span class="announcement-step-tag">{{ item.tag }}</span>
                  <h3>{{ item.title }}</h3>
                </div>
                <p>{{ item.desc }}</p>
              </div>
            </li>
          </ol>
        </div>
      </div>

      <div v-else-if="page === 3" key="thanks" class="announcement-page announcement-thanks">
        <div class="announcement-head">
          <h2><i class="fas fa-heart" aria-hidden="true"></i> 也欢迎赞助支持</h2>
          <p class="announcement-head-sub">由 for_fo_f 独立开发维护，无广告无团队；你的每一份赞赏都是持续打磨的动力</p>
        </div>

        <div class="announcement-thanks-grid" :class="{ 'is-solo': !sponsors.length }">
          <div class="announcement-donate-card">
            <DonateQrBox :src="donateSrc" :qr-error="qrError" compact @error="onQrImgError" />
            <p class="announcement-sign">— for_fo_f · 2026 —</p>
          </div>

          <div v-if="sponsors.length" class="announcement-sponsors">
            <div class="announcement-sponsor-head">
              <span class="announcement-sponsor-title">感谢以下赞助者</span>
              <span class="announcement-sponsor-count u-tabular-nums">{{ sponsors.length }} 人</span>
            </div>
            <div class="announcement-sponsor-scroll">
              <SponsorTable :sponsors="sponsors" :show-empty="false" />
            </div>
            <button type="button" class="announcement-sponsor-link" @click="openSponsors">
              查看官网完整赞助名单
              <i class="fas fa-arrow-up-right-from-square" aria-hidden="true"></i>
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="page === 4" key="contribute" class="announcement-page announcement-page--contribute">
        <div class="announcement-head">
          <h2><i class="fas fa-hands-helping" aria-hidden="true"></i> 欢迎为 7FA4 Chat 贡献</h2>
          <p class="announcement-head-sub">代码、文档与工具全部开源，欢迎任何人接手或参与</p>
        </div>

        <div class="announcement-scroll">
          <div class="announcement-note">
            <i class="fas fa-hourglass-half" aria-hidden="true"></i>
            <div class="announcement-note-body">
              <strong>{{ MAINTAIN.title }}</strong>
              <p>{{ MAINTAIN.desc }}</p>
            </div>
          </div>

          <div class="announcement-channels motion-stagger">
            <a
              v-for="(item, idx) in CONTRIBUTE_CHANNELS"
              :key="idx"
              class="announcement-channel"
              :href="item.url"
              target="_blank"
              rel="noopener"
              @click.prevent="openLink(item.url)"
            >
              <i :class="item.icon" aria-hidden="true"></i>
              <div class="announcement-channel-body">
                <h3>{{ item.title }}</h3>
                <p>{{ item.desc }}</p>
              </div>
              <i class="fas fa-arrow-up-right-from-square announcement-channel-arrow" aria-hidden="true"></i>
            </a>
          </div>
        </div>
      </div>

      <div v-else key="changelog" class="announcement-page announcement-page--changelog">
        <div class="announcement-head">
          <h2><i class="fas fa-file-alt" aria-hidden="true"></i> 完整更新日志</h2>
          <p class="announcement-head-sub">V{{ appVersion || '5.0.0' }} 及历代版本变更详情</p>
        </div>
        <div class="announcement-changelog">
          <ChangelogViewer :auto-load="true" :prefer-local="true" :fallback-markdown="bundledChangelog" />
        </div>
      </div>
    </Transition>

    <template #footer>
      <div class="p-modal-footer p-modal-footer--between">
        <UiButton variant="text" size="sm" icon="fas fa-times" @click="emit('close')">跳过</UiButton>
        <StepDots :count="6" :current="page" centered />
        <div class="announcement-nav-right">
          <UiButton v-if="page > 0" variant="secondary" size="sm" icon="fas fa-chevron-left" @click="page--">上一页</UiButton>
          <UiButton v-if="page < 5" variant="primary" size="sm" @click="page++">
            下一页<template #trailing><i class="fas fa-chevron-right"></i></template>
          </UiButton>
          <UiButton v-else variant="primary" size="sm" @click="emit('close')">
            开启 V{{ appVersion || '5.0.0' }}<template #trailing><i class="fas fa-check"></i></template>
          </UiButton>
        </div>
      </div>
    </template>
  </UiModal>
</template>

<script setup>
import { onMounted, ref, watch } from 'vue'
import bundledChangelog from '../../../../../CHANGELOG?raw'
import { UiButton, UiModal } from '@/ui'
import { assetUrl } from '@/platform/asset-base.js'
import { officialSiteUrl } from '@/utils/env.js'
import { useDonateQr } from '@/composables/modals/useDonateQr.js'
import ChangelogViewer from '@/components/common/ChangelogViewer.vue'
import DonateQrBox from '@/components/common/DonateQrBox.vue'
import SponsorTable from '@/components/common/SponsorTable.vue'
import StepDots from '@/components/common/StepDots.vue'

const PILLARS = [
  { icon: 'fas fa-rocket', label: '升级 Electron 41', sub: '桌面外壳更稳' },
  { icon: 'fas fa-bolt', label: '主进程消息引擎', sub: '同步集中 · 页面不卡' },
  { icon: 'fas fa-cubes', label: '工具协议开放', sub: '独立开发 · 自由发布' },
  { icon: 'fas fa-heart', label: '感谢赞助者', sub: '继续免费 · 无广告' },
]

const ARCH_HIGHLIGHTS = [
  {
    icon: 'fas fa-rocket',
    tag: '架构',
    title: '桌面端升级到 Electron 41',
    desc: '桌面外壳升级到 Electron 41，随内置 Chromium 获得更长的维护周期与更新的 Web 平台能力；桌面、Android 与网页版继续共用同一套前端代码。',
  },
  {
    icon: 'fas fa-bolt',
    tag: '性能',
    title: '消息同步集中到主进程',
    desc: '消息同步、增量拉取、本地缓存与连接状态集中到 Electron 主进程：渲染层不再承担轮询与网络调度，切页与滚动更稳，长时间挂机更省心。',
  },
  {
    icon: 'fas fa-gauge-high',
    tag: '体验',
    title: '加载、滚动与切换更顺畅',
    desc: '重新梳理消息管线与首屏同步：打开会话、上滑历史与切换会话的等待更短；保留轻量模式，弱网环境依然可用。',
  },
  {
    icon: 'fas fa-shield-halved',
    tag: '安全',
    title: '能力与权限边界更清晰',
    desc: '桌面壳不再暴露 Node 权限；工具页运行在独立 iframe 中、通过消息端口与宿主通信，网络、文件、剪贴板等能力按声明授权。',
  },
]

const TOOL_HIGHLIGHTS = [
  {
    icon: 'fas fa-cubes',
    tag: '工具',
    title: '工具模块重构为独立项目',
    desc: '六个内置工具全部迁出为独立工程，可分别构建、独立发版；宿主只保留一套 ToolRuntime，独立窗口与应用内嵌行为一致。',
  },
  {
    icon: 'fas fa-file-code',
    tag: '协议',
    title: '公开工具协议（TP2）',
    desc: '发布工具协议 TP2：manifest 清单、权限声明、主题令牌、能力协商与调用模型全部公开，任何前端开发者都能按协议为 7FA4 Chat 开发自己的工具。',
  },
  {
    icon: 'fas fa-store',
    tag: '商店',
    title: '官方工具商店',
    desc: '审核通过的工具可直接在客户端安装与更新，支持搜索、分类、下载量与作者信息；工具包带 SHA-256 完整性校验，安装更放心。',
  },
  {
    icon: 'fas fa-code-branch',
    tag: '参与',
    title: '欢迎来开发工具',
    desc: '工具源码全部开源；欢迎提交新工具、改进现有工具，或按 TP2 协议接入自己的插件——审核通过即可在官方商店发布。',
  },
]

const MAINTAIN = {
  title: '开发者已 AFO',
  desc: '开发者已 AFO（away from OI，退役），不再活跃于 OI 与高频日常维护，更新频率会降低；项目仍以开源方式继续维护。',
}

const CONTRIBUTE_CHANNELS = [
  {
    icon: 'fab fa-github',
    title: '欢迎为 7FA4-Chat 贡献',
    desc: '新功能想法、Bug 报告或 Pull Request，欢迎前往 GitHub 仓库提交；建议提交前请先阅读仓库的贡献说明。',
    url: 'https://github.com/for-fo-f-zsq/7fa4-chat',
  },
  {
    icon: 'fas fa-code-branch',
    title: '欢迎大家开发属于自己的工具',
    desc: '工具协议文档、模板工程与示例工具都在开源仓库里，按协议开发独立工具，审核通过后发布到官方商店。',
    url: 'https://github.com/for-fo-f-zsq/7fa4-chat/tree/main/docs/tools',
  },
  {
    icon: 'fas fa-lightbulb',
    title: '问题与建议随时可提',
    desc: '使用中遇到问题或有改进建议，走 GitHub Issues 或应用内反馈都可以，记录会一直保留。',
    url: 'https://github.com/for-fo-f-zsq/7fa4-chat/issues',
  },
]

const props = defineProps({
  visible: { type: Boolean, default: false },
})

const emit = defineEmits(['close'])

/** 外链统一入口：桌面/安卓壳走系统浏览器，网页版新开标签页（避免被主窗口导航拦截）。 */
function openLink(url) {
  if (!url) return
  const api = window.api
  if (api?.openExternal) {
    try {
      api.openExternal(url)
    } catch {
      /* ignore */
    }
    return
  }
  window.open(url, '_blank', 'noopener')
}

/** 官网赞助名单（站内有 #sponsors 锚点，公告页只展示前 N 位，完整名单去官网看）。 */
function openSponsors() {
  openLink(`${officialSiteUrl()}#sponsors`)
}

const iconUrl = assetUrl('icon.png')
const appVersion = ref('')
const page = ref(0)

const { donateSrc, qrError, sponsors, onQrImgError, loadSponsors } = useDonateQr()

onMounted(async () => {
  try {
    const v = await window.api?.getVersion?.()
    if (v) appVersion.value = String(v).replace(/^v/i, '')
  } catch {
    /* ignore */
  }
})

watch(
  () => props.visible,
  (v) => {
    if (v) {
      page.value = 0
      loadSponsors()
    }
  },
  { immediate: true }
)
</script>

<style scoped src="../../css/components/announcement-modal.css"></style>
