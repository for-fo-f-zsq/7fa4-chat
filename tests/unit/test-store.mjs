// 存储层单测（Electron 5.0.0 语义）
//
// 第一部分：主进程 src/main/storage.js 的 UserStore —— 真实 node:sqlite 临时库文件，
//   验证「全量快照 saveAll / 增量合并 / 指纹去重 / free 归一化 / prefs / kv /
//   exportAll / 清理 / 重开持久化 / 旧备份导入」等桌面端存储语义。
// 第二部分：网页版降级 src/renderer/src/platform/web-api.js —— happy-dom 下
//   createWebApi()/installWebApi() 的浏览器行为：设置落 localStorage、本地聊天库
//   为内存空实现、pagehide 触发 flushBeforeClose。
//
//   node tests/unit/test-store.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { Window } from 'happy-dom'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { UserStore, importLegacyData, encryptText, decryptText, normalizeFree } = require(path.join(ROOT, 'src/main/storage.js'))

const results = []
function chk(name, cond, detail = '') { results.push([name, !!cond, String(detail || '')]) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// =====================================================================
// 第一部分：主进程 UserStore（SQLite 持久化）
// =====================================================================
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '7fa4-store-test-'))
const dbPath = path.join(tmpDir, 'store.7c')

// --- 加密原语：与主进程一致的 AES-256-GCM 格式 ---
chk('normalizeFree 识别 true/1/"1"', normalizeFree(true) && normalizeFree(1) && normalizeFree('1'))
chk('normalizeFree 拒绝 null/undefined/0/"0"/false', !normalizeFree(null) && !normalizeFree(undefined) && !normalizeFree(0) && !normalizeFree('0') && !normalizeFree(false))
const encrypted = encryptText('你好 7FA4')
chk('encryptText 输出 v/iv/tag/data 且无明文', (() => {
  const p = JSON.parse(encrypted)
  return p.v === 2 && !!p.iv && !!p.tag && !!p.data && !encrypted.includes('你好')
})())
chk('decryptText 往返', decryptText(encrypted) === '你好 7FA4')
chk('decryptText 拒绝被篡改的密文', (() => {
  const p = JSON.parse(encrypted)
  p.data = Buffer.from('tampered').toString('base64')
  try { decryptText(JSON.stringify(p)); return false } catch { return true }
})())

// --- 建库 + 全量保存 ---
const store = new UserStore(dbPath).init()
chk('init 创建 SQLite 文件', fs.existsSync(dbPath))

const CONVOS = [
  { kind: 'user', cid: 1, meta: { uid: 1, name: '张三', message_ids: [101, 102, 103, 104, 105] } },
  { kind: 'group', cid: 2, meta: { gid: 2, name: '群组', message_ids: [201, 202] } },
  { kind: 'user', cid: 3, meta: { uid: 3, name: '李四', message_ids: [301] } },
]
const MESSAGES = {
  'user:1': [
    { id: 101, sender: 1, send_time: 1000, content: '{"type":"text","content":"hi1"}', free: true },
    { id: 102, sender: 1, send_time: 2000, content: '{"type":"text","content":"hi2"}', token_free: 1 },
    { id: 103, sender: 1, send_time: 3000, content: '{"type":"text","content":"hi3"}', free: '1' },
    { id: 104, sender: 1, send_time: 4000, content: '{"type":"text","content":"hi4"}', token_free: null },
    { id: 105, sender: 1, send_time: 5000, content: '{"type":"text","content":"hi5"}' },
  ],
  'group:2': [
    { id: 201, sender: 2, send_time: 1000, content: '{"type":"text","content":"gz1"}' },
    { id: 202, sender: 2, send_time: 2000, content: '{"type":"text","content":"gz2"}' },
  ],
  'user:3': [
    { id: 301, sender: 3, send_time: 1000, content: '{"type":"text","content":"hi-lisi"}' },
  ],
}
const save1 = store.saveAll(999, { convos: CONVOS, messages: MESSAGES, prefs: { drafts: { a: 1 } } })
chk('saveAll 首次成功且有写入', save1.success === true && save1.writes > 0, JSON.stringify(save1))

