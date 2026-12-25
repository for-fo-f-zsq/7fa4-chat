import { ref, reactive, nextTick, getCurrentInstance, onUnmounted } from 'vue'
import { store } from '../../store.js'
import { applyChatToStore, sendChatMessage } from '../../utils/chatSync.js'
import { compressImage, compressBase64Image } from '../../utils/media.js'
import { makeVoteContent } from '../../utils/poll.js'
import { hasUserReacted, makeReactionContent, resolveQqface } from '../../utils/reaction.js'
import { copyMsgContent, downloadMsgContent } from '../../utils/message.js'
import { showToast } from '../useToast.js'
import { engineImageProxy } from '../../engine/bridge.js'
import { hasCap } from '../../platform/capabilities.js'
import { recordOwnVote, schedulePersistSave } from './useChatPersistence.js'

let activeToolImageHandler = null

export function dispatchToolSendImage(payload) {
  return activeToolImageHandler?.(payload)
}

function stripPollVotes(content) {
  if (!content || typeof content !== 'string' || content.trim()[0] !== '{') return content
  try {
    const obj = JSON.parse(content)
    if (!obj || obj.type !== 'poll') return content
    delete obj.votes
    delete obj.voteMeta
    delete obj.invalid
    delete obj.custom
    delete obj.customVotes
    return JSON.stringify(obj)
  } catch {
    return content
  }
}

/**
 * 会话内用户动作：转发/批量转发、图片工具发送、拖拽直发、拍一拍、投票、内容预览动作。
 */
