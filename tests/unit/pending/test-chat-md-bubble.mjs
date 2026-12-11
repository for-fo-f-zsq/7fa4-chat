// 聊天 Markdown / MessageBubble / PollCard / useMessageExpand / useMessageActions 综合单测：
// 覆盖 XSS 边界防护、LRU 缓存、代码块复制委托与剪贴板回退、超长消息展开/收起滚动锚定、
// 图片预览元数据补全、多选态整行点选防误触、以及 PollCard 交互与输入法合成保护。
//
//   node tests/unit/test-chat-md-bubble.mjs
import { Window } from 'happy-dom'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, compileScript } from '@vue/compiler-sfc'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

let pass = 0
let fail = 0
function chk(name, cond, detail = '') {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    console.log(` FAIL  ${name}${detail ? '  → ' + detail : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 1. 浏览器与全局环境 ----------
const win = new Window({ url: 'https://example.com/' })
const doc = win.document
try {
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })
} catch {}

const GLOBALS = [
  'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement',
  'HTMLDivElement', 'HTMLAnchorElement', 'HTMLImageElement', 'SVGElement', 'Node', 'NodeList',
  'Document', 'DocumentFragment', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
  'CompositionEvent', 'MutationObserver', 'DOMParser', 'Blob', 'Image', 'Text', 'Comment',
  'CSSStyleSheet', 'StyleSheet', 'localStorage', 'sessionStorage', 'location', 'history',
]
globalThis.window = win
globalThis.document = doc
for (const g of GLOBALS) {
  if (globalThis[g] !== undefined) continue
  if (win[g] !== undefined) {
    try { globalThis[g] = win[g] } catch {}
  }
}
globalThis.getComputedStyle = win.getComputedStyle?.bind(win) || (() => ({ fontSize: '14px', getPropertyValue: () => '' }))
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0)
globalThis.cancelAnimationFrame = clearTimeout
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
}

// ---------- 2. window.api 与剪贴板桩 ----------
const apiState = {
  clipboardText: '',
  clipboardCalls: 0,
  externalUrls: [],
  downloadedFiles: [],
}
win.api = globalThis.api = {
  async clipboardWriteText(t) {
    apiState.clipboardCalls++
    apiState.clipboardText = String(t)
    return { success: true }
  },
  async clipboardWriteImage() { return { success: true } },
  openExternal(u) { apiState.externalUrls.push(u) },
  downloadFile(data, name, mime) { apiState.downloadedFiles.push({ data, name, mime }) },
}

// ---------- 3. 打包被测模块与真实 SFC ----------
const vueSfc = {
  name: 'vue-sfc',
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8')
      const { descriptor, errors } = parse(source, { filename: args.path })
      if (errors.length) return { errors: errors.map((e) => ({ text: String(e.message || e) })) }
      const id = 'b' + Math.abs(args.path.split('').reduce((a, c) => a + c.charCodeAt(0), 0)).toString(36)
      const compiled = compileScript(descriptor, { id, inlineTemplate: true })
      return { contents: compiled.content, loader: 'js', resolveDir: path.dirname(args.path) }
    })
  },
}

const outfile = path.join(os.tmpdir(), `chat-md-bubble-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: `
      export * as md from './src/renderer/src/markdown/index.js'
      export { store } from './src/renderer/src/store.js'
      export { parseContent, parsePoll, aggregatePoll } from './src/renderer/src/utils.js'
      export { useMessageActions } from './src/renderer/src/composables/chat/useMessageActions.js'
      export { useMessageExpand } from './src/renderer/src/composables/chat/useMessageExpand.js'
      export { default as MessageBubble } from './src/renderer/src/components/chat/MessageBubble.vue'
      export { default as PollCard } from './src/renderer/src/components/chat/PollCard.vue'
      export { createApp, ref, reactive, defineComponent, h, nextTick } from 'vue'
    `,
    resolveDir: ROOT,
    sourcefile: 'test-chat-md-entry.js',
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile,
  plugins: [vueSfc],
  loader: { '.css': 'empty' },
  alias: { '@': path.join(ROOT, 'src/renderer/src') },
  define: {
    'process.env.NODE_ENV': '"development"',
    'import.meta.env.DEV': 'true',
    'import.meta.env.PROD': 'false',
    'import.meta.env.MODE': '"development"',
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
  logLevel: 'error',
})

const {
  md,
  store,
  parseContent,
  parsePoll,
  aggregatePoll,
  useMessageActions,
  useMessageExpand,
  MessageBubble,
  PollCard,
  createApp,
  ref,
  reactive,
  defineComponent,
  h,
  nextTick,
} = await import(pathToFileURL(outfile).href)
try { fs.rmSync(outfile, { force: true }) } catch {}

// ============================================================================
// Suite 1: XSS 深度防护与 LRU 缓存淘汰
// ============================================================================
{
  const xssCases = [
    ['script 标签', '<script>window.__xss=1</script>'],
    ['嵌套伪造标签', '<scr<script>ipt>alert(1)</script>'],
    ['恶意 img onerror', '<img src="x" onerror="alert(1)">'],
    ['SVG onload', '<svg onload="alert(1)"></svg>'],
    ['实体编码 javascript:', '[点我](&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1))'],
    ['控制字符夹带 javascript:', '[点我](java\t\nscript:alert(1))'],
    ['vbscript 链接', '[点我](vbscript:msgbox(1))'],
    ['data:text/html 链接', '[点我](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)'],
    ['SVG data URI 图片', '![bad](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+)'],
    [':::align 属性逃逸', ':::align{left" onclick="alert(1)" style="color:red}\n测试\n:::'],
    [':::align 闭合标签逃逸', ':::align{"><svg onload=alert(1)>}\n测试\n:::'],
  ]
  for (const [label, payload] of xssCases) {
    const out = md.renderMarkdown(payload)
    const clean = !/<script\b/i.test(out)
      && !/\son(?:load|mouseover|focus|toggle)\s*=/i.test(out)
      && !/onclick="(?!copyCodeBlock\(this\)|loadBilibiliPlayer\(this\))/i.test(out)
      && !/onerror="(?!this\.classList\.add\('luogu-img-error'\))/i.test(out)
      && !/(?:href|src)\s*=\s*"(?:javascript|vbscript|data:text\/html|data:image\/svg)/i.test(out)
    chk(`XSS 防护：${label}`, clean, out.slice(0, 180))
  }

  // Bilibili 门面篡改域名拦截
  const fakeBtn = doc.createElement('button')
  fakeBtn.setAttribute('data-src', 'https://evil.example.com/player.html?bvid=1')
  const wrap = doc.createElement('div')
  wrap.appendChild(fakeBtn)
  win.loadBilibiliPlayer(fakeBtn)
  chk('XSS 防护：loadBilibiliPlayer 拒绝非官方播放器域名', !wrap.querySelector('iframe'))

  // LaTeX $ 符号字面量安全（验证回调替换不会吃掉 $$ 或 $&）
  const dollarFace = md.renderMarkdown('前缀 $$x_1 + $&$$ /微笑 结尾')
  chk('LaTeX $ 替换安全：表情还原不破坏相邻公式', dollarFace.includes('qqface') && dollarFace.includes('katex'))

  // LRU 缓存容量上限与最近使用保活
  md.clearMarkdownCache()
  md.renderMarkdown('keep-alive-seed')
  for (let i = 0; i < 510; i++) {
    if (i === 250) md.renderMarkdown('keep-alive-seed') // 刷新为最近使用
    md.renderMarkdown(`msg-item-${i}`)
  }
  const beforeHit = md.getMarkdownCacheStats()
  md.renderMarkdown('keep-alive-seed')
  const afterHit = md.getMarkdownCacheStats()
  chk('LRU 缓存：容量严格受控于上限 500', afterHit.size === 500, String(afterHit.size))
  chk('LRU 缓存：最近访问项未被淘汰', afterHit.hits === beforeHit.hits + 1)
}

// ============================================================================
// Suite 2: 代码块复制委托、原始代码无损提取与剪贴板失败回退
// ============================================================================
{
  const rawCode = '#include <vector>\n\nint main() {\n  bool ok = 1 < 2 && 3 > 1;\n  const char* s = "a&b \'q\' $$x$$";\n  return ok ? 0 : 1;\n}'
  const codeMd = '```cpp line-numbers\n' + rawCode + '\n```'
  const area = doc.createElement('div')
  area.className = 'message-area'
  area.innerHTML = `<div class="msg-row left" data-msg-id="501"><div class="bubble"><div class="bubble-content luogu-md">${md.renderMarkdown(codeMd)}</div></div></div>`
  doc.body.appendChild(area)

  // 模拟 navigator.clipboard.writeText 拒绝，验证自动回退到 window.api.clipboardWriteText
  Object.defineProperty(win.navigator, 'clipboard', {
    value: { writeText: async () => { throw new Error('NotAllowedError') } },
    configurable: true,
  })
  apiState.clipboardText = ''
  apiState.clipboardCalls = 0

  const areaRef = ref(area)
  const actions = useMessageActions({
    messageAreaEl: areaRef,
    selfUid: () => 1,
    onForward: () => {},
    onOpenPreview: () => {},
    onOpenUserInfo: () => {},
    onSendPat: () => {},
    onJumpToMessage: () => {},
  })

  const copyBtn = area.querySelector('.luogu-code-copy-btn')
  chk('代码复制：按钮含无障碍属性与 type=button', copyBtn?.getAttribute('type') === 'button' && copyBtn?.getAttribute('aria-label') === '复制代码')

  area.addEventListener('click', actions.onMessageAreaClick)
  copyBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  await sleep(20)

  chk('代码复制：navigator.clipboard 失败时回退到 window.api.clipboardWriteText', apiState.clipboardCalls === 1, String(apiState.clipboardCalls))
  chk('代码复制：HTML 实体、空行与缩进 100% 原样保留且不含行号', apiState.clipboardText === rawCode, JSON.stringify(apiState.clipboardText))
  chk('代码复制：按钮切换为「已复制」状态与对勾图标',
    copyBtn.classList.contains('copied')
    && copyBtn.querySelector('.copy-text')?.textContent === '已复制'
    && copyBtn.querySelector('svg.copy-icon')?.innerHTML.includes('polyline'))

  // 连点两次不会把原始文案错记成「已复制」
  copyBtn.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  await sleep(20)
  chk('代码复制：连点后仍保持「已复制」且不卡死状态', copyBtn.querySelector('.copy-text')?.textContent === '已复制')

  area.remove()
}

// ============================================================================
// Suite 3: 长消息展开/收起测量、慢图重测与收起滚动位置锚定
// ============================================================================
{
  const host = doc.createElement('div')
  doc.body.appendChild(host)

  const longMsg = { id: 701, sender: 2, content: JSON.stringify({ type: 'text', content: '长文段落\n'.repeat(240) }) }
  const slowImgMsg = { id: 702, sender: 2, content: JSON.stringify({ type: 'text', content: '附图说明 ![图](https://cdn.example.com/tall.png)' }) }
  const expandedMsgs = reactive({})

  let expandApi = null
  let areaEl = null

  const Harness = defineComponent({
    setup() {
      const messageAreaEl = ref(null)
      expandApi = useMessageExpand({
        messageAreaEl,
        pageType: () => 'group',
        pageId: () => 10,
        expandedMsgs,
        isPollMsg: () => false,
      })
      return () => h('div', { class: 'message-area', ref: (el) => { messageAreaEl.value = el; areaEl = el } }, [
        h(MessageBubble, {
          msg: longMsg,
          pageType: 'group',
          isSelf: false,
          senderName: 'Alice',
          pollVoterName: (u) => String(u),
          renderedHtml: '<p>长文</p>',
          clamped: expandApi.isClamped(longMsg),
          expandable: expandApi.isExpandable(longMsg),
          expanded: expandApi.isExpanded(longMsg),
          onToggleExpand: (m) => expandApi.toggleExpand(m),
        }),
        h(MessageBubble, {
          msg: slowImgMsg,
          pageType: 'group',
          isSelf: false,
          senderName: 'Bob',
          pollVoterName: (u) => String(u),
          renderedHtml: '<p>说明 <img class="chat-image" src="https://cdn.example.com/tall.png"></p>',
          clamped: expandApi.isClamped(slowImgMsg),
          expandable: expandApi.isExpandable(slowImgMsg),
          expanded: expandApi.isExpanded(slowImgMsg),
          onToggleExpand: (m) => expandApi.toggleExpand(m),
        }),
      ])
    },
  })

  const app = createApp(Harness)
  app.mount(host)
  await nextTick()

  const row701 = areaEl.querySelector('.msg-row[data-msg-id="701"]')
  const bubble701 = row701.querySelector('.bubble')
  const expandBtn701 = row701.querySelector('.expand-btn')
  chk('长消息按钮：折叠态文案为「展开全文」且 aria-expanded=false',
    expandBtn701?.textContent.trim() === '展开全文' && expandBtn701?.getAttribute('aria-expanded') === 'false')

  // 模拟视口高度 500px：展开一座 3000px 高的长消息时，不应把视口瞬间拉到消息最底部
  areaEl.scrollTop = 100
  areaEl.getBoundingClientRect = () => ({ top: 0, bottom: 500, left: 0, right: 600, width: 600, height: 500 })
  Object.defineProperty(bubble701, 'scrollHeight', { value: 3000, configurable: true })
  row701.getBoundingClientRect = () => {
    const isExp = !!expandedMsgs[701]
    const top = 600 - areaEl.scrollTop // 绝对文档偏移 y = 600，在 scrollTop=100 时位于视口 y=500? 设 y=200 在视口内
    void top
    const docTop = 220
    const hgt = isExp ? 3000 : 300
    return { top: docTop - areaEl.scrollTop, bottom: docTop + hgt - areaEl.scrollTop, left: 0, right: 500, width: 500, height: hgt }
  }

  expandBtn701.click()
  await nextTick()
  chk('长消息按钮：展开后文案切换为「收起」且 aria-expanded=true',
    expandApi.isExpanded(longMsg)
    && row701.querySelector('.expand-btn')?.textContent.trim() === '收起'
    && row701.querySelector('.expand-btn')?.getAttribute('aria-expanded') === 'true')
  chk('长消息展开：不瞬移到底部跳过正文', areaEl.scrollTop === 100, `scrollTop=${areaEl.scrollTop}`)

  // 模拟用户滚到长消息底部（scrollTop = 2800，此时消息顶部 220 - 2800 = -2580 远在视口上方），点击「收起」
  areaEl.scrollTop = 2800
  row701.querySelector('.expand-btn').click()
  await nextTick()
  // 收起后消息顶部应回到视口顶部附近（docTop 220 - scrollTop ≈ 12 => scrollTop = 208），绝不滞留在 2800
  chk('长消息收起：顶部滚出视口时自动锚回消息顶部（不滞留在下方无关消息）',
    !expandApi.isExpanded(longMsg) && Math.abs(areaEl.scrollTop - 208) <= 2,
    `scrollTop=${areaEl.scrollTop}`)

  // 模拟慢速图片在挂载后异步完成加载并撑高气泡，验证 load 事件触发重测
  const row702 = areaEl.querySelector('.msg-row[data-msg-id="702"]')
  const bubble702 = row702.querySelector('.bubble')
  const img702 = row702.querySelector('img.chat-image')
  Object.defineProperty(bubble702, 'scrollHeight', { value: 900, configurable: true })
  Object.defineProperty(img702, 'complete', { value: true, configurable: true })
  img702.dispatchEvent(new win.Event('load', { bubbles: false }))
  await sleep(30)
  await nextTick()
  chk('慢图重测：图片异步 load 后自动识别为可展开长消息', expandApi.isExpandable(slowImgMsg))

  app.unmount()
  host.remove()
}

// ============================================================================
// Suite 4: 图片预览元数据、引用/链接/文件点击代理与多选模式防误触
// ============================================================================
{
  const host = doc.createElement('div')
  doc.body.appendChild(host)

  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  store.multiSelectMode = false
  store.selectedMsgIds = []
  store.messages = {
    801: { id: 801, sender: 2, content: JSON.stringify({ type: 'file', name: ' diagram.png ', mime: 'image/png', data: pngB64, size: 68 }) },
    802: { id: 802, sender: 2, content: JSON.stringify({ type: 'text', content: '看图 ![线段树结构](https://cdn.example.com/seg-tree.webp) 和 [官网](https://7fa4.cn)', reply_to: 801, reply_content: '上一条' }) },
    803: { id: 803, sender: 3, content: JSON.stringify({ type: 'pat', target: 1 }) },
    804: { id: 804, sender: 2, content: JSON.stringify({ type: 'file', name: 'archive.zip', mime: 'application/zip', data: 'UEsDBAoAAAAAA==', size: 12 }) },
  }

  const previews = []
  const jumps = []
  const userInfos = []
  apiState.externalUrls.length = 0
  apiState.downloadedFiles.length = 0

  const area = doc.createElement('div')
  area.className = 'message-area'
  area.innerHTML = `
    <div class="msg-row left" data-msg-id="801">
      <div class="bubble"><div class="bubble-content">
        <img class="chat-image" data-image-msg="1" src="blob:https://example.com/fake-blob-id" data-media="blob:https://example.com/fake-blob-id" data-mime="image/png">
      </div></div>
    </div>
    <div class="msg-row left" data-msg-id="802">
      <div class="bubble"><div class="bubble-content luogu-md">
        ${parseContent(store.messages[802].content, 2)}
        <a id="unsafe-rel-link" href="file:///C:/Windows/System32/calc.exe">危险本地路径</a>
      </div></div>
    </div>
    <div class="msg-row left" data-msg-id="803">
      <div class="bubble"><div class="bubble-content"><div class="pat-msg"><span class="pat-user" data-uid="3">User3</span> 拍了拍你</div></div></div>
    </div>
    <div class="msg-row left" data-msg-id="804">
      <div class="bubble"><div class="bubble-content">${parseContent(store.messages[804].content, 2)}</div></div>
    </div>
  `
  host.appendChild(area)

  const areaRef = ref(area)
  const actions = useMessageActions({
    messageAreaEl: areaRef,
    selfUid: () => 1,
    onForward: () => {},
    onOpenPreview: (p) => previews.push(p),
    onOpenUserInfo: (uid) => userInfos.push(uid),
    onSendPat: () => {},
    onJumpToMessage: (id) => jumps.push(id),
  })
  area.addEventListener('click', actions.onMessageAreaClick)

  // 1) 点击 blob: 形式的附件图片，仍能从 store.messages 回填完整 base64 与文件名
  area.querySelector('.msg-row[data-msg-id="801"] .chat-image').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('图片预览：blob 附件图回填完整 mediaData/mediaMime/title',
    previews.length === 1
    && previews[0].title === 'diagram.png'
    && previews[0].mediaData === pngB64
    && previews[0].mediaMime === 'image/png'
    && !previews[0].src.startsWith('data:image/png;base64,data:'),
    JSON.stringify(previews[0]))

  // 2) 点击行内 Markdown 图片，自动提取 alt 作为标题并推断 webp MIME
  area.querySelector('.msg-row[data-msg-id="802"] img.chat-image').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('图片预览：Markdown 行内图补全 alt 标题与推断 MIME',
    previews.length === 2
    && previews[1].title === '线段树结构'
    && previews[1].src === 'https://cdn.example.com/seg-tree.webp'
    && previews[1].mediaMime === 'image/webp',
    JSON.stringify(previews[1]))

  // 3) 回复引用跳转
  area.querySelector('[data-reply-id="801"]').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('点击代理：回复引用条触发消息跳转', jumps.length === 1 && jumps[0] === 801)

  // 4) 安全外链放行 vs file:// 危险链接拦截
  area.querySelector('a[href="https://7fa4.cn"]').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  area.querySelector('#unsafe-rel-link').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('点击代理：https 外链正常打开且拦截 file:// 协议',
    apiState.externalUrls.length === 1 && apiState.externalUrls[0].startsWith('https://7fa4.cn'))

  // 5) 二进制文件卡片点击下载
  area.querySelector('.file-msg').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('点击代理：二进制附件触发文件下载',
    apiState.downloadedFiles.length === 1 && apiState.downloadedFiles[0].name === 'archive.zip')

  // 6) 多选模式：点击链接 / 图片均切换消息勾选，不误触外链跳转或灯箱预览，且拍一拍不可选
  actions.enterMultiSelect()
  const extBefore = apiState.externalUrls.length
  const prevBefore = previews.length
  const linkEv = new win.MouseEvent('click', { bubbles: true, cancelable: true })
  area.querySelector('a[href="https://7fa4.cn"]').dispatchEvent(linkEv)
  chk('多选模式：点击气泡内链接切换勾选且阻止默认跳转',
    store.selectedMsgIds.includes(802) && linkEv.defaultPrevented && apiState.externalUrls.length === extBefore)

  area.querySelector('.msg-row[data-msg-id="801"] .chat-image').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('多选模式：点击图片附件切换勾选且不弹灯箱预览',
    store.selectedMsgIds.includes(801) && previews.length === prevBefore)

  area.querySelector('.msg-row[data-msg-id="803"] .pat-user').dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('多选模式：拍一拍消息不入选中列表且不弹用户名片',
    !store.selectedMsgIds.includes(803) && userInfos.length === 0)

  actions.exitMultiSelect()
  host.remove()
}

// ============================================================================
// Suite 5: PollCard 交互、单选/自拟双向互斥、IME 合成保护与多选消息透传
// ============================================================================
{
  const host = doc.createElement('div')
  doc.body.appendChild(host)

  const votesSubmitted = []
  const pollState = reactive({
    def: parsePoll({
      type: 'poll',
      content: '今晚训练做哪套题？',
      opts: ['CF Div.1', 'AtCoder ARC', 'Luogu 月赛'],
      multi: false,
      allowCustom: true,
      until: Math.floor(Date.now() / 1000) + 3600,
      votes: { '2': [0], '3': [0], '4': [1] },
    }),
    selfUid: 1,
    voting: false,
    readonly: false,
  })

  const nameMap = { 1: '我', 2: '张三', 3: '李四', 4: '王五' }
  const PollHarness = defineComponent({
    setup() {
      return () => {
        const result = aggregatePoll(pollState.def, 900, pollState.selfUid)
        return h(PollCard, {
          poll: pollState.def,
          result,
          own: false,
          readonly: pollState.readonly,
          voting: pollState.voting,
          nameOf: (uid) => nameMap[uid] || String(uid),
          onVote: (pick, custom) => votesSubmitted.push({ pick, custom }),
        })
      }
    },
  })

  const app = createApp(PollHarness)
  app.mount(host)
  await nextTick()

  // 1) 投票人名单可读性与最高票高亮
  const opts = host.querySelectorAll('.poll-opt')
  chk('PollCard：渲染 3 个内置选项且首项为最高票 leading',
    opts.length === 3 && opts[0].classList.contains('poll-opt--leading'))
  chk('PollCard：行内直接展示可读投票人姓名',
    opts[0].querySelector('.poll-opt-voters')?.textContent.includes('张三、李四'))

  // 2) 单选题「先勾选内置项 → 再输入自拟项」自动清空内置勾选，杜绝 single-multi 作废票
  opts[1].click()
  await nextTick()
  chk('PollCard：点击内置项进入待提交选中态', opts[1].classList.contains('poll-opt--picked'))

  const customInput = host.querySelector('.poll-custom input')
  customInput.value = '   '
  customInput.dispatchEvent(new win.Event('input', { bubbles: true }))
  await nextTick()
  chk('PollCard：纯空格自拟输入给出校验提示且禁止提交',
    host.querySelector('.poll-hint')?.textContent.includes('空格')
    && host.querySelector('.poll-submit')?.disabled === true)

  customInput.value = 'UOJ Round'
  customInput.dispatchEvent(new win.Event('input', { bubbles: true }))
  await nextTick()
  chk('PollCard：单选题输入有效自拟项后自动互斥取消内置勾选',
    !opts[1].classList.contains('poll-opt--picked'))

  // 3) IME 输入法合成中按 Enter 绝不误提交；合成结束后按 Enter 正常提交
  const wrapEl = host.querySelector('.poll-custom-wrap')
  wrapEl.dispatchEvent(new win.Event('compositionstart', { bubbles: true }))
  customInput.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
  await nextTick()
  chk('PollCard：IME 合成态按 Enter 不误提交不可逆投票', votesSubmitted.length === 0)

  wrapEl.dispatchEvent(new win.Event('compositionend', { bubbles: true }))
  customInput.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', isComposing: false, bubbles: true, cancelable: true }))
  await nextTick()
  chk('PollCard：结束 IME 合成后按 Enter 正常提交自拟票（且内置 pick 为空）',
    votesSubmitted.length === 1
    && votesSubmitted[0].pick.length === 0
    && votesSubmitted[0].custom === 'UOJ Round',
    JSON.stringify(votesSubmitted))

  // 4) voting 提交中加载态反馈
  pollState.voting = true
  await nextTick()
  chk('PollCard：voting=true 时提交按钮进入 loading 态且禁用输入框',
    host.querySelector('.poll-submit')?.classList.contains('is-loading')
    && customInput.disabled === true)

  // 5) 多选消息模式（readonly=true）下点击选项允许向上冒泡，供外层切换消息勾选
  pollState.voting = false
  pollState.readonly = true
  await nextTick()
  let bubbledToOuter = false
  host.addEventListener('click', () => { bubbledToOuter = true }, { once: true })
  opts[0].dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }))
  chk('PollCard：readonly 态放行点击冒泡以支持消息多选', bubbledToOuter)

  app.unmount()
  host.remove()
}

console.log(`\ntest-chat-md-bubble：${pass}/${pass + fail} 通过`)
if (fail) process.exit(1)