const convos = store.loadConvos(999)
chk('loadConvos.users 含 2 个', Object.keys(convos.users || {}).length === 2)
chk('loadConvos.groups 含 1 个', Object.keys(convos.groups || {}).length === 1)
chk('convos.user.1.message_ids 保留', (convos.users?.['1'] || convos.users?.[1])?.message_ids?.length === 5)

const m = store.loadMessages(999, 'user', 1, 1000)
chk('user:1 读出 5 条', (m.data || []).length === 5, (m.data || []).length)
chk('user:1 降序（id 105 在前）', m.data?.[0]?.id === 105, m.data?.[0]?.id)
const byId = Object.fromEntries((m.data || []).map((x) => [x.id, x]))
chk('SQLite 保留 free=true/1/"1" 且 null/缺失归一为 false',
  byId[101]?.free === true && byId[102]?.free === true && byId[103]?.free === true &&
  byId[104]?.free === false && byId[105]?.free === false,
  JSON.stringify([101, 102, 103, 104, 105].map((id) => byId[id]?.free)))
chk('落库消息 id 与 mid 已统一', byId[101]?.mid === 101 && byId[101]?.id === 101)

const last = store.loadLastMessages(999)
chk('loadLastMessages 每会话 1 条共 3 条', (last.data || []).length === 3, (last.data || []).length)
chk('loadLastMessages 取最新一条（user:1 → 105）',
  (last.data || []).find((x) => x.kind === 'user' && x.cid === 1)?.msg?.id === 105)

const prefs = store.loadPrefs(999)
chk('prefs.drafts 恢复', prefs.data?.drafts?.a === 1)

const page1 = store.loadMessages(999, 'user', 1, 3)
chk('limit=3 只返回 3 条（send_time 降序前 3）', (page1.data || []).length === 3)
chk('before 游标翻页（before=4000 取更早 3 条）', (() => {
  const older = store.loadMessages(999, 'user', 1, 10, 4000)
  return (older.data || []).length === 3 && older.data.every((x) => x.send_time < 4000)
})())

const ex = store.exportAll(999)
chk('exportAll.messages 8 条', Object.keys(ex.messages || {}).length === 8, Object.keys(ex.messages || {}).length)
chk('exportAll 含 users/groups/prefs', Object.keys(ex.users || {}).length === 2 && Object.keys(ex.groups || {}).length === 1 && ex.prefs?.drafts?.a === 1)

// --- 增量合并语义：再次 saveAll 只追加，不删除旧消息 ---
const save2 = store.saveAll(999, {
  convos: [{ kind: 'user', cid: 1, meta: { uid: 1, name: '张三', message_ids: [101, 102, 103, 104, 105, 106] } }],
  messages: { 'user:1': [{ id: 106, sender: 1, send_time: 6000, content: '{"type":"text","content":"hi6"}' }] },
})
const m2 = store.loadMessages(999, 'user', 1, 1000)
chk('追加后 user:1 读出 6 条（不清空旧 5 条）', (m2.data || []).length === 6, (m2.data || []).length)
chk('第二次 saveAll 仅写入变化行（1 条新消息 + 变更的会话元数据）', save2.success === true && save2.writes === 2, JSON.stringify(save2))

// --- 指纹去重：同一份快照重复保存应零写入 ---
const save3 = store.saveAll(999, {
  convos: [{ kind: 'user', cid: 1, meta: { uid: 1, name: '张三', message_ids: [101, 102, 103, 104, 105, 106] } }],
  messages: { 'user:1': [{ id: 106, sender: 1, send_time: 6000, content: '{"type":"text","content":"hi6"}' }] },
})
chk('相同内容重复 saveAll 的 writes=0（指纹去重）', save3.success === true && (save3.writes === 0 || save3.skipped === true), JSON.stringify(save3))
chk('去重后消息条数不变', (store.loadMessages(999, 'user', 1, 1000).data || []).length === 6)

