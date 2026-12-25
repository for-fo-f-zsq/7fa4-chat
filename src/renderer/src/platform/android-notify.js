// Android Capacitor 本地通知初始化、权限请求、发送与点击事件绑定。

import { LocalNotifications } from '@capacitor/local-notifications'
import { normalizeNotifPayload } from './shared-api-helpers.js'

const NOTIF_CHANNEL_ID = '7fa4-chat-messages'

let notifChannelReady = false
let notifListenersBound = false
const notifPayloadsById = new Map()
let notifIdSeq = 1
let notifClickHandler = null

function notifNumericId(key) {
  let h = 0
  const s = String(key || '')
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0
  }
  const n = Math.abs(h) % 2147483000
  return n > 0 ? n : (notifIdSeq++ % 2147483000) || 1
}

export function setNotifClickHandler(handler) {
  notifClickHandler = typeof handler === 'function' ? handler : null
}

export async function ensureNotifSetup() {
  if (!notifListenersBound) {
    notifListenersBound = true
    try {
      await LocalNotifications.addListener('localNotificationActionPerformed', (event) => {
        const extra = event?.notification?.extra || notifPayloadsById.get(event?.notification?.id)
        if (extra && (extra.chatType || extra.targetId != null)) {
          notifClickHandler?.({ chatType: extra.chatType === 'group' ? 'group' : 'user', targetId: extra.targetId })
        }
      })
    } catch {}
  }
  if (!notifChannelReady) {
    notifChannelReady = true
    try {
      await LocalNotifications.createChannel({
        id: NOTIF_CHANNEL_ID,
        name: '聊天消息',
        description: '新消息本地通知',
        importance: 4,
        visibility: 1,
      })
    } catch {}
  }
}

export async function requestAndroidNotificationPermission() {
  try {
    const status = await LocalNotifications.checkPermissions()
    if (status?.display === 'granted') return 'granted'
    if (status?.display === 'denied') return 'denied'
    const req = await LocalNotifications.requestPermissions()
    return req?.display || 'default'
  } catch {
    return 'unsupported'
  }
}

export async function notify(payloadOrTitle, bodyArg, chatTypeArg, targetIdArg) {
  const payload = normalizeNotifPayload(payloadOrTitle, bodyArg, chatTypeArg, targetIdArg)
  try {
    await ensureNotifSetup()
    let perm = (await LocalNotifications.checkPermissions())?.display || 'prompt'
    if (payload.test && perm !== 'granted') {
      perm = await requestAndroidNotificationPermission()
    }
    if (perm !== 'granted') return false
    const id = notifNumericId(payload.id)
    const extra = { chatType: payload.chatType, targetId: payload.targetId }
    notifPayloadsById.set(id, extra)
    if (notifPayloadsById.size > 200) {
      const oldest = notifPayloadsById.keys().next().value
      notifPayloadsById.delete(oldest)
    }
    await LocalNotifications.schedule({
      notifications: [{
        id,
        title: payload.title,
        body: payload.body,
        channelId: NOTIF_CHANNEL_ID,
        extra,
      }],
    })
    return true
  } catch {
    return false
  }
}
