// 消息滚动锚定、新消息悬浮胶囊、引用/搜索跳转、空状态骨架修复、会话列表与消息搜索综合单测
import { Window } from 'happy-dom'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, compileScript } from '@vue/compiler-sfc'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

const win = new Window({ url: 'https://jx.7fa4.cn:8888/' })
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
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)

const vueSfc = {
  name: 'vue-sfc',
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8')
      const { descriptor, errors } = parse(source, { filename: args.path })
      if (errors.length) return { errors: errors.map((e) => ({ text: String(e.message || e) })) }
      const id = 's' + Math.abs(args.path.split('').reduce((a, c) => a + c.charCodeAt(0), 0)).toString(36)
      const compiled = compileScript(descriptor, { id, inlineTemplate: true })
      return { contents: compiled.content, loader: 'js', resolveDir: path.dirname(args.path) }
    })
  },
}

const outfile = path.join(os.tmpdir(), `chat-scroll-search-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: `
      export { createApp, ref, reactive, nextTick, h, defineComponent, effectScope } from 'vue'
      export { store } from './src/renderer/src/store.js'
      export { toasts, dismissAllToasts, registerToastHost } from './src/renderer/src/composables/useToast.js'
      export { useMessageScroll } from './src/renderer/src/composables/chat/useMessageScroll.js'
      export { useMessageSearch, safeHighlightKeyword } from './src/renderer/src/composables/chat/useMessageSearch.js'
      export { default as MessageList } from './src/renderer/src/components/chat/MessageList.vue'
      export { default as ConversationList } from './src/renderer/src/components/chat/ConversationList.vue'
      export { default as ChatHeader } from './src/renderer/src/components/chat/ChatHeader.vue'
      export { default as SearchPanel } from './src/renderer/src/components/chat/SearchPanel.vue'
    `,
    resolveDir: ROOT,
    sourcefile: 'test-chat-scroll-search-entry.js',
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
  createApp, ref, reactive, nextTick, h, defineComponent, effectScope,
  store, toasts, dismissAllToasts, registerToastHost,
  useMessageScroll, useMessageSearch, safeHighlightKeyword,
  MessageList, ConversationList, ChatHeader, SearchPanel,
} = await import(pathToFileURL(outfile).href)
try { fs.rmSync(outfile, { force: true }) } catch {}

win.document.write('<!DOCTYPE html><html><head></head><body></body></html>')
const unregisterToastHost = registerToastHost()

const results = []
function chk(name, cond, detail = '') {
  results.push([name, !!cond, detail])
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const flush = async (n = 3) => {
  for (let i = 0; i < n; i++) {
    await nextTick()
    await sleep(0)
  }
}

/**
 * 为容器及子元素挂上基于真实高度的布局模拟（scrollHeight / scrollTop / getBoundingClientRect），
 * 使 happy-dom 能精确验证像素级零跳动锚定与居中跳转。
 */
function attachLayoutEngine(area, { clientHeight = 400, topPad = 16, gap = 8, heightOf } = {}) {
  let _scrollTop = 0
  const getItemHeight = (child) => {
    if (heightOf) {
      const custom = heightOf(child)
      if (Number.isFinite(custom)) return custom
    }
    return Number(child.dataset?.mockH) || 56
  }
  const computeLayout = () => {
    let y = topPad
    const map = new Map()
    const kids = Array.from(area.children)
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i]
      const ch = getItemHeight(child)
      map.set(child, { top: y, height: ch, bottom: y + ch })
      y += ch + (i < kids.length - 1 ? gap : 0)
    }
    return { totalHeight: Math.max(clientHeight, y + topPad), map }
  }

  Object.defineProperty(area, 'clientHeight', {
    get: () => clientHeight,
    configurable: true,
  })
  Object.defineProperty(area, 'scrollHeight', {
    get: () => computeLayout().totalHeight,
    configurable: true,
  })
  Object.defineProperty(area, 'scrollTop', {
    get: () => _scrollTop,
    set: (v) => {
      const max = Math.max(0, computeLayout().totalHeight - clientHeight)
      _scrollTop = Math.max(0, Math.min(Number(v) || 0, max))
    },
    configurable: true,
  })
  area.getBoundingClientRect = () => ({
    top: 100,
    left: 0,
    right: 600,
    bottom: 100 + clientHeight,
    width: 600,
    height: clientHeight,
  })

  const patchChildren = () => {
    for (const child of Array.from(area.children)) {
      if (child._rectPatched) continue
      child._rectPatched = true
      child.getBoundingClientRect = () => {
        const { map } = computeLayout()
        const box = map.get(child) || { top: 0, height: 40, bottom: 40 }
        const visualTop = 100 + box.top - _scrollTop
        return {
          top: visualTop,
          left: 0,
          right: 560,
          bottom: visualTop + box.height,
          width: 560,
          height: box.height,
        }
      }
    }
  }
  return { patchChildren, computeLayout }
}

try {
  // ==================== 1. 头部插入历史消息零跳动锚定 + 视口上方图片解码补偿 ====================
  {
    const allMsgs = Array.from({ length: 40 }, (_, i) => ({
      id: 1001 + i,
      sender: (i % 2) + 1,
      send_time: 1700000000 + i * 3600,
      content: JSON.stringify({ type: 'text', content: 'msg-' + (1001 + i) }),
      mockH: 48 + (i % 5) * 22, // 变高消息气泡
    }))
    const currentMessages = ref(allMsgs)
    const visibleCount = ref(20)
    const canLoadOlder = ref(null)
    const pageId = ref(501)
    const targetGroup = ref({ gid: 501, message_ids: allMsgs.map((m) => m.id) })
    const messageAreaEl = ref(null)
    let api

    const Host = defineComponent({
      setup() {
        api = useMessageScroll({
          messageAreaEl,
          pageType: () => 'group',
          pageId: () => pageId.value,
          selfUid: () => 1,
          visibleCount: () => visibleCount.value,
          canLoadOlder: () => canLoadOlder.value,
          currentMessages,
          targetUser: ref(null),
          targetGroup,
          onLoadOlder: () => { visibleCount.value += 20 },
          onLoadAll: () => { visibleCount.value = currentMessages.value.length },
          onEnsureExpanded: () => {},
          loadOlderTimeoutMs: 50,
        })
        return () => h('div', { ref: messageAreaEl, class: 'message-area' }, [
          api.hasOlderMessages.value
            ? h('button', { class: 'load-more-hint-row', 'data-mock-h': '32' }, '加载更多')
            : h('div', { class: 'load-more-end', 'data-mock-h': '24' }, '已是全部'),
          ...api.visibleMessages.value.map((m) =>
            h('div', {
              key: m.id,
              class: 'msg-row',
              'data-msg-id': String(m.id),
              'data-mock-h': String(m.mockH),
            }, [h('img', { class: 'chat-image' })])
          ),
        ])
      },
    })

    const mountNode = document.createElement('div')
    document.body.appendChild(mountNode)
    const app = createApp(Host)
    app.mount(mountNode)
    const area = messageAreaEl.value
    const layout = attachLayoutEngine(area, { clientHeight: 400 })
    layout.patchChildren()
    await flush()

    // 用户上滑到顶部附近阅读第 22 条消息（id=1022）
    area.scrollTop = 90
    api.onScroll()
    const anchorRowBefore = area.querySelector('.msg-row[data-msg-id="1022"]')
    const beforeVisualOffset = anchorRowBefore.getBoundingClientRect().top - area.getBoundingClientRect().top

    // 触发加载更早的 20 条变高消息（同时顶部提示条从 32px 变为 24px 历史尽头提示）
    api.triggerLoadOlder()
    await nextTick()
    layout.patchChildren()
    await flush()

    const anchorRowAfter = area.querySelector('.msg-row[data-msg-id="1022"]')
    const afterVisualOffset = anchorRowAfter.getBoundingClientRect().top - area.getBoundingClientRect().top
    chk(
      '1. 头部插入 20 条变高历史消息 + 顶部状态条高度变化后，锚点行视觉偏移 0px 跳动',
      Math.abs(afterVisualOffset - beforeVisualOffset) < 0.5,
      `before=${beforeVisualOffset}, after=${afterVisualOffset}`,
    )

    // 模拟视口上方（id=1005，位于 id=1022 之前）的图片异步解码撑高 +140px
    const aboveRow = area.querySelector('.msg-row[data-msg-id="1005"]')
    aboveRow.dataset.mockH = String(Number(aboveRow.dataset.mockH) + 140)
    const aboveImg = aboveRow.querySelector('img')
    aboveImg.dispatchEvent(new win.Event('load'))
    await flush()

    const afterImgVisualOffset = anchorRowAfter.getBoundingClientRect().top - area.getBoundingClientRect().top
    chk(
      '2. 上滑阅读时视口上方图片异步解码撑高 140px，自动补偿 scrollTop 保持视口不跳动',
      Math.abs(afterImgVisualOffset - beforeVisualOffset) < 0.5,
      `before=${beforeVisualOffset}, afterImg=${afterImgVisualOffset}`,
    )

    app.unmount()
    mountNode.remove()
  }

  // ==================== 2. 高屏短列表点击加载更多 + 加载超时失败重试 ====================
  {
    const msgs = Array.from({ length: 10 }, (_, i) => ({ id: 2001 + i, sender: 2, send_time: 100 + i, mockH: 30 }))
    const currentMessages = ref(msgs)
    const visibleCount = ref(5)
    const canLoadOlder = ref(true)
    const messageAreaEl = ref(null)
    let shouldFail = true
    let api

    const Host = defineComponent({
      setup() {
        api = useMessageScroll({
          messageAreaEl,
          pageType: () => 'user',
          pageId: () => 88,
          selfUid: () => 1,
          visibleCount: () => visibleCount.value,
          canLoadOlder: () => canLoadOlder.value,
          currentMessages,
          targetUser: ref({ uid: 88, message_ids: msgs.map((m) => m.id) }),
          targetGroup: ref(null),
          onLoadOlder: () => {
            if (!shouldFail) {
              visibleCount.value = 10
              canLoadOlder.value = false
            }
          },
          onLoadAll: () => { visibleCount.value = 10 },
          onEnsureExpanded: () => {},
          loadOlderTimeoutMs: 45,
        })
        return () => h('div', { ref: messageAreaEl }, api.visibleMessages.value.map((m) =>
          h('div', { key: m.id, class: 'msg-row', 'data-msg-id': String(m.id), 'data-mock-h': '30' })
        ))
      },
    })

    const mountNode = document.createElement('div')
    document.body.appendChild(mountNode)
    const app = createApp(Host)
    app.mount(mountNode)
    // 模拟 1440p 高屏：5 条短消息总高 < clientHeight，无滚动条
    attachLayoutEngine(messageAreaEl.value, { clientHeight: 900 }).patchChildren()
    await flush()

    // 第一次点击加载：模拟超时无响应 -> 进入 loadOlderFailed
    api.triggerLoadOlder()
    chk('3a. 点击加载更多立即进入 loadingMore=true', api.loadingMore.value === true)
    await sleep(70)
    await flush()
    chk('3b. 超时未拿到历史消息时自动置位 loadOlderFailed=true', api.loadingMore.value === false && api.loadOlderFailed.value === true)

    // 第二次点击重试：成功加载剩余历史
    shouldFail = false
    api.triggerLoadOlder()
    await flush()
    chk(
      '3c. 点击重试后成功补齐历史消息并清除失败态',
      api.loadOlderFailed.value === false && api.visibleMessages.value.length === 10 && api.hasOlderMessages.value === false,
    )

    app.unmount()
    mountNode.remove()
  }

  // ==================== 3. MessageList.vue 真实挂载：空状态 vs 骨架屏、新消息胶囊、jumpToMessage ====================
  {
    dismissAllToasts()
    store.initializing = true
    store.users = {
      1: { uid: 1, nickname: '我', username: 'me' },
      2: { uid: 2, nickname: 'Alice', username: 'alice', watcher: true, watchee: true, message_ids: [] },
    }
    store.groups = {}
    store.messages = {}

    const expandedMsgs = reactive({})
    const visibleCount = ref(20)
    const extLoadOlderError = ref(false)
    const pageId = ref(2)
    let retryEmitted = 0
    let listRef = null

    const Host = defineComponent({
      setup() {
        return () => h(MessageList, {
          ref: (el) => { listRef = el },
          pageType: 'user',
          pageId: pageId.value,
          selfUid: 1,
          expandedMsgs,
          visibleCount: visibleCount.value,
          canLoadOlder: null,
          loadOlderError: extLoadOlderError.value,
          onRetryLoadOlder: () => {
            retryEmitted += 1
            extLoadOlderError.value = false
          },
          onScrollToTop: (_h, loadAll) => {
            if (loadAll) visibleCount.value = store.users[2].message_ids.length
            else visibleCount.value += 20
          },
        })
      },
    })

    const mountNode = document.createElement('div')
    document.body.appendChild(mountNode)
    const app = createApp(Host)
    app.mount(mountNode)
    await flush()

    chk(
      '4a. store.initializing=true 时空会话展示加载骨架屏',
      mountNode.querySelectorAll('.msg-skeleton').length === 3 && !mountNode.querySelector('.msg-empty-state'),
    )

    store.initializing = false
    await flush()
    chk(
      '4b. store.initializing=false 后空会话展示友好空状态而非永久脉冲骨架屏',
      mountNode.querySelectorAll('.msg-skeleton').length === 0 &&
        (mountNode.querySelector('.msg-empty-state')?.textContent || '').includes('暂无消息，发条消息打个招呼吧'),
    )

    // 填入 25 条历史消息（visibleCount=20，故前 5 条折叠在窗口外）
    const ids = []
    for (let i = 1; i <= 25; i++) {
      const id = 3000 + i
      ids.push(id)
      store.messages[id] = {
        id,
        sender: i % 2 === 0 ? 1 : 2,
        send_time: 1710000000 + i * 60,
        content: JSON.stringify({ type: 'text', content: `第 ${i} 条消息` }),
      }
    }
    store.users[2].message_ids = ids
    await flush()

    const area = listRef.messageAreaEl
    const layout = attachLayoutEngine(area, { clientHeight: 360 })
    layout.patchChildren()
    await flush()

    const hintBtn = mountNode.querySelector('button.load-more-hint-row')
    chk('5a. 有更早消息时顶部渲染可点击 button.load-more-hint-row', !!hintBtn)

    extLoadOlderError.value = true
    await flush()
    const retryBtn = mountNode.querySelector('button.load-more-hint-row.is-retry')
    const hasRetryText = (retryBtn?.textContent || '').includes('加载失败，点击重试')
    retryBtn?.click()
    await flush()
    chk('5a2. loadOlderError=true 时渲染「加载失败，点击重试」并点击触发 retryLoadOlder', hasRetryText && retryEmitted === 1)

    // 模拟上滑离开底部 -> 仅显示紧凑回底按钮，不显示未读胶囊
    area.scrollTop = 200
    area.dispatchEvent(new win.Event('scroll'))
    await flush()
    chk(
      '5b. 上滑且无新消息时显示回底箭头按钮',
      !!mountNode.querySelector('.scroll-to-bottom-btn') && !mountNode.querySelector('.scroll-to-bottom-pill'),
    )

    // 收到对方 2 条新消息 + 自己 1 条历史同步消息 -> unreadBelowCount 只计对方的 2 条
    store.messages[3026] = { id: 3026, sender: 2, send_time: 1710002000, content: '{"type":"text","content":"new1"}' }
    store.messages[3027] = { id: 3027, sender: 2, send_time: 1710002010, content: '{"type":"text","content":"new2"}' }
    store.messages[3028] = { id: 3028, sender: 1, send_time: 1710002020, content: '{"type":"text","content":"selfSync"}' }
    store.users[2].message_ids = [...ids, 3026, 3027, 3028]
    await flush()
    layout.patchChildren()

    const pill = mountNode.querySelector('.scroll-to-bottom-pill')
    chk(
      '5c. 上滑期间收到他人新消息渲染「新消息 2 条 ↓」悬浮胶囊',
      !!pill && pill.textContent.includes('新消息 2 条 ↓'),
      pill?.textContent || 'missing pill',
    )

    // 点击「新消息 2 条 ↓」胶囊回底并清零计数
    pill.click()
    await sleep(340)
    await flush()
    chk('5d. 点击新消息胶囊平滑回底并清除胶囊', !mountNode.querySelector('.scroll-to-bottom-pill'))

    // 测试 jumpToMessage：传入字符串 ID "3002"（位于前 5 条未加载窗口内，检验类型兼容 + onLoadAll 展开 + 高亮重触发）
    const jumpedOk = listRef.jumpToMessage('3002')
    await flush()
    layout.patchChildren()
    await sleep(40)
    await flush()
    const targetRow = area.querySelector('.msg-row[data-msg-id="3002"]')
    chk(
      '6a. jumpToMessage("3002") 字符串 ID 匹配数字 msg.id、自动展开全部窗口并添加 .motion-highlight',
      jumpedOk === true && visibleCount.value === 28 && !!targetRow && targetRow.classList.contains('motion-highlight'),
    )
    chk(
      '6b. 全部历史展开后顶部展示「— 已是全部历史消息 —」提示',
      (mountNode.querySelector('.load-more-end')?.textContent || '').includes('已是全部历史消息'),
    )

    // 连续第二次点击跳转同一条消息：高亮仍保持激活
    listRef.jumpToMessage(3002)
    await flush()
    chk('6c. 连续第二次 jumpToMessage(3002) 重新触发 .motion-highlight 不丢失', targetRow.classList.contains('motion-highlight'))

    // 跳转不存在的消息 ID：弹出友好 info Toast
    dismissAllToasts()
    const missingRes = listRef.jumpToMessage('999999')
    await flush()
    chk(
      '6d. jumpToMessage 不存在的消息返回 false 并弹出友好提示 Toast',
      missingRes === false && toasts.value.some((t) => t.message.includes('未找到原消息或历史记录尚未加载')),
    )

    app.unmount()
    mountNode.remove()
  }

  // ==================== 4. useMessageSearch + SearchPanel.vue 防抖、零 XSS 高亮与键盘导航 ====================
  {
    const xssHtml = safeHighlightKeyword('<img src=x onerror=alert(1)> & "lt"', 'lt')
    chk(
      '7a. safeHighlightKeyword 零 XSS 且搜索 "lt" 不会破坏 &lt; HTML 实体',
      !xssHtml.includes('<img') &&
        xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;') &&
        xssHtml.includes('&quot;<mark class="search-highlight">lt</mark>&quot;'),
      xssHtml,
    )

    const tagSearchHtml = safeHighlightKeyword('代码 <script>alert(1)</script> 示例', '<script>')
    chk(
      '7b. safeHighlightKeyword 支持直接搜索含尖括号的关键词并安全转义高亮',
      !tagSearchHtml.includes('<script>') &&
        tagSearchHtml.includes('<mark class="search-highlight">&lt;script&gt;</mark>'),
      tagSearchHtml,
    )

    const sampleMsgs = [
      {
        id: 501,
        sender: 2,
        send_time: 1710000100,
        content: JSON.stringify({
          type: 'file',
          name: 'report.pdf',
          mime: 'application/pdf',
          data: 'iVBORw0KGgoAAAANSUhEUgAASECRETBASE64TOKEN',
        }),
      },
      {
        id: 502,
        sender: 2,
        send_time: 1710000200,
        content: JSON.stringify({
          type: 'text',
          content: '前缀填充文本'.repeat(18) + ' 关键目标词Alpha ' + '后缀文本'.repeat(6),
        }),
      },
      {
        id: 503,
        sender: 1,
        send_time: 1710000300,
        content: JSON.stringify({
          type: 'text',
          content: '第二条包含 关键目标词Alpha 的最新消息 <b onmouseover=evil()>',
        }),
      },
    ]

    const scope = effectScope()
    const searchApi = scope.run(() => useMessageSearch({
      pageType: () => 'user',
      pageId: () => 2,
      messages: () => sampleMsgs,
      debounceMs: 40,
    }))

    searchApi.query.value = 'SECRETBASE64TOKEN'
    await sleep(60)
    await flush()
    chk('7c. 搜索不会误匹配文件 base64 内容或 JSON 字段名', searchApi.results.value.length === 0)

    searchApi.query.value = '关键目标词Alpha'
    await nextTick()
    chk('7d. 防抖窗口内处于 isSearching=true，尚未触发重型过滤', searchApi.isSearching.value === true)
    await sleep(60)
    await flush()
    chk(
      '7e. 防抖结束后按时间倒序返回 2 条匹配且默认选中首条',
      searchApi.isSearching.value === false &&
        searchApi.results.value.length === 2 &&
        searchApi.results.value[0].id === 503 &&
        searchApi.activeIndex.value === 0,
    )

    const longPreview = searchApi.resultPreview(sampleMsgs[1])
    chk(
      '7f. 长消息尾部命中关键词时摘要自动居中截取并高亮关键词',
      longPreview.includes('<mark class="search-highlight">关键目标词Alpha</mark>') && longPreview.startsWith('…'),
      longPreview,
    )
    const xssPreview = searchApi.resultPreview(sampleMsgs[2])
    chk('7g. 搜索结果摘要对消息内 HTML 标签完全转义无 XSS', !xssPreview.includes('<b ') && xssPreview.includes('&lt;b '))
    scope.stop()

    // 挂载真实 SearchPanel.vue 测试键盘 ArrowDown / ArrowUp / Enter / Escape / IME 保护与清空按钮
    const jumped = []
    let closedCount = 0
    const spMount = document.createElement('div')
    document.body.appendChild(spMount)
    const spApp = createApp(defineComponent({
      setup() {
        return () => h(SearchPanel, {
          visible: true,
          pageType: 'user',
          pageId: 2,
          messages: sampleMsgs,
          onJump: (payload) => jumped.push(payload),
          onClose: () => { closedCount += 1 },
        })
      },
    }))
    spApp.mount(spMount)
    await flush()

    const inputEl = spMount.querySelector('.search-input input')
    inputEl.value = '关键目标词Alpha'
    inputEl.dispatchEvent(new win.Event('input', { bubbles: true }))
    await sleep(180)
    await flush()

    chk(
      '8a. SearchPanel 展示匹配总数与 1 / 2 导航位置',
      (spMount.querySelector('.search-results-count')?.textContent || '').includes('找到 2 条消息') &&
        (spMount.querySelector('.search-results-pos')?.textContent || '').includes('1 / 2'),
    )

    // IME 组合输入态下按 Enter / ArrowDown / Escape 不误触跳转或关闭
    const imeEnter = new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(imeEnter, 'isComposing', { get: () => true })
    inputEl.dispatchEvent(imeEnter)
    const imeEsc = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    Object.defineProperty(imeEsc, 'keyCode', { get: () => 229 })
    inputEl.dispatchEvent(imeEsc)
    await flush()
    chk('8b. SearchPanel 在 IME 组合输入期间忽略 Enter 与 Escape', jumped.length === 0 && closedCount === 0)

    // 正常按 Enter 跳转到第 1 条（id=503），再按 Enter 自动跳到下一条（id=502），按 ArrowUp 回到 503
    inputEl.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
    inputEl.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
    inputEl.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    await flush()
    chk(
      '8c. SearchPanel 支持 Enter 连续跳转下一条与 ArrowUp 回退上一条',
      jumped.length === 3 && jumped[0] === 503 && jumped[1] === 502 && jumped[2] === 503,
      JSON.stringify(jumped),
    )

    // 点击「清空」按钮清空过滤条件
    const clearBtn = spMount.querySelector('.search-clear-btn')
    clearBtn.click()
    await flush()
    chk('8d. SearchPanel 清空按钮一键重置关键词与结果列表', inputEl.value === '' && !spMount.querySelector('.search-result-item'))

    // 按 Escape 关闭搜索面板
    spMount.querySelector('.search-panel').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    chk('8e. SearchPanel 按下 Escape 触发 close 事件', closedCount === 1)

    spApp.unmount()
    spMount.remove()
  }

  // ==================== 5. ConversationList / ConversationItem / ChatHeader 交互与层级 ====================
  {
    store.users = {
      10: { uid: 10, nickname: 'Bob', realname: '鲍勃', username: 'bob', note: '竞赛队长', watcher: true, watchee: true, unread: 3, pinned: false, message_ids: [] },
      11: { uid: 11, nickname: 'Carol', realname: '卡萝', username: 'carol', note: '', watcher: true, watchee: true, unread: 0, pinned: true, message_ids: [] },
    }
    store.groups = {
      20: { gid: 20, name: '算法讨论群', unread: 5, pinned: false, mentioned: true, exited: false, blocked: false, message_ids: [] },
    }
    store.drafts = { group_20: '未发送的草稿内容' }
    store.mutedConvos = { group_20: true }
    store.hiddenConvos = {}

    const selected = []
    const clMount = document.createElement('div')
    document.body.appendChild(clMount)
    const clApp = createApp(defineComponent({
      setup() {
        return () => h('div', [
          h(ConversationList, {
            pageType: 'user',
            pageId: 11,
            users: store.users,
            groups: store.groups,
            messages: store.messages,
            onSelect: (p) => selected.push(p),
          }),
          h(ChatHeader, {
            pageType: 'group',
            pageId: 20,
            targetGroup: store.groups[20],
          }),
        ])
      },
    }))
    clApp.mount(clMount)
    await flush()

    const groupItem = Array.from(clMount.querySelectorAll('.conversation-item')).find((el) => el.textContent.includes('算法讨论群'))
    chk(
      '9a. ConversationItem 在同时存在 @提及 与 草稿 时并列展示 [有人@你] 与 [草稿] 且显示免打扰图标',
      !!groupItem &&
        groupItem.textContent.includes('[有人@你]') &&
        groupItem.textContent.includes('[草稿]') &&
        !!groupItem.querySelector('.conv-muted-icon'),
    )

    chk(
      '9b. ChatHeader 展示群标题、免打扰图标与 [有人@你] 徽标且支持键盘焦点角色',
      !!clMount.querySelector('.chat-header .header-muted-icon') &&
        (clMount.querySelector('.chat-header')?.textContent || '').includes('[有人@你]') &&
        clMount.querySelector('.chat-header .user-info')?.getAttribute('role') === 'button',
    )

    // 搜索备注名「竞赛队长」命中 uid=10，验证 IME 保护 + Enter 直接选中匹配会话
    const convInput = clMount.querySelector('.list-search input')
    convInput.value = '竞赛队长'
    convInput.dispatchEvent(new win.Event('input', { bubbles: true }))
    await flush()

    chk(
      '9c. ConversationList 搜索支持匹配好友备注名 note 并自动高亮首项',
      clMount.querySelectorAll('.conversation-item').length === 1 &&
        !!clMount.querySelector('.conversation-item.nav-highlight'),
    )

    const imeDown = new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    Object.defineProperty(imeDown, 'isComposing', { get: () => true })
    convInput.dispatchEvent(imeDown)
    const imeEnter = new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(imeEnter, 'isComposing', { get: () => true })
    convInput.dispatchEvent(imeEnter)
    await flush()
    chk('9d. ConversationList 在 IME 组合输入期间忽略 ArrowDown 与 Enter', selected.length === 0)

    convInput.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
    chk(
      '9e. ConversationList 按 Enter 选中过滤出的首项并自动清空搜索框',
      selected.length === 1 && selected[0].type === 'user' && selected[0].id === 10 && convInput.value === '',
    )

    clApp.unmount()
    clMount.remove()
  }
} catch (e) {
  results.push(['EXCEPTION: ' + (e.stack || e.message || String(e)), false, ''])
} finally {
  unregisterToastHost()
}

const pass = results.filter(([, ok]) => ok).length
const total = results.length
for (const [name, ok, detail] of results) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (ok || !detail ? '' : '  → ' + detail))
}
console.log(`\n${pass}/${total} 通过`)
process.exit(pass === total ? 0 : 1)
