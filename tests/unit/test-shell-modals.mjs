// 壳层弹窗与组合式逻辑单测（useGroupMembers / useThemeEditor / useImageDownload / overlayStack LIFO 契约）
import { register } from 'node:module'
import { Window } from 'happy-dom'
import { ref } from 'vue'

// 轻量拦截 .css / .vue 模块导入（如 useDialog.js 内部的 UiDialogHost.vue），保持纯 Node 原生 ESM 单例运行
register(
  'data:text/javascript,' +
    encodeURIComponent(`
      export async function load(url, context, nextLoad) {
        if (url.endsWith('.css') || url.endsWith('.vue')) {
          return { format: 'module', shortCircuit: true, source: 'export default {}' }
        }
        return nextLoad(url, context)
      }
    `)
)

const win = new Window({ url: 'https://jx.7fa4.cn:8888/7fa4-chat/web/' })
globalThis.window = win
globalThis.document = win.document
globalThis.localStorage = win.localStorage
globalThis.location = win.location
globalThis.getComputedStyle = win.getComputedStyle.bind(win)
globalThis.KeyboardEvent = win.KeyboardEvent
globalThis.btoa = globalThis.btoa || ((s) => Buffer.from(s, 'binary').toString('base64'))
globalThis.atob = globalThis.atob || ((s) => Buffer.from(s, 'base64').toString('binary'))

const { store } = await import('../../src/store.js')
const { activeDialog, resolveActiveDialog } = await import('../../src/composables/useDialog.js')
const {
  DESTRUCTIVE_GROUP_ACTIONS,
  MAX_GROUP_TITLE_LEN,
  MAX_MUTE_MINUTES,
  ROLE_ACTIONS,
  ROLE_PRIORITY,
  roleBadgeVariant,
  roleLabel,
  useGroupMembers,
  validateMuteMinutes,
} = await import('../../src/composables/modals/useGroupMembers.js')

const {
  contrastRatio,
  evaluateContrastWarnings,
  isDarkColor,
  isValidThemeVarValue,
  mergePickedHex,
  normalizeHexColor,
  parseCssColor,
  toHexColor,
  useThemeEditor,
} = await import('../../src/composables/modals/useThemeEditor.js')

const { useImageDownload } = await import('../../src/composables/modals/useImageDownload.js')
const { createOverlayId, isTopModal, isTopOverlay, pushOverlay } = await import('../../src/ui/overlayStack.js')

const results = []
function chk(name, cond) {
  results.push([name, Boolean(cond)])
}