export function useChatActions({
  getPage,
  getInputFooter,
  onExitMultiSelect,
  onOpenTool,
  openToolsPage,
  onLoadOlderImages,
  getMessageAreaEl,
}) {
  const forwardModalVisible = ref(false)
  const forwardMsgContent = ref('')
  const forwardModalRef = ref(null)
  const imageSendPending = ref(null)
  const previewData = reactive({
    show: false,
    type: '',
    title: '',
    src: '',
    text: '',
    rawContent: '',
    showActions: false,
    mediaData: '',
    mediaMime: '',
    gallery: [],
    galleryIndex: -1,
  })

  function setFooterError(msg) {
    const f = getInputFooter?.()
    if (f) f.errorMessage = msg
  }

  function applyTokenInfo(tokenInfo) {
    const f = getInputFooter?.()
    if (f) f.tokenInfo = tokenInfo
  }

  function startForward(msgContent) {
    forwardMsgContent.value = msgContent
    forwardModalVisible.value = true
  }

  async function forwardToTarget(type, targetId, msgContent) {
    if (!type || !targetId || !msgContent) return
    const payload = stripPollVotes(msgContent)
    try {
      let parsed = null
      try {
        parsed = typeof payload === 'string' ? JSON.parse(payload) : payload
      } catch {
        parsed = null
      }
      // sendChatMessage 走 主进程 `oj-send`，返回值已映射回 /chat/chat 形状。
      if (!(parsed && typeof parsed === 'object')) {
        setFooterError('转发失败：消息格式无法识别')
        return
      }
      const r = await sendChatMessage({ type, targetId: Number(targetId), msgObj: parsed })
      if (!r.success) {
        setFooterError(r.err?.message || '转发失败')
      } else {
        setFooterError('')
        const { tokenInfo } = applyChatToStore(r, type, targetId)
        applyTokenInfo(tokenInfo)
        schedulePersistSave()
      }
    } catch {
      setFooterError('转发失败')
    }
  }

  async function doForward({ type, targetId, msgContent }) {
    let contents
    try {
      const parsed = JSON.parse(msgContent)
      contents = Array.isArray(parsed) ? parsed : null
    } catch {
      contents = null
    }
    if (contents) {
      for (const content of contents) await forwardToTarget(type, targetId, content)
    } else {
      await forwardToTarget(type, targetId, msgContent)
    }
    forwardModalVisible.value = false
  }

  async function onForwardConfirm({ type, targetId, msgContent }) {
    if (imageSendPending.value) {
      const msgObj = imageSendPending.value
      imageSendPending.value = null
      forwardModalVisible.value = false
      const r = await sendChatMessage({ type, targetId, msgObj })
      if (r.success) {
        setFooterError('')
        const { tokenInfo } = applyChatToStore(r, type, targetId)
        applyTokenInfo(tokenInfo)
        schedulePersistSave()
        const targetName = type === 'group'
          ? (store.groups?.[targetId]?.name || '群聊')
          : (store.users?.[targetId]?.nickname || store.users?.[targetId]?.realname || '对方')
        showToast('已发送到' + targetName, 'success')
      } else {
        const msg = r.err?.message || '发送失败'
        setFooterError(msg)
        showToast('发送失败：' + msg, 'error')
      }
      return
    }
    await doForward({ type, targetId, msgContent })
  }

  function closeForwardModal() {
    forwardModalVisible.value = false
    imageSendPending.value = null
  }

  async function onImageToolSend(payload = {}) {
    const normalized = typeof payload === 'string' ? { dataUrl: payload } : (payload || {})
    let { data, base64, mime, name, dataUrl } = normalized
    if (!data && !base64 && typeof dataUrl === 'string') {
      const m = dataUrl.match(/^data:([^;,]+);base64,(.*)$/)
      if (m) {
        mime = mime || m[1]
        data = m[2]
      } else {
        data = dataUrl
      }
    }
    const imgData = data || base64
    if (!imgData) return
    const finalName = (name || 'image').replace(/\.[^.]+$/, mime === 'image/jpeg' ? '.jpg' : '.png')
    imageSendPending.value = {
      type: 'file',
      name: finalName,
      size: Math.round(imgData.length * 3 / 4),
      data: imgData,
      mime: mime || 'image/png',
    }
    forwardModalVisible.value = true
    nextTick(() => forwardModalRef.value?.focus?.())
    try {
      if (mime && !/^image\/gif$/i.test(mime)) {
        const r = await compressBase64Image(imgData, mime)
        if (r && r.data && imageSendPending.value) {
          imageSendPending.value.data = r.data
          imageSendPending.value.mime = 'image/jpeg'
          imageSendPending.value.size = Math.round(r.data.length * 3 / 4)
        }
      }
    } catch {}
  }

  async function onDropFile({ targetType, targetId, file }) {
    if (!file) return
    setFooterError('')
    try {
      const result = await compressImage(file)
      if (!result) return
      const mime = file.type?.startsWith('image/') ? 'image/jpeg' : (file.type || 'application/octet-stream')
      const msgObj = { type: 'file', name: file.name, size: result.size, data: result.data, mime }
      const r = await sendChatMessage({ type: targetType, targetId, msgObj })
      if (!r.success) {
        setFooterError(r.err?.message || '发送失败')
      } else {
        setFooterError('')
        const { tokenInfo } = applyChatToStore(r, targetType, targetId)
        applyTokenInfo(tokenInfo)
        schedulePersistSave()
      }
    } catch {
      setFooterError('发送失败')
    }
  }

  async function sendPat(targetUid) {
    const footer = getInputFooter?.()
    if (footer?.sending) return
    if (footer) footer.sending = true
    const { pageType, pageId } = getPage()
    const msgObj = { type: 'pat', target: targetUid }
    try {
      const r = await sendChatMessage({ type: pageType, targetId: pageId, msgObj })
      if (r.success) {
        setFooterError('')
        const { tokenInfo } = applyChatToStore(r, pageType, pageId)
        applyTokenInfo(tokenInfo)
        schedulePersistSave()
      } else {
        setFooterError(r.err?.message || '拍一拍发送失败')
      }
    } catch {
      setFooterError('拍一拍发送失败')
    }
    const f2 = getInputFooter?.()
    if (f2) f2.sending = false
  }

  async function onPollVote({ poll, pick, custom, customPick }) {
    const footer = getInputFooter?.()
    if (footer?.sending) return
    if (footer) footer.sending = true
    const { pageType, pageId } = getPage()
    const msgObj = JSON.parse(makeVoteContent(poll, pick, custom, customPick))
    try {
      const r = await sendChatMessage({ type: pageType, targetId: pageId, msgObj })
      if (r.success) {
        setFooterError('')
        const { tokenInfo, free } = applyChatToStore(r, pageType, pageId)
        applyTokenInfo(tokenInfo)
        const chat = r.chat || {}
        recordOwnVote({
          id: chat.id ?? `vote_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          send_time: Number(chat.send_time) || Math.floor(Date.now() / 1000),
          free,
        })
      } else {
        setFooterError(r.err?.message || '投票失败')
      }
    } catch {
      setFooterError('投票失败')
    }
    const f2 = getInputFooter?.()
    if (f2) f2.sending = false
  }

  async function onReact({ msg, emoji }) {
    if (!msg || msg.id == null) return
    const face = resolveQqface(emoji)
    if (!face) return
    const selfUid = store.self && store.self.uid
    if (hasUserReacted(msg.reactions, face.code, selfUid)) return
    const content = makeReactionContent(msg.id, face.code)
    if (!content) return
    const { pageType, pageId } = getPage()
    const msgObj = JSON.parse(content)
    try {
      const r = await sendChatMessage({ type: pageType, targetId: pageId, msgObj })
      if (r.success) {
        setFooterError('')
        const { tokenInfo, free } = applyChatToStore(r, pageType, pageId)
        applyTokenInfo(tokenInfo)
        const chat = r.chat || {}
        recordOwnVote({
          id: chat.id ?? `react_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          send_time: Number(chat.send_time) || Math.floor(Date.now() / 1000),
          free,
        })
      } else {
        setFooterError(r.err?.message || '扣表情失败')
      }
    } catch {
      setFooterError('扣表情失败')
    }
  }

  activeToolImageHandler = onImageToolSend
  if (getCurrentInstance()) {
    onUnmounted(() => {
      if (activeToolImageHandler === onImageToolSend) activeToolImageHandler = null
    })
  }

  function batchForward() {
    const selectedIds = [...store.selectedMsgIds]
    if (!selectedIds.length) return
    const contents = selectedIds.map((id) => store.messages[id]?.content).filter(Boolean)
    if (contents.length === 1) {
      startForward(contents[0])
    } else {
      forwardMsgContent.value = JSON.stringify(contents)
      forwardModalVisible.value = true
    }
    onExitMultiSelect?.()
  }

  function onOpenPreview(data) {
    previewData.type = data.type
    previewData.title = data.title
    previewData.src = data.src
    previewData.text = data.text
    previewData.rawContent = ''
    previewData.showActions = false
    previewData.mediaData = data.mediaData || ''
    previewData.mediaMime = data.mediaMime || ''
    previewData.gallery = Array.isArray(data.gallery) ? data.gallery : []
    previewData.galleryIndex = Number.isInteger(data.galleryIndex) ? data.galleryIndex : -1
    previewData.show = true
  }

  let loadingOlderForPreview = false
  const PREVIEW_OLDER_TIMEOUT_MS = 8000
  const PREVIEW_OLDER_DEADLINE_MS = 20000
  const PREVIEW_OLDER_MAX_ATTEMPTS = 8

  function collectPreviewGallery() {
    const candidate = typeof getMessageAreaEl === 'function' ? getMessageAreaEl() : null
    const root = candidate && typeof candidate.querySelectorAll === 'function'
      ? candidate
      : document.querySelector('.message-area')
    const els = root && typeof root.querySelectorAll === 'function' ? Array.from(root.querySelectorAll('.chat-image')) : []
    if (!els.length) return []
    return els.map((el) => ({
      type: 'image',
      title: '图片',
      src: el.src,
      mediaData: el.src.startsWith('blob:') ? '' : (el.dataset?.media || ''),
      mediaMime: el.dataset?.mime || '',
    }))
  }

  /** 单次加载更早消息；IPC 悬挂时超时返回，避免灯箱永远停在「加载中」。 */
  async function loadOlderImagesOnce() {
    let timer = null
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ loaded: 0, exhausted: false, timeout: true }), PREVIEW_OLDER_TIMEOUT_MS)
      })
      const r = await Promise.race([Promise.resolve(onLoadOlderImages()), timeout])
      return r && typeof r === 'object' ? r : { loaded: 0, exhausted: false }
    } catch {
      return { loaded: 0, exhausted: false }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async function onPreviewStep(delta) {
    const list = previewData.gallery
    if (!Array.isArray(list) || list.length === 0) return
    const nextIdx = previewData.galleryIndex + delta
    if (nextIdx >= 0) {
      if (nextIdx >= list.length) return
      const item = list[nextIdx]
      if (!item) return
      previewData.galleryIndex = nextIdx
      previewData.title = item.title || '图片'
      previewData.src = item.src || ''
      previewData.mediaData = item.mediaData || ''
      previewData.mediaMime = item.mediaMime || ''
      return
    }
    // 已经是 gallery 第一张：加载更早消息，等它们真正进内存/进 DOM 后再重建 gallery 判定是否到最早。
    if (typeof onLoadOlderImages !== 'function' || loadingOlderForPreview) return
    loadingOlderForPreview = true
    try {
      // 基线取「当前 DOM 里实际渲染的缩略图数」，与下面 nextGallery 的来源保持一致；
      // 传入的 gallery 可能来自 store 全量（含尚未渲染进 DOM 的图片），直接用会误判「没有新增」。
      const baseLen = collectPreviewGallery().length || list.length
      const curSrc = previewData.src
      const curData = previewData.mediaData
      const deadline = Date.now() + PREVIEW_OLDER_DEADLINE_MS
      let last = { loaded: 0, exhausted: false }
      let nextGallery = null
      let curIdx = -1
      for (let attempt = 0; attempt < PREVIEW_OLDER_MAX_ATTEMPTS && Date.now() < deadline; attempt++) {
        last = await loadOlderImagesOnce()
        if (!previewData.show) return // 用户已关闭灯箱
        await nextTick()
        nextGallery = collectPreviewGallery()
        if (!nextGallery.length) break
        curIdx = nextGallery.findIndex((item) => item.src === curSrc || (curData && item.mediaData === curData))
        if (curIdx < 0) curIdx = Math.max(0, nextGallery.length - baseLen)
        if (last.exhausted) break
        // 有更早图片进 DOM 且当前图已不在第一张 → 可以左移；否则继续加载（这一页可能没有图片）
        if (nextGallery.length > baseLen && curIdx > 0) break
      }
      if (!nextGallery || !nextGallery.length || curIdx < 0) return
      previewData.gallery = nextGallery
      if (curIdx > 0) {
        const target = nextGallery[curIdx - 1]
        previewData.galleryIndex = curIdx - 1
        previewData.title = target.title || '图片'
        previewData.src = target.src || ''
        previewData.mediaData = target.mediaData || ''
        previewData.mediaMime = target.mediaMime || ''
        return
      }
      previewData.galleryIndex = 0
      // 只有确认「本地库与引擎都没有更早历史」才提示到最早；超时/仍有隐藏历史时不能误报
      if (last.exhausted) showToast('已到最早的图片', 'info')
    } finally {
      loadingOlderForPreview = false
    }
  }

  function onPreviewCopy() {
    if (!previewData.rawContent) return
    copyMsgContent(previewData.rawContent)
  }

  function onPreviewForward() {
    if (!previewData.rawContent) return
    previewData.show = false
    startForward(previewData.rawContent)
  }

  async function resolvePreviewImagePayload() {
    let data = previewData.mediaData || ''
    let mime = previewData.mediaMime || ''
    const src = previewData.src || ''
    if (!data && src.startsWith('data:')) {
      const m = src.match(/^data:([^;,]+);base64,(.*)$/)
      if (m) { mime = m[1]; data = m[2] }
    }
    if (!data && src) {
      if (hasCap('canProxyCrossOriginImage') && /^https?:\/\//i.test(src)) {
        try {
          const proxied = await engineImageProxy(src)
          if (proxied && proxied.ok && typeof proxied.dataUrl === 'string') {
            const m = proxied.dataUrl.match(/^data:([^;,]+);base64,(.*)$/)
            if (m) {
              mime = mime || m[1]
              data = m[2]
            }
          }
        } catch {}
      }
      if (!data) {
        const candidates = [src]
        for (const fetchUrl of candidates) {
          try {
            const res = await fetch(fetchUrl, { credentials: 'omit' })
            if (!res.ok) continue
            const blob = await res.blob()
            const bytes = new Uint8Array(await blob.arrayBuffer())
            let bin = ''
            const CHUNK = 0x8000
            for (let i = 0; i < bytes.length; i += CHUNK) {
              bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
            }
            data = btoa(bin)
            mime = mime || blob.type || 'image/png'
            if (data) break
          } catch {}
        }
      }
    }
    let ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg')
    if (!mime && src) {
      const m = src.split(/[?#]/)[0].match(/\.([a-zA-Z0-9]{2,5})$/)
      if (m) ext = m[1].toLowerCase()
    }
    const name = /\.(png|jpe?g|gif|webp|bmp|ico)$/i.test(previewData.title || '')
      ? previewData.title
      : `${previewData.title || '图片'}.${ext}`
    return { data, mime: mime || 'image/png', name, src }
  }

  async function onPreviewDownload() {
    if (previewData.type === 'image') {
      const { data, mime, name, src } = await resolvePreviewImagePayload()
      if (!data && src && /^https?:\/\//i.test(src) && typeof window.api?.downloadUrl === 'function') {
        const r = await window.api.downloadUrl(src, name)
        if (r?.success || r?.canceled) return
      }
      if (!data) {
        showToast('该图片无法下载（缺少原始数据）', 'warning')
        return
      }
      window.api.downloadFile(data, name, mime)
      return
    }
    if (!previewData.rawContent) return
    downloadMsgContent(previewData.rawContent)
  }

  async function onPreviewEdit() {
    if (previewData.type !== 'image') return
    const { data, mime, name } = await resolvePreviewImagePayload()
    previewData.show = false
    if (!data) {
      showToast('无法读取该图片内容，请先下载后在图片编辑器中打开', 'warning')
      return
    }
    const api = window.api || {}
    if (typeof api.getToolEntryUrl !== 'function') {
      showToast('当前客户端暂不支持在此打开图片编辑器', 'warning')
      return
    }
    try {
      const entry = await api.getToolEntryUrl('image')
      if (!entry || !entry.success || !entry.url) {
        showToast('请先在「工具」页下载安装「图片编辑」工具', 'info')
        openToolsPage?.()
        return
      }
      const event = { name: 'openImage', data: { data, mime, name } }
      if (typeof api.openToolWindow === 'function') {
        const res = await api.openToolWindow({
          id: 'image',
          name: '图片编辑',
          url: entry.url,
          event,
        })
        if (res && res.success === false) {
          showToast(res.error || '打开图片编辑器失败', 'error')
        }
        return
      }
      onOpenTool?.({
        remote: true,
        id: 'image',
        name: '图片编辑',
        url: entry.url,
        pendingEvent: event,
      })
    } catch (e) {
      showToast('打开图片编辑器失败：' + ((e && e.message) || e), 'error')
    }
  }

  return {
    forwardModalVisible,
    forwardMsgContent,
    forwardModalRef,
    imageSendPending,
    previewData,
    startForward,
    onForwardConfirm,
    closeForwardModal,
    onImageToolSend,
    onDropFile,
    sendPat,
    onPollVote,
    onReact,
    batchForward,
    onOpenPreview,
    onPreviewStep,
    onPreviewCopy,
    onPreviewForward,
    onPreviewDownload,
    onPreviewEdit,
  }
}
