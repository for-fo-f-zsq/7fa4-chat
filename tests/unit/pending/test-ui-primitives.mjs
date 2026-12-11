// UI 原语、LIFO 浮层栈与核心 Composables 单测
// 运行：node tests/unit/test-ui-primitives.mjs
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

// ---------- 1. 浏览器 DOM 环境 ----------
const win = new Window({ url: 'https://jx.7fa4.cn:8888/', width: 1024, height: 768 })
const doc = win.document
try {
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true })
} catch {}

const GLOBALS = [
  'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
  'HTMLButtonElement', 'HTMLDivElement', 'HTMLAnchorElement', 'HTMLImageElement',
  'SVGElement', 'Node', 'NodeList', 'Document', 'DocumentFragment',
  'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'FocusEvent',
  'InputEvent', 'MutationObserver', 'DOMParser', 'localStorage', 'sessionStorage',
]
globalThis.window = win
globalThis.document = doc
for (const g of GLOBALS) {
  if (globalThis[g] !== undefined) continue
  if (win[g] !== undefined) {
    try {
      globalThis[g] = win[g]
    } catch {}
  }
}
globalThis.getComputedStyle = win.getComputedStyle?.bind(win) || (() => ({ getPropertyValue: () => '', visibility: 'visible' }))
globalThis.requestAnimationFrame = globalThis.requestAnimationFrame || ((cb) => setTimeout(() => cb(Date.now()), 0))
globalThis.cancelAnimationFrame = globalThis.cancelAnimationFrame || clearTimeout
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}
if (!win.matchMedia) {
  win.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
}

// happy-dom 中元素默认无布局尺寸，给可见交互控件补非空 getClientRects 以便 UiModal focusables() 识别
const origGetClientRects = win.HTMLElement.prototype.getClientRects
win.HTMLElement.prototype.getClientRects = function () {
  if (this.hasAttribute('hidden') || this.style?.display === 'none') return []
  const r = origGetClientRects ? origGetClientRects.call(this) : []
  return r && r.length ? r : [{ top: 0, left: 0, right: 80, bottom: 32, width: 80, height: 32 }]
}

// ---------- 2. esbuild 编译 SFC 套件 ----------
const vueSfcPlugin = {
  name: 'vue-sfc',
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8')
      const { descriptor, errors } = parse(source, { filename: args.path })
      if (errors.length) return { errors: errors.map((e) => ({ text: String(e.message || e) })) }
      const id = 'u' + Math.abs(args.path.split('').reduce((a, c) => a + c.charCodeAt(0), 0)).toString(36)
      const compiled = compileScript(descriptor, { id, inlineTemplate: true })
      return { contents: compiled.content, loader: 'js', resolveDir: path.dirname(args.path) }
    })
  },
}

