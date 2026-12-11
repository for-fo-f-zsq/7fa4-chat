// ChatView 工作区编排单测：覆盖 useChatModals / useGlobalShortcuts / useGroupActions 的关键 UX 契约。
// 用法：node tests/unit/test-chat-workspace.mjs
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'

const win = new Window({ url: 'https://example.com/' })
for (const k of [
  'document', 'window', 'navigator', 'location', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Event',
  'HTMLElement', 'Element', 'SVGElement', 'Node', 'Document', 'ShadowRoot', 'DocumentFragment', 'Text', 'Comment',
]) {
  if (!(k in win)) continue
  const v = win[k]
  const target = typeof v === 'function' && /^[a-z]/.test(k) ? v.bind(win) : v
  try {
    globalThis[k] = target
  } catch {
    Object.defineProperty(globalThis, k, { value: target, writable: true, configurable: true })
  }
}

let mockRequests = []
let mockResponder = async () => ({ success: true })

globalThis.fetch = async (url, options = {}) => {
  const body = options.body ? JSON.parse(options.body) : null
  mockRequests.push({ url, method: options.method || 'GET', body })
  const json = await mockResponder(url, options, body)
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : '') },
    json: async () => json,
  }
}

globalThis.window.api = {
  androidExit: () => { mockRequests.push({ url: '__androidExit__' }) },
}

const { createApp, defineComponent, h, nextTick, reactive, ref } = await import('vue')
const { store } = await import('../../../src/renderer/src/store.js')
const { pushOverlay } = await import('../../../src/renderer/src/ui/overlayStack.js')
const { useChatModals } = await import('../../../src/renderer/src/composables/chat/useChatModals.js')
const { useGlobalShortcuts } = await import('../../../src/renderer/src/composables/chat/useGlobalShortcuts.js')
const { useGroupActions } = await import('../../../src/renderer/src/composables/chat/useGroupActions.js')

let passed = 0
function ok(name) {
  passed++
  console.log(`  ok   ${name}`)
}

// ---------- 1. useChatModals ----------
{
  store.users = { 42: { uid: 42, pinned: true, unread: 3 } }
  store.groups = { 7: { gid: 7, pinned: false, unread: 0 } }
  const modals = useChatModals()

  // 键盘触发右键菜单（clientX=0, clientY=0）时回退到目标元素中心点
  const fakeBtn = { getBoundingClientRect: () => ({ left: 100, top: 200, width: 40, height: 20 }) }
  let prevented = false
  modals.openTargetMenu(
    { clientX: 0, clientY: 0, target: fakeBtn, preventDefault: () => { prevented = true } },
    'user',
    42,
  )
  await nextTick()
  assert.equal(prevented, true)
  assert.equal(modals.modalState.targetMenu.show, true)
  assert.equal(modals.modalState.targetMenu.x, 120)
  assert.equal(modals.modalState.targetMenu.y, 210)
  assert.equal(modals.modalState.targetMenu.isPinned, true)
  assert.equal(modals.modalState.targetMenu.isUnread, true)

  modals.showAddFriendModal.value = true
  modals.addFriendInitialQuery.value = '10086'
  await nextTick()
  modals.showAddFriendModal.value = false
  await nextTick()
  assert.equal(modals.addFriendInitialQuery.value, '')
  ok('useChatModals: 键盘右键菜单坐标兜底与加好友弹窗重置')
}

