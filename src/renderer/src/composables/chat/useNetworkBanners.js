import { ref, computed, watch, onUnmounted } from 'vue'
import { store } from '../../store.js'
import { isWebBrowser, isSelfHostedWeb } from '../../utils/env.js'

/**
 * 顶部状态横幅（服务端拒绝 / 断线计时 / 游客登录引导）及登录跳转。
 */
export function useNetworkBanners() {
  const netBannerMuted = ref(false)
  const serverNotice = ref('')
  const serverNoticeMuted = ref(false)
  const guestBannerMuted = ref(false)
  const netDownAt = ref(0)
  const nowTick = ref(Date.now())
  let downTicker = null

  const netDownText = computed(() => {
    if (!netDownAt.value) return ''
    const s = Math.max(0, Math.floor((nowTick.value - netDownAt.value) / 1000))
    if (s < 60) return `${s}s`
    if (s < 3600) return `${Math.floor(s / 60)}m`
    return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
  })

  watch(
    [() => store.netError, () => store.connStatus?.state || 'ok'],
    ([netErr, connState]) => {
      if (netErr) {
        if (!netDownAt.value) {
          netDownAt.value = Date.now()
          netBannerMuted.value = false
        }
        if (!downTicker) downTicker = setInterval(() => { nowTick.value = Date.now() }, 1000)
        return
      }
      // 重连探测期间 connStatus.state 仍处于 connecting/reconnecting，不应把已关闭的横幅重新弹出或将断线时长清零
      if (connState === 'ok') {
        netDownAt.value = 0
        netBannerMuted.value = false
        if (downTicker) {
          clearInterval(downTicker)
          downTicker = null
        }
      }
    },
    { immediate: true },
  )

  watch(
    () => store.logined,
    () => {
      guestBannerMuted.value = false
    },
  )

  function noteServerFailure(r) {
    if (!r || r.success) return false
    const msg = (r.err && r.err.message) || ''
    if (!msg) return false
    if (/禁止使用聊天|被禁言|已被封禁/.test(msg)) {
      serverNotice.value = msg
      return true
    }
    return false
  }

  function gotoLogin() {
    // 网页版不弹应用内登录：会话失效直接跳 OJ 登录页，登录成功后由 OJ cookie 恢复身份。
    if (isWebBrowser()) {
      if (isSelfHostedWeb()) {
        // 自建后端网页版：没有 OJ /login 页面，回到应用内登录页（自建账号 /api/login）。
        store.guestMode = false
        store.logined = false
        return
      }
      const here = location.pathname + location.search + location.hash
      location.href = '/login?url=' + encodeURIComponent(here)
      return
    }
    if (store.logined) return
    store.guestMode = false
    store.logined = false
  }

  onUnmounted(() => {
    if (downTicker) {
      clearInterval(downTicker)
      downTicker = null
    }
  })

  return {
    netBannerMuted,
    serverNotice,
    serverNoticeMuted,
    guestBannerMuted,
    netDownText,
    noteServerFailure,
    gotoLogin,
  }
}
