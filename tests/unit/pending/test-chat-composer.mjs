// 聊天输入区全链路单测（Direction 2 - chat-composer）：
//   1) 契约完整性：InputFooter defineExpose / props / emits、MsgMenu、MessageMultiSelectBar
//   2) IME 输入法合成保护（isComposing / keyCode===229）：InputFooter、MentionPopup、PollComposerModal
//   3) 会话级草稿持久化：text + pendingFiles + replyTo + msgFmt（含 onSelectConversation 同步置空竞争保护、旧版字符串/对象兼容）
//   4) 引用摘要格式化（formatReplySummary）：poll / 图片附件 / 普通文件 / 表情贴纸 / 拍一拍 / 多行文本
//   5) 长度限制预检、字符计数器、发送态焦点保持、发送失败一键重试
//   6) 粘贴与拖拽附件体验：超大文件拦截（编码前拦截）、Word/Excel 富文本粘贴不误吞、图片预览元数据透传
//   7) @提及自动补全：拼音/姓名/备注/用户名/UID 匹配、@所有人智能显隐、上下循环 + scrollIntoView + Tab/Enter/Esc 隔离
//   8) EmojiPicker 最近使用/搜索回车/Esc 逐级关闭 & PollComposerModal 选项去重/开放题/截止时间校验
//
//   node tests/unit/test-chat-composer.mjs
import { Window } from 'happy-dom'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, compileScript } from '@vue/compiler-sfc'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

const win = new Window({ url: 'https://example.com/' })
const NEEDED = [
  'document', 'window', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage', 'screen',
  'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame',
  'HTMLElement', 'Element', 'Node', 'NodeFilter', 'EventTarget', 'Event', 'CustomEvent',
  'KeyboardEvent', 'MouseEvent', 'ClipboardEvent', 'DragEvent', 'InputEvent', 'CompositionEvent',
  'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
  'Document', 'ShadowRoot', 'DocumentFragment', 'Text', 'Comment', 'Range', 'Selection',
  'DOMParser', 'XMLSerializer', 'AbortController', 'DataTransfer', 'File', 'FileReader', 'Blob', 'Image',
  'SVGElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLDivElement', 'HTMLImageElement',
  'HTMLSelectElement', 'HTMLButtonElement', 'HTMLAnchorElement', 'HTMLCanvasElement',
]
for (const k of NEEDED) {
  if (!(k in win)) continue
  const v = win[k]
  const isMethod = typeof v === 'function' && /^[a-z]/.test(k)
  const target = isMethod ? v.bind(win) : v
  try {
    globalThis[k] = target
  } catch {
    try { Object.defineProperty(globalThis, k, { value: target, writable: true, configurable: true }) } catch {}
  }
}

const vueSfc = {
  name: 'vue-sfc',
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8')
      const { descriptor, errors } = parse(source, { filename: args.path })
      if (errors.length) return { errors: errors.map((e) => ({ text: String(e.message || e) })) }
      const id = 'c' + Math.abs(args.path.split('').reduce((a, c) => a + c.charCodeAt(0), 0)).toString(36)
      const compiled = compileScript(descriptor, { id, inlineTemplate: true })
      return { contents: compiled.content, loader: 'js', resolveDir: path.dirname(args.path) }
    })
  },
}

