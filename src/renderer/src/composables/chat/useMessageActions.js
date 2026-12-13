import { reactive, onUnmounted } from 'vue'
import { store } from '../../store.js'
import {
  parseMsgContent,
  renderMarkdown,
  compressBase64Image,
  copyMsgContent,
  downloadMsgContent,
  markVoiceHeard,
} from '../../utils.js'
import { showToast } from '../useToast.js'

let activeVoiceAudio = null
let activeVoiceEl = null

/**
 * 指针按下即开始把「只有 url」的附件预下载到本地缓存（files-cache/<serverId>/），
 * 这样紧接着的拖拽手势能直接命中缓存、拖出真实文件。
 */
const pendingFileCache = new WeakMap()

export function handleFilePointerDown(e) {
  const target = e?.target
  if (!target || typeof target.closest !== 'function') return null
  const fileEl = target.closest('.file-msg')
  if (!fileEl) return null
  const fileUrl = fileEl.dataset?.fileUrl || ''
  if (!fileUrl || fileEl.dataset?.fileB64 || fileEl.dataset?.cachedPath) return null
  if (pendingFileCache.has(fileEl)) return pendingFileCache.get(fileEl)
  if (typeof window === 'undefined' || typeof window.api?.cacheFileFromUrl !== 'function') return null
  fileEl.dataset.caching = '1'
  const p = Promise.resolve(window.api.cacheFileFromUrl(fileUrl, fileEl.dataset?.name || 'file', fileEl.dataset?.mime || ''))
    .then((r) => {
      delete fileEl.dataset.caching
      pendingFileCache.delete(fileEl)
      if (r && r.success && r.path) fileEl.dataset.cachedPath = r.path
      return r
    })
    .catch(() => {
      delete fileEl.dataset.caching
      pendingFileCache.delete(fileEl)
      return null
    })
  pendingFileCache.set(fileEl, p)
  return p
}

/**
 * 处理文件消息卡片（.file-msg）的拖出保存：
 * 桌面端调用 window.api.startFileDrag({ name, dataB64 })（url 型附件走已缓存的绝对路径）；
 * 网页端设置 DataTransfer DownloadURL；
 * 内嵌图片预览（.msg-img / .chat-image / .sticker-msg / img）不误触发。
 */
export function handleFileDragStart(e) {
  if (!e || store.multiSelectMode) return false
  const rawTarget = e.target
  const target = rawTarget?.nodeType === 3 ? rawTarget.parentElement : rawTarget
  if (!target || typeof target.closest !== 'function') return false
  if (target.closest('.msg-img, .chat-image, .sticker-msg, img')) return false
  const fileEl = target.closest('.file-msg')
  if (!fileEl) return false
  const dataB64 = fileEl.dataset?.fileB64 || ''
  const name = fileEl.dataset?.name || 'download'
  const mime = fileEl.dataset?.mime || 'application/octet-stream'

  if (!dataB64) {
    const fileUrl = fileEl.dataset?.fileUrl || ''
    if (!fileUrl) return false
    const cachedPath = fileEl.dataset?.cachedPath || ''
    if (cachedPath && typeof window !== 'undefined' && typeof window.api?.startFileDrag === 'function') {
      e.preventDefault()
      try {
        Promise.resolve(window.api.startFileDrag({ path: cachedPath, name })).catch(() => {})
      } catch {}
      return true
    }
    // 还没进缓存：等待缓存完成（上限 2.5s）后立即触发拖出，减少二次拖动
    e.preventDefault()
    const cachePromise = handleFilePointerDown({ target: fileEl })
    if (cachePromise && typeof window !== 'undefined' && typeof window.api?.startFileDrag === 'function') {
      const timeout = new Promise((resolve) => setTimeout(() => resolve({ _timeout: true }), 2500))
      Promise.race([cachePromise, timeout]).then((r) => {
        if (r && r.success && r.path) {
          Promise.resolve(window.api.startFileDrag({ path: r.path, name })).catch(() => {})
        } else {
          showToast('文件正在缓存，请稍后再拖一次即可拖出', 'info')
        }
      }).catch(() => {
        showToast('文件正在缓存，请稍后再拖一次即可拖出', 'info')
      })
    } else {
      showToast('文件正在缓存，稍后再拖一次即可拖出', 'info')
    }
    return true
  }
  if (typeof window !== 'undefined' && typeof window.api?.startFileDrag === 'function') {
    e.preventDefault()
    try {
      Promise.resolve(window.api.startFileDrag({ name, dataB64 })).catch(() => {})
    } catch {}
    return true
  }

  if (e.dataTransfer && typeof e.dataTransfer.setData === 'function') {
    const safeMime = mime || 'application/octet-stream'
    const safeName = String(name).replace(/:/g, '_')
    const dataUrl = `data:${safeMime};base64,${dataB64}`
    try {
      e.dataTransfer.effectAllowed = 'copy'
      e.dataTransfer.setData('DownloadURL', `${safeMime}:${safeName}:${dataUrl}`)
    } catch {}
    return true
  }
  return false
}

