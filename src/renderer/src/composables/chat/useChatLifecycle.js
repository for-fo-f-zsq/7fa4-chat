import { nextTick, onMounted, onUnmounted } from 'vue'
import { store, updateConnStatus, flushConnStatusHistory } from '../../store.js'
import { applyFontSize, ranklistOrder, usersJson } from '../../utils.js'
import { loadUsersDb } from '../../utils/users.js'
import { showToast } from '../useToast.js'
import { ALLOWED_THEME_VARS, isValidThemeVarValue } from '../modals/useThemeEditor.js'
import { engineInfo, engineSnapshot } from '../../engine/bridge.js'
import { getRuntimeProfile } from '../../platform/capabilities.js'
import { recordStage, recordStatus } from '../../engine/diagnostics.js'
import { dispatchToolSendImage } from './useChatActions.js'

/**
 * ChatView 生命周期装配：设置加载、主题应用、系统事件监听、本地首屏秒开与后台同步、退出落盘。
 */
export function useChatLifecycle({
  setting,
  version,
  pageType,
  pageId,
  messageListRef,
  persistence,
  banners,
  notifications,
  polling,
  bindGlobalListeners,
  onAndroidBack,
  onToolSendImage,
}) {
  let autoSaveTimer = null
  let unsubscribeNotifClick = null
  let unsubscribeFlush = null
  let unsubscribeToolSendImage = null
  let unsubscribeToolUsersReq = null
  let unsubscribeToolAudioPlay = null
  let unmounted = false

  function onOnline() {
    store.online = true
    if (store.logined) {
      updateConnStatus({
        online: true,
        state: store.connStatus?.state === 'offline' ? 'reconnecting' : (store.connStatus?.state || 'ok'),
      }, { sample: true, title: '网络已恢复' })
    }
    polling.wakePoll()
  }

  function onOffline() {
    store.online = false
    if (store.logined) {
      updateConnStatus({
        online: false,
        apiReachable: false,
        state: 'offline',
        lastError: '本地网络已断开',
      }, { sample: 'force', title: '本地网络已断开' })
    }
  }

  /** 三端 save-setting 的返回口径不同（桌面裸布尔 / web {success} / 抛异常），统一成一句结论 */
  function saveSettingOk(r) {
    if (r === false) return false
    if (r && typeof r === 'object' && r.success === false) return false
    return true
  }

  async function onSettingChange(changes) {
    if (changes._clearCache) { polling.clearCacheAndReload(); return }
    const apiUrlChanged = changes.apiUrl !== undefined && changes.apiUrl !== setting.value?.apiUrl
    Object.assign(setting.value, changes)
    store.setting = setting.value
    if (changes.fontSize !== undefined) applyFontSize(changes.fontSize)
    // 角标开关立即生效：否则要等下一轮轮询才清零/恢复，关掉后旧数字会一直挂着
    if (changes.notifBadge !== undefined) notifications.updateBadgeCount()
    // 落盘失败要能看见：磁盘满 / localStorage 配额超限 / WebView 清存储时不能静默回退
    const snapshot = JSON.parse(JSON.stringify(setting.value))
    try {
      const r = await window.api.saveSetting(snapshot)
      if (!saveSettingOk(r)) throw new Error((r && r.error) || '保存失败')
    } catch (e) {
      console.error('[setting] 保存失败', e)
      showToast('设置未能保存，请检查存储空间后重试', { type: 'error', title: '保存失败', duration: 4000 })
    }
    if (apiUrlChanged) {
      polling.resetInfoTimestamp()
      polling.wakePoll()
      // 切换后端后重新加载姓名库：官方后端才有 users.7c，自建后端必须立即清空旧数据
      void loadUsersDb()
    }
  }

  onMounted(async () => {
    let pollingStarted = false
    // 网页版没有应用内登录：身份完全由 OJ cookie 决定。会话失效时不跳转、不弹提示框，
    // 保持应用壳并把状态标成 rejected —— 由已有的「连接失败」横幅（带「重新登录」）引导用户去 OJ 登录。
    const web = !getRuntimeProfile().isNative
    const markWebLoggedOut = () => {
      store.initializing = false
      // 让已有的「连接失败」横幅出现（它有「重新登录」按钮），不再额外弹框/自动跳转。
      store.netError = true
      recordStage('未登录（网页版）')
      updateConnStatus(
        { apiReachable: true, sessionValid: false, state: 'rejected', lastError: '登录会话已失效' },
        { sample: 'force' },
      )
    }
    store.initializing = true
    recordStage('加载本地数据')
    try {
      if (store.setting && typeof store.setting === 'object' && Object.keys(store.setting).length > 0) {
        setting.value = store.setting
      } else {
        setting.value = (await window.api.loadSetting()) || {}
        store.setting = setting.value
      }
      if (setting.value.fontSize) applyFontSize(setting.value.fontSize)
      store.online = navigator.onLine
      if (store.logined) {
        updateConnStatus({
          online: store.online,
          state: store.online ? 'connecting' : 'offline',
        }, { sample: true, title: store.online ? '应用启动，准备连接' : '应用启动（当前离线）' })
      }
      try { version.value = await window.api.getVersion() } catch {}

      const root = document.documentElement
      if (setting.value.theme && setting.value.theme !== 'default' && setting.value.theme !== 'custom') {
        root.classList.add(`theme-${setting.value.theme}`)
      }
      if (setting.value.theme === 'custom' && setting.value.customVars) {
        for (const [k, v] of Object.entries(setting.value.customVars)) {
          if (ALLOWED_THEME_VARS.has(k) && isValidThemeVarValue(v)) {
            root.style.setProperty(k, v)
          }
        }
      }

      // 定时兜底落盘：真正的写入已经改成「只发脏数据、没脏数据不发 IPC」，
      // 加上 scheduleSave 的 1.5s 防抖与退出前的 onAppFlushBeforeClose，30s 一次足够。
      autoSaveTimer = setInterval(() => persistence.saveAll(), 30000)
      unsubscribeNotifClick = window.api.onNotifClick((data) => {
        if (data && data.chatType && data.targetId) {
          const type = data.chatType === 'group' ? 'group' : 'user'
          const id = Number(data.targetId)
          pageType.value = type
          pageId.value = id
          const target = type === 'group' ? store.groups?.[id] : store.users?.[id]
          if (target) {
            target.unread = 0
            if (type === 'group') target.mentioned = false
          }
          notifications.updateBadgeCount()
          persistence.ensureConvoMessages(type, id)
        }
      })
      window.addEventListener('online', onOnline)
      window.addEventListener('offline', onOffline)
      window.addEventListener('focus', notifications.clearPendingNotifications)
      if (typeof window.api.onToolSendImage === 'function') {
        unsubscribeToolSendImage = window.api.onToolSendImage((payload) => {
          if (typeof onToolSendImage === 'function') onToolSendImage(payload)
          else dispatchToolSendImage(payload)
        })
      }
      if (typeof window.api.onToolUsersRequest === 'function') {
        unsubscribeToolUsersReq = window.api.onToolUsersRequest((payload) => {
          const reqId = payload && typeof payload === 'object' ? payload.reqId : payload
          if (reqId == null || typeof window.api.replyToolUsers !== 'function') return
          try {
            const snapshot = JSON.parse(JSON.stringify({
              users: store.users || {},
              usersJson: usersJson || {},
              ranklistOrder: ranklistOrder || [],
            }))
            window.api.replyToolUsers(reqId, snapshot)
          } catch {
            window.api.replyToolUsers(reqId, { users: {}, usersJson: {}, ranklistOrder: [] })
          }
        })
      }
      if (typeof window.api.onToolAudioPlay === 'function') {
        unsubscribeToolAudioPlay = window.api.onToolAudioPlay((payload) => {
          if (!payload || typeof payload !== 'object') return
          const vol = Math.min(1, Math.max(0, Number(payload.volume ?? 0.6)))
          if (payload.dataUrl) {
            try {
              const audio = new Audio(payload.dataUrl)
              audio.volume = vol
              audio.play().catch(() => {})
              return
            } catch {}
          }
          try {
            const Ctx = window.AudioContext || window.webkitAudioContext
            if (!Ctx) return
            const ctx = new Ctx()
            const osc = ctx.createOscillator()
            const gain = ctx.createGain()
            osc.type = payload.type === 'chime' ? 'triangle' : 'sine'
            osc.frequency.value = Number(payload.frequency) || (payload.type === 'chime' ? 1046 : 880)
            gain.gain.setValueAtTime(vol * 0.25, ctx.currentTime)
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (Number(payload.durationMs) || 220) / 1000)
            osc.connect(gain)
            gain.connect(ctx.destination)
            osc.start()
            osc.stop(ctx.currentTime + (Number(payload.durationMs) || 220) / 1000)
            osc.onended = () => ctx.close().catch(() => {})
          } catch {}
        })
      }
      unsubscribeFlush = window.api.onAppFlushBeforeClose(async () => {
        try {
          flushConnStatusHistory()
          await persistence.flushData()
        } catch (e) { console.error('[flush] 退出落盘失败:', e) }
        finally { window.api.appFlushDone() }
      })

      if (!store.logined) {
        recordStage('等待登录')
        store.online = true
        store.netError = false
        updateConnStatus({ online: true, state: 'ok' })
        bindGlobalListeners()
        return
      }

      await persistence.loadData()
      notifications.updateBadgeCount()
      nextTick(() => messageListRef.value?.scrollToBottomInstant({ respectUser: true }))

      let initialInfo = null
      try {
        const t0 = Date.now()
        recordStage('连接引擎')
        // 引擎已有快照时直接用（0 网络）；否则请求一次 oj-info（主进程 侧拉 /chat/info）。
        // 网页版的 snapshot 只是本地状态（sessionValid 初值恒为 false），不能当探针用，必须真请求一次。
        const snap = web ? null : await engineSnapshot()
        recordStatus(snap && snap.status)
        if (snap && snap.self) {
          initialInfo = { success: true, user: snap.self }
        } else if (snap && snap.status && snap.status.sessionValid === false) {
          initialInfo = { success: false, err: { message: snap.status.lastError || '登录会话已失效' } }
        } else {
          initialInfo = await engineInfo()
        }
        const latencyMs = Date.now() - t0
        if (unmounted) return
        // 网页版后端不抛异常，失败以 { success:false, code } 返回；会话失效 → 直接 OJ 登录引导。
        if (web && initialInfo && initialInfo.success === false && initialInfo.code === 'session_invalid') {
          markWebLoggedOut()
          return
        }
        if (initialInfo && initialInfo._html) {
          if (web) {
            markWebLoggedOut()
            return
          }
          store.netError = true
          updateConnStatus({
            apiReachable: true,
            sessionValid: false,
            latencyMs,
            state: 'reconnecting',
            lastError: '登录会话已失效',
          }, { sample: 'force' })
          banners.gotoLogin(); return
        } else if (initialInfo && initialInfo.success) {
          Object.assign(store.self, {
            uid: initialInfo.user.id,
            username: initialInfo.user.uid,
            nickname: initialInfo.user.nickname,
            realname: initialInfo.user.real_name,
          })
          if (persistence.loadedDataUid.value !== store.self.uid) {
            await persistence.loadData()
          }
          updateConnStatus({
            online: true,
            apiReachable: true,
            sessionValid: true,
            latencyMs,
            lastInfoAt: Date.now(),
            state: 'ok',
            lastError: '',
          }, { sample: 'force', forceEvent: true, title: '首次连接成功' })
        } else {
          recordStage('连接失败，等待重试', initialInfo?.err?.message || '')
          store.netError = true
          updateConnStatus({
            apiReachable: !initialInfo?._netError,
            online: navigator.onLine,
            state: navigator.onLine ? 'reconnecting' : 'offline',
            lastError: initialInfo?.err?.message || '连接服务器失败',
          }, { sample: 'force' })
        }
        notifications.updateBadgeCount()
        nextTick(() => messageListRef.value?.scrollToBottomInstant({ respectUser: true }))
      } catch (e) {
        // 网页版会话失效（OJ cookie 缺失/过期）：直接展示 OJ 登录引导，而不是无限重试。
        if (web && e && e.code === 'session_invalid') {
          markWebLoggedOut()
          return
        }
        recordStage('连接失败', (e && e.message) || '网络错误')
        store.netError = true
        updateConnStatus({
          apiReachable: false,
          online: navigator.onLine,
          state: navigator.onLine ? 'reconnecting' : 'offline',
          lastError: (e && e.message) || '网络错误',
        }, { sample: 'force' })
      }
      if (store.logined && !unmounted) {
        pollingStarted = true
        polling.startInfoLoop(initialInfo)
      }
      bindGlobalListeners()
    } finally {
      if (!pollingStarted) store.initializing = false
    }
  })

  onUnmounted(() => {
    unmounted = true
    polling.stopPolling()
    if (autoSaveTimer) clearInterval(autoSaveTimer)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('offline', onOffline)
    window.removeEventListener('focus', notifications.clearPendingNotifications)
    if (unsubscribeNotifClick) unsubscribeNotifClick()
    if (unsubscribeFlush) unsubscribeFlush()
    if (unsubscribeToolSendImage) unsubscribeToolSendImage()
    if (unsubscribeToolUsersReq) unsubscribeToolUsersReq()
    if (unsubscribeToolAudioPlay) unsubscribeToolAudioPlay()
  })

  return {
    onSettingChange,
  }
}
