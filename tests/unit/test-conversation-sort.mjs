// 回归：会话列表排序必须使用 target-times 回填的 lastSendTime。
// 网页轻客户端首屏没有本地消息（summary.time 全为 0），只按 summary.time 排会退化成按 uid 插入顺序。
import { Window } from 'happy-dom'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, compileScript } from '@vue/compiler-sfc'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const win = new Window({ url: 'https://chat.forfof.cloud/web/' })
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
  try { globalThis[k] = target } catch {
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

const outfile = path.join(os.tmpdir(), `chat-convo-sort-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: [
      "export { createApp, nextTick, reactive, h } from 'vue'",
      "export { store } from './src/renderer/src/store.js'",
      "export { default as ConversationList } from './src/renderer/src/components/chat/ConversationList.vue'",
    ].join('\n'),
    resolveDir: ROOT,
    sourcefile: 'test-conversation-sort-entry.js',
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
const { createApp, nextTick, reactive, h, store, ConversationList } = await import(pathToFileURL(outfile).href)
try { fs.rmSync(outfile, { force: true }) } catch {}

win.document.write('<!DOCTYPE html><html><head></head><body><div id="app"></div></body></html>')
store.setting = { hideNonMutual: false }
store.drafts = {}
store.mutedConvos = {}
store.hiddenConvos = {}
store.messages = {}
store.users = reactive({})
store.groups = reactive({})

const flush = async () => { for (let i = 0; i < 4; i++) { await nextTick(); await new Promise((r) => setTimeout(r, 0)) } }
const root = document.getElementById('app')
let app = null
async function mountList() {
  if (app) app.unmount()
  app = createApp({
    render: () => h(ConversationList, { pageType: 'user', pageId: 1, users: store.users, groups: store.groups, messages: store.messages, isWeb: true }),
  })
  app.config.warnHandler = () => {}
  app.mount(root)
  await flush()
  return Array.from(root.querySelectorAll('.conversation-item .conv-name')).map((el) => el.textContent.trim())
}
const results = []
const chk = (name, cond, detail = '') => results.push([name, !!cond, detail])

try {
  // 1) 网页首屏：无任何本地消息，只有 target-times 回填的 lastSendTime
  store.users = reactive({
    1: { uid: 1, username: 'u1', nickname: 'Alpha', watcher: true, message_ids: [], lastSendTime: 3000 },
    2: { uid: 2, username: 'u2', nickname: 'Beta', watcher: true, message_ids: [], lastSendTime: 1000 },
    3: { uid: 3, username: 'u3', nickname: 'Gamma', watcher: true, message_ids: [], lastSendTime: 2000 },
  })
  let order = await mountList()
  chk('1. 无本地消息时按 lastSendTime 降序（非 uid 顺序）', JSON.stringify(order) === JSON.stringify(['Alpha', 'Gamma', 'Beta']), JSON.stringify(order))

  // 2) 后续轮询 oj-times 更新 lastSendTime（原地改字段）→ 实时重排
  store.users[2].lastSendTime = 5000
  await flush()
  order = Array.from(root.querySelectorAll('.conversation-item .conv-name')).map((el) => el.textContent.trim())
  chk('2. oj-times 更新 lastSendTime 后重排且拉到顶部', JSON.stringify(order) === JSON.stringify(['Beta', 'Alpha', 'Gamma']), JSON.stringify(order))

  // 3) 已加载消息比 lastSendTime 更新时取较大值
  store.messages = reactive({ m3: { id: 'm3', send_time: 9000, sender: 3, content: 'hi' } })
  store.users[3].message_ids.push('m3')
  await flush()
  order = Array.from(root.querySelectorAll('.conversation-item .conv-name')).map((el) => el.textContent.trim())
  chk('3. 本地已加载消息比 lastSendTime 新时取 Math.max → 该会话置顶', JSON.stringify(order) === JSON.stringify(['Gamma', 'Beta', 'Alpha']), JSON.stringify(order))

  // 4) 群聊同样走 lastSendTime 回退
  store.users = reactive({})
  store.messages = reactive({})
  store.groups = reactive({
    40: { gid: 40, name: '群慢', watcher: true, exited: false, blocked: false, message_ids: [], lastSendTime: 500 },
    41: { gid: 41, name: '群快', watcher: true, exited: false, blocked: false, message_ids: [], lastSendTime: 4000 },
  })
  await flush()
  order = Array.from(root.querySelectorAll('.conversation-item .conv-name')).map((el) => el.textContent.trim())
  chk('4. 群聊无本地消息时按 lastSendTime 降序', JSON.stringify(order) === JSON.stringify(['群快', '群慢']), JSON.stringify(order))
} catch (e) {
  results.push(['EXCEPTION: ' + (e.stack || e.message || String(e)), false, ''])
} finally {
  if (app) app.unmount()
}

let failed = 0
for (const [name, ok, detail] of results) {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (ok || !detail ? '' : '  → ' + detail))
  if (!ok) failed++
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed ? 1 : 0)
