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
          <p class="announcement-tagline">桌面端全面迁移到 Tauri，消息同步改由 Rust 驱动；工具模块重构并公开协议，欢迎一起开发</p>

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

      <div v-else-if="page === 1" key="arch" class="announcement-page announcement-page--highlights">
        <div class="announcement-head">
          <h2><i class="fas fa-rocket" aria-hidden="true"></i> 全新底座：Tauri + Rust</h2>
          <p class="announcement-head-sub">桌面端迁移到 Tauri，消息爬取改用 Rust 原生实现，性能与资源占用大幅改善</p>
        </div>

        <div class="announcement-scroll">
          <div class="announcement-grid motion-stagger">
            <article v-for="(item, idx) in ARCH_HIGHLIGHTS" :key="idx" class="announcement-card">
              <div class="announcement-card-icon">
                <i :class="item.icon" aria-hidden="true"></i>
              </div>
              <div class="announcement-card-body">
                <div class="announcement-card-top">
                  <span class="announcement-card-tag">{{ item.tag }}</span>
                  <h3>{{ item.title }}</h3>
                </div>
                <p>{{ item.desc }}</p>
              </div>
            </article>
          </div>
        </div>
      </div>

      <div v-else-if="page === 2" key="tools" class="announcement-page announcement-page--highlights">
        <div class="announcement-head">
          <h2><i class="fas fa-cubes" aria-hidden="true"></i> 工具模块重构 · 协议公开</h2>
          <p class="announcement-head-sub">工具变成可独立构建、独立发版的项目，公开协议欢迎任何开发者参与</p>
        </div>

        <div class="announcement-scroll">
          <div class="announcement-grid motion-stagger">
            <article v-for="(item, idx) in TOOL_HIGHLIGHTS" :key="idx" class="announcement-card">
              <div class="announcement-card-icon">
                <i :class="item.icon" aria-hidden="true"></i>
              </div>
              <div class="announcement-card-body">
                <div class="announcement-card-top">
                  <span class="announcement-card-tag">{{ item.tag }}</span>
                  <h3>{{ item.title }}</h3>
                </div>
                <p>{{ item.desc }}</p>
              </div>
            </article>
          </div>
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
          </div>
        </div>
      </div>

      <div v-else-if="page === 4" key="contribute" class="announcement-page announcement-page--highlights">
        <div class="announcement-head">
          <h2><i class="fas fa-hands-helping" aria-hidden="true"></i> 欢迎为 7FA4 Chat 贡献</h2>
          <p class="announcement-head-sub">开发者暂时 AFK，更新频率可能降低；代码、文档与工具全部开源，欢迎任何人接手或参与</p>
        </div>

        <div class="announcement-scroll">
          <div class="announcement-grid motion-stagger">
            <article v-for="(item, idx) in CONTRIBUTE_HIGHLIGHTS" :key="idx" class="announcement-card">
              <div class="announcement-card-icon">
                <i :class="item.icon" aria-hidden="true"></i>
              </div>
              <div class="announcement-card-body">
                <div class="announcement-card-top">
                  <span class="announcement-card-tag">{{ item.tag }}</span>
                  <h3>{{ item.title }}</h3>
                </div>
                <p>{{ item.desc }}</p>
              </div>
            </article>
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
import bundledChangelog from '../../../CHANGELOG?raw'
import { UiButton, UiModal } from '@/ui'
import { assetUrl } from '@/platform/asset-base.js'
import { useDonateQr } from '@/composables/modals/useDonateQr.js'
import ChangelogViewer from '@/components/common/ChangelogViewer.vue'
import DonateQrBox from '@/components/common/DonateQrBox.vue'
import SponsorTable from '@/components/common/SponsorTable.vue'
import StepDots from '@/components/common/StepDots.vue'

const PILLARS = [
  { icon: 'fas fa-rocket', label: '迁移 Tauri', sub: '安装包更小 · 启动更快' },
  { icon: 'fas fa-bolt', label: 'Rust 消息引擎', sub: '同步与爬取大幅提速' },
  { icon: 'fas fa-cubes', label: '工具协议开放', sub: '独立开发 · 自由发布' },
  { icon: 'fas fa-heart', label: '感谢赞助者', sub: '继续免费 · 无广告' },
]

const ARCH_HIGHLIGHTS = [
  {
    icon: 'fas fa-rocket',
    tag: '架构',
    title: '桌面端全面迁移到 Tauri',
    desc: '替换 Electron 外壳：安装包更小、内存占用更低、启动更快；桌面端、Android 与网页版共用同一套前端与 Rust 核心，三端体验保持一致。',
  },
  {
    icon: 'fas fa-bolt',
    tag: '性能',
    title: '消息爬取改为 Rust 原生实现',
    desc: '消息同步、增量拉取与本地数据全部下沉到 Rust 核心：多线程并发 + 长连接复用，首屏同步与长时间挂机更稳更省资源，内存与 CPU 占用明显下降。',
  },
  {
    icon: 'fas fa-gauge-high',
    tag: '体验',
    title: '加载、滚动与切换更顺畅',
    desc: '配合 Rust 引擎重做消息管线，打开会话、上滑历史与切换会话的等待更短；保留轻量模式，弱网环境依然可用。',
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
    desc: '发布工具协议文档：manifest 清单、权限声明、主题令牌、能力协商与调用模型全部公开，任何前端开发者都能为 7FA4 Chat 接入自己的工具。',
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
    desc: '计算器、图编辑器等工具源码全部开源；你可以提交新工具、改进现有工具，或直接按协议文档接入自己的插件。',
  },
]

const CONTRIBUTE_HIGHLIGHTS = [
  {
    icon: 'fas fa-hands-helping',
    tag: '社区',
    title: '欢迎为 7FA4 Chat 贡献',
    desc: '项目完全开源、无广告也无商业团队。无论是反馈问题、修 Bug、写文档、做主题，还是开发工具，任何形式的贡献都欢迎。',
  },
  {
    icon: 'fas fa-hourglass-half',
    tag: '维护状态',
    title: '开发者暂时 AFK，更新频率可能降低',
    desc: '主要开发者近期会暂时离开一段时间（AFK），日常维护与更新频率可能下降；现有功能与你的数据不受影响，遇到问题仍可先提交记录。',
  },
  {
    icon: 'fab fa-github',
    tag: '渠道',
    title: '想法与代码请走 GitHub',
    desc: '有任何新功能想法、Bug 报告或 Pull Request，欢迎前往 GitHub 仓库提交：github.com/for-fo-f-zsq/7fa4-chat。提交前请先阅读仓库的贡献说明。',
  },
  {
    icon: 'fas fa-terminal',
    tag: '工具',
    title: '工具与协议同样欢迎',
    desc: '工具协议文档、模板工程与示例工具都在开源仓库里；你可以按协议开发独立工具，审核通过后发布到官方商店。',
  },
]

const props = defineProps({
  visible: { type: Boolean, default: false },
})

const emit = defineEmits(['close'])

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