const outfile = path.join(os.tmpdir(), `chat-composer-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: `
      export { default as InputFooter } from './src/renderer/src/components/chat/InputFooter.vue'
      export { default as EmojiPicker } from './src/renderer/src/components/chat/EmojiPicker.vue'
      export { default as MentionPopup } from './src/renderer/src/components/chat/MentionPopup.vue'
      export { default as PendingAttachmentsBar } from './src/renderer/src/components/chat/PendingAttachmentsBar.vue'
      export { default as PollComposerModal } from './src/renderer/src/components/chat/PollComposerModal.vue'
      export { default as ReplyQuoteBar } from './src/renderer/src/components/chat/ReplyQuoteBar.vue'
      export { default as MessageMultiSelectBar } from './src/renderer/src/components/chat/MessageMultiSelectBar.vue'
      export { default as MsgMenu } from './src/renderer/src/components/chat/MsgMenu.vue'
      export { createApp, nextTick, reactive, ref, h, defineComponent } from 'vue'
      export { store } from './src/renderer/src/store.js'
      export { makePollContent } from './src/renderer/src/utils.js'
    `,
    resolveDir: ROOT,
    sourcefile: 'composer-test-entry.js',
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile,
  alias: { '@': path.join(ROOT, 'src/renderer/src') },
  plugins: [vueSfc],
  loader: { '.css': 'empty' },
  define: {
    'process.env.NODE_ENV': '"development"',
    'import.meta.env.DEV': 'true',
    'import.meta.env.PROD': 'false',
    'import.meta.env.MODE': '"development"',
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
  logLevel: 'silent',
})

const {
  InputFooter,
  EmojiPicker,
  PollComposerModal,
  MessageMultiSelectBar,
  MsgMenu,
  createApp,
  nextTick,
  reactive,
  ref,
  h,
  defineComponent,
  store,
  makePollContent,
} = await import(pathToFileURL(outfile).href)
try { fs.rmSync(outfile, { force: true }) } catch {}

// 初始化基础 store 数据
store.self = { uid: 1, username: 'me', nickname: '我', realname: '测试员' }
store.users = {
  101: { uid: 101, username: 'zhangsan', nickname: '小张', realname: '张三', pinyin: 'zhangsan', note: '', watcher: true, message_ids: [] },
  102: { uid: 102, username: 'lisi', nickname: '阿四', realname: '李四', pinyin: 'lisi', note: '班长', watcher: true, message_ids: [] },
  103: { uid: 103, username: 'wangwu', nickname: '老王', realname: '王五', pinyin: 'wangwu', note: '', watcher: true, message_ids: [] },
}
store.groups = {
  1: { gid: 1, name: '一班群', message_ids: [], users: [{ user_id: 101 }, { user_id: 102 }, { user_id: 103 }] },
  2: { gid: 2, name: '二班群', message_ids: [], users: [{ user_id: 101 }] },
}
store.drafts = {}
store.stickers = []
store.setting = { shortcuts: { sendMessage: 'enter' } }
store.tokenLimit = { length_limit: 102400, count_limit: 10, time_limit: 600 }

let downloadedFiles = []
win.api = globalThis.window.api = {
  downloadFile: (data, name, mime) => downloadedFiles.push({ data, name, mime }),
  selectFile: async () => ({ success: false }),
  selectImage: async () => ({ success: false }),
  launchCamera: async () => ({ success: false, canceled: true }),
  cancelCamera: async () => {},
}

let fetchMode = 'ok'
let fetchCalls = []
let msgSeq = 1000
globalThis.fetch = async (url, opts = {}) => {
  fetchCalls.push({ url, opts })
  if (fetchMode === 'fail') throw new Error('network-down')
  if (fetchMode === 'server-err') {
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ success: false, err: { message: '发言过于频繁' } }),
    }
  }
  const reqBody = opts.body ? JSON.parse(opts.body) : {}
  const id = ++msgSeq
  return {
    ok: true,
    headers: { get: () => 'application/json' },
    json: async () => ({
      success: true,
      chat: { id, sender_id: 1, send_time: Math.floor(Date.now() / 1000), content: reqBody.content || 'x' },
      remain_token_count: 8,
      used_token_count: 2,
    }),
  }
}

const results = []
function chk(name, cond, detail = '') { results.push([name, !!cond, detail]) }
const tick = () => new Promise((r) => setTimeout(r, 0))
const flush = async (n = 4) => { for (let i = 0; i < n; i++) { await nextTick(); await tick() } }

function dispatchKey(el, keyName, { isComposing = false, keyCode, ...mods } = {}) {
  const ev = new win.KeyboardEvent('keydown', {
    key: keyName,
    bubbles: true,
    cancelable: true,
    isComposing,
    ...mods,
  })
  if (keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: keyCode, configurable: true })
  }
  if (isComposing && !ev.isComposing) {
    Object.defineProperty(ev, 'isComposing', { value: true, configurable: true })
  }
  el.dispatchEvent(ev)
  return ev
}

function typeInto(ta, value, caret = value.length) {
  ta.value = value
  try {
    ta.selectionStart = ta.selectionEnd = caret
  } catch {}
  ta.dispatchEvent(new win.Event('input', { bubbles: true }))
}

async function mountFooterHost({ pageType = 'group', pageId = 1, keyed = false } = {}) {
  const root = win.document.createElement('div')
  win.document.body.appendChild(root)
  const footerRef = ref(null)
  const previews = []
  const state = reactive({ pageType, pageId, inputDisabled: false })
  const Host = defineComponent({
    setup: () => () => h(
      'div',
      keyed ? { key: `${state.pageType}:${state.pageId}` } : {},
      [
        h(InputFooter, {
          ref: footerRef,
          pageType: state.pageType,
          pageId: state.pageId,
          targetUser: state.pageType === 'user' ? store.users[state.pageId] : null,
          targetGroup: state.pageType === 'group' ? store.groups[state.pageId] : null,
          inputDisabled: state.inputDisabled,
          onOpenPreview: (p) => previews.push(p),
        }),
      ],
    ),
  })
  const app = createApp(Host)
  app.mount(root)
  await flush()
  return {
    root,
    app,
    state,
    footerRef,
    previews,
    get editor() { return root.querySelector('textarea.input-editor') },
    unmount() { app.unmount(); root.remove() },
  }
}

// =========================================================================
// 1. 契约完整性（InputFooter defineExpose + MessageMultiSelectBar + MsgMenu）
// =========================================================================
{
  const h1 = await mountFooterHost()
  const exposed = h1.footerRef.value
  const expectedKeys = [
    'inputEl', 'focus', 'mentionVisible', 'emojiVisible', 'replyTo',
    'sending', 'errorMessage', 'tokenInfo', 'startReply', 'pendingFiles',
  ]
  chk(
    '契约：InputFooter defineExpose 完整保留全部 10 个公开成员',
    expectedKeys.every((k) => k in exposed),
    expectedKeys.filter((k) => !(k in exposed)).join(','),
  )

  // MessageMultiSelectBar 契约验证
  const msRoot = win.document.createElement('div')
  win.document.body.appendChild(msRoot)
  const msEvents = []
  const msState = reactive({ visible: true, count: 3 })
  const msApp = createApp(defineComponent({
    setup: () => () => h(MessageMultiSelectBar, {
      visible: msState.visible,
      count: msState.count,
      onBatchForward: () => msEvents.push('batchForward'),
      onExit: () => msEvents.push('exit'),
    }),
  }))
  msApp.mount(msRoot)
  await flush()
  chk('契约：MessageMultiSelectBar 展示已选条数', msRoot.textContent.includes('已选 3 条'))
  const msBtns = msRoot.querySelectorAll('button')
  msBtns[0].click()
  msBtns[1].click()
  await flush()
  chk('契约：MessageMultiSelectBar 触发 batchForward 与 exit 事件', msEvents.join(',') === 'batchForward,exit')
  msApp.unmount()
  msRoot.remove()

  // MsgMenu 契约验证
  const menuRoot = win.document.createElement('div')
  win.document.body.appendChild(menuRoot)
  const menuEvents = []
  const menuApp = createApp(defineComponent({
    setup: () => () => h(MsgMenu, {
      visible: true,
      x: 100,
      y: 120,
      canDownload: true,
      canCollect: true,
      isOwn: true,
      onReply: () => menuEvents.push('reply'),
      onCopy: () => menuEvents.push('copy'),
      onForward: () => menuEvents.push('forward'),
      onCollect: () => menuEvents.push('collect'),
      onDownload: () => menuEvents.push('download'),
      onMultiselect: () => menuEvents.push('multiselect'),
      onClose: () => menuEvents.push('close'),
    }),
  }))
  menuApp.mount(menuRoot)
  await flush()
  const menuItems = win.document.body.querySelectorAll('.ui-menu .ui-menu__item')
  chk('契约：MsgMenu 渲染全部 6 个操作项（含添加表情与下载）', menuItems.length === 6, String(menuItems.length))
  menuItems[0]?.click()
  await flush()
  chk('契约：MsgMenu 点击触发 reply 事件', menuEvents.includes('reply'))
  menuApp.unmount()
  menuRoot.remove()

  h1.unmount()
}

// =========================================================================
// 2. IME 输入法合成保护（isComposing / keyCode === 229）
// =========================================================================
{
  fetchCalls = []
  const h2 = await mountFooterHost()
  typeInto(h2.editor, '你好世界')
  await flush()

  dispatchKey(h2.editor, 'Enter', { isComposing: true })
  await flush()
  chk('IME：isComposing=true 时按 Enter 不会误发送消息', fetchCalls.length === 0 && h2.editor.value === '你好世界')

  dispatchKey(h2.editor, 'Enter', { keyCode: 229 })
  await flush()
  chk('IME：keyCode=229 时按 Enter 不会误发送消息', fetchCalls.length === 0 && h2.editor.value === '你好世界')

  // @提及弹窗打开时的 IME 保护
  typeInto(h2.editor, '@z', 2)
  await flush()
  chk('IME：输入 @z 弹出候选窗', h2.footerRef.value.mentionVisible === true)
  dispatchKey(h2.editor, 'Enter', { isComposing: true })
  dispatchKey(h2.editor, 'ArrowDown', { keyCode: 229 })
  await flush()
  chk('IME：候选窗打开时合成态 Enter/ArrowDown 不劫持候选也不上屏', h2.editor.value === '@z' && h2.footerRef.value.mentionVisible === true)

  // 结束合成后按普通 Enter：先选候选，再按 Enter 才发送
  dispatchKey(h2.editor, 'Enter')
  await flush()
  chk('IME：合成结束后 Enter 正常选中 @101', h2.editor.value === '@101 ')
  dispatchKey(h2.editor, 'Enter')
  await flush(6)
  chk('IME：再次普通 Enter 正常发送消息', fetchCalls.length === 1 && h2.editor.value === '')

  h2.unmount()
}

// =========================================================================
// 3. 会话级草稿持久化（text + files + replyTo + msgFmt）与切换时序保护
// =========================================================================
{
  store.drafts = {}
  // 3a. 同一 InputFooter 实例切换会话 + 模拟 useChatNavigation 同步置空 replyTo
  const h3 = await mountFooterHost({ pageType: 'group', pageId: 1, keyed: false })
  typeInto(h3.editor, '群1未发完的话')
  h3.footerRef.value.startReply({ id: 501, content: JSON.stringify({ type: 'text', content: '原消息A' }) })
  // 切换格式为纯文本 txt
  const segBtns = h3.root.querySelectorAll('.fmt-toggle button')
  segBtns[0]?.click() // 'txt'
  await flush()

  chk('草稿：store.drafts[key] 始终保持 String 类型（兼容会话列表预览）', typeof store.drafts['group_1'] === 'string')

  // 先预设 group_2 的草稿（带引用与 md 格式）
  store.drafts['group_2'] = '群2草稿'
  store.drafts['group_2_meta'] = {
    text: '群2草稿',
    replyTo: { id: 602, content: '原消息B' },
    fmt: 'md',
    preview: '群2草稿',
  }

  // 严格复刻 useChatNavigation.onSelectConversation 第 149-155 行的同步时序！
  h3.state.pageType = 'group'
  h3.state.pageId = 2
  h3.footerRef.value.replyTo = null
  h3.footerRef.value.errorMessage = ''
  await flush()

  chk('草稿时序：切到群2后恢复群2文本草稿', h3.editor.value === '群2草稿', h3.editor.value)
  chk('草稿时序：onSelectConversation 同步置空不冲掉群2恢复的 replyTo', h3.footerRef.value.replyTo?.id === 602, JSON.stringify(h3.footerRef.value.replyTo))

  // 切回群1（同样带同步 replyTo = null）
  h3.state.pageType = 'group'
  h3.state.pageId = 1
  h3.footerRef.value.replyTo = null
  await flush()

  chk('草稿时序：切回群1恢复原文本', h3.editor.value === '群1未发完的话', h3.editor.value)
  chk('草稿时序：切回群1恢复原 replyTo（未被切换置空抹除）', h3.footerRef.value.replyTo?.id === 501, JSON.stringify(h3.footerRef.value.replyTo))
  // 验证纯文本模式恢复：预览应渲染 .plain-msg
  h3.root.querySelector('.preview-btn')?.click()
  await flush()
  chk('草稿：切回群1恢复纯文本 txt 模式（预览走 .plain-msg）', !!h3.root.querySelector('.input-preview-content .plain-msg'))

  // 点击 ReplyQuoteBar 关闭按钮：应当立即清除当前会话的 replyTo 草稿
  h3.root.querySelector('.reply-bar-close')?.click()
  await flush()
  chk('草稿：点击取消引用按钮清除当前 replyTo 及草稿引用', h3.footerRef.value.replyTo === null && store.drafts['group_1_meta']?.replyTo === null)

  h3.unmount()

  // 3b. ChatView 风格 `:key="chatKey"` 销毁重建模式下的同步置空保护
  store.drafts = {}
  const h3k = await mountFooterHost({ pageType: 'group', pageId: 1, keyed: true })
  h3k.footerRef.value.startReply({ id: 777, content: '被引用消息' })
  await flush()
  chk('草稿（仅引用无正文）：store.drafts[key] 生成 💬 引用预览', store.drafts['group_1'] === '💬 被引用消息', store.drafts['group_1'])

  // 模拟 ChatView `:key="chatKey"` 切换 + 同步置空旧实例 replyTo
  h3k.state.pageType = 'group'
  h3k.state.pageId = 2
  h3k.footerRef.value.replyTo = null
  await flush()
  chk('草稿（keyed 重建）：切到群2后新实例无引用', h3k.footerRef.value.replyTo === null)

  h3k.state.pageType = 'group'
  h3k.state.pageId = 1
  h3k.footerRef.value.replyTo = null
  await flush()
  chk('草稿（keyed 重建）：切回群1完整恢复引用且输入框不混入预览前缀', h3k.footerRef.value.replyTo?.id === 777 && h3k.editor.value === '')

  // 模拟当前会话按 Escape 外部置空 replyTo = null（不切换会话）：应当清除草稿
  h3k.footerRef.value.replyTo = null
  await flush()
  chk('草稿：同会话外部 Esc 置空 replyTo 后同步清除草稿', !store.drafts['group_1'] && !store.drafts['group_1_meta'])
  h3k.unmount()

  // 3c. 兼容对象结构草稿 `{ text, files, replyTo, fmt }`
  store.drafts = {
    user_101: {
      text: '历史对象草稿',
      files: [{ name: 'a.txt', size: 12, data: 'YWJj', mime: 'text/plain', isImage: false, thumbUrl: '' }],
      replyTo: { id: 88, content: '引用88' },
      fmt: 'txt',
    },
  }
  const h3leg = await mountFooterHost({ pageType: 'user', pageId: 101 })
  chk(
    '草稿兼容：支持读取对象型遗留草稿（text/files/replyTo/fmt）',
    h3leg.editor.value === '历史对象草稿' &&
      h3leg.footerRef.value.pendingFiles.length === 1 &&
      h3leg.footerRef.value.replyTo?.id === 88,
  )
  h3leg.unmount()
  store.drafts = {}
}

// =========================================================================
// 4. 引用摘要格式化（poll / image file / regular file / sticker / pat / text）
// =========================================================================
{
  const h4 = await mountFooterHost()
  const f = h4.footerRef.value

  const pollContent = makePollContent({ content: '周末去哪团建？', opts: ['爬山', '桌游'], multi: false, until: 0 })
  f.startReply({ id: 1, content: pollContent })
  await flush()
  chk('引用摘要：投票消息显示 📊 [投票] 标题（不再为空）', f.replyTo?.content === '📊 [投票] 周末去哪团建？', f.replyTo?.content)

  f.startReply({ id: 2, content: JSON.stringify({ type: 'file', name: 'screen.png', mime: 'image/png', data: 'x' }) })
  await flush()
  chk('引用摘要：图片文件区分显示 🖼️ [图片]', f.replyTo?.content === '🖼️ [图片] screen.png', f.replyTo?.content)

  f.startReply({ id: 3, content: JSON.stringify({ type: 'file', name: '题解.pdf', mime: 'application/pdf', data: 'x' }) })
  await flush()
  chk('引用摘要：普通文件显示 📄 [文件]', f.replyTo?.content === '📄 [文件] 题解.pdf', f.replyTo?.content)

  f.startReply({ id: 4, content: JSON.stringify({ type: 'sticker', name: '滑稽', mime: 'image/gif', data: 'x' }) })
  await flush()
  chk('引用摘要：自定义表情显示 🖼️ [表情]', f.replyTo?.content === '🖼️ [表情] 滑稽', f.replyTo?.content)

  f.startReply({ id: 5, content: JSON.stringify({ type: 'pat', target: 101 }) })
  await flush()
  chk('引用摘要：拍一拍显示 👋 [拍一拍]', f.replyTo?.content.startsWith('👋 [拍一拍]'), f.replyTo?.content)

  f.startReply({ id: 6, content: JSON.stringify({ type: 'text', content: '第一行\n\n第二行', fmt: 'md' }) })
  await flush()
  chk('引用摘要：多行文本折叠为单行干净摘要', f.replyTo?.content === '第一行 第二行', f.replyTo?.content)

  h4.unmount()
}

// =========================================================================
// 5. 长度限制指示器、发送前拦截、发送失败重试与焦点保持
// =========================================================================
{
  store.tokenLimit = { length_limit: 3000, count_limit: 10, time_limit: 600 }
  const h5 = await mountFooterHost()

  typeInto(h5.editor, '短消息')
  await flush()
  chk('长度指示：短文本不显示计数器', !h5.root.querySelector('.char-counter'))

  typeInto(h5.editor, 'a'.repeat(2500))
  await flush()
  const warnCounter = h5.root.querySelector('.char-counter')
  chk('长度指示：超过 80% 阈值显示计数器并进入告警态 (.is-warn)', !!warnCounter && warnCounter.classList.contains('is-warn'))

  // 超过 3000 字符上限：发送前直接拦截，不调 fetch
  fetchCalls = []
  typeInto(h5.editor, 'b'.repeat(3050))
  await flush()
  const overCounter = h5.root.querySelector('.char-counter')
  chk('长度限制：超限时计数器标记 .is-over 且发送按钮禁用', !!overCounter?.classList.contains('is-over') && h5.root.querySelector('#send').disabled)
  dispatchKey(h5.editor, 'Enter')
  await flush(4)
  chk('长度限制：超限时按 Enter 在前端拦截，不发起网络请求且无重试按钮', fetchCalls.length === 0 && !!h5.root.querySelector('.error') && !h5.root.querySelector('.error-retry-btn'))

  // 删减到合法长度并模拟网络失败 → 显示重试按钮 → 点击重试成功
  fetchMode = 'server-err'
  typeInto(h5.editor, '重试测试消息')
  h5.footerRef.value.startReply({ id: 99, content: '引用消息' })
  await flush()
  dispatchKey(h5.editor, 'Enter')
  await flush(6)
  const retryBtn = h5.root.querySelector('.error-retry-btn')
  chk('失败重试：服务端报错时保留正文与引用，并展示一键重试按钮', !!retryBtn && h5.editor.value === '重试测试消息' && h5.footerRef.value.replyTo?.id === 99)

  fetchMode = 'ok'
  retryBtn.click()
  await flush(6)
  chk('失败重试：点击重试成功后清空正文、引用与错误提示', h5.editor.value === '' && h5.footerRef.value.replyTo === null && !h5.root.querySelector('.error'))
  chk('焦点保持：发送完成后输入框保持焦点不丢失', win.document.activeElement === h5.editor)

  // 部分附件成功、中途失败时：已发出附件不重复发送，点击重试仅续传剩余附件与正文
  let callIdx = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    callIdx++
    if (callIdx === 2) {
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ success: false, err: { message: '网络抖动' } }),
      }
    }
    return origFetch(url, opts)
  }
  h5.footerRef.value.pendingFiles.push(
    { name: 'f1.txt', size: 3, data: 'YWJj', mime: 'text/plain', isImage: false, thumbUrl: '' },
    { name: 'f2.txt', size: 3, data: 'ZGVm', mime: 'text/plain', isImage: false, thumbUrl: '' },
  )
  typeInto(h5.editor, '附言')
  await flush()
  dispatchKey(h5.editor, 'Enter')
  await flush(6)
  chk(
    '部分失败续传：第1个附件成功后移出队列，第2个附件与正文保留待重试',
    h5.footerRef.value.pendingFiles.length === 1 &&
      h5.footerRef.value.pendingFiles[0].name === 'f2.txt' &&
      h5.editor.value === '附言',
  )
  h5.root.querySelector('.error-retry-btn')?.click()
  await flush(6)
  chk('部分失败续传：点击重试仅发送剩余 1 个附件与正文（总请求数=1成功+1失败+2续传=4）', callIdx === 4 && h5.footerRef.value.pendingFiles.length === 0 && h5.editor.value === '')
  globalThis.fetch = origFetch

  store.tokenLimit = { length_limit: 102400, count_limit: 10, time_limit: 600 }
  h5.unmount()
}

// =========================================================================
// 6. 附件拖拽大小拦截、粘贴富文本防误吞与待发图片预览透传
// =========================================================================
{
  const h6 = await mountFooterHost()

  // 超大非图片文件拖拽（100KB 原始字节 -> Base64 约 133KB > 102400）
  let readerCalled = false
  const OrigFileReader = globalThis.FileReader
  globalThis.FileReader = class MockReader extends OrigFileReader {
    readAsDataURL(b) { readerCalled = true; return super.readAsDataURL(b) }
  }
  const bigFile = new win.File([new Uint8Array(95000)], 'huge.zip', { type: 'application/zip' })
  const dropEv = new win.Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(dropEv, 'dataTransfer', { value: { types: ['Files'], files: [bigFile] } })
  h6.root.querySelector('.input-footer').dispatchEvent(dropEv)
  await flush(4)
  globalThis.FileReader = OrigFileReader

  chk('附件拦截：超大文件在读取字节前即被拦截并给出中文上限提示', !readerCalled && h6.footerRef.value.pendingFiles.length === 0 && h6.footerRef.value.errorMessage.includes('过大'))

  // 合法小文件拖入 + PendingAttachmentsBar 渲染与移除
  const smallFile = new win.File([new Uint8Array([1, 2, 3, 4])], 'code.cpp', { type: 'text/x-c++src' })
  const dropSmall = new win.Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(dropSmall, 'dataTransfer', { value: { types: ['Files'], files: [smallFile] } })
  h6.root.querySelector('.input-footer').dispatchEvent(dropSmall)
  await flush(6)
  chk('附件栏：合法文件进入 pendingFiles 并显示代码图标与大小', h6.footerRef.value.pendingFiles.length === 1 && !!h6.root.querySelector('.pending-file-icon .fa-file-code'))

  // 待发送图片点击预览应透传 mediaData 与 mediaMime
  h6.footerRef.value.pendingFiles.push({
    name: 'demo.jpg',
    size: 10,
    data: 'aGVsbG8=',
    mime: 'image/jpeg',
    isImage: true,
    thumbUrl: 'data:image/jpeg;base64,aGVsbG8=',
  })
  await flush()
  const items = h6.root.querySelectorAll('.pending-file-item')
  items[1]?.click()
  await flush()
  chk('附件预览：点击待发图片透传 mediaData 与 mediaMime', h6.previews.length === 1 && h6.previews[0].mediaData === 'aGVsbG8=' && h6.previews[0].mediaMime === 'image/jpeg')

  // Word/Excel 富文本粘贴（同时含 text/plain + text/html + image/png）不应被当成图片拦截
  const pasteEv = new win.Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(pasteEv, 'clipboardData', {
    value: {
      types: ['text/plain', 'text/html', 'Files'],
      getData: (t) => (t === 'text/plain' ? '表格文本' : '<b>表格文本</b>'),
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => new win.File([new Uint8Array([1])], 'clip.png', { type: 'image/png' }) }],
    },
  })
  h6.editor.dispatchEvent(pasteEv)
  await flush()
  chk('粘贴防误吞：含 text/plain + text/html 的富文本粘贴不劫持为图片附件', !pasteEv.defaultPrevented && h6.footerRef.value.pendingFiles.length === 2)

  h6.unmount()
}

// =========================================================================
// 7. @提及自动补全：多字段匹配、@所有人显隐、上下循环、Tab 选择、Esc 冒泡隔离、邮箱防误触
// =========================================================================
{
  const h7 = await mountFooterHost({ pageType: 'group', pageId: 1 })

  // 邮箱地址不误触 @提及
  typeInto(h7.editor, 'contact@qq.com')
  await flush()
  chk('提及防误触：输入邮箱地址不弹出 @ 候选窗', h7.footerRef.value.mentionVisible === false)

  // 按备注名（班长 -> 102）搜索：此时不应把 @所有人 放在首位
  typeInto(h7.editor, '你好 @班长')
  await flush()
  const popupItems = h7.root.querySelectorAll('.mention-popup .mention-item')
  chk('提及匹配：支持按好友备注匹配且自动隐藏不匹配的“所有人”', popupItems.length === 1 && popupItems[0].textContent.includes('102'))

  // Tab 键上屏
  dispatchKey(h7.editor, 'Tab')
  await flush()
  chk('提及键位：Tab 键可直接补全选中成员', h7.editor.value === '你好 @102 ')

  // 拼音匹配 + 上下循环 + scrollIntoView + Escape stopPropagation
  typeInto(h7.editor, '@')
  await flush()
  let scrolledCount = 0
  for (const el of h7.root.querySelectorAll('.mention-item')) {
    el.scrollIntoView = () => { scrolledCount++ }
  }
  // 当前共 4 项（所有人 + 101 + 102 + 103），在 index=0 按 ArrowUp 应循环到末尾 index=3 (103)
  dispatchKey(h7.editor, 'ArrowUp')
  await flush()
  const activeAfterUp = h7.root.querySelector('.mention-item.active')
  chk('提及导航：ArrowUp 从首项无缝循环到末项并触发 scrollIntoView', activeAfterUp?.textContent.includes('103') && scrolledCount > 0)

  let parentEscFired = false
  const onParentKeydown = (e) => { if (e.key === 'Escape') parentEscFired = true }
  h7.root.addEventListener('keydown', onParentKeydown)
  dispatchKey(h7.editor, 'Escape')
  await flush()
  h7.root.removeEventListener('keydown', onParentKeydown)
  chk('提及隔离：Escape 关闭候选窗并阻止向父级视图冒泡', h7.footerRef.value.mentionVisible === false && !parentEscFired)

  h7.unmount()
}

// =========================================================================
// 8. EmojiPicker（搜索回车 / 最近使用 / Esc 关闭）与 PollComposerModal 校验
// =========================================================================
{
  win.localStorage.removeItem('7fa4_recent_qqfaces')
  const epRoot = win.document.createElement('div')
  win.document.body.appendChild(epRoot)
  const selectedFaces = []
  let closeCount = 0
  const epState = reactive({ visible: true })
  const epApp = createApp(defineComponent({
    setup: () => () => h(EmojiPicker, {
      visible: epState.visible,
      stickers: [],
      onSelect: (f) => selectedFaces.push(f),
      onClose: () => { closeCount++; epState.visible = false },
    }),
  }))
  epApp.mount(epRoot)
  await flush()

  const searchInput = epRoot.querySelector('.emoji-search input')
  typeInto(searchInput, 'wx')
  await flush()
  dispatchKey(searchInput, 'Enter')
  await flush()
  chk('表情面板：搜索关键词后按 Enter 选中首个匹配表情并记录最近使用', selectedFaces.length === 1 && selectedFaces[0].pinyin === 'weixiao' && win.localStorage.getItem('7fa4_recent_qqfaces')?.includes(String(selectedFaces[0].id)))

  // 第一次 Esc 清空搜索词，第二次 Esc 关闭面板
  dispatchKey(epRoot.querySelector('.emoji-picker'), 'Escape')
  await flush()
  chk('表情面板：有搜索词时按 Esc 先清空搜索词而不直接关闭面板', searchInput.value === '' && closeCount === 0)
  chk('表情面板：清空搜索后展示“最近使用”分组', !!epRoot.querySelector('.emoji-recent-grid'))
  dispatchKey(epRoot.querySelector('.emoji-picker'), 'Escape')
  await flush()
  chk('表情面板：搜索为空时按 Esc 触发 close 事件', closeCount === 1)
  epApp.unmount()
  epRoot.remove()

  // PollComposerModal 全面校验测试
  const pollRoot = win.document.createElement('div')
  win.document.body.appendChild(pollRoot)
  const pollState = reactive({ open: true, sending: false })
  let sentCount = 0
  const pollApp = createApp(defineComponent({
    setup: () => () => h(PollComposerModal, {
      open: pollState.open,
      pageType: 'group',
      pageId: 1,
      sending: pollState.sending,
      'onUpdate:sending': (v) => { pollState.sending = v },
      onClose: () => { pollState.open = false },
      onSent: () => { sentCount++ },
    }),
  }))
  pollApp.mount(pollRoot)
  await flush()

  const modalEl = () => win.document.body.querySelector('.poll-compose-body')?.closest('.ui-modal') || win.document.body
  const submitBtn = () => {
    const btns = Array.from(win.document.body.querySelectorAll('button'))
    return btns.find((b) => b.textContent.trim() === '发起')
  }

  // 8a. 空问题拦截
  submitBtn()?.click()
  await flush()
  chk('投票校验：未填问题时提示“请填写问题”', win.document.body.querySelector('.poll-modal-err')?.textContent.includes('请填写问题'))

  // 8b. IME 合成态按 Enter 不误增选项
  const qInput = win.document.body.querySelector('.poll-compose-body input')
  typeInto(qInput, '今晚加训哪道题？')
  await flush()
  const optCountBefore = win.document.body.querySelectorAll('.poll-opt-row').length
  dispatchKey(qInput, 'Enter', { isComposing: true })
  await flush()
  chk('投票 IME：问题框合成态按 Enter 不跳转也不新增选项', win.document.body.querySelectorAll('.poll-opt-row').length === optCountBefore)

  // 8c. 重复选项拦截
  const optInputs = win.document.body.querySelectorAll('.poll-opt-row input')
  typeInto(optInputs[0], '线段树')
  typeInto(optInputs[1], '线段树')
  await flush()
  submitBtn()?.click()
  await flush()
  chk('投票校验：拦截重复选项', win.document.body.querySelector('.poll-modal-err')?.textContent.includes('重复'))

  // 8d. 截止时间自动预填与过期时间拦截
  const checkboxes = win.document.body.querySelectorAll('.poll-compose-body input[type="checkbox"]')
  // checkboxes: [0]=多选, [1]=截止时间, [2]=开放题
  checkboxes[1]?.click()
  await flush()
  const dtInput = win.document.body.querySelector('.poll-input-dt input')
  chk('投票截止时间：勾选截止时间自动预填默认未来时间', !!dtInput?.value)
  typeInto(dtInput, '2020-01-01T00:00')
  typeInto(optInputs[1], '动态规划')
  await flush()
  submitBtn()?.click()
  await flush()
  chk('投票校验：过期截止时间被拦截', win.document.body.querySelector('.poll-modal-err')?.textContent.includes('晚于当前时间'))
  checkboxes[1]?.click() // 取消截止时间
  await flush()

  // 8e. 多选题 maxSelect=1 拦截
  checkboxes[0]?.click() // 开启多选
  await flush()
  const maxNumInput = win.document.body.querySelector('.poll-input-num input')
  typeInto(maxNumInput, '1')
  await flush()
  submitBtn()?.click()
  await flush()
  chk('投票校验：多选题最多选填 1 时给出明确提示', win.document.body.querySelector('.poll-modal-err')?.textContent.includes('至少为 2'))
  typeInto(maxNumInput, '')
  await flush()

  // 8f. 正常发起投票
  fetchCalls = []
  submitBtn()?.click()
  await flush(6)
  chk('投票发起：合法投票成功发送并关闭弹窗', fetchCalls.length === 1 && sentCount === 1 && pollState.open === false && !!modalEl())

  pollApp.unmount()
  pollRoot.remove()
}

// ---------- 汇总 ----------
const failed = results.filter(([, ok]) => !ok)
for (const [name, ok, detail] of results) {
  if (!ok) console.log(`  FAIL  ${name}${detail ? '  ← ' + detail : ''}`)
}
console.log(`\nchat-composer 专项单测：${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)