try {
  // ===== 1. useGroupMembers 权限与安全默认值 =====
  chk('Owner 默认首项不再是破坏性的 dissolve（add_member 置首）', ROLE_ACTIONS.Owner[0].value === 'add_member')
  chk('Owner 最后一项才是 dissolve（解散群聊置底）', ROLE_ACTIONS.Owner[ROLE_ACTIONS.Owner.length - 1].value === 'dissolve')
  chk('Administrator 最后两项为退出类动作', ROLE_ACTIONS.Administrator.slice(-2).map((a) => a.value).join(',') === 'leave,block')
  chk('DESTRUCTIVE_GROUP_ACTIONS 包含 dissolve/leave/block/del_member/give_owner',
    ['dissolve', 'leave', 'block', 'del_member', 'give_owner'].every((a) => DESTRUCTIVE_GROUP_ACTIONS.includes(a)))
  chk('MAX_GROUP_TITLE_LEN 对齐后端 varchar(80)', MAX_GROUP_TITLE_LEN === 80)
  chk('ROLE_PRIORITY 排序为 Owner < Administrator < Member',
    ROLE_PRIORITY.Owner < ROLE_PRIORITY.Administrator && ROLE_PRIORITY.Administrator < ROLE_PRIORITY.Member)
  chk('roleLabel 与 roleBadgeVariant 映射正确',
    roleLabel('Owner') === '群主' && roleBadgeVariant('Owner') === 'warning' &&
    roleLabel('Administrator') === '管理员' && roleBadgeVariant('Administrator') === 'brand' &&
    roleLabel('Member') === '成员' && roleBadgeVariant('Member') === 'neutral')

  // validateMuteMinutes 边界测试
  chk('validateMuteMinutes 允许 0（解除禁言）', validateMuteMinutes('0') === '' && validateMuteMinutes(0) === '')
  chk('validateMuteMinutes 允许 60 与上限 43200', validateMuteMinutes('60') === '' && validateMuteMinutes(MAX_MUTE_MINUTES) === '')
  chk('validateMuteMinutes 拒绝空字符串', validateMuteMinutes('   ') !== '')
  chk('validateMuteMinutes 拒绝负数与小数与非数字',
    validateMuteMinutes('-5') !== '' && validateMuteMinutes('1.5') !== '' && validateMuteMinutes('10abc') !== '')
  chk('validateMuteMinutes 拒绝超过 30 天上限防止 32 位时间戳溢出', validateMuteMinutes('43201') !== '')

  // 角色过滤与候选成员计算
  store.users = {
    10: { uid: 10, username: 'owner_u', nickname: '群主A', watcher: true, watchee: true },
    20: { uid: 20, username: 'admin_u', nickname: '管理B', watcher: true, watchee: true },
    30: { uid: 30, username: 'member_u', nickname: '成员C', note: '同桌', watcher: true, watchee: true },
    40: { uid: 40, username: 'friend_watcher', nickname: '可拉好友D', watcher: true, watchee: true },
    50: { uid: 50, username: 'non_watcher', nickname: '未关注我E', watcher: false, watchee: true },
  }
  const groupRef = ref({
    gid: 1001,
    name: '测试群',
    mute: 2000,
    users: [
      { user_id: 10, type: 'Owner', mute: 0 },
      { user_id: 20, type: 'Administrator', mute: 3000 },
      { user_id: 30, type: 'Member', mute: 1500 },
    ],
  })
  const selfUidRef = ref(10)
  const actionTypeRef = ref('add_member')
  const gmOwner = useGroupMembers(groupRef, selfUidRef, actionTypeRef)

  chk('Owner selfType 识别为 Owner 且可改群名', gmOwner.selfType.value === 'Owner' && gmOwner.canEditName.value === true)
  chk('selfMuteTime 取群全员禁言与个人禁言较大值', gmOwner.selfMuteTime.value === 2000)
  chk('add_member 仅列出关注我（watcher=true）且尚未入群的联系人',
    gmOwner.filteredUserOptions.value.length === 1 && gmOwner.filteredUserOptions.value[0].value === '40')
  chk('候选成员选项包含 #UID 与 @username 描述便于搜索',
    gmOwner.filteredUserOptions.value[0].label.includes('#40') &&
    gmOwner.filteredUserOptions.value[0].desc.includes('@friend_watcher'))

  actionTypeRef.value = 'del_member'
  chk('Owner 的 del_member 可管理 Administrator 与 Member（不含自己）',
    gmOwner.filteredUserOptions.value.map((o) => o.value).sort().join(',') === '20,30')

  actionTypeRef.value = 'give_owner'
  chk('Owner 的 give_owner 候选不含自己',
    gmOwner.filteredUserOptions.value.map((o) => o.value).sort().join(',') === '20,30')

  // 切换为 Administrator 视角
  selfUidRef.value = 20
  actionTypeRef.value = 'del_member'
  chk('Administrator selfMuteTime 取个人 3000 (> 群 2000)', gmOwner.selfMuteTime.value === 3000)
  chk('Administrator 的 del_member 只能管理普通 Member（不能踢 Owner 或其他 Admin）',
    gmOwner.filteredUserOptions.value.map((o) => o.value).join(',') === '30')
  chk('Administrator availableActions 不含 give_owner / dissolve / add_administrator',
    !gmOwner.availableActions.value.some((a) => ['give_owner', 'dissolve', 'add_administrator'].includes(a.value)))

  // 切换为普通 Member 视角
  selfUidRef.value = 30
  chk('Member 不可改群名且仅含 leave/block 操作',
    gmOwner.canEditName.value === false &&
    gmOwner.availableActions.value.map((a) => a.value).join(',') === 'leave,block')

  // ===== 2. useThemeEditor 安全校验、Hex 规范化、WCAG 对比度警告与 revertCustom =====
  chk('isValidThemeVarValue 允许标准 hex / rgba / color-mix / linear-gradient / transparent',
    isValidThemeVarValue('#3C8CE7') &&
    isValidThemeVarValue('#fff') &&
    isValidThemeVarValue('#3C8CE7CC') &&
    isValidThemeVarValue('rgba(60, 140, 231, 0.16)') &&
    isValidThemeVarValue('color-mix(in srgb, #3C8CE7 20%, transparent)') &&
    isValidThemeVarValue('linear-gradient(135deg, #3C8CE7, #2E78D0)') &&
    isValidThemeVarValue('transparent'))

  chk('isValidThemeVarValue 严格拦截 url() / @import / expression() / 分号大括号注入与非法词',
    !isValidThemeVarValue('url(https://evil.example/ping.png)') &&
    !isValidThemeVarValue('URL( "https://evil.example/x" )') &&
    !isValidThemeVarValue('@import url(https://evil.example/a.css)') &&
    !isValidThemeVarValue('expression(alert(1))') &&
    !isValidThemeVarValue('#ffffff; body { display: none }') &&
    !isValidThemeVarValue('not-a-valid-color') &&
    !isValidThemeVarValue('#12345'))

  chk('normalizeHexColor 支持 #rgb / #rrggbb / 6 位裸 hex 并拒绝残缺输入',
    normalizeHexColor('#abc') === '#aabbcc' &&
    normalizeHexColor('#3FA45B') === '#3fa45b' &&
    normalizeHexColor('3FA45B') === '#3fa45b' &&
    normalizeHexColor('#3FA4') === null &&
    normalizeHexColor('xyz') === null)

  chk('parseCssColor / toHexColor / mergePickedHex 保留原 alpha 透明度',
    parseCssColor('rgba(10, 20, 30, 0.4)')?.hasAlpha === true &&
    toHexColor('rgba(16, 32, 48, 0.5)') === '#102030' &&
    mergePickedHex('rgba(10, 20, 30, 0.35)', '#ff0080') === 'rgba(255, 0, 128, 0.35)' &&
    mergePickedHex('#112233', '#ff0080') === '#ff0080')

  chk('isDarkColor 正确区分深色与浅色背景',
    isDarkColor('#0F1626') === true && isDarkColor('#F7F2EA') === false)

  const bwRatio = contrastRatio('#000000', '#ffffff')
  const lowRatio = contrastRatio('#eaeaea', '#ffffff')
  chk('WCAG contrastRatio 黑白为 21:1、浅灰白 < 1.5:1',
    bwRatio !== null && Math.abs(bwRatio - 21) < 0.05 && lowRatio !== null && lowRatio < 1.5)

  const goodWarnings = evaluateContrastWarnings({
    '--bg-app': '#F7F2EA',
    '--text-primary': '#3A3229',
    '--bg-sidebar': '#F0E9DD',
    '--text-sidebar': '#5C4F3F',
    '--accent': '#C9A87C',
    '--text-on-accent': '#241C12',
    '--message-self-bg': '#E8DCC8',
    '--message-self-text': '#2A2118',
    '--message-other-bg': '#FCF9F4',
  })
  chk('Sand 暖沙主题配色的对比度检查 0 告警', goodWarnings.length === 0)

  const badWarnings = evaluateContrastWarnings({
    '--bg-app': '#ffffff',
    '--text-primary': '#e5e5e5',
    '--bg-sidebar': '#f5f5f5',
    '--text-sidebar': '#e0e0e0',
  })
  chk('低对比度配色产生清晰的中文对比度警告',
    badWarnings.length >= 2 && badWarnings[0].includes('主要文字 / 应用背景'))

  // useThemeEditor 状态闭环（initVars -> updateCustomVar -> contrastWarnings -> revertCustom -> applyCustom 非法值阻断 -> importThemeText 拦截 url()）
  const mockSetting = ref({
    theme: 'custom',
    customVars: {
      '--bg-app': '#ffffff',
      '--text-primary': '#1a1a2e',
    },
    gradeColors: {},
  })
  const editor = useThemeEditor(
    () => mockSetting.value,
    (patch) => {
      mockSetting.value = { ...mockSetting.value, ...patch }
    }
  )
  editor.initVars()
  chk('initVars 载入已保存 customVars 且初始无脏改动',
    editor.customVars['--bg-app'] === '#ffffff' && editor.hasUnsavedChanges.value === false)

  editor.updateCustomVar('--text-primary', '#f2f2f2')
  chk('修改变量后 hasUnsavedChanges=true 且实时触发 contrastWarnings',
    editor.hasUnsavedChanges.value === true && editor.contrastWarnings.value.length > 0)

  editor.revertCustom()
  chk('revertCustom 恢复到已保存快照且保留 custom 主题不重置为 default',
    editor.customVars['--text-primary'] === '#1a1a2e' &&
    editor.hasUnsavedChanges.value === false &&
    mockSetting.value.theme === 'custom' &&
    editor.contrastWarnings.value.length === 0)

  editor.updateCustomVar('--accent', 'url(https://evil.example/track)')
  editor.applyCustom()
  chk('applyCustom 拦截含非法颜色值/外链的改动，不污染已保存 customVars',
    mockSetting.value.customVars['--accent'] === undefined)
  editor.revertCustom()

  editor.onGradeColorHexChange('g1', '#3a5')
  chk('onGradeColorHexChange 支持 #rgb 简写自动展开为 #rrggbb',
    mockSetting.value.gradeColors.g1 === '#33aa55')

  editor.importThemeText(JSON.stringify({
    kind: 'theme',
    version: 1,
    css: ':root { --bg-app: url(https://evil.example/leak.png); }',
  }))
  chk('importThemeText 拒绝仅含外链 url() 的恶意主题文件并弹出告警框',
    editor.customVars['--bg-app'] === '#ffffff' && activeDialog.value?.title === '导入失败')
  resolveActiveDialog(true)

  // ===== 3. useImageDownload 支持 image / pdf / text 下载判定与防重复后缀 =====
  let savedCall = null
  win.api = {
    downloadFile: async (base64, name, mime) => {
      savedCall = { base64, name, mime }
      return { success: true }
    },
  }
  const dlProps = {
    type: 'text',
    title: 'solution.cpp',
    src: '',
    text: 'int main() { return 0; }',
    rawContent: '',
    showActions: false,
  }
  const dl = useImageDownload(dlProps)
  chk('useImageDownload 对纯文本文件预览启用 canDownload', dl.canDownload.value === true)
  await dl.onDownloadClick()
  chk('文本下载保留已有代码文件扩展名且编码 UTF-8 base64',
    savedCall?.name === 'solution.cpp' &&
    Buffer.from(savedCall.base64, 'base64').toString('utf8') === 'int main() { return 0; }')

  const pdfDl = useImageDownload({
    type: 'pdf',
    title: 'statement.pdf',
    src: 'data:application/pdf;base64,JVBERi0xLjQK',
    text: '',
    rawContent: '',
    showActions: false,
  })
  chk('useImageDownload 对 PDF 预览启用 canDownload 且防 .pdf.pdf 重复后缀', pdfDl.canDownload.value === true)
  await pdfDl.onDownloadClick()
  chk('PDF 下载文件名保持 statement.pdf 不重复追加后缀', savedCall?.name === 'statement.pdf')

  // ===== 4. overlayStack 嵌套 Lightbox / Modal Escape LIFO 不穿透验证 =====
  let modalClosed = 0
  let lightboxClosed = 0
  const modalId = createOverlayId()
  const lightboxId = createOverlayId()
  const disposeModal = pushOverlay({
    id: modalId,
    modal: true,
    onEscape: () => { modalClosed += 1; return true },
  })
  const disposeLightbox = pushOverlay({
    id: lightboxId,
    modal: true,
    onEscape: () => { lightboxClosed += 1; return true },
  })
  chk('内层 Lightbox 处于栈顶（isTopOverlay & isTopModal）',
    isTopOverlay(lightboxId) && isTopModal(lightboxId) && !isTopOverlay(modalId))

  win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  chk('第一次按 Escape 仅关闭顶层 Lightbox，底层 ContentPreviewModal 保持打开',
    lightboxClosed === 1 && modalClosed === 0)

  disposeLightbox()
  chk('Lightbox 关闭卸载后底层 Modal 恢复为栈顶', isTopOverlay(modalId) && isTopModal(modalId))
  win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  chk('第二次按 Escape 才关闭底层 Modal', lightboxClosed === 1 && modalClosed === 1)
  disposeModal()
} catch (e) {
  results.push(['EXCEPTION: ' + (e?.stack || e?.message || String(e)), false])
}

const pass = results.filter(([, ok]) => ok).length
const total = results.length
for (const [name, ok] of results) console.log((ok ? 'PASS' : 'FAIL') + '  ' + name)
console.log(`\n${pass}/${total} 通过`)
process.exit(pass === total ? 0 : 1)
