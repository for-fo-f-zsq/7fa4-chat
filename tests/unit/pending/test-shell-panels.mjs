// Shell & Panels 单测套件：
// 覆盖 changelog-md（XSS / inline code & bold / .change-text / 分段检索）、
// useDataBackup（凭据剥离 / 损坏 JSON 拦截 / busy 防重入 / 导入归一化与主题同步）、
// useAppOverlays / useDonateQr / EditableTitle (IME) / NavBar / WelcomeIntro / PanelShell / ToolHost / GroupActionMenu。
//
// 运行：node tests/unit/test-shell-panels.mjs

import { Window } from 'happy-dom'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, compileScript } from '@vue/compiler-sfc'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

// ---------- 1. happy-dom 浏览器全局环境 ----------
const win = new Window({ url: 'https://jx.7fa4.cn/' })
win.document.write('<!DOCTYPE html><html><head></head><body></body></html>')
const NEEDED = [
  'document', 'window', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage', 'screen',
  'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame',
  'HTMLElement', 'Element', 'Node', 'NodeFilter', 'EventTarget', 'Event', 'CustomEvent',
  'KeyboardEvent', 'MouseEvent', 'InputEvent', 'CompositionEvent',
  'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
  'Document', 'ShadowRoot', 'DocumentFragment', 'Text', 'Comment', 'Range', 'Selection',
  'DOMParser', 'XMLSerializer', 'AbortController', 'Blob', 'Image',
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

// ---------- 2. esbuild + SFC 内存构建 ----------
const vueSfc = {
  name: 'vue-sfc',
  setup(build) {
    build.onLoad({ filter: /\.vue$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8')
      const { descriptor, errors } = parse(source, { filename: args.path })
      if (errors.length) return { errors: errors.map((e) => ({ text: String(e.message || e) })) }
      const id = 'sp' + Math.abs(args.path.split('').reduce((a, c) => a + c.charCodeAt(0), 0)).toString(36)
      const compiled = compileScript(descriptor, { id, inlineTemplate: true })
      return { contents: compiled.content, loader: 'js', resolveDir: path.dirname(args.path) }
    })
  },
}

const outfile = path.join(os.tmpdir(), `shell-panels-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: `
      export { createApp, nextTick, ref, reactive, h } from 'vue'
      export { store } from './src/renderer/src/store.js'
      export {
        renderChangelogMarkdown,
        parseChangelogSections,
        filterChangelogSections,
        renderChangelogSections,
        formatChangelogInline,
      } from './src/renderer/src/changelog-md.js'
      export { useDataBackup, sanitizeBackupSetting } from './src/renderer/src/composables/modals/useDataBackup.js'
      export { useDonateQr } from './src/renderer/src/composables/modals/useDonateQr.js'
      export { useAppOverlays } from './src/renderer/src/composables/app/useAppOverlays.js'
      export { activeDialog, registerDialogHost, resolveActiveDialog } from './src/renderer/src/composables/useDialog.js'
      export { toasts, registerToastHost, dismissAllToasts } from './src/renderer/src/composables/useToast.js'
      export { pushOverlay, hasOverlay } from './src/renderer/src/ui/overlayStack.js'
      export { default as EditableTitle } from './src/renderer/src/components/common/EditableTitle.vue'
      export { default as NavBar } from './src/renderer/src/components/common/NavBar.vue'
      export { default as SponsorTable } from './src/renderer/src/components/common/SponsorTable.vue'
      export { default as WelcomeIntro } from './src/renderer/src/components/onboarding/WelcomeIntro.vue'
      export { default as PanelShell } from './src/renderer/src/components/common/PanelShell.vue'
      export { default as ToolHost } from './src/renderer/src/components/common/ToolHost.vue'
      export { default as GroupActionMenu } from './src/renderer/src/components/common/GroupActionMenu.vue'
      export { default as ChangelogViewer } from './src/renderer/src/components/common/ChangelogViewer.vue'
      export { default as UpdatePanel } from './src/renderer/src/components/panels/UpdatePanel.vue'
      export { default as Onboarding } from './src/renderer/src/components/onboarding/Onboarding.vue'
    `,
    resolveDir: ROOT,
    sourcefile: 'test-shell-panels-entry.js',
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile,
  alias: { '@': path.join(ROOT, 'src/renderer/src') },
  plugins: [vueSfc],
  loader: { '.css': 'empty', '.ico': 'dataurl', '.png': 'dataurl' },
  define: {
    'process.env.NODE_ENV': '"development"',
    'import.meta.env.DEV': 'false',
    'import.meta.env.PROD': 'true',
    'import.meta.env.MODE': '"production"',
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
  logLevel: 'silent',
})

const mod = await import(pathToFileURL(outfile).href)
try { fs.rmSync(outfile, { force: true }) } catch {}

const {
  createApp,
  nextTick,
  h,
  store,
  renderChangelogMarkdown,
  parseChangelogSections,
  filterChangelogSections,
  renderChangelogSections,
  useDataBackup,
  sanitizeBackupSetting,
  useDonateQr,
  useAppOverlays,
  activeDialog,
  registerDialogHost,
  resolveActiveDialog,
  toasts,
  registerToastHost,
  dismissAllToasts,
  pushOverlay,
  EditableTitle,
  NavBar,
  SponsorTable,
  WelcomeIntro,
  PanelShell,
  ToolHost,
  GroupActionMenu,
  ChangelogViewer,
  UpdatePanel,
  Onboarding,
} = mod

const unregisterDialog = registerDialogHost()
const unregisterToast = registerToastHost()

const results = []
function chk(name, cond, detail = '') {
  results.push([name, Boolean(cond), detail])
}
const tick = () => new Promise((r) => setTimeout(r, 0))
const flush = async (n = 3) => {
  for (let i = 0; i < n; i++) {
    await nextTick()
    await tick()
  }
}

// =====================================================================
// 1. changelog-md：XSS 转义、行内 `code` & **bold**、.change-text 结构与分段检索
// =====================================================================
{
  chk('changelog 空输入返回空串', renderChangelogMarkdown('') === '' && renderChangelogMarkdown(null) === '')

  const md = [
    '## 4.0.0',
    '- 新功能：引入 `tokens.css` 与 **24 类组件**，拦截 <script>alert(1)</script>',
    '- 修复：处理 `a **b** <img src=x onerror=alert(1)>` 边界',
    '- 通知：欢迎体验新版本',
    '- 普通无标签条目 **加粗**',
    '补充段落说明 `/chat/info`',
    '## 3.8.3',
    '- 优化：支持 APNG 动图',
  ].join('\n')

  const html = renderChangelogMarkdown(md)
  chk('changelog 标题渲染为 h2', html.includes('<h2>4.0.0</h2>') && html.includes('<h2>3.8.3</h2>'))
  chk('changelog 标签渲染为对应 change-tag 类',
    html.includes('<span class="change-tag new">新功能</span>') &&
    html.includes('<span class="change-tag fix">修复</span>') &&
    html.includes('<span class="change-tag notice">通知</span>') &&
    html.includes('<span class="change-tag improve">优化</span>')
  )
  chk('changelog 条目正文包裹在 .change-text 中以兼容 flex 布局',
    html.includes('<span class="change-text">引入 <code>tokens.css</code> 与 <strong>24 类组件</strong>')
  )
  chk('changelog 严格转义潜在 XSS 标签',
    !html.includes('<script>') &&
    html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
    !html.includes('<img src=x') &&
    html.includes('&lt;img src=x onerror=alert(1)&gt;')
  )
  chk('changelog 行内代码块内部不误触发 **bold**',
    html.includes('<code>a **b** &lt;img src=x onerror=alert(1)&gt;</code>')
  )
  chk('changelog 无标签条目与段落均支持行内格式',
    html.includes('<li><span class="change-text">普通无标签条目 <strong>加粗</strong></span></li>') &&
    html.includes('<p>补充段落说明 <code>/chat/info</code></p>')
  )

  const sections = parseChangelogSections(md)
  chk('parseChangelogSections 拆分为 2 个版本段', sections.length === 2 && sections[0].version === '4.0.0')
  const hitByVer = filterChangelogSections(sections, 'v3.8')
  chk('filterChangelogSections 支持带 v 前缀搜版本号', hitByVer.length === 1 && hitByVer[0].version === '3.8.3')
  const hitByKw = filterChangelogSections(sections, 'tokens.css')
  chk('filterChangelogSections 支持按关键词过滤单条记录',
    hitByKw.length === 1 && hitByKw[0].blocks.length === 1 && renderChangelogSections(hitByKw).includes('<code>tokens.css</code>')
  )
  chk('filterChangelogSections 无匹配返回空数组', filterChangelogSections(sections, 'nonexistent-xyz').length === 0)
}

// =====================================================================
// 2. useDataBackup：凭据剥离、损坏 JSON 拦截、busy 防重入、导入后归一化与主题同步
// =====================================================================
{
  const rawSetting = {
    theme: 'midnight',
    fontSize: 16,
    keepLogin: true,
    loginUsername: 'secret_user',
    loginPassword: 'plaintext_secret_password',
    _clearCache: true,
  }
  const sanitized = sanitizeBackupSetting(rawSetting)
  chk('sanitizeBackupSetting 彻底剥离凭据与内部标记',
    !('loginPassword' in sanitized) &&
    !('loginUsername' in sanitized) &&
    !('keepLogin' in sanitized) &&
    !('_clearCache' in sanitized) &&
    sanitized.theme === 'midnight' &&
    sanitized.fontSize === 16
  )

  // 构造桩 window.api
  let currentSetting = { ...rawSetting }
  const settingPatches = []
  const alerts = []
  let exportedJsonStr = ''
  let importPayload = { success: true, data: '' }
  let exportDelayResolve = null
  let badgeCountSet = null

  const unwatchDialog = () => {
    while (activeDialog.value) {
      const d = activeDialog.value
      if (d.kind === 'alert') alerts.push({ title: d.title, message: d.message })
      resolveActiveDialog(true)
    }
  }

  window.api = {
    getCacheSize: async () => ({ success: true, size: 4096 }),
    clearCache: async () => ({ success: true }),
    storeExportAll: async () => {
      if (exportDelayResolve) {
        await new Promise((r) => { exportDelayResolve = r })
      }
      return {
        success: true,
        users: { 10: { uid: 10, nickname: 'Alice', message_ids: [1] } },
        groups: { 20: { gid: 20, name: 'G1', users: [], message_ids: [] } },
        messages: { 1: { id: 1, content: 'hi', send_time: 100 } },
        prefs: { drafts: { user_10: 'draft!' } },
      }
    },
    exportData: async (data) => {
      exportedJsonStr = data
      return { success: true, path: '/tmp/backup.json' }
    },
    importData: async () => importPayload,
    storeImportAll: async (_uid, loaded) => ({
      success: true,
      messages: Object.keys(loaded.messages || {}).length,
    }),
    setBadgeCount: async (n) => { badgeCountSet = n; return { success: true } },
    getVersion: async () => '4.0.0',
    onUpdateStatus: () => () => {},
  }

  store.self.uid = 999
  let backup = null
  const backupHost = document.createElement('div')
  const backupApp = createApp({
    setup() {
      backup = useDataBackup(
        () => currentSetting,
        (patch) => {
          settingPatches.push(patch)
          currentSetting = { ...currentSetting, ...patch }
        },
        false,
      )
      return () => null
    },
  })
  backupApp.mount(backupHost)

  // 2.1 busy 防重入 + 导出剥离密码
  exportDelayResolve = true
  let exportCallCount = 0
  const origStoreExport = window.api.storeExportAll
  window.api.storeExportAll = async (uid) => {
    exportCallCount++
    return origStoreExport(uid)
  }
  const p1 = backup.exportData()
  chk('exportData 进行中置位 busy="export"', backup.busy.value === 'export')
  const p2 = backup.exportData() // 第二次并发点击应被直接挡回
  await tick()
  chk('exportData 防重入生效（并发点击只执行一次）', exportCallCount === 1)
  if (typeof exportDelayResolve === 'function') exportDelayResolve()
  exportDelayResolve = null
  await tick()
  unwatchDialog()
  await Promise.all([p1, p2])
  chk('exportData 结束后清空 busy', backup.busy.value === '')

  const exportedParsed = JSON.parse(exportedJsonStr)
  chk('导出的备份 JSON 不含 loginPassword / loginUsername / keepLogin',
    !('loginPassword' in exportedParsed.setting) &&
    !('loginUsername' in exportedParsed.setting) &&
    !('keepLogin' in exportedParsed.setting) &&
    exportedParsed.setting.theme === 'midnight'
  )

  // 2.2 损坏 JSON 恢复拦截
  alerts.length = 0
  importPayload = { success: true, data: '{bad json!!!' }
  const impBadP = backup.importData()
  await tick()
  unwatchDialog()
  await impBadP
  chk('损坏 JSON 给出清晰的中文错误提示而非 V8 语法栈',
    alerts.length === 1 && alerts[0].title === '恢复失败' && alerts[0].message.includes('不是有效的 JSON')
  )

  // 2.3 文件读取失败（非取消）不静默吞掉
  alerts.length = 0
  importPayload = { success: false, canceled: false, error: 'EACCES: 权限不足' }
  const impErrP = backup.importData()
  await tick()
  unwatchDialog()
  await impErrP
  chk('读取备份文件失败时明确弹窗报错',
    alerts.length === 1 && alerts[0].message.includes('EACCES')
  )

  // 2.4 正常导入：剥离外来凭据 + 归一化会话字段 + 应用主题到 DOM + 刷新角标与缓存大小
  alerts.length = 0
  settingPatches.length = 0
  document.documentElement.className = ''
  importPayload = {
    success: true,
    data: JSON.stringify({
      kind: 'full',
      version: 1,
      users: { 42: { uid: 42, nickname: 'Bob', unread: true, watchee: true, watcher: true, messages: [{ id: 88 }] } },
      groups: { 77: { gid: 77, name: 'Team', unread: 3 } },
      messages: { 88: { id: 88, content: 'hello', send_time: 123 } },
      prefs: { mutedConvos: { group_77: true } },
      setting: {
        theme: 'sage',
        fontSize: 18,
        keepLogin: true,
        loginUsername: 'attacker',
        loginPassword: 'hacked_password',
      },
    }),
  }
  const impOkP = backup.importData()
  await tick()
  unwatchDialog() // 自动确认 showConfirm('导入备份数据')
  await impOkP
  chk('导入时剥离外来备份中的 loginPassword / loginUsername / keepLogin',
    settingPatches.length === 1 &&
    !('loginPassword' in settingPatches[0]) &&
    !('loginUsername' in settingPatches[0]) &&
    !('keepLogin' in settingPatches[0]) &&
    currentSetting.loginUsername === 'secret_user'
  )
  chk('导入后立即将新主题类名应用到 documentElement',
    document.documentElement.classList.contains('theme-sage')
  )
  chk('导入后归一化 users/groups（messages->message_ids、布尔 unread->数字、补齐数组与布尔默认值）',
    Array.isArray(store.users[42]?.message_ids) &&
    store.users[42].message_ids[0] === 88 &&
    store.users[42].unread === 1 &&
    Array.isArray(store.groups[77]?.users) &&
    store.groups[77].exited === false
  )
  chk('导入后同步刷新未读角标与缓存大小', badgeCountSet === 4 && backup.cacheSize.value === 4096)
  backupApp.unmount()
}

// =====================================================================
// 3. useAppOverlays：announcementPending 清零与浮层互斥
// =====================================================================
{
  localStorage.clear()
  localStorage.setItem('announcement-seen-version', '3.8.3')
  window.api.getVersion = async () => '4.0.0'

  const host = document.createElement('div')
  let overlays = null
  const app = createApp({
    setup() {
      overlays = useAppOverlays(false)
      return () => null
    },
  })
  app.mount(host)
  await flush(4)

  chk('首次未看欢迎页时版本公告挂起而不抢弹', overlays.showWelcome.value === true && overlays.showAnnouncement.value === false)
  overlays.finishWelcome({ tutorial: false })
  chk('结束欢迎页后弹出挂起的版本公告', overlays.showAnnouncement.value === true)
  await overlays.closeAnnouncement()
  chk('关闭版本公告后 showAnnouncement=false', overlays.showAnnouncement.value === false)

  window.dispatchEvent(new Event('open-onboarding'))
  chk('手动打开新手指引生效', overlays.showOnboarding.value === true)
  overlays.closeOnboarding()
  chk('再次关闭新手指引不会重复弹出已读的版本公告', overlays.showAnnouncement.value === false)

  window.dispatchEvent(new Event('open-feedback'))
  chk('打开意见反馈时 hasModalOverlay=true', overlays.showFeedback.value === true && overlays.hasModalOverlay.value === true)
  window.dispatchEvent(new Event('open-announcement'))
  chk('打开版本公告时自动收起意见反馈（互斥不叠层）', overlays.showFeedback.value === false && overlays.showAnnouncement.value === true)

  app.unmount()
}

// =====================================================================
// 4. useDonateQr & SponsorTable：降级重试与按金额降序排列
// =====================================================================
{
  let sponsorMode = 'fail'
  window.api.fetchSponsors = async () => {
    if (sponsorMode === 'fail') return { success: false, error: 'HTTP 503' }
    return {
      success: true,
      list: [
        { name: 'UserC', amount: '￥2' },
        { name: 'UserA', amount: '￥50.42' },
        { name: 'UserB', amount: '￥20' },
      ],
    }
  }

  const qr = useDonateQr()
  const primarySrc = qr.donateSrc.value
  qr.onQrImgError()
  chk('赞赏码主源失败先切换到 GitLab 备用源而不置 qrError', qr.qrError.value === false && qr.donateSrc.value !== primarySrc)
  qr.onQrImgError()
  chk('备用源也失败后置 qrError=true', qr.qrError.value === true)
  qr.retryQr()
  chk('retryQr 重置错误态并附带缓存穿透参数重新拉主源', qr.qrError.value === false && qr.donateSrc.value.includes('t='))

  await qr.loadSponsors()
  chk('赞助列表拉取失败时记录 sponsorsError', qr.sponsorsError.value === 'HTTP 503')
  sponsorMode = 'ok'
  await qr.loadSponsors()
  chk('赞助列表重试成功后清空错误并填充数据', qr.sponsorsError.value === '' && qr.sponsors.value.length === 3)

  const mountEl = document.createElement('div')
  document.body.appendChild(mountEl)
  const stApp = createApp(() => h(SponsorTable, { sponsors: qr.sponsors.value }))
  stApp.mount(mountEl)
  await flush()
  const names = [...mountEl.querySelectorAll('.sponsor-name')].map((el) => el.textContent.trim())
  chk('SponsorTable 按赞助金额数值降序排列', names.join(',') === 'UserA,UserB,UserC')
  stApp.unmount()
  mountEl.remove()
}

// =====================================================================
// 5. EditableTitle：中文拼音 IME 组合态保护、Esc 取消、未修改不触发 save、键盘回车激活
// =====================================================================
{
  const saved = []
  const mountEl = document.createElement('div')
  document.body.appendChild(mountEl)
  const app = createApp(() =>
    h(EditableTitle, {
      value: '原群名',
      editable: true,
      onSave: (v) => saved.push(v),
    }),
  )
  app.mount(mountEl)
  await flush()

  const h3 = mountEl.querySelector('h3.editable-title')
  chk('EditableTitle 可编辑态具备 role="button" 与 tabindex="0"',
    h3?.getAttribute('role') === 'button' && h3?.getAttribute('tabindex') === '0'
  )
  h3.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await flush()

  let input = mountEl.querySelector('input')
  chk('按 Enter 键可无障碍进入编辑态', Boolean(input))

  // IME 组合输入期间按 Enter 绝不提前提交
  input.value = '新群'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
  const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  Object.defineProperty(imeEnter, 'isComposing', { value: true })
  input.dispatchEvent(imeEnter)
  await flush()
  chk('中文输入法 isComposing 期间按 Enter 不提前提交', Boolean(mountEl.querySelector('input')) && saved.length === 0)

  // 非组合态 Enter 正常提交
  input.value = '新群名'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await flush()
  chk('非组合态按 Enter 正常保存新标题', !mountEl.querySelector('input') && saved.length === 1 && saved[0] === '新群名')

  // Esc 取消且不触发 save
  mountEl.querySelector('h3.editable-title').click()
  await flush()
  input = mountEl.querySelector('input')
  input.value = '放弃修改'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await flush()
  chk('按 Escape 取消编辑且不触发 save', !mountEl.querySelector('input') && saved.length === 1)

  // 未改动直接失焦不重复发 save
  mountEl.querySelector('h3.editable-title').click()
  await flush()
  input = mountEl.querySelector('input')
  input.dispatchEvent(new Event('blur'))
  await flush()
  chk('内容未变失焦时不冗余触发 save', saved.length === 1)

  app.unmount()
  mountEl.remove()
}

// =====================================================================
// 6. NavBar / WelcomeIntro / PanelShell / ToolHost / GroupActionMenu 交互契约
// =====================================================================
{
  // 6.1 NavBar：未读计数 99+、免打扰圆点、隐藏会话过滤与头像原生按钮
  store.mutedConvos = { group_2: true }
  store.hiddenConvos = { user_3: true }
  const users = {
    1: { uid: 1, unread: 105, watchee: true, watcher: true },
    3: { uid: 3, unread: 50, watchee: true, watcher: true },
  }
  const groups = {
    2: { gid: 2, unread: 8, exited: false, mentioned: false },
  }
  const navEl = document.createElement('div')
  document.body.appendChild(navEl)
  const navApp = createApp(() =>
    h(NavBar, { pageType: 'chat', users, groups, loggedIn: true, self: { uid: 9, nickname: 'Tester' } }),
  )
  navApp.mount(navEl)
  await flush()
  const badgeEl = navEl.querySelector('.nav-badge--count')
  chk('NavBar 未读角标格式化为 99+ 且排除隐藏与免打扰会话', badgeEl?.textContent.trim() === '99+')
  chk('NavBar 头像触发器使用原生 <button class="nav-user-btn"> 支持键盘打开菜单', Boolean(navEl.querySelector('button.nav-user-btn')))
  navApp.unmount()
  navEl.remove()

  // 6.2 WelcomeIntro：聚焦按钮按 Enter 不被劫持跳过；末页无焦点按 Enter 进入教程；StepDots 可点击跳页
  const finishCalls = []
  const welEl = document.createElement('div')
  document.body.appendChild(welEl)
  const welApp = createApp(() => h(WelcomeIntro, { onFinish: (p) => finishCalls.push(p) }))
  welApp.mount(welEl)
  await flush()
  const dotBtns = welEl.querySelectorAll('.step-dot-btn')
  chk('WelcomeIntro 的 StepDots 渲染为可交互按钮', dotBtns.length === 6)
  dotBtns[5].click() // 跳到最后一页
  await flush()
  const skipBtn = [...welEl.querySelectorAll('button')].find((b) => b.textContent.includes('跳过教程'))
  const enterEvtOnBtn = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  skipBtn.dispatchEvent(enterEvtOnBtn)
  chk('焦点在按钮上按 Enter 时不被 window 拦截篡改行为', finishCalls.length === 0)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  chk('末页无聚焦按钮时按 Enter 默认进入新手教程 (tutorial=true)', finishCalls.length === 1 && finishCalls[0].tutorial === true)
  welApp.unmount()
  welEl.remove()

  // 6.3 PanelShell：Escape 返回消息列表，但在顶层浮层打开时不穿透
  let backCount = 0
  const psEl = document.createElement('div')
  document.body.appendChild(psEl)
  const psApp = createApp(() => h(PanelShell, { title: '关于', backable: true, onBack: () => backCount++ }))
  psApp.mount(psEl)
  await flush()
  const pop = pushOverlay({ modal: true, onEscape: () => true })
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  chk('存在顶层 overlayStack 浮层时 PanelShell 不抢跑 Escape', backCount === 0)
  pop()
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  chk('无浮层且无输入焦点时按 Escape 触发 PanelShell @back', backCount === 1)
  psApp.unmount()
  psEl.remove()

  // 6.4 ToolHost：空 URL 不挂载 about:blank iframe 覆盖错误态
  const thEl = document.createElement('div')
  document.body.appendChild(thEl)
  const thApp = createApp(() => h(ToolHost, { tool: { remote: true, id: 'bad', url: '', name: '损坏工具' } }))
  thApp.mount(thEl)
  await flush()
  chk('ToolHost 地址为空时保持错误态且不渲染空 iframe',
    !thEl.querySelector('iframe') && Boolean(thEl.querySelector('.tool-host-error'))
  )
  thApp.unmount()
  thEl.remove()

  // 6.5 GroupActionMenu：已禁言成员提供一键「解除禁言」并发出 muteMinutes: 0
  store.self.uid = 1
  store.groups[100] = {
    gid: 100,
    users: [
      { user_id: 1, type: 'Owner', mute: 0 },
      { user_id: 2, type: 'Member', mute: Math.floor(Date.now() / 1000) + 3600 },
    ],
  }
  const actions = []
  const gmEl = document.createElement('div')
  document.body.appendChild(gmEl)
  const gmApp = createApp(() =>
    h(GroupActionMenu, {
      visible: true,
      x: 40,
      y: 60,
      gid: 100,
      mid: 2,
      onAction: (a) => actions.push(a),
    }),
  )
  gmApp.mount(gmEl)
  await flush()
  const unmuteBtn = [...document.body.querySelectorAll('.ui-menu__item')].find((b) =>
    b.textContent.includes('解除禁言'),
  )
  chk('GroupActionMenu 对禁言中成员渲染「解除禁言」菜单项', Boolean(unmuteBtn))
  unmuteBtn?.click()
  await flush()
  chk('点击「解除禁言」发出 { type: "mute_member", targetId: 2, muteMinutes: 0 }',
    actions.length === 1 && actions[0].type === 'mute_member' && actions[0].targetId === 2 && actions[0].muteMinutes === 0
  )
  gmApp.unmount()
  gmEl.remove()

  // 6.6 ChangelogViewer：错误态一键重试 + 超 5 个版本默认折叠与展开
  let clFail = true
  window.api.fetchChangelog = async () => {
    if (clFail) return { success: false, error: 'HTTP 502' }
    return {
      success: true,
      markdown: [1, 2, 3, 4, 5, 6, 7].map((n) => `## 4.0.${n}\n- 新功能：特性 ${n}`).join('\n'),
    }
  }
  const cvEl = document.createElement('div')
  document.body.appendChild(cvEl)
  const cvApp = createApp(() => h(ChangelogViewer, { autoLoad: true }))
  cvApp.mount(cvEl)
  await flush(4)
  const retryClBtn = [...cvEl.querySelectorAll('button')].find((b) => b.textContent.includes('重试'))
  chk('ChangelogViewer 加载失败时提供「重试」按钮', Boolean(retryClBtn))
  clFail = false
  retryClBtn?.click()
  await flush(4)
  chk('ChangelogViewer 重试成功后默认只展开最新 5 个版本',
    cvEl.querySelectorAll('.changelog-body h2').length === 5 && cvEl.textContent.includes('展开全部历史版本')
  )
  const expandClBtn = [...cvEl.querySelectorAll('button')].find((b) => b.textContent.includes('展开全部历史版本'))
  expandClBtn?.click()
  await flush()
  chk('点击展开全部历史版本后渲染完整 7 个版本', cvEl.querySelectorAll('.changelog-body h2').length === 7)
  cvApp.unmount()
  cvEl.remove()

  // 6.7 UpdatePanel：未打包环境与已下载完成状态不卡死在「正在检查...」
  window.api.checkForUpdate = async () => ({ status: 'not-packaged' })
  store.update.desktopStatus = 'idle'
  const upEl = document.createElement('div')
  document.body.appendChild(upEl)
  const upApp = createApp(() => h(UpdatePanel, { version: '4.0.0' }))
  upApp.mount(upEl)
  await flush(4)
  chk('UpdatePanel 在未打包环境返回 not-packaged 时不卡死在检查中且给出官网下载入口',
    upEl.textContent.includes('当前环境不支持自动更新') && upEl.textContent.includes('前往官网下载页')
  )
  upApp.unmount()

  store.update.desktopStatus = 'downloaded'
  store.update.desktopInfo = { version: '4.1.0' }
  store.update.latest = '4.1.0'
  const upApp2 = createApp(() => h(UpdatePanel, { version: '4.0.0' }))
  upApp2.mount(upEl)
  await flush(4)
  chk('UpdatePanel 后台已下载完成时直接回显「安装并重启」而不重新卡入 checking',
    upEl.textContent.includes('v4.1.0 已就绪') && upEl.textContent.includes('安装并重启')
  )
  upApp2.unmount()
  upEl.remove()

  // 6.8 Onboarding：ArrowRight / ArrowLeft 键盘切换步骤、paused 暂停与 overlayStack Esc 隔离
  store.logined = false
  let obClosed = 0
  const obEl = document.createElement('div')
  document.body.appendChild(obEl)
  const obApp = createApp(() => h(Onboarding, { paused: false, onClose: () => obClosed++ }))
  obApp.mount(obEl)
  await flush()
  chk('Onboarding 初始停在第 1 步且渲染「下一步」按钮', obEl.textContent.includes('第 1 /') && obEl.textContent.includes('下一步'))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
  await flush()
  chk('Onboarding 按 ArrowRight 前进到第 2 步', obEl.textContent.includes('第 2 /'))
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
  await flush()
  chk('Onboarding 按 ArrowLeft 退回第 1 步', obEl.textContent.includes('第 1 /'))
  const obGuard = pushOverlay({ modal: true, onEscape: () => true })
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  chk('顶层弹窗打开时按 Escape 不误关 Onboarding', obClosed === 0)
  obGuard()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  chk('无顶层浮层时按 Escape 正常关闭 Onboarding', obClosed === 1)
  obApp.unmount()
  obEl.remove()
}

dismissAllToasts()
unregisterDialog()
unregisterToast()

// ---------- 汇总输出 ----------
let failed = 0
for (const [name, ok, detail] of results) {
  if (!ok) {
    failed++
    console.log(` FAIL  ${name}${detail ? ' — ' + detail : ''}`)
  } else {
    console.log(`  ok   ${name}`)
  }
}
console.log(`\n[test-shell-panels] 共 ${results.length} 项断言，失败 ${failed} 项`)
process.exit(failed ? 1 : 0)
