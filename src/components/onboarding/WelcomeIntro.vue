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
    desc: '群聊、私聊、@我的消息都在一个窗口里；只拉有变化的会话，空闲时几乎不发请求。',
    points: [
      '群聊 / 私聊 / @我的消息分开提醒',
      '表情、图片、文件、投票、Markdown 都能发',
      '搜索、置顶、按会话免打扰',
    ],
  },
  {
    tag: '通知',
    icon: 'fa-bell',
    title: '通知：新消息不会错过',
    desc: '未读红点、桌面通知、通知弹窗三种提醒，点一下直达对应会话。',
    points: [
      '群聊只在 @我 时弹通知，避免刷屏',
      '通知弹窗可展开查看并直接回复',
      '每个会话能单独静音 / 免打扰',
    ],
  },
  {
    tag: '工具',
    icon: 'fa-toolbox',
    title: '工具：用到再下载',
    desc: '计算器、Graph Editor、Markdown、图像、数学、计时器收在工具箱里，用到时再下载，不占安装包。',
    points: [
      '工具开独立窗口，不打断聊天',
      '工具更新与聊天版本彼此独立',
      '协议公开，可以自己开发并发布工具',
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
