// RPC endpoint handlers for web-engine (preserves exact oj-* RPC contract).

import {
  LIMITS,
  chatSendTime,
  eventKindOf,
  baselineKey,
} from '../core/protocol.js'
import { peerIdOf, noticesFingerprint } from '../core/sync-state.js'
import { failResult, extractOrigin } from './web-engine-status.js'

export function createWebRpcHandlers({
  state,
  client,
  now,
  emit,
  status,
  sync,
  imageProxyFetch,
  scheduleInfoRefresh,
  reschedule,
  lifecycle,
}) {
  const {
    connStatusJson,
    emitStatus,
    noteSuccess,
    noteNetworkError,
    noteSessionInvalid,
    handleFailure,
    applyInfo,
    applyToken,
  } = status

  async function info() {
    const r = await client.fetchInfo()
    if (!r.ok) {
      if (r.code === 'session_invalid') noteSessionInvalid(r.message, 'info')
      else noteNetworkError(r.message)
      return failResult(r.message, r.code)
    }
    applyInfo(r.data)
    return r.data
  }

  async function fetchChats(args = {}) {
    const kind = args.kind
    if (kind !== 'user' && kind !== 'group' && kind !== 'send_user') {
      return failResult('未知的会话类型：' + String(kind))
    }
    const cid = args.cid == null ? null : Number(args.cid)
    const take = Math.min(Math.max(1, Number(args.take) || LIMITS.DEFAULT_TAKE), LIMITS.PAGE_TAKE)
    const r = await client.collectMessages({
      kind,
      cid,
      endMs: args.endMs == null ? now() : args.endMs,
      take,
      allowPage: args.allowPage !== false,
    })
    if (!r.ok) return handleFailure(r, 'chats')
    const eventKind = eventKindOf(kind)
    if (r.chats.length) {
      emit('oj-chats', {
        seq: ++state.seq,
        kind: eventKind,
        id: cid == null ? 0 : cid,
        chats: r.chats,
        page: 'older',
        initial: false,
      })
    }
    return {
      success: true,
      chats: r.chats,
      oldestSendTime: r.oldestSendTime,
      hasMore: r.hasMore,
    }
  }

  async function send(args = {}) {
    const kind = args.type || args.kind
    if (kind !== 'user' && kind !== 'group' && kind !== 'send_user') {
      return failResult('未知的会话类型：' + String(kind))
    }
    const cid = args.targetId != null ? Number(args.targetId) : (args.cid == null ? null : Number(args.cid))
    let content = args.msgObj != null ? args.msgObj : args.content
    if (content == null) content = ''
    if (typeof content !== 'string') {
      const inner = content && typeof content === 'object' && content.content != null ? content.content : content
      content = typeof inner === 'string' ? inner : JSON.stringify(inner)
    }
    const maxBytes = state.lengthLimit > 0 ? state.lengthLimit : LIMITS.MAX_MSG_LENGTH
    const t0 = now()
    const result = await client.sendChat({ kind, targetId: cid, content, maxBytes })
    if (!result.ok) {
      if (result.code === 'invalid_args') return failResult(result.message, 'invalid_args')
      return handleFailure(result, 'send')
    }
    const data = result.data || {}
    if (data.success === false) {
      const serverMsg = client.extractServerErrorMessage(data, '发送失败')
      return failResult(serverMsg, 'bad_response')
    }
    const chats = Array.isArray(data.chats) ? data.chats : (data.chat ? [data.chat] : [])
    const token = client.tokenFromResponse(data)
    if (chats.length) {
      const eventKind = eventKindOf(kind)
      emit('oj-chats', {
        seq: ++state.seq,
        kind: eventKind,
        id: cid == null ? 0 : cid,
        chats,
        page: 'new',
        initial: false,
      })
      const baselineKind = kind === 'group' ? 'group' : 'user'
      for (const chat of chats) {
        const peer = peerIdOf(chat, kind, cid, state.selfUid)
        const sec = chatSendTime(chat)
        if (peer > 0 && sec > 0) {
          const key = baselineKey(baselineKind, peer)
          if (sec > (Number(state.lastSendTimes.get(key)) || 0)) {
            state.lastSendTimes.set(key, sec)
          }
        }
      }
    }
    if (token) applyToken(token)
    noteSuccess(now() - t0)
    return { success: true, chats, token }
  }

  async function refreshToken() {
    const r = await client.refreshToken()
    if (!r.ok) return handleFailure(r, 'token')
    applyToken(r.token)
    return r.token
  }

  async function fetchNotices(args = {}) {
    const r = await client.fetchNotices()
    if (!r.ok) return handleFailure(r, 'notices')
    const notices = sync.applyNoticesList(r.notices, { forceEmit: args.silent === false })
    return { success: true, notices }
  }

  async function setNotice(args = {}) {
    const id = Number(args.id)
    const field = args.field === 'noticed' ? 'noticed' : 'checked'
    if (!id) return failResult('通知 id 无效')
    const value = !!args.value
    const r = await client.setNotice({ id, field, value })
    if (!r.ok) return handleFailure(r, 'notices')
    const item = state.notices.find((n) => Number(n && (n.id != null ? n.id : n.notice_id)) === id)
    if (item) {
      item[field] = value
      state.noticesSig = noticesFingerprint(state.notices)
      state.noticesUpdatedAt = now()
    }
    emit('oj-notice-updated', { id, field, value })
    return { success: true }
  }

  async function reconnect() {
    state.failCount = 0
    state.online = false
    state.apiReachable = false
    state.sessionValid = false
    state.latencyMs = 0
    state.lastError = ''
    state.connState = 'connecting'
    emitStatus()
    reschedule(true)
    return { success: true, status: connStatusJson() }
  }

  async function ranklist(args = {}) {
    const page = Math.max(1, Number(args.page) || 1)
    const r = await client.fetchRanklistPage(page)
    if (!r.ok) return handleFailure(r, 'ranklist')
    const parsed = client.parseRanklist(r.text, page)
    if (parsed.error) return handleFailure(parsed.error, 'ranklist')
    return { success: true, users: parsed.users, page, hasNext: parsed.hasNext }
  }

  async function uploadFile(args = {}) {
    const kind = args.type || args.kind
    if (kind !== 'user' && kind !== 'group' && kind !== 'send_user') {
      return failResult('未知的会话类型：' + String(kind), 'invalid_args')
    }
    const cid = args.targetId != null ? Number(args.targetId) : (args.cid == null ? null : Number(args.cid))
    if (!(cid > 0)) return failResult('缺少目标会话', 'invalid_args')
    const result = await client.uploadFile({
      kind,
      targetId: cid,
      name: args.name || 'file',
      mime: args.mime || 'application/octet-stream',
      base64Data: args.data != null ? args.data : args.base64Data,
      maxBytes: args.maxBytes,
    })
    if (!result.ok) return handleFailure(result, 'upload')
    return {
      success: true,
      id: result.id,
      url: result.url,
      name: result.name,
      mime: result.mime,
      size: result.size,
    }
  }

  async function groupAction(body) {
    const r = await client.groupAction(body)
    if (!r.ok) return handleFailure(r, 'group')
    if (r.data && r.data.success === false) {
      return failResult(client.extractServerErrorMessage(r.data, '操作失败'), 'bad_response')
    }
    scheduleInfoRefresh(LIMITS.INFO_REFRESH_DEBOUNCE_MS)
    return r.data || { success: true }
  }

  async function addFriend(args = {}) {
    const uid = Number(args.uid)
    if (!uid) return failResult('uid 无效')
    const r = await client.addFriend({ uid, q: args.q || '' })
    if (!r.ok) return handleFailure(r, 'friends')
    scheduleInfoRefresh(LIMITS.INFO_REFRESH_DEBOUNCE_MS)
    return r.data || { success: true }
  }

  async function fetchUsers() {
    const r = await client.fetchUsers()
    if (!r.ok) return handleFailure(r, 'users')
    return { success: true, users: r.users }
  }

  async function editProfile(args = {}) {
    const uid = Number(args.uid) || Number(state.self && state.self.id) || state.selfUid || 0
    if (!(uid > 0)) return failResult('oj-edit-profile 缺少 uid', 'invalid_args')
    const r = await client.editProfile({
      uid,
      nickname: args.nickname,
      information: args.information,
      email: args.email,
      oldPasswordHash: args.oldPasswordHash,
      newPasswordHash: args.newPasswordHash,
    })
    if (!r.ok) {
      if (r.code === 'session_invalid') return handleFailure(r, 'edit-profile')
      if (r.code === 'network') return handleFailure(r, 'edit-profile')
      return failResult(r.message, r.code)
    }
    scheduleInfoRefresh(LIMITS.INFO_REFRESH_DEBOUNCE_MS)
    return { success: true, user: r.user || null, passwordChanged: !!r.passwordChanged }
  }

  async function imageProxy(args = {}) {
    const url = String(args.url || '')
    if (!url) return { ok: false, error: 'url 为空' }
    if (url.startsWith('/')) return { ok: true, dataUrl: url }
    const baseOrigin = extractOrigin(client.getBaseUrl())
    const fallbackOrigin = typeof location !== 'undefined' && location && location.origin ? location.origin : ''
    const targetOrigin = baseOrigin || fallbackOrigin
    if (targetOrigin && extractOrigin(url) === targetOrigin) {
      return { ok: true, dataUrl: url }
    }
    if (imageProxyFetch) {
      return client.fetchImageAsDataUrl(url, { fetchOverride: imageProxyFetch })
    }
    return { ok: false, error: '跨域图片无法在浏览器内代理' }
  }

  return {
    'oj-start': (args) => lifecycle.start(args),
    'oj-stop': () => lifecycle.stop(),
    'oj-set-visibility': (args) => lifecycle.setVisibility(args.hidden),
    'oj-set-active': (args) => lifecycle.setActive(args),
    'oj-set-poll-interval': (args) => lifecycle.setPollInterval(args.ms != null ? args.ms : args.pollInterval),
    'oj-login': (args) => lifecycle.login(args),
    'oj-logout': () => lifecycle.logout(),
    'oj-snapshot': () => lifecycle.snapshot(),
    'oj-info': () => info(),
    'oj-fetch-chats': (args) => fetchChats(args),
    'oj-send': (args) => send(args),
    'oj-send-token-refresh': () => refreshToken(),
    'oj-notices-fetch': (args) => fetchNotices(args),
    'oj-notice-set': (args) => setNotice(args),
    'oj-reconnect': () => reconnect(),
    'oj-ranklist': (args) => ranklist(args),
    'oj-group-action': (args) => groupAction(args.body),
    'oj-friends': (args) => addFriend(args),
    'oj-users': () => fetchUsers(),
    'oj-upload-file': (args) => uploadFile(args),
    'oj-edit-profile': (args) => editProfile(args),
    'image-proxy': (args) => imageProxy(args),
    'webstore-export': async () => null,
  }
}