// --- 单会话直接写入 / hasMessagesForUid / kv ---
const sm = store.saveMessages(999, 'group', 2, [{ id: 203, send_time: 3000, content: '{"type":"text","content":"gz3"}' }])
chk('saveMessages 单会话写入成功', sm.success === true && sm.count === 1)
chk('saveMessages 后 group:2 有 3 条', (store.loadMessages(999, 'group', 2, 100).data || []).length === 3)

chk('hasMessagesForUid 有缓存 → true', store.hasMessagesForUid(999).data === true)
chk('hasMessagesForUid 无缓存用户 → false', store.hasMessagesForUid(424242).data === false)

chk('setKV/getKV 往返', (() => {
  store.setKV('engine-seq', '42')
  return store.getKV('engine-seq').data === '42'
})())
chk('getKV 不存在的 key → null', store.getKV('nope-not-exist').data === null)

// --- 备份导入（旧 v1 备份 JSON 形状） ---
const imp = importLegacyData(store, 555, {
  users: { 1: { uid: 1, name: '张三', message_ids: [1, 2] }, 7: { uid: 7, name: '王五', message_ids: [] } },
  groups: {},
  messages: {
    1: { id: 1, send_time: 100, content: 'x1' },
    2: { id: 2, send_time: 200, content: 'x2' },
  },
  prefs: { mutedConvos: { 'user:1': true } },
})
chk('importLegacyData 导入 2 条消息', imp.success === true && imp.messages === 2, JSON.stringify(imp))
chk('导入后 user:7 会话存在', Object.keys(store.loadConvos(555).users || {}).length === 2)
chk('导入后 prefs 生效', store.loadPrefs(555).data?.mutedConvos?.['user:1'] === true)

// --- 清理语义 ---
const clean = store.cleanAllMessages(999)
chk('cleanAllMessages 删除该用户全部 10 条消息', clean.success === true && clean.removed === 10, JSON.stringify(clean))
chk('清理后消息为空但会话/偏好保留',
  (store.loadMessages(999, 'user', 1, 10).data || []).length === 0 &&
  Object.keys(store.loadConvos(999).users || {}).length === 2 &&
  store.loadPrefs(999).data?.drafts?.a === 1)

// --- 关闭重开：数据持久化 ---
store.saveAll(999, { convos: CONVOS, messages: MESSAGES, prefs: { drafts: { a: 3 } } })
store.close()
const store2 = new UserStore(dbPath).init()
chk('重开数据库后消息仍在', (store2.loadMessages(999, 'user', 1, 1000).data || []).length === 5)
chk('重开数据库后 prefs 仍在', store2.loadPrefs(999).data?.drafts?.a === 3)
store2.close()

// =====================================================================
// 第二部分：网页版降级 window.api（happy-dom）
// =====================================================================
const win = new Window({ url: 'https://jx.7fa4.cn:8888/7fa4-chat/web/' })
globalThis.window = win
globalThis.document = win.document
globalThis.localStorage = win.localStorage
globalThis.location = win.location
if (!globalThis.navigator?.userAgent) {
  try { Object.defineProperty(globalThis, 'navigator', { value: win.navigator, writable: true, configurable: true }) } catch {}
}
globalThis.URLSearchParams = win.URLSearchParams ?? URLSearchParams
// 本测不联网：补只读 fetch 兜底，避免模块级代码崩溃
globalThis.fetch = globalThis.fetch || (async () => ({ ok: false, status: 0, headers: new Map(), json: async () => ({}), text: async () => '' }))
globalThis.btoa = globalThis.btoa || ((s) => Buffer.from(s, 'binary').toString('base64'))
globalThis.atob = globalThis.atob || ((s) => Buffer.from(s, 'base64').toString('binary'))

const webApiModule = await import('../../src/renderer/src/platform/web-api.js')
const web = webApiModule.createWebApi()

chk('Web 模式 getPlatform === web', (await web.getPlatform()) === 'web')
chk('installWebApi 注入 window.api 与运行时标记', (() => {
  const api = webApiModule.installWebApi()
  return api === win.api && win.__7FA4_WEB__ === true && win.__7FA4_NATIVE__ === false && win.__7FA4_PLATFORM__ === 'web'
})())

