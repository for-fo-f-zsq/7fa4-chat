<template>
  <div class="welcome-overlay">
    <UiButton class="welcome-skip" variant="text" size="sm" @click="finish(false)">跳过</UiButton>

    <div class="welcome-body">
      <Transition name="fade-left" mode="out-in">
        <section :key="page" class="welcome-page">
          <template v-if="isLast">
            <div class="welcome-icon welcome-icon--final">
              <i class="fas fa-flag-checkered"></i>
            </div>
            <h1>准备好了</h1>
            <p class="welcome-desc">
              要不要跟着新手教程走一遍？大约 1 分钟，会带你看登录、加好友、发消息、建群和工具箱。
            </p>
            <p class="welcome-hint">以后也可以在「设置 → 关于」里重新打开教程。</p>
          </template>
          <template v-else>
            <div class="welcome-icon" :class="{ 'welcome-icon--app': page === 0 }">
              <img v-if="page === 0" :src="iconUrl" alt="7FA4 Chat" class="welcome-logo" />
              <i v-else :class="'fas ' + pages[page].icon"></i>
            </div>
            <p v-if="pages[page].tag" class="welcome-tag">{{ pages[page].tag }}</p>
            <h1>{{ pages[page].title }}</h1>
            <p class="welcome-desc">{{ pages[page].desc }}</p>
            <ul class="welcome-points">
              <li v-for="point in pages[page].points" :key="point">{{ point }}</li>
            </ul>
          </template>
        </section>
      </Transition>
    </div>

    <div class="welcome-nav">
      <div class="welcome-dots-wrap">
        <StepDots :count="pages.length + 1" :current="page" />
      </div>
      <div class="welcome-actions">
        <template v-if="isLast">
          <UiButton variant="secondary" size="lg" @click="finish(false)">跳过教程</UiButton>
          <UiButton variant="primary" size="lg" icon="fas fa-graduation-cap" @click="finish(true)">
            进入新手教程
          </UiButton>
        </template>
        <template v-else>
          <UiButton v-if="page > 0" variant="secondary" size="md" icon="fas fa-chevron-left" @click="page--">
            上一步
          </UiButton>
          <UiButton variant="primary" size="md" @click="page++">
            下一步<template #trailing><i class="fas fa-chevron-right"></i></template>
          </UiButton>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { UiButton } from '@/ui'
import { assetUrl } from '@/platform/asset-base.js'
import StepDots from '@/components/common/StepDots.vue'

const emit = defineEmits(['finish'])
const iconUrl = assetUrl('icon.png')

const pages = [
  {
    title: '欢迎使用 7FA4 Chat',
    desc: '连接 OJ 的桌面聊天客户端。用 OJ 账号直接登录，和同学实时聊天。',
    points: ['账号沿用 OJ，不需要另外注册', '群聊、私信、@提醒一站搞定'],
  },
  {
    tag: '消息',
    icon: 'fa-comments',
    title: '消息：和同学聊天',
    desc: '群聊、私聊、@我的消息都在一个窗口里；支持语音消息、文件直开与流畅图片预览。',
    points: [
      '语音录制发送、声波气泡与未听红点',
      '文件点击直接打开（右键另存），图片预览支持最左续翻与双指缩放',
      '表情、投票、Markdown、搜索与置顶一站搞定',
    ],
  },
  {
    tag: '通知',
    icon: 'fa-bell',
    title: '通知：新消息不会错过',
    desc: '未读红点、桌面通知与柔和提示音，支持上课时间免打扰与解除后自动补弹。',
    points: [
      '群聊支持仅在 @我 时提醒，避免刷屏',
      '12 个上课时段一键免打扰，下课解除后自动补弹',
      '每个会话可单独静音，设置面板支持目录引导与存储清理',
    ],
  },
  {
    tag: '工具',
    icon: 'fa-toolbox',
    title: '工具：用到再下载',
    desc: '计算器、Graph Editor、Markdown、图像、数学、计时器均在工具商店按需一键安装更新，适配 320px 窄屏。',
    points: [
      '工具草稿自动缓存，关闭或切换不丢内容',
      '支持独立窗口、一键下载 / 更新，不打断聊天',
      '四大工具 UI 与交互重设计，协议公开可自行开发',
    ],
  },
]

const page = ref(0)
const isLast = computed(() => page.value === pages.length)

function finish(tutorial) {
  emit('finish', { tutorial })
}

function onKeydown(e) {
  if (e.key === 'ArrowRight' || e.key === 'Enter') {
    e.preventDefault()
    if (isLast.value) finish(false)
    else page.value++
  } else if (e.key === 'ArrowLeft') {
    if (page.value > 0) page.value--
  } else if (e.key === 'Escape') {
    finish(false)
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<style scoped src="../../css/components/welcome-intro.css"></style>
