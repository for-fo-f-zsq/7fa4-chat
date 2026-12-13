<template>
  <UiModal :open="visible" size="lg" :show-close="false" aria-label="版本公告" @close="emit('close')">
    <Transition name="fade-left" mode="out-in">
      <div v-if="page === 0" key="welcome" class="announcement-page announcement-welcome">
        <div class="announcement-welcome-inner">
          <div class="announcement-badge">
            <i class="fas fa-star" aria-hidden="true"></i>
            <span>5.1.0 · 体验打磨与工具升级</span>
          </div>

          <div class="announcement-logo-stage">
            <span class="announcement-aura" aria-hidden="true"></span>
            <div class="announcement-logo">
              <img :src="iconUrl" alt="7FA4 Chat" class="announcement-logo-img" />
            </div>
          </div>

          <h1 class="announcement-version u-tabular-nums">V{{ appVersion || '5.1.0' }}</h1>
          <p class="announcement-tagline">多后端独立隔离、扣表情与三态输入栏，应用内修改资料、存储清理与四大工具全面升级</p>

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
          <h2><i class="fas fa-rocket" aria-hidden="true"></i> 体验与消息升级</h2>
          <p class="announcement-head-sub">重点：界面更清爽，消息、通知与存储管理更顺手</p>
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
              <strong>12 时段</strong>
              <span>上课免打扰</span>
            </div>
            <div class="announcement-metric">
              <strong>声波气泡</strong>
              <span>语音消息</span>
            </div>
            <div class="announcement-metric">
              <strong>自定义清理</strong>
              <span>存储分布图</span>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="page === 2" key="tools" class="announcement-page announcement-page--timeline">
        <div class="announcement-head">
          <h2><i class="fas fa-cubes" aria-hidden="true"></i> 工具商店与四大工具重设计</h2>
          <p class="announcement-head-sub">重点：一键下载更新、草稿自动缓存、320px 窄屏适配</p>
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
          <p class="announcement-head-sub">V{{ appVersion || '5.1.0' }} 及历代版本变更详情</p>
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
            开启 V{{ appVersion || '5.1.0' }}<template #trailing><i class="fas fa-check"></i></template>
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
  { icon: 'fas fa-server', label: '多后端支持', sub: '独立隔离 · 自动登录' },
  { icon: 'fas fa-face-smile', label: '扣表情与语音', sub: '三态输入 · 全屏看图' },
  { icon: 'fas fa-database', label: '存储与资料', sub: '按服分布 · 应用改密' },
  { icon: 'fas fa-cubes', label: '工具全面升级', sub: '一键更新 · 草稿缓存' },
]

const ARCH_HIGHLIGHTS = [
  {
    icon: 'fas fa-server',
    tag: '后端',
    title: '多后端隔离与「后端与服务」设置',
    desc: '支持官方镜像与自建后端自由切换，展示协商能力（caps）与限流；数据库、工具、缓存与登录凭据均按后端隔离并支持切服自动登录。',
  },
  {
    icon: 'fas fa-face-smile',
    tag: '消息',
    title: '扣表情、三态输入栏与语音增强',
    desc: '右键消息可扣 QQ 表情；输入栏精简为语音 / 纯文本 / Markdown 三态切换，语音支持动态时长上限与上拉取消；图片预览支持全屏与左翻加载。',
  },
  {
    icon: 'fas fa-user-edit',
    tag: '账号',
    title: '应用内修改资料与上课免打扰',
    desc: '在「设置 → 账号与安全」直接修改昵称、签名、邮箱与密码（兼容 OJ 与自建后端）；内置 12 个上课免打扰时段与解除自动补弹。',
  },
  {
    icon: 'fas fa-chart-bar',
    tag: '存储',
    title: '存储分布图、附件缓存与快速跳转',
    desc: '清晰区分当前后端、其他后端数据与配置文件，支持定向清理与彻底清除工具草稿；设置分类跳转优化至 220ms。',
  },
]

const TOOL_HIGHLIGHTS = [
  {
    icon: 'fas fa-store',
    tag: '商店',
    title: '一键下载 / 更新与草稿自动缓存',
    desc: '官方工具商店支持一键下载与一键更新，无新增权限的更新简化确认流程；新增工具草稿自动缓存，切走不丢内容。',
  },
  {
    icon: 'fas fa-palette',
    tag: '重设计',
    title: '四大工具 UI 与交互焕新',
    desc: '图片编辑器、Markdown 编辑器、计算器与 Graph Editor（左键平移 / 双指缩放 / 固定原点向心力）全面重设计。',
  },
  {
    icon: 'fas fa-mobile-screen',
    tag: '适配',
    title: '全部工具支持 320px 窄屏',
    desc: '所有工具窗口最小宽度放宽至 320px，手机端与桌面窄窗均能顺畅操作。',
  },
  {
    icon: 'fas fa-code-branch',
    tag: '协议',
    title: '公开工具协议持续扩展',
    desc: '新增悬浮置顶、透明无边框、鼠标穿透、后台保活、自启动与音频通道能力，欢迎按协议开发独立工具。',
  },
]

const MAINTAIN = {
  title: '开发者已 AFO',
  desc: '开发者已 AFO，不再活跃于 OI 与高频日常维护，更新频率会降低；项目仍以开源方式继续维护。',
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