// 设置：localStorage 持久化（桌面端是主进程 setting.7c）
const set1 = await web.saveSetting({ theme: 'dark', fontSize: 15, loginPassword: 'secret' })
chk('saveSetting 成功写 localStorage', set1.success === true && !!globalThis.localStorage.getItem('7fa4_setting'))
const loaded = await web.loadSetting()
chk('loadSetting 往返主题/字号', loaded.theme === 'dark' && loaded.fontSize === 15)
chk('保存设置时剔除明文口令 loginPassword', !('loginPassword' in loaded))
await web.saveSetting({ fontSize: undefined })
const loaded2 = await web.loadSetting()
chk('saveSetting 传 undefined 表示删键', !('fontSize' in loaded2) && loaded2.theme === 'dark')

// 本地聊天库：网页版全内存空实现（刷新后由引擎全量重拉）
await web.storeInit(999)
const webSave = await web.storeSaveAll(999, {
  convos: [{ kind: 'user', cid: 1, meta: { uid: 1 } }],
  messages: { 'user:1': [{ id: 1, send_time: 100, content: 'x' }] },
  prefs: { mutedConvos: { 'user:1': true } },
})
chk('Web 模式 storeSaveAll 成功但为 no-op', webSave.success === true)
const webConvos = await web.storeLoadConvos(999)
const webMsgs = await web.storeLoadMessages(999, 'user', 1, 100)
const webPrefs = await web.storeLoadPrefs(999)
const webEx = await web.storeExportAll(999)
chk('Web 模式不持久化 convos', Object.keys(webConvos.users || {}).length === 0 && Object.keys(webConvos.groups || {}).length === 0)
chk('Web 模式不持久化 messages', (webMsgs.data || []).length === 0)
chk('Web 模式不持久化 prefs（内存空实现）', Object.keys(webPrefs.data || {}).length === 0)
chk('Web 模式 exportAll 返回空结构', webEx.success === true && Object.keys(webEx.messages || {}).length === 0 && Object.keys(webEx.prefs || {}).length === 0)
chk('Web 模式 importAll 返回 0 条', (await web.storeImportAll(999, {})).messages === 0)
chk('Web 模式按 uid 隔离（两用户均空）', (await web.storeLoadPrefs(1000)).data && Object.keys((await web.storeLoadPrefs(1000)).data || {}).length === 0)

// 生命周期：pagehide 触发 flushBeforeClose
let webFlushFired = 0
const unsubFlush = web.onAppFlushBeforeClose(() => { webFlushFired++ })
win.dispatchEvent(new win.Event('pagehide'))
await sleep(0)
unsubFlush()
chk('Web 模式 pagehide 触发 flushBeforeClose', webFlushFired >= 1, webFlushFired)

// 桌面能力降级：不可实现的方法返回 unsupported
const unsupportedNames = ['downloadUrl', 'saveFileTo', 'startFileDrag', 'installTool', 'openToolWindow', 'submitTool']
const unsupportedOk = []
for (const name of unsupportedNames) unsupportedOk.push((await web[name]())
  && (await web[name]()).unsupported === true)
chk('Web 模式桌面/工具能力返回 unsupported', unsupportedOk.every(Boolean), unsupportedNames.filter((_, i) => !unsupportedOk[i]).join(','))
chk('Web 模式 fetchToolsManifest 返回空工具列表', (await web.fetchToolsManifest()).tools?.length === 0)
chk('Web 模式 setBadgeCount 成功（无系统角标）', (await web.setBadgeCount(3)).success === true)

// 清理临时库文件
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}

// =====================================================================
// 汇总
// =====================================================================
const failed = results.filter(([, ok]) => !ok)
for (const [name, ok, detail] of results) {
  console.log((ok ? ' PASS ' : ' FAIL ') + name + (!ok && detail ? '  → ' + detail : ''))
}
console.log(`\n存储层：${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