const outfile = path.join(os.tmpdir(), `ui-prim-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: `
      export * from './src/renderer/src/ui/index.js'
      export * from './src/renderer/src/composables/useDialog.js'
      export * from './src/renderer/src/composables/useToast.js'
      export * from './src/renderer/src/composables/useNarrow.js'
      export * from './src/renderer/src/composables/useMuteConfirm.js'
      export * from './src/renderer/src/composables/useSplitPane.js'
      export * from './src/renderer/src/composables/useFloatingDrag.js'
      export * from './src/renderer/src/composables/useFileDrop.js'
      export * from './src/renderer/src/composables/useWindowControls.js'
      export * from './src/renderer/src/composables/useNowSeconds.js'
      export * from './src/renderer/src/composables/vClickOutside.js'
      export { createApp, defineComponent, h, ref, nextTick } from 'vue'
    `,
    resolveDir: ROOT,
    sourcefile: 'ui-prim-entry.js',
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile,
  plugins: [vueSfcPlugin],
  loader: { '.css': 'empty' },
  alias: { '@': path.join(ROOT, 'src/renderer/src') },
  define: {
    'process.env.NODE_ENV': '"production"',
    'import.meta.env.DEV': 'false',
    'import.meta.env.PROD': 'true',
  },
})

try {
  const mod = await import(pathToFileURL(outfile).href)
  const {
    createApp,
    defineComponent,
    h,
    ref,
    nextTick,
    // overlayStack re-exports
    createOverlayId,
    pushOverlay,
    hasOverlay,
    isTopOverlay,
    isTopModal,
    getOverlayDepth,
    // UI components
    UiAvatar,
    UiButton,
    UiDialogHost,
    UiDropdown,
    UiEmptyState,
    UiInput,
    UiMenu,
    UiModal,
    UiPopover,
    UiProgress,
    UiTabs,
    UiTextarea,
    UiToastHost,
    UiTooltip,
    // Composables
    activeDialog,
    registerDialogHost,
    resolveActiveDialog,
    showAlert,
    showConfirm,
    showPrompt,
    toasts,
    showToast,
    updateToast,
    dismissAllToasts,
    registerToastHost,
    useNarrow,
    useMuteConfirm,
    useSplitPane,
    useFileDrop,
    useWindowControls,
    vClickOutside,
  } = mod

  function pressKey(target, key, extra = {}) {
    const ev = new win.KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...extra,
    })
    target.dispatchEvent(ev)
    return ev
  }

  // =========================================================================
  // 1. overlayStack LIFO Escape & Modal Focus-Trap Coordination
  // =========================================================================
  {
    chk(
      '1.1 @/ui 完整导出 overlayStack 六个原语函数',
      typeof createOverlayId === 'function' &&
        typeof pushOverlay === 'function' &&
        typeof hasOverlay === 'function' &&
        typeof isTopOverlay === 'function' &&
        typeof isTopModal === 'function' &&
        typeof getOverlayDepth === 'function'
    )

    let globalDocEscCount = 0
    const onEarlyDocEsc = (e) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented) globalDocEscCount++
    }
    // 模拟 useGlobalShortcuts 先于所有浮层挂载在 document 冒泡阶段
    doc.addEventListener('keydown', onEarlyDocEsc)

    const closedOrder = []
    const m1 = pushOverlay({
      modal: true,
      onEscape: () => {
        closedOrder.push('modal-1')
        m1()
        return true
      },
    })
    const pop = pushOverlay({
      modal: false,
      onEscape: () => {
        closedOrder.push('popover')
        pop()
        return true
      },
    })
    const dd = pushOverlay({
      modal: false,
      onEscape: () => {
        closedOrder.push('dropdown')
        dd()
        return true
      },
    })

    chk('1.2 混合栈深度与顶层判定正确', getOverlayDepth() === 3 && isTopModal(m1.id) && isTopOverlay(dd.id) && !isTopOverlay(m1.id))

    const btn = doc.createElement('button')
    doc.body.appendChild(btn)

    // IME 组合输入期间按 Escape 不得触发任何浮层关闭
    pressKey(btn, 'Escape', { isComposing: true })
    chk('1.3 IME isComposing 期间按 Escape 不误关顶层浮层', getOverlayDepth() === 3 && closedOrder.length === 0)

    // 依次按 Escape：dropdown -> popover -> modal-1，且 document 冒泡监听器 0 次触发
    pressKey(btn, 'Escape')
    chk('1.4 第 1 次 Escape 仅关闭顶层 dropdown，不波及 popover/modal', closedOrder.join(',') === 'dropdown' && getOverlayDepth() === 2 && globalDocEscCount === 0)

    // 直接在 document 上派发（测试捕获阶段拦截）
    pressKey(doc, 'Escape')
    chk('1.5 直接向 document 派发 Escape 仍由捕获阶段优先关闭 popover，不触发全局监听', closedOrder.join(',') === 'dropdown,popover' && getOverlayDepth() === 1 && globalDocEscCount === 0)

    // 在 modal-1 之上压入一个 persistent 模态框（onEscape 返回 true 但自身不关闭）
    let persistentHit = 0
    const m2 = pushOverlay({
      modal: true,
      onEscape: () => {
        persistentHit++
        return true
      },
    })
    chk('1.6 嵌套双 Modal 时仅内层为 isTopModal', isTopModal(m2.id) && !isTopModal(m1.id))
    pressKey(btn, 'Escape')
    chk('1.7 前景 persistent 模态吞掉 Escape，绝不穿透关闭下层父级 Modal', persistentHit === 1 && getOverlayDepth() === 2 && !closedOrder.includes('modal-1'))

    m2()
    pressKey(btn, 'Escape')
    chk('1.8 内层卸载后 Escape 正常关闭外层 modal-1，栈清空', closedOrder.join(',') === 'dropdown,popover,modal-1' && !hasOverlay() && globalDocEscCount === 0)

    doc.removeEventListener('keydown', onEarlyDocEsc)
    btn.remove()
  }

  // =========================================================================
  // 2. 真实挂载组件：UiModal 嵌套 + UiInput clearable + UiDropdown 搜索/全选
  // =========================================================================
  {
    const outerOpen = ref(true)
    const innerOpen = ref(false)
    const innerPersistent = ref(false)
    const searchVal = ref('hello')
    const enterHits = ref(0)
    const ddVal = ref([])

    const triggerOutside = doc.createElement('button')
    triggerOutside.textContent = 'Trigger'
    doc.body.appendChild(triggerOutside)
    triggerOutside.focus()

    const App = defineComponent({
      setup() {
        return () =>
          h('div', [
            h(
              UiModal,
              {
                open: outerOpen.value,
                title: '外层群聊弹窗',
                'onUpdate:open': (v) => { outerOpen.value = v },
              },
              {
                default: () => [
                  h(UiInput, {
                    modelValue: searchVal.value,
                    clearable: true,
                    autofocus: true,
                    'onUpdate:modelValue': (v) => { searchVal.value = v },
                    onEnter: () => { enterHits.value += 1 },
                  }),
                  h(UiDropdown, {
                    modelValue: ddVal.value,
                    options: [
                      { value: 'a', label: 'Alice' },
                      { value: 'b', label: 'Bob' },
                    ],
                    multiple: true,
                    searchable: true,
                    selectAll: true,
                    'onUpdate:modelValue': (v) => { ddVal.value = v },
                  }),
                ],
              }
            ),
            innerOpen.value
              ? h(
                  UiModal,
                  {
                    open: innerOpen.value,
                    title: '内层确认弹窗',
                    persistent: innerPersistent.value,
                    'onUpdate:open': (v) => { innerOpen.value = v },
                  },
                  {
                    default: () => h(UiButton, { variant: 'primary' }, () => '内层按钮'),
                  }
                )
              : null,
          ])
      },
    })

    const host = doc.createElement('div')
    doc.body.appendChild(host)
    const app = createApp(App)
    app.mount(host)
    await nextTick()
    await nextTick()

    const inputEl = doc.querySelector('.ui-input-el')
    chk('2.1 UiModal 初始聚焦保留 autofocus 输入框而非抢焦到右上角关闭按钮', doc.activeElement === inputEl)

    // IME Enter 不触发 @enter，普通 Enter 触发
    pressKey(inputEl, 'Enter', { isComposing: true })
    pressKey(inputEl, 'Enter', { isComposing: false })
    chk('2.2 UiInput 拦截 IME 组合期 Enter，仅正常 Enter 触发提交', enterHits.value === 1)

    // 非空 clearable 输入框第 1 次按 Escape：仅清空文本，不关闭外层 UiModal
    pressKey(inputEl, 'Escape')
    await nextTick()
    chk('2.3 UiInput 非空时按 Escape 清空文本且阻止冒泡，父级 UiModal 保持打开', searchVal.value === '' && outerOpen.value === true)

    // 打开嵌套 UiDropdown，测试搜索框输入空格不误选 + 聚焦全选按钮按 Escape 仅关闭下拉框
    const ddTrigger = doc.querySelector('.ui-dropdown__trigger')
    ddTrigger.click()
    await nextTick()
    await nextTick()
    const ddSearch = doc.querySelector('.ui-dropdown__input')
    chk('2.4 UiDropdown 打开后搜索框已挂载', Boolean(ddSearch))
    const spaceEv = pressKey(ddSearch, ' ')
    chk('2.5 UiDropdown 多选搜索框内按空格键不被拦截、不误切换选项', !spaceEv.defaultPrevented && ddVal.value.length === 0)

    const selectAllBtn = doc.querySelector('.ui-dropdown__select-all')
    selectAllBtn.focus()
    pressKey(selectAllBtn, 'Escape')
    await nextTick()
    await sleep(30)
    chk(
      '2.6 焦点在全选按钮时按 Escape 仅关闭 UiDropdown，外层 UiModal 保持打开',
      !doc.querySelector('.ui-dropdown__panel') && outerOpen.value === true,
      `panel=${Boolean(doc.querySelector('.ui-dropdown__panel'))}, outerOpen=${outerOpen.value}`
    )

    // 打开内层 persistent Modal，测试 Escape 不穿透 + 卸载时恢复焦点
    ddTrigger.focus()
    innerPersistent.value = true
    innerOpen.value = true
    await nextTick()
    await nextTick()
    pressKey(doc.activeElement || doc.body, 'Escape')
    await nextTick()
    chk('2.7 内层 persistent UiModal 吞掉 Escape，外层与内层均保持打开', innerOpen.value === true && outerOpen.value === true)

    // 模拟 v-if 直接卸载内层 Modal，焦点应还原回打开前的 ddTrigger
    innerOpen.value = false
    await nextTick()
    chk('2.8 v-if 直接卸载 UiModal 时 onBeforeUnmount 仍可靠还原触发器焦点', doc.activeElement === ddTrigger)

    // 现在按 Escape 关闭外层 Modal
    pressKey(ddTrigger, 'Escape')
    await nextTick()
    chk('2.9 内层关闭后再按 Escape 正常关闭外层 UiModal', outerOpen.value === false)

    app.unmount()
    host.remove()
    triggerOutside.remove()
  }

  // =========================================================================
  // 3. UiTabs / UiTextarea / UiTooltip / UiAvatar / UiEmptyState / UiProgress
  // =========================================================================
  {
    const tabKey = ref('t1')
    const taVal = ref('line1\nline2')
    const tipDisabled = ref(false)
    const popOpen = ref(true)

    const App2 = defineComponent({
      setup() {
        return () =>
          h('div', [
            h(UiTabs, {
              modelValue: tabKey.value,
              items: [
                { key: 't1', label: '一' },
                { key: 't2', label: '二' },
                { key: 't3', label: '三（禁用）', disabled: true },
              ],
              'onUpdate:modelValue': (v) => { tabKey.value = v },
            }),
            h(UiTextarea, {
              modelValue: taVal.value,
              autoResize: true,
              maxHeight: 120,
              ariaLabel: '多行输入',
            }),
            h(
              UiTooltip,
              { content: '提示文案', delay: 0, disabled: tipDisabled.value, placement: 'bottom-end' },
              () => h('button', { id: 'tip-btn', 'aria-describedby': 'existing-help' }, '悬停按钮')
            ),
            h(
              UiPopover,
              { open: popOpen.value, 'onUpdate:open': (v) => { popOpen.value = v } },
              {
                trigger: () => h('button', '弹层按钮'),
                content: () => h('div', '弹层内容'),
              }
            ),
            h(UiAvatar, { name: '🐱猫咪' }),
            h(UiEmptyState, { icon: 'fa-heart', title: '空' }),
            h(UiProgress, { value: Number.NaN }),
          ])
      },
    })

    const host2 = doc.createElement('div')
    doc.body.appendChild(host2)
    const app2 = createApp(App2)
    app2.mount(host2)
    await nextTick()
    await nextTick()

    // UiTabs End 键回退到最后一个未禁用标签 t2（而非跳到 t1）
    const tabList = host2.querySelector('.ui-tabs__list')
    pressKey(tabList, 'End')
    await nextTick()
    chk('3.1 UiTabs 末项禁用时按 End 键回退选中最后一个可用项 t2', tabKey.value === 't2')

    // UiTextarea 超出 maxHeight 时自动切换 overflowY = auto
    const taEl = host2.querySelector('.ui-textarea-el')
    Object.defineProperty(taEl, 'scrollHeight', { value: 260, configurable: true })
    taVal.value = '超长多行内容\n'.repeat(20)
    await nextTick()
    await nextTick()
    chk('3.2 UiTextarea autoResize 超过 maxHeight 时切换 overflowY=auto 可滚动', taEl.style.overflowY === 'auto' && taEl.getAttribute('aria-label') === '多行输入')

    // UiTooltip 触摸指针不悬停粘滞；焦点触发保留原有 aria-describedby 且禁用时自动隐藏清理
    const tipTrigger = host2.querySelector('.ui-tooltip__trigger')
    const tipBtn = host2.querySelector('#tip-btn')
    tipTrigger.dispatchEvent(new win.PointerEvent('pointerenter', { bubbles: true, pointerType: 'touch' }))
    await sleep(15)
    const tipEl = doc.querySelector('.ui-tooltip')
    chk('3.3 UiTooltip 忽略 pointerType=touch 的 pointerenter，杜绝触屏粘滞', tipEl.style.display === 'none')

    tipBtn.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true }))
    await nextTick()
    const descWhileOpen = tipBtn.getAttribute('aria-describedby') || ''
    chk('3.4 UiTooltip 聚焦打开时保留元素原有 aria-describedby 并支持复合方位 bottom-end', descWhileOpen.includes('existing-help') && tipEl.getAttribute('data-placement')?.includes('-end'))

    tipDisabled.value = true
    await nextTick()
    await sleep(30)
    chk(
      '3.5 UiTooltip 在 disabled 变真时立即隐藏并还原原有 aria-describedby',
      tipEl.style.display === 'none' && tipBtn.getAttribute('aria-describedby') === 'existing-help',
      `display=${tipEl.style.display}, desc=${tipBtn.getAttribute('aria-describedby')}`
    )

    // UiPopover 关闭瞬间保留坐标样式（不清空为 {} 跳回左上角）
    const popPanel = doc.querySelector('.ui-popover__panel')
    const hadTopBeforeClose = Boolean(popPanel?.style.top)
    popOpen.value = false
    await nextTick()
    chk('3.6 UiPopover 打开时正确写入固定定位坐标', hadTopBeforeClose)

    // UiAvatar emoji 首字符、UiEmptyState 裸 fa-* 补前缀、UiProgress NaN 防御
    const avatarText = host2.querySelector('.ui-avatar-text')?.textContent
    const emptyIcon = host2.querySelector('.ui-empty-icon i')?.className || ''
    const progressStyle = host2.querySelector('.ui-progress-bar')?.getAttribute('style') || ''
    chk('3.7 UiAvatar 正确提取双码元 Emoji 首字符不产生乱码代理对', avatarText === '🐱')
    chk('3.8 UiEmptyState 自动将裸 fa-heart 补全为 FontAwesome 6 兼容的 fas fa-heart', emptyIcon.includes('fas') && emptyIcon.includes('fa-heart'))
    chk('3.9 UiProgress 对 NaN 输入兜底为 0%', progressStyle.includes('--p: 0%'))

    app2.unmount()
    host2.remove()
  }

  // =========================================================================
  // 4. useNarrow：同步初始值 + Android 多帧软键盘弹出防误判
  // =========================================================================
  {
    win.innerWidth = 390
    win.innerHeight = 844

    let narrowRef
    const NarrowComp = defineComponent({
      setup() {
        const { isNarrow } = useNarrow()
        narrowRef = isNarrow
        return () => h('input', { id: 'mobile-input' })
      },
    })
    const nh = doc.createElement('div')
    doc.body.appendChild(nh)
    const napp = createApp(NarrowComp)
    napp.mount(nh)

    chk('4.1 useNarrow 窄屏 (390×844) 初始同步判定为窄模式无首帧闪烁', narrowRef.value === true)

    // 模拟软键盘分多帧滑出：844 -> 650 -> 500 -> 460（高宽比已跌至 1.18 < 1.4）
    for (const hVal of [650, 500, 460]) {
      win.innerHeight = hVal
      win.dispatchEvent(new win.Event('resize'))
    }
    chk('4.2 Android 软键盘分多帧弹出 (844->650->500->460) 保持 isNarrow=true 不崩布局', narrowRef.value === true)

    // 恢复高度并聚焦输入框，模拟 60fps 小步长连续平滑顶起 (每帧仅 -50px <= 150px)
    win.innerHeight = 844
    win.dispatchEvent(new win.Event('resize'))
    nh.querySelector('#mobile-input').focus()
    for (const hVal of [790, 740, 680, 620, 560, 490]) {
      win.innerHeight = hVal
      win.dispatchEvent(new win.Event('resize'))
    }
    chk('4.3 输入框聚焦期连续小步长高度收缩同样保持 isNarrow=true', narrowRef.value === true)

    // 真正横屏旋转 (844×390) 应立即响应切换为宽屏
    win.innerWidth = 844
    win.innerHeight = 390
    win.dispatchEvent(new win.Event('resize'))
    chk('4.4 真实横屏旋转 (844×390) 立即切换为宽屏模式 isNarrow=false', narrowRef.value === false)

    napp.unmount()
    nh.remove()
    win.innerWidth = 1024
    win.innerHeight = 768
  }

  // =========================================================================
  // 5. useDialog：队列顺序、expectedId 防误关竞态与兜底宿主自动卸载
  // =========================================================================
  {
    // 先在无显式宿主时调一次，触发 fallback 挂载
    const pAlert = showAlert('第一条提示')
    await nextTick()
    chk('5.1 无显式宿主时调用 showAlert 自动挂载兜底容器', Boolean(doc.querySelector('[data-ui-dialog-fallback]')))

    // 再挂载正式 UiDialogHost，应自动卸载兜底宿主避免双弹窗重影
    const dh = doc.createElement('div')
    doc.body.appendChild(dh)
    const dapp = createApp(UiDialogHost)
    dapp.mount(dh)
    await nextTick()
    chk('5.2 正式 UiDialogHost 挂载后自动卸载兜底容器，杜绝双实例重叠', !doc.querySelector('[data-ui-dialog-fallback]'))

    const pConfirm = showConfirm({ title: '确认删除', message: '不可恢复', danger: true })
    const pPrompt = showPrompt({ title: '重命名', defaultValue: '初始名' })

    const firstId = activeDialog.value?.id
    resolveActiveDialog(true, null, firstId)
    await pAlert
    await nextTick()

    const secondId = activeDialog.value?.id
    chk('5.3 队列按 FIFO 推进到第二条 danger confirm', activeDialog.value?.kind === 'confirm' && secondId !== firstId)

    // 用已过期的 firstId 调用 resolveActiveDialog 不得误取消当前的第二条对话框
    resolveActiveDialog(false, null, firstId)
    chk('5.4 expectedId 守卫拦截过期关闭回调，不会误取消下一条排队弹窗', activeDialog.value?.id === secondId)

    resolveActiveDialog(false, null, secondId)
    const confirmRes = await pConfirm
    await nextTick()
    const thirdId = activeDialog.value?.id
    resolveActiveDialog(true, '新群名', thirdId)
    const promptRes = await pPrompt

    chk('5.5 confirm/prompt 返回值精确符合契约', confirmRes === false && promptRes === '新群名' && activeDialog.value === null)

    dapp.unmount()
    dh.remove()
  }

  // =========================================================================
  // 6. useToast：无 key 重复提示自动合并计数 + 独立工具窗兜底 updateToast 修复
  // =========================================================================
  {
    dismissAllToasts()
    // 6a. 独立工具窗兜底模式（hostCount === 0）
    const fId1 = showToast('保存成功', 'success', 5000)
    const fId2 = showToast('保存成功', 'success', 5000)
    const fbCountEl = doc.querySelector('[data-ui-toast-fallback] span')
    chk('6.1 兜底模式下相同无 key 提示自动合并并显示 ×2', fId1 === fId2 && fbCountEl?.textContent === '×2')

    updateToast(fId1, { message: '正在上传 50%…' })
    chk('6.2 兜底模式下调用 updateToast 更新文案不会误自增 count', fbCountEl?.textContent === '×2')

    const errId = showToast('网络断开', 'error', 5000)
    const fbAlerts = doc.querySelectorAll('[data-ui-toast-fallback] [role="alert"]')
    chk('6.3 兜底模式下 error 类型提示设置 role="alert"', errId !== fId1 && fbAlerts.length === 1)
    dismissAllToasts()

    // 6b. 主窗口 UiToastHost 模式
    const th = doc.createElement('div')
    doc.body.appendChild(th)
    const tapp = createApp(UiToastHost)
    tapp.mount(th)
    await nextTick()

    const idA = showToast('文档内容为空', 'warning', 5000)
    const idB = showToast('文档内容为空', 'warning', 5000)
    const idC = showToast('文档内容为空', { type: 'warning', key: null }, 5000)
    await nextTick()
    chk(
      '6.4 宿主模式下无 key 重复提示合并为单条 count=2，显式 key:null 可独立新增',
      idA === idB && idC !== idA && toasts.value.length === 2 && toasts.value.find((t) => t.id === idA)?.count === 2
    )

    dismissAllToasts()
    tapp.unmount()
    th.remove()
  }

  // =========================================================================
  // 7. useMuteConfirm / vClickOutside / useWindowControls / useFileDrop / useSplitPane
  // =========================================================================
  {
    dismissAllToasts()
    const unregHost = registerToastHost()
    const submitted = []
    const { muteModalVisible, requestMute, onMuteMinutesConfirm } = useMuteConfirm((payload) => submitted.push(payload))

    requestMute(42)
    onMuteMinutesConfirm('10abc')
    chk('7.1 useMuteConfirm 拒绝带脏字符的分钟数 "10abc" 并保持弹窗打开', submitted.length === 0 && muteModalVisible.value === true)

    onMuteMinutesConfirm('0')
    chk('7.2 useMuteConfirm 支持合法 0 分钟（解除禁言）并关闭弹窗', submitted.length === 1 && submitted[0].muteMinutes === 0 && submitted[0].targetId === 42 && muteModalVisible.value === false)
    unregHost()
    dismissAllToasts()

    // vClickOutside：忽略同 tick 挂载点击、忽略内拖外放、支持外部点击与回调热更新
    let outsideHits = 0
    const box = doc.createElement('div')
    const inner = doc.createElement('span')
    box.appendChild(inner)
    doc.body.appendChild(box)
    vClickOutside.mounted(box, { value: () => { outsideHits += 1 } })

    // 同 tick 冒泡点击不应误触发
    doc.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
    chk('7.3 vClickOutside 忽略挂载同 tick 冒泡的打开点击', outsideHits === 0)

    await nextTick()
    // 从内部按下、在外部抬起释放，不应触发外部关闭
    inner.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }))
    doc.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
    chk('7.4 vClickOutside 忽略内部按下拖出外部释放的文本选择手势', outsideHits === 0)

    vClickOutside.updated(box, { value: () => { outsideHits += 10 } })
    doc.body.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }))
    doc.body.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
    chk('7.5 vClickOutside 真实外部点击触发更新后的最新回调', outsideHits === 10)
    vClickOutside.unmounted(box)
    box.remove()

    // useWindowControls：异步初始化完成前已卸载时，不得泄漏 onWindowMaximized 订阅
    let resolveMax
    let subCount = 0
    win.api = {
      windowIsMaximized: () => new Promise((r) => { resolveMax = r }),
      onWindowMaximized: () => {
        subCount++
        return () => { subCount-- }
      },
    }
    const WinCtrlComp = defineComponent({
      setup() {
        useWindowControls()
        return () => null
      },
    })
    const wh = doc.createElement('div')
    const wapp = createApp(WinCtrlComp)
    wapp.mount(wh)
    wapp.unmount()
    resolveMax(true)
    await sleep(10)
    chk('7.6 useWindowControls 在异步 IPC 返回前卸载绝不泄漏主进程事件监听', subCount === 0)

    // useFileDrop：移出根容器或窗口失焦时重置拖拽态
    const drop = useFileDrop()
    const zone = doc.createElement('div')
    const outsideEl = doc.createElement('div')
    doc.body.append(zone, outsideEl)
    drop.onDragEnter({ preventDefault() {}, dataTransfer: { types: ['Files'] } })
    drop.onDragEnter({ preventDefault() {}, dataTransfer: { types: ['Files'] } })
    chk('7.7 useFileDrop 子节点进入累加深度保持 isDragging=true', drop.isDragging.value === true)
    drop.onDragLeave({ preventDefault() {}, currentTarget: zone, relatedTarget: outsideEl })
    chk('7.8 useFileDrop 指针彻底离开根容器时立即归零拖拽态', drop.isDragging.value === false)
    zone.remove()
    outsideEl.remove()

    // useSplitPane：支持触摸坐标与 body 样式恢复
    const split = useSplitPane({ initial: 240, min: 180, max: 400 })
    split.startResize({ touches: [{ clientX: 200, clientY: 0 }], preventDefault() {} })
    chk('7.9 useSplitPane 支持触摸起始并锁定 body col-resize 光标', split.isResizing.value === true && doc.body.style.cursor === 'col-resize')
    win.dispatchEvent(Object.assign(new win.Event('touchmove'), { touches: [{ clientX: 280, clientY: 0 }] }))
    win.dispatchEvent(new win.Event('touchend'))
    chk('7.10 useSplitPane 触摸拖拽更新尺寸并在结束时还原 body 光标', split.size.value === 320 && split.isResizing.value === false && doc.body.style.cursor === '')
  }
} finally {
  try {
    fs.unlinkSync(outfile)
  } catch {}
}

console.log(`\n[test-ui-primitives] 通过 ${pass} / ${pass + fail}`)
if (fail > 0) process.exit(1)