/**
 * 给一块已经渲染好的 Markdown DOM（一条气泡的 .bubble-content）补上「复制代码」按钮。
 *
 * 为什么不再是 onUpdated 里的全列表扫描：
 * 老实现挂在 useMessageActions 的 onUpdated 上，每次**任何**更新都对整片消息区跑
 * `querySelectorAll('pre:not(.code-copy-injected)')`，然后在更新钩子里 insertBefore /
 * appendChild 建节点 —— 这是「更新后写 DOM」，强制同步重排；写进去的新节点又会喂给
 * useMessageScroll 的 MutationObserver/ResizeObserver，触发一次 layout 读，
 * 形成「写→读→写」连锁，而且每次更新都要为几百个 <pre> 生成一次选择器匹配。
 *
 * 现在改成渲染侧钩子：MessageBubble 在 v-html 落地后（onMounted / displayHtml 变化后
 * 的 post flush）对自己的根节点调一次，作用域从「整个消息区」缩到「这一条气泡」，
 * 次数从「每次更新 × 全部代码块」降到「每块代码一次」，且只在有 pre 的气泡上发生。
 * 保留 .code-copy-injected 幂等标记：同一个节点重复调用是零成本的。
 *
 * @param {Element|null} root 气泡内容根节点
 */
export function decorateCodeBlocks(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return
  const pres = root.querySelectorAll('pre:not(.code-copy-injected)')
  if (!pres.length) return
  for (const pre of pres) {
    pre.classList.add('code-copy-injected')
    if (!pre.parentNode) continue
    const wrap = document.createElement('div')
    wrap.className = 'code-block-wrap'
    pre.parentNode.insertBefore(wrap, pre)
    wrap.appendChild(pre)
    const btn = document.createElement('button')
    btn.className = 'code-copy-btn'
    btn.innerHTML = '<i class="fas fa-copy"></i> 复制'
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const code = pre.querySelector('code')
      const text = code ? code.textContent : pre.textContent
      await window.api.clipboardWriteText(text)
      btn.innerHTML = '<i class="fas fa-check"></i> 已复制'
      setTimeout(() => { btn.innerHTML = '<i class="fas fa-copy"></i> 复制' }, 1500)
    })
    wrap.appendChild(btn)
  }
}

/**
 * 消息右键菜单、多选、代码块复制按钮注入及点击事件代理（预览/链接/提及/引用）。
 */
