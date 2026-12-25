import { resetConnStatusHistory } from '../../../store.js'
import { clearPendingVotes } from '../../../utils/poll.js'
import { setRanklistReady } from '../../../utils/users.js'
import { resetNoticeState } from '../useNotices.js'
import {
  markEngineStopped,
  engineLogout,
  engineStop,
} from '../../../engine/bridge.js'
import { getRuntimeProfile } from '../../../platform/capabilities.js'

/**
 * 清空本地聊天缓存字段（清缓存重载与退出登录共用）。
 */
export function resetChatStore(store, { includeSelfAndNotices = false } = {}) {
  Object.assign(store, {
    users: {},
    groups: {},
    messages: {},
    stickers: [],
    drafts: {},
    mutedConvos: {},
    hiddenConvos: {},
    pinnedConvos: {},
    ownVotes: [],
    ...(includeSelfAndNotices
      ? {
          self: { uid: null, username: null, nickname: null, realname: null },
          notices: [],
        }
      : {}),
  })
}

/**
 * 退出登录并清理引擎会话、本地设置凭据与 store 状态。
 */
export async function performLogout({
  store,
  persistence,
  webExhausted,
  stopPolling,
  setConnStatus,
  toLogin = false,
  clearCred = false,
}) {
  stopPolling()
  persistence.resetLoadedUid()
  setRanklistReady(false)
  webExhausted.clear()
  await new Promise((r) => setTimeout(r, 100))
  await persistence.flushData()
  persistence.clearDirtyState?.()
  try {
    // 退出由主进程引擎清会话（cookie jar）并停事件循环；oj-logout 失败也继续本地清理。
    try { await engineLogout() } catch {}
    try { await engineStop() } catch {}
    markEngineStopped()
  } finally {
    try { await window.api.clearSessionCookies() } catch {}
  }
  const s = await window.api.loadSetting()
  if (clearCred) {
    s.keepLogin = false
    s.loginUsername = ''
    s.loginPassword = ''
    if (s.credentialsByServer && s.serverId && s.credentialsByServer[s.serverId]) {
      delete s.credentialsByServer[s.serverId]
    }
  }
  await window.api.saveSetting(s)
  try {
    localStorage.removeItem('7fa4_logined')
    localStorage.removeItem('7fa4_self')
    localStorage.removeItem('7fa4_last_uid')
  } catch {}
  resetChatStore(store, { includeSelfAndNotices: true })
  resetNoticeState()
  clearPendingVotes()
  store.logined = false
  store.netError = false
  store.online = navigator.onLine
  setConnStatus({
    state: 'ok',
    online: store.online,
    apiReachable: true,
    sessionValid: false,
    failCount: 0,
    retryCooldownUntil: 0,
    lastError: '',
  })
  resetConnStatusHistory()
  store.guestMode = !toLogin
  if (getRuntimeProfile().authMode === 'oj-cookie') {
    location.href = '/login'
  }
}