// ---------- 2. useGlobalShortcuts ----------
{
  const isChatPage = ref(true)
  const hasActiveConvo = ref(true)
  const navPageType = ref('chat')
  const searchVisible = ref(true)
  const forwardModalVisible = ref(false)
  let closeForwardCalls = 0
  const groupModal = reactive({ show: false, groupId: null })
  const shortcutModal = ref(false)
  const targetMenu = reactive({ show: false })
  const groupActionMenu = reactive({ show: false })
  const userinfoModal = reactive({ show: false })
  const showCreateGroupModal = ref(false)
  const muteModalVisible = ref(false)
  const previewData = reactive({ show: false })
  const showAddFriendModal = ref(false)
  const switchedPages = []
  let backCalls = 0
  let multiExited = 0

  const inputFooterRef = ref({
    emojiVisible: false,
    mentionVisible: false,
    replyTo: { id: 99, content: 'hello' },
  })
  const messageListRef = ref({
    msgCtx: { show: false },
    exitMultiSelect: () => { store.multiSelectMode = false; multiExited++ },
  })
  const conversationListRef = ref({
    focusSearch: () => {},
    navigateConversation: () => {},
  })
  const searchPanelRef = ref({ focusInput: () => {} })

  let apiRef
  const Host = defineComponent({
    setup() {
      apiRef = useGlobalShortcuts({
        getSetting: () => ({}),
        isChatPage,
        getHasActiveConvo: () => hasActiveConvo.value,
        getNavPageType: () => navPageType.value,
        searchVisible,
        searchPanelRef,
        conversationListRef,
        inputFooterRef,
        messageListRef,
        forwardModalVisible,
        onCloseForwardModal: () => { forwardModalVisible.value = false; closeForwardCalls++ },
        groupModal,
        shortcutModal,
        targetMenu,
        groupActionMenu,
        userinfoModal,
        showCreateGroupModal,
        muteModalVisible,
        previewData,
        showAddFriendModal,
        switchPage: (p) => switchedPages.push(p),
        onBackFromChat: () => { backCalls++ },
        onOpenUserFromOnboarding: () => {},
      })
      apiRef.bindGlobalListeners()
      return () => h('div')
    },
  })
  const mountEl = document.createElement('div')
  document.body.appendChild(mountEl)
  const app = createApp(Host)
  app.mount(mountEl)

  // 2a. 中文输入法组合态 (isComposing) 按 Escape 绝不能清空 replyTo 或关闭搜索栏
  const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  Object.defineProperty(imeEsc, 'isComposing', { value: true })
  document.dispatchEvent(imeEsc)
  assert.equal(searchVisible.value, true)
  assert.deepEqual(inputFooterRef.value.replyTo, { id: 99, content: 'hello' })
  ok('useGlobalShortcuts: IME isComposing 期间忽略全局 Escape')

  // 2b. 子组件已 preventDefault 的 Escape 不应继续向下穿透
  const handledEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  handledEsc.preventDefault()
  document.dispatchEvent(handledEsc)
  assert.equal(searchVisible.value, true)
  assert.ok(inputFooterRef.value.replyTo)
  ok('useGlobalShortcuts: 尊重子层已处理的 defaultPrevented Escape')

  // 2c. ShortcutModal 打开时禁止全局快捷键劫持录制按键
  shortcutModal.value = true
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '3', ctrlKey: true, bubbles: true, cancelable: true }))
  assert.equal(switchedPages.length, 0)
  shortcutModal.value = false
  ok('useGlobalShortcuts: 快捷键设置弹窗开启时不劫持 Ctrl+数字')

  // 2d. Escape 逐层关闭栈：转发弹窗 -> 搜索面板 -> 引用回复
  forwardModalVisible.value = true
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  assert.equal(forwardModalVisible.value, false)
  assert.equal(closeForwardCalls, 1)
  assert.equal(searchVisible.value, true)

  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  assert.equal(searchVisible.value, false)
  assert.ok(inputFooterRef.value.replyTo)

  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  assert.equal(inputFooterRef.value.replyTo, null)
  ok('useGlobalShortcuts: Escape 逐层收起（转发弹窗 -> 搜索栏 -> 引用回复）')

  // 2e. Android 返回键先收起 overlayStack 顶层（如 Lightbox / Dialog），再收起多选，最后退出会话
  let lightboxClosed = false
  const disposeLightbox = pushOverlay({
    modal: true,
    onEscape: () => {
      lightboxClosed = true
      disposeLightbox()
      return true
    },
  })
  store.multiSelectMode = true
  previewData.show = true
  apiRef.onAndroidBack()
  assert.equal(lightboxClosed, true)
  assert.equal(previewData.show, true)
  assert.equal(backCalls, 0)

  apiRef.onAndroidBack()
  assert.equal(previewData.show, false)
  assert.equal(store.multiSelectMode, true)
  assert.equal(backCalls, 0)

  apiRef.onAndroidBack()
  assert.equal(store.multiSelectMode, false)
  assert.equal(multiExited, 1)
  assert.equal(backCalls, 0)

  apiRef.onAndroidBack()
  assert.equal(backCalls, 1)
  ok('useGlobalShortcuts: Android 返回键优先关闭顶层弹窗与多选，再退回列表')

  app.unmount()
  mountEl.remove()
}

// ---------- 3. useGroupActions ----------
{
  store.self = { uid: 1 }
  store.groups = {
    10: { gid: 10, name: '测试群', exited: false, blocked: false, users: [{ user_id: 1, type: 'Owner' }, { user_id: 2, type: 'Member' }] },
  }
  let selectedConvo = null
  let persistCalls = 0
  let refreshCalls = 0

  const ga = useGroupActions({
    getActiveGroupId: () => 10,
    onCloseGroupModal: () => {},
    onSelectConversation: (c) => { selectedConvo = c },
    onOpenUserInfo: () => {},
    onRefreshInfo: async () => { refreshCalls++ },
    onPersist: () => { persistCalls++ },
  })

  // 3a. 空白群名拦截
  mockRequests = []
  await ga.createGroup('   ')
  assert.equal(mockRequests.length, 0)

  // 3b. 新建群聊成功后刷新并自动进入新群
  mockResponder = async () => ({ success: true, group: { id: 88, title: '算法讨论群' } })
  await ga.createGroup('  算法讨论群  ')
  assert.equal(mockRequests.length, 1)
  assert.deepEqual(mockRequests[0].body, { type: 'setup', title: '算法讨论群' })
  assert.equal(refreshCalls, 1)
  assert.deepEqual(selectedConvo, { type: 'group', id: 88 })
  ok('useGroupActions: 新建群聊校验空白并自动跳转至新群')

  // 3c. 一键解除成员禁言（muteMinutes === 0）直接提交 mute=0，不弹输入框
  mockRequests = []
  mockResponder = async () => ({ success: true })
  ga.onGroupAction({ type: 'mute_member', targetId: 2, muteMinutes: 0 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(ga.muteModalVisible.value, false)
  assert.equal(mockRequests.length, 1)
  assert.equal(mockRequests[0].body.type, 'mute_member')
  assert.equal(mockRequests[0].body.mute, 0)
  ok('useGroupActions: muteMinutes=0 一键解除成员禁言')

  // 3d. 屏蔽与解除屏蔽触发持久化回调
  mockRequests = []
  await ga.blockGroupFromMenu(10)
  assert.equal(store.groups[10].exited, true)
  assert.equal(store.groups[10].blocked, true)
  assert.equal(persistCalls, 1)

  ga.unblockGroupFromMenu(10)
  assert.equal(store.groups[10].blocked, false)
  assert.equal(persistCalls, 2)
  ok('useGroupActions: 退出屏蔽与解除屏蔽触发即时落盘')
}

console.log(`\n[test-chat-workspace] 全部通过 (${passed} 项)`)