export function useMessageActions({
  messageAreaEl,
  selfUid,
  onForward,
  onOpenPreview,
  onOpenUserInfo,
  onSendPat,
  onJumpToMessage,
}) {
  const msgCtx = reactive({
    show: false,
    x: 0,
    y: 0,
    msgId: null,
    msgContent: '',
    canDownload: false,
    canCollect: false,
    isOwn: false,
  })

  let avatarClickTimer = null
  onUnmounted(() => {
    if (avatarClickTimer) clearTimeout(avatarClickTimer)
  })

  function onAvatarSingleClick(uid) {
    clearTimeout(avatarClickTimer)
    avatarClickTimer = setTimeout(() => {
      avatarClickTimer = null
      if (uid != null) onOpenUserInfo(Number(uid))
    }, 250)
  }

  function onAvatarDoubleClick(uid) {
    clearTimeout(avatarClickTimer)
    avatarClickTimer = null
    if (uid != null) onSendPat(Number(uid))
  }

  /**
   * 保留这个名字做兼容：老调用点（或外部代码）仍可手动触发一次注入，
   * 但现在只扫一遍、且不再挂在 onUpdated 上（见文件顶部 decorateCodeBlocks 注释）。
   * 渲染路径由 MessageBubble 自己按气泡调用，不依赖消息区整片扫描。
   */
  function injectCodeCopyButtons() {
    decorateCodeBlocks(messageAreaEl.value)
  }

  function isPatMsg(msg) {
    const obj = parseMsgContent(msg.content)
    return !!(obj && obj.type === 'pat')
  }

  function enterMultiSelect() {
    msgCtx.show = false
    store.multiSelectMode = true
    store.selectedMsgIds = []
  }

  function exitMultiSelect() {
    store.multiSelectMode = false
    store.selectedMsgIds = []
  }

  function toggleMsgSelect(msgId) {
    const idx = store.selectedMsgIds.indexOf(msgId)
    if (idx >= 0) store.selectedMsgIds.splice(idx, 1)
    else store.selectedMsgIds.push(msgId)
  }

  function onMsgMenu(e, msg) {
    e.preventDefault()
    const obj = parseMsgContent(msg.content)
    if (obj && obj.type === 'pat') return
    const isFile = obj && obj.type === 'file'
    const isSticker = obj && obj.type === 'sticker'
    const isImage = isFile && /^image\//.test(obj.mime || '')
    msgCtx.show = false
    msgCtx.x = e.clientX
    msgCtx.y = e.clientY
    msgCtx.msgId = msg.id
    msgCtx.msgContent = msg.content
    const cachedEl = e.currentTarget?.querySelector?.('[data-cached-path]')
      || e.target?.closest?.('.bubble')?.querySelector?.('[data-cached-path]')
    const cachedPath = cachedEl?.dataset?.cachedPath || ''
    msgCtx.canDownload = !!(isFile || isSticker)
    msgCtx.canOpenFolder = !!(cachedPath && typeof window.api?.showItemInFolder === 'function')
    msgCtx.cachedPath = cachedPath
    msgCtx.canCollect = !!(isSticker || isImage)
    msgCtx.isOwn = msg.sender == selfUid()
    setTimeout(() => { msgCtx.show = true }, 1)
  }

  async function copyMsg() {
    const content = msgCtx.msgContent
    msgCtx.show = false
    await copyMsgContent(content)
    showToast('已复制到剪贴板', 'success')
  }

  function downloadMsg() {
    downloadMsgContent(msgCtx.msgContent)
    msgCtx.show = false
  }

  function openFolderMsg() {
    const p = msgCtx.cachedPath
    msgCtx.show = false
    if (p && typeof window.api?.showItemInFolder === 'function') {
      window.api.showItemInFolder(p)
    }
  }

  async function collectMsg() {
    const obj = parseMsgContent(msgCtx.msgContent)
    msgCtx.show = false
    if (!obj || !obj.data || !obj.mime) return
    const isSticker = obj.type === 'sticker'
    const isImage = obj.type === 'file' && /^image\//.test(obj.mime)
    if (!isSticker && !isImage) return
    if (!store.stickers.some((s) => s.name === obj.name)) {
      let data = obj.data
      let mime = obj.mime
      if (!/^image\/gif$/i.test(mime)) {
        const r = await compressBase64Image(data, mime)
        if (r) { data = r.data; mime = 'image/jpeg' }
      }
      store.stickers.push({ name: obj.name || '表情', data, mime })
      showToast('已添加到自定义表情', 'success')
    } else {
      showToast('该表情已在收藏中', 'info')
    }
  }

  function startForward() {
    onForward(msgCtx.msgContent)
    msgCtx.show = false
  }

  function openPreview(obj) {
    if (obj.type === 'image') {
      const rawData = typeof obj.data === 'string' ? obj.data : ''
      const src = rawData && /^data:/i.test(rawData)
        ? rawData
        : (rawData && obj.mime && !/^(blob:|https?:)/i.test(rawData)
          ? `data:${obj.mime};base64,${rawData}`
          : (obj.src || ''))
      const cleanMediaData = rawData && !/^(data:|blob:|https?:)/i.test(rawData) ? rawData : ''
      onOpenPreview({
        type: 'image',
        title: obj.name || '图片预览',
        src,
        text: '',
        mediaData: cleanMediaData,
        mediaMime: obj.mime || '',
        gallery: Array.isArray(obj.gallery) ? obj.gallery : [],
        galleryIndex: Number.isInteger(obj.galleryIndex) ? obj.galleryIndex : -1,
      })
      return
    }
    if (obj.type === 'file' && obj.data) {
      if (/^image\//.test(obj.mime || '')) {
        onOpenPreview({
          type: 'image',
          title: obj.name || '图片预览',
          src: `data:${obj.mime};base64,${obj.data}`,
          text: '',
          mediaData: obj.data,
          mediaMime: obj.mime || '',
        })
      } else if (typeof window.api?.openDownloadedFile === 'function') {
        window.api.openDownloadedFile(obj.data, obj.name || 'download', obj.mime).then((res) => {
          if (res && !res.success && res.error) {
            showToast(`打开文件失败：${res.error}`, 'error')
          }
        }).catch(() => {})
      } else {
        window.api.downloadFile(obj.data, obj.name || 'download', obj.mime)
      }
      return
    }
    onOpenPreview({ type: 'error', title: '', src: '', text: '' })
  }

  function onMessageAreaClick(e) {
    if (store.multiSelectMode) {
      const row = e.target.closest('.msg-row')
      if (row) {
        const msgId = Number(row.dataset.msgId)
        const msg = store.messages[msgId]
        if (msgId && msg && !isPatMsg(msg)) toggleMsgSelect(msgId)
      }
      return
    }
    const a = e.target.closest('a[href]')
    if (a) {
      e.preventDefault()
      e.stopPropagation()
      window.api.openExternal(a.href)
      return
    }
    const mentionEl = e.target.closest('.mention-tag')
    if (mentionEl) {
      const uid = mentionEl.dataset.uid
      if (uid && uid !== 'all') onOpenUserInfo(Number(uid))
      return
    }
    const patUserEl = e.target.closest('.pat-user')
    if (patUserEl) {
      const uid = patUserEl.dataset.uid
      if (uid) onOpenUserInfo(Number(uid))
      return
    }
    const replyEl = e.target.closest('.reply-quote')
    if (replyEl) {
      const msgId = Number(replyEl.dataset.replyId)
      if (msgId) onJumpToMessage(msgId)
      return
    }
    const audioEl = e.target.closest('.audio-msg')
    if (audioEl) {
      e.preventDefault()
      e.stopPropagation()
      const src = audioEl.dataset.audioSrc
      if (!src) return
      if (audioEl.dataset.audioId) {
        markVoiceHeard(audioEl.dataset.audioId)
      }
      audioEl.classList.remove('is-unheard')
      if (activeVoiceEl === audioEl && activeVoiceAudio) {
        activeVoiceAudio.pause()
        activeVoiceAudio.currentTime = 0
        audioEl.classList.remove('is-playing')
        activeVoiceAudio = null
        activeVoiceEl = null
        return
      }
      if (activeVoiceAudio) {
        try { activeVoiceAudio.pause() } catch {}
        activeVoiceEl?.classList.remove('is-playing')
      }
      const audio = new Audio(src)
      activeVoiceAudio = audio
      activeVoiceEl = audioEl
      audioEl.classList.add('is-playing')
      const cleanup = () => {
        audioEl.classList.remove('is-playing')
        if (activeVoiceAudio === audio) {
          activeVoiceAudio = null
          activeVoiceEl = null
        }
      }
      audio.addEventListener('ended', cleanup)
      audio.addEventListener('error', cleanup)
      audio.play().catch(cleanup)
      return
    }
    const fileEl = e.target.closest('.file-msg')
    if (fileEl) {
      e.preventDefault()
      e.stopPropagation()
      const fileUrl = fileEl.dataset.fileUrl || ''
      const fileB64 = fileEl.dataset.fileB64 || ''
      if (!fileB64 && fileUrl) {
        if (typeof window.api?.openFileFromUrl === 'function') {
          window.api.openFileFromUrl(fileUrl, fileEl.dataset.name || 'file', fileEl.dataset.mime || '').then((r) => {
            if (r && r.success && r.path) {
              fileEl.dataset.cachedPath = r.path
              if (r.revealed && r.message) showToast(r.message, 'info')
            } else if (r && !r.success) showToast(r.error || '打开文件失败', 'error')
          })
        } else {
          window.api.openExternal(fileUrl)
        }
        return
      }
      openPreview({ type: 'file', data: fileB64, name: fileEl.dataset.name, mime: fileEl.dataset.mime })
      return
    }
    const imgEl = e.target.closest('.chat-image')
    if (imgEl) {
      e.preventDefault()
      e.stopPropagation()
      const src = imgEl.src
      const chatImgs = messageAreaEl?.value
        ? Array.from(messageAreaEl.value.querySelectorAll('.chat-image'))
        : [imgEl]
      const gallery = chatImgs.map((el) => {
        const elSrc = el.src
        const elMedia = el.dataset.media || ''
        return {
          type: 'image',
          title: '图片',
          src: elSrc,
          mediaData: elSrc.startsWith('blob:') || /^(data:|blob:|https?:)/i.test(elMedia) ? '' : elMedia,
          mediaMime: el.dataset.mime || '',
        }
      })
      const galleryIndex = Math.max(0, chatImgs.indexOf(imgEl))
      const rawMedia = imgEl.dataset.media || ''
      openPreview({
        type: 'image',
        src,
        name: imgEl.dataset.name || '图片',
        data: src.startsWith('blob:') || /^(data:|blob:|https?:)/i.test(rawMedia) ? '' : rawMedia,
        mime: imgEl.dataset.mime,
        gallery,
        galleryIndex,
      })
      return
    }
    const stickerEl = e.target.closest('.sticker-msg img')
    if (stickerEl) {
      e.preventDefault()
      e.stopPropagation()
      const src = stickerEl.src
      const rawMedia = stickerEl.dataset.media || ''
      openPreview({
        type: 'image',
        src,
        name: '表情',
        data: src.startsWith('blob:') || /^(data:|blob:|https?:)/i.test(rawMedia) ? '' : rawMedia,
        mime: stickerEl.dataset.mime,
      })
    }
  }

  function onMessageAreaDragStart(e) {
    return handleFileDragStart(e)
  }

  return {
    msgCtx,
    onAvatarSingleClick,
    onAvatarDoubleClick,
    isPatMsg,
    enterMultiSelect,
    exitMultiSelect,
    toggleMsgSelect,
    onMsgMenu,
    copyMsg,
    downloadMsg,
    openFolderMsg,
    collectMsg,
    startForward,
    onMessageAreaClick,
    onMessageAreaDragStart,
  }
}
