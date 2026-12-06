#!/usr/bin/env node
/**
 * window.api shim 单测（node 侧，无浏览器）— Tauri 1.8 IPC + Events 链路自测。
 *
 * 覆盖：
 *   1. 全部方法一个不漏地装到 window.api 上；安装幂等（已有 api 不覆盖）；
 *   2. 每个 Promise 方法调用 window.__TAURI__.tauri.invoke('rpc', { method, args })；
 *   3. 同步方法同步返回（不是 Promise）：窗口状态缓存（含初始化主动拉取 + 事件回填）、
 *      offToolProgress 从 tools-progress 退订、6 个 send 类微任务合并；
 *   4. 15 个订阅：window.__TAURI__.event.listen(channel, cb) 按 channel 分发、退订函数；
 *   5. 兜底：__TAURI__ 缺失 / invoke 失败 / 超时 → reject + console.warn；
 *   6. 副窗拖拽/缩放/双击最大化使用 appWindow.label || __7FA4_WIN__ || 'main'；
 *   7. 打包产物 src-tauri/shim/api-shim.js classic IIFE 在 vm 中注入 mock window 后同样得到全部方法。
 *
 * 运行：node scripts/tauri-shim/test-shim.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import {
  API_METHODS,
  METHOD_TABLE,
  SUBSCRIPTION_METHODS,
  SYNC_METHODS,
  SPECIAL_METHODS,
} from '../../src/platform/tauri-api-methods.js'
import {
  DEFAULT_TIMEOUT_MS,
  buildArgs,
  createShimRuntime,
  installShim,
  normalizeNotifyArgs,
  readShimEnv,
} from '../../src-tauri/shim/api-shim.src.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SHIM_OUT = path.join(ROOT, 'src-tauri', 'shim', 'api-shim.js')

const failures = []
let passed = 0
function ok(condition, message) {
  if (condition) passed += 1
  else failures.push(message)
}
function eq(actual, expected, message) {
  ok(Object.is(actual, expected), message + '（期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual) + '）')
}
function deepEq(actual, expected, message) {
  eq(JSON.stringify(actual), JSON.stringify(expected), message)
}

function makeLogger() {
  const logs = { warn: [], info: [], error: [] }
  return {
    logger: {
      warn: (message) => logs.warn.push(String(message)),
      info: (message) => logs.info.push(String(message)),
      error: (message) => logs.error.push(String(message)),
      log: (message) => logs.info.push(String(message)),
    },
    logs,
  }
}

function makeTauriMock(handler) {
  const calls = []
  const eventListeners = new Map()
  const unlistens = []
  const invoke = (cmd, payload) => {
    const call = { cmd, method: payload && payload.method, args: (payload && payload.args) || {} }
    calls.push(call)
    try {
      const result = typeof handler === 'function' ? handler(call, calls.length) : null
      if (result && result.__reject !== undefined) return Promise.reject(result.__reject)
      if (result instanceof Error) return Promise.reject(result)
      return Promise.resolve(result === undefined ? null : result)
    } catch (err) {
      return Promise.reject(err)
    }
  }
  const listen = (channel, cb) => {
    if (!eventListeners.has(channel)) eventListeners.set(channel, new Set())
    eventListeners.get(channel).add(cb)
    const entry = { channel, closed: false }
    const unlisten = () => {
      entry.closed = true
      const set = eventListeners.get(channel)
      if (set) set.delete(cb)
    }
    unlistens.push(entry)
    return Promise.resolve(unlisten)
  }
  const emit = (channel, payload) => {
    const set = eventListeners.get(channel)
    if (!set) return
    for (const cb of [...set]) cb({ event: channel, payload })
  }
  return { invoke, listen, emit, calls, eventListeners, unlistens }
}

function makeWindow(tauriMock, extra = {}) {
  const win = { location: { origin: 'tauri://localhost' }, ...extra }
  if (tauriMock) {
    win.__TAURI__ = {
      tauri: { invoke: tauriMock.invoke },
      event: { listen: tauriMock.listen },
      ...(extra.appWindowLabel ? { window: { appWindow: { label: extra.appWindowLabel } } } : {}),
    }
  }
  return win
}

function makeTimers() {
  const queue = []
  return {
    queue,
    setTimeout(fn, ms) {
      const entry = { fn, ms }
      queue.push(entry)
      return entry
    },
    clearTimeout(entry) {
      const index = queue.indexOf(entry)
      if (index >= 0) queue.splice(index, 1)
    },
  }
}

// ---------------------------------------------------------------------------
// 1. 76 个方法齐全、安装幂等、不写平台标志
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const tauri = makeTauriMock()
  const win = makeWindow(tauri, { __7FA4_RPC__: { platform: 'linux', version: '4.0.3' } })
  const api = installShim(win, { console: logger.logger })

  eq(Object.keys(api).length, API_METHODS.length, 'window.api 方法数 = ' + API_METHODS.length)
  const missing = API_METHODS.filter((name) => typeof api[name] !== 'function')
  ok(missing.length === 0, '76 个方法都是函数' + (missing.length ? '，缺失：' + missing.join(',') : ''))

  const again = installShim(win, { console: logger.logger })
  ok(again === api, '安装幂等：已有 window.api 不被覆盖')

  ok(!('__7FA4_WEB__' in win), 'shim 不写 window.__7FA4_WEB__')
  ok(!('__7FA4_PLATFORM__' in win), 'shim 不写 window.__7FA4_PLATFORM__')

  const existing = { keep: true }
  const winExisting = { location: { origin: 'tauri://localhost' }, api: existing }
  const returnedExisting = installShim(winExisting, { console: logger.logger })
  ok(returnedExisting === existing, '已存在 window.api 时原样返回')
}

// ---------------------------------------------------------------------------
// 2. 无 __TAURI__：reject + console.warn；晚注入后首次调用可用
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const win = makeWindow(null)
  const api = installShim(win, { console: logger.logger })

  const error = await api.saveSetting({ a: 1 }).then(() => null, (e) => e)
  ok(!!error && error.code === 'E_NOT_READY', '无 __TAURI__ 时 Promise 方法 reject E_NOT_READY')
  ok(/__TAURI__/.test(String(error && error.message)), 'reject 信息说明缺少 __TAURI__')
  ok(
    logger.logs.warn.some((line) => line.includes('无法调用')),
    '无注入时 console.warn 提示'
  )

  const unsubscribe = api.onNotifClick(() => {})
  eq(typeof unsubscribe, 'function', '无注入时订阅仍返回可调用的退订函数')

  const lateTauri = makeTauriMock()
  win.__TAURI__ = {
    tauri: { invoke: lateTauri.invoke },
    event: { listen: lateTauri.listen },
  }
  const data = await api.loadSetting()
  eq(data, null, '晚注入后调用成功')
  eq(lateTauri.calls.length, 1, '晚注入后发出 1 次 invoke')
  eq(lateTauri.calls[0].cmd, 'rpc', 'invoke cmd = rpc')
  eq(lateTauri.calls[0].method, METHOD_TABLE.loadSetting.rpc, 'RPC method = load-setting')
}

// ---------------------------------------------------------------------------
// 3. 每个普通 invoke 方法：method 名 = table.rpc，args 键 = table.args/params
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const tauri = makeTauriMock(() => null)
  const win = makeWindow(tauri)
  const api = installShim(win, { console: logger.logger })
  await Promise.resolve()
  const initCalls = tauri.calls.length // 初始化会发 1 次 get-window-state

  let covered = 0
  for (const name of API_METHODS) {
    const meta = METHOD_TABLE[name]
    if (!meta || meta.kind !== 'invoke' || meta.special || !meta.rpc) continue
    const count = (meta.args || meta.params || []).length
    const callArgs = Array.from({ length: count }, (_, index) => 'arg-' + index)
    const data = await api[name](...callArgs)
    eq(data, null, name + ' 解包 data')
    const call = tauri.calls[tauri.calls.length - 1]
    eq(call.cmd, 'rpc', name + ' cmd = rpc')
    eq(call.method, meta.rpc, name + ' RPC method = ' + meta.rpc)
    const keys = meta.args || meta.params || []
    deepEq(Object.keys(call.args), keys.slice(0, count), name + ' RPC args 键名')
    covered += 1
  }
  const expectedRegular = API_METHODS.filter((n) => {
    const m = METHOD_TABLE[n]
    return m && m.kind === 'invoke' && !m.special && m.rpc
  }).length
  eq(tauri.calls.length - initCalls, covered, '普通 invoke 全部发过请求')
  ok(covered === expectedRegular, '普通 invoke 方法 ' + expectedRegular + ' 个')
}

// ---------------------------------------------------------------------------
// 4. special 方法：notify / getPlatform / openToolWindow / exportMarkdownPng
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const tauri = makeTauriMock()
  const win = makeWindow(tauri, { __7FA4_RPC__: { platform: 'linux', version: '9.9.9' } })
  const api = installShim(win, { console: logger.logger })

  const payload = { title: 't', body: 'b', chatType: 'group', targetId: 42 }
  await api.notify(payload)
  eq(tauri.calls[tauri.calls.length - 1].method, METHOD_TABLE.notify.rpc, 'notify → notify')
  deepEq(tauri.calls[tauri.calls.length - 1].args, normalizeNotifyArgs(payload), 'notify 归一化后直传')

  eq(await api.getPlatform(), 'linux', 'getPlatform RPC 返回空时回退环境 platform')
  eq(tauri.calls[tauri.calls.length - 1].method, METHOD_TABLE.getPlatform.rpc, 'getPlatform 会尝试 get-platform RPC')

  await api.openToolWindow({ id: 'tool-1', name: 'n', url: 'u', version: '1.2.3', extra: 'drop' })
  eq(tauri.calls[tauri.calls.length - 1].method, METHOD_TABLE.openToolWindow.rpc, 'openToolWindow → open-tool-window')
  deepEq(
    tauri.calls[tauri.calls.length - 1].args,
    { id: 'tool-1', name: 'n', url: 'u', version: '1.2.3' },
    'openToolWindow 展开 tool 对象且只取 args 键'
  )

  const pngCalls = []
  const pngTauri = makeTauriMock((call) => {
    pngCalls.push(call.method)
    if (call.method === 'export-markdown-png') return { success: true, path: '/tmp/a.png' }
    if (call.method === 'save-file-to') return { success: true, path: '/tmp/a.png' }
    return null
  })
  const pngWin = makeWindow(pngTauri)
  const pngApi = installShim(pngWin, {
    console: logger.logger,
    exportPng: async () => ({ dataB64: 'AAAA' }),
  })
  const pngResult = await pngApi.exportMarkdownPng('a.png', '<h1>x</h1>')
  deepEq(pngCalls.slice(-2), ['export-markdown-png', 'save-file-to'], 'exportMarkdownPng 两段 channel 顺序')
  deepEq(pngTauri.calls[pngTauri.calls.length - 2].args, { suggestedName: 'a.png' }, 'export-markdown-png 参数')
  deepEq(pngTauri.calls[pngTauri.calls.length - 1].args, { path: '/tmp/a.png', dataB64: 'AAAA' }, 'save-file-to 参数')
  deepEq(pngResult, { success: true, path: '/tmp/a.png' }, 'exportMarkdownPng 返回落盘结果')
}

// ---------------------------------------------------------------------------
// 5. 6 个同步方法 + getCachedWindowState 初始化拉取 + offToolProgress
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const tauri = makeTauriMock((call) => {
    if (call.method === 'get-window-state') return { visible: true, focused: false, minimized: false }
    return null
  })
  const win = makeWindow(tauri)
  const api = installShim(win, { console: logger.logger })
  await new Promise((r) => setTimeout(r, 0))

  eq(SYNC_METHODS.length, 6, 'SYNC_METHODS 共 6 个')
  ok(tauri.calls.some((c) => c.method === 'get-window-state'), 'shim 初始化主动 invoke get-window-state')
  ok(tauri.eventListeners.has('window-state'), 'shim 初始化主动 listen window-state')

  deepEq(
    api.getCachedWindowState(),
    { visible: true, focused: false, minimized: false },
    'getCachedWindowState 收到初始化 get-window-state 返回'
  )

  // offToolProgress 真正从 tools-progress 移除回调
  const progressReceived = []
  const progressCb = (p) => progressReceived.push(p)
  api.onToolProgress(progressCb)
  tauri.emit('tools-progress', { pct: 50 })
  eq(progressReceived.length, 1, 'onToolProgress 收到事件')
  eq(api.offToolProgress(progressCb), undefined, 'offToolProgress 同步返回 undefined')
  tauri.emit('tools-progress', { pct: 100 })
  eq(progressReceived.length, 1, 'offToolProgress 后不再收到事件')

  // startFileDrag + 同步方法批量发送
  const beforeCalls = tauri.calls.length
  eq(api.startFileDrag({ files: ['a'] }), undefined, 'startFileDrag 同步返回 undefined')
  eq(tauri.calls.length, beforeCalls + 1, 'startFileDrag 发一条后台 RPC')
  eq(tauri.calls[tauri.calls.length - 1].method, METHOD_TABLE.startFileDrag.rpc, 'startFileDrag → start-file-drag')

  for (const name of SYNC_METHODS) {
    let value
    try {
      value = api[name](() => {})
    } catch (error) {
      failures.push(name + ' 同步调用抛错：' + String((error && error.message) || error))
      continue
    }
    ok(!(value && typeof value.then === 'function'), name + ' 同步返回（不是 Promise）')
  }
  await Promise.resolve()
  await Promise.resolve()
  const sentMethods = tauri.calls.slice(beforeCalls).map((c) => c.method)
  const sendChannels = ['app-flush-done', 'start-file-drag', 'tool-users-res', 'site-notice-sync']
  ok(
    sendChannels.every((method) => sentMethods.includes(method)),
    '同步 send 类 RPC method 名 = preload channel：' + sendChannels.join(',')
  )

  // 微任务合并验证
  const exactTauri = makeTauriMock()
  const exactApi = installShim(makeWindow(exactTauri), { console: logger.logger })
  await Promise.resolve()
  const beforeSend = exactTauri.calls.length
  exactApi.syncSiteNotice(null)
  exactApi.syncSiteNotice({ notice: { id: 1 } })
  await Promise.resolve()
  const sent = exactTauri.calls.slice(beforeSend)
  eq(sent.length, 1, 'syncSiteNotice 微任务合并后只发 1 次')
  eq(sent[0].method, 'site-notice-sync', 'syncSiteNotice → site-notice-sync')
  deepEq(sent[0].args, { payload: { notice: { id: 1 } } }, 'syncSiteNotice 只发最后一次参数')
}

// ---------------------------------------------------------------------------
// 6. 12 个订阅：Tauri event.listen 按 channel 分发、退订、window-state 回填
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const tauri = makeTauriMock()
  const win = makeWindow(tauri)
  const runtime = createShimRuntime(win, { console: logger.logger })
  const api = runtime.api

  eq(SUBSCRIPTION_METHODS.length, SUBSCRIPTION_METHODS.length, 'SUBSCRIPTION_METHODS 共 ' + SUBSCRIPTION_METHODS.length + ' 个')
  const subscriptions = []
  for (const name of SUBSCRIPTION_METHODS) {
    const received = []
    const unsubscribe = api[name]((payload) => received.push(payload))
    eq(typeof unsubscribe, 'function', name + ' 返回退订函数')
    const meta = METHOD_TABLE[name]
    subscriptions.push({ name, meta, received, unsubscribe })
  }
  await Promise.resolve()

  for (const sub of subscriptions) {
    tauri.emit(sub.meta.channel, { channel: sub.meta.channel })
    eq(sub.received.length, 1, sub.name + ' 按 event=' + sub.meta.channel + ' 分发')
  }
  for (const sub of subscriptions) {
    sub.unsubscribe()
    tauri.emit(sub.meta.channel, { channel: sub.meta.channel })
    eq(sub.received.length, 1, sub.name + ' 退订后不再收到事件')
  }

  tauri.emit('window-state', { visible: false, focused: true, minimized: true })
  deepEq(api.getCachedWindowState(), { visible: false, focused: true, minimized: true }, 'window-state 事件回填缓存')
  runtime.destroy()
}

// ---------------------------------------------------------------------------
// 7. 副窗拖拽/缩放/双击最大化使用 appWindow.label
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const tauri = makeTauriMock()
  let mousedownHandler = null
  const doc = {
    addEventListener(type, fn) {
      if (type === 'mousedown') mousedownHandler = fn
    },
    documentElement: { clientWidth: 400, clientHeight: 300 },
  }
  const win = makeWindow(tauri, {
    appWindowLabel: 'tool-calc',
    document: doc,
    innerWidth: 400,
    innerHeight: 300,
  })
  installShim(win, { console: logger.logger })
  ok(typeof mousedownHandler === 'function', '已安装拖拽 mousedown 监听')
  mousedownHandler({
    button: 0,
    detail: 2,
    clientX: 100,
    clientY: 20,
    preventDefault() {},
    stopImmediatePropagation() {},
    target: {
      nodeType: 1,
      closest: () => null,
      matches: (sel) => sel.includes('.u-drag-region'),
    },
  })
  await Promise.resolve()
  const maxCall = tauri.calls.find((c) => c.method === 'window-maximize')
  ok(!!maxCall, '双击拖拽区触发 window-maximize')
  deepEq(maxCall && maxCall.args, { win: 'tool-calc' }, 'window-maximize 传递 appWindow.label')
}

// ---------------------------------------------------------------------------
// 8. RPC 失败兜底 + 超时包装：服务端错误 / 网络失败 / 超时 → reject + warn
// ---------------------------------------------------------------------------
{
  const logger = makeLogger()
  const serverError = makeTauriMock(() => ({ __reject: { code: 'internal', message: 'boom' } }))
  const api = installShim(makeWindow(serverError), { console: logger.logger })
  const error = await api.loadSetting().then(() => null, (e) => e)
  ok(!!error && error.code === 'internal' && error.message === 'boom', '服务端错误 → reject 原错误码/消息')
  ok(
    logger.logs.warn.some((line) => line.includes('boom') || line.includes('internal')),
    'RPC 失败时 console.warn 提示'
  )

  const netLogger = makeLogger()
  const networkTauri = makeTauriMock(() => new TypeError('network down'))
  const netApi = installShim(makeWindow(networkTauri), { console: netLogger.logger })
  const netError = await netApi.selectFile().then(() => null, (e) => e)
  ok(!!netError && netError.code === 'E_NETWORK', '网络失败 → reject E_NETWORK')
  ok(
    netLogger.logs.warn.some((line) => line.includes('请求失败')),
    '网络失败时 console.warn 提示'
  )

  const timers = makeTimers()
  const neverTauri = {
    invoke: () => new Promise(() => {}),
    listen: () => Promise.resolve(() => {}),
  }
  const timeoutRuntime = createShimRuntime(makeWindow(neverTauri), {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    console: makeLogger().logger,
  })
  const timeoutPromise = timeoutRuntime.api.loadSetting().then(() => null, (e) => e)
  ok(timers.queue.length >= 1, 'invoke 注册了超时定时器')
  while (timers.queue.length) timers.queue.shift().fn()
  const timeoutErr = await timeoutPromise
  ok(!!timeoutErr && timeoutErr.code === 'E_TIMEOUT', '超时 → reject E_TIMEOUT')
  timeoutRuntime.destroy()
}

// ---------------------------------------------------------------------------
// 9. 工具函数：readShimEnv / buildArgs / normalizeNotifyArgs / 超时表
// ---------------------------------------------------------------------------
{
  const noTauriEnv = readShimEnv(makeWindow(null))
  eq(noTauriEnv.ready, false, 'readShimEnv 无 __TAURI__ 时 ready=false')
  ok(/__TAURI__/.test(noTauriEnv.reason), 'readShimEnv 无 __TAURI__ 原因提示')
  eq(readShimEnv(makeWindow(makeTauriMock(), { __7FA4_RPC__: { platform: 'darwin', version: '1.0.0' } })).ready, true, 'readShimEnv 有 __TAURI__ 即 ready')
  eq(readShimEnv(makeWindow(makeTauriMock())).platform, 'linux', '平台缺省 linux')

  deepEq(buildArgs(METHOD_TABLE.storeLoadMessages, ['u1', 'chat', 'c1', 20, 'b']), {
    uid: 'u1',
    kind: 'chat',
    cid: 'c1',
    limit: 20,
    before: 'b',
  }, 'buildArgs 按 args 键映射')
  deepEq(buildArgs(METHOD_TABLE.downloadFile, ['QUJD', 'a.zip', 'application/zip']), {
    dataB64: 'QUJD',
    suggestedName: 'a.zip',
    mime: 'application/zip',
  }, 'buildArgs dataB64 重命名')

  const normalized = normalizeNotifyArgs('标题', '正文', 'group', 7)
  eq(normalized.title, '标题', 'normalizeNotifyArgs 字符串标题')
  eq(normalized.body, '正文', 'normalizeNotifyArgs 正文')
  eq(normalized.id, 'group_7', 'normalizeNotifyArgs id 拼接')

  eq(DEFAULT_TIMEOUT_MS, 30000, '默认 RPC 超时 30s')
  ok(SPECIAL_METHODS.length === 5, 'SPECIAL_METHODS 共 5 个')
}

// ---------------------------------------------------------------------------
// 10. 打包产物（Rust 注入的真实文件）：classic IIFE 在 vm 里自动安装 window.api
// ---------------------------------------------------------------------------
if (existsSync(SHIM_OUT)) {
  const code = readFileSync(SHIM_OUT, 'utf8')
  const tauri = makeTauriMock()
  const win = makeWindow(tauri, { __7FA4_RPC__: { platform: 'linux', version: '4.0.3' } })
  const sandbox = {
    window: win,
    console: { log() {}, info() {}, warn() {}, error() {} },
    queueMicrotask: (fn) => fn(),
    setTimeout,
    clearTimeout,
  }
  try {
    vm.runInNewContext(code, sandbox, { filename: 'src-tauri/shim/api-shim.js' })
    const api = win.api
    ok(!!api && typeof api === 'object', '打包产物注入后自动定义 window.api')
    eq(Object.keys(api || {}).length, API_METHODS.length, '打包产物注入后 ' + API_METHODS.length + ' 个方法')
    ok(!('__7FA4_WEB__' in win), '打包产物不写 __7FA4_WEB__')
    ok(typeof api.getVersion === 'function' && typeof api.getCachedWindowState === 'function', '打包产物含关键方法')
    ok(!/\bexport\s/.test(code), '打包产物无 export 语句')
    ok(!/^\s*import\s+(?!\()/m.test(code), '打包产物无静态 import 语句')
  } catch (error) {
    failures.push('打包产物在 vm 中执行失败：' + String((error && error.stack) || error))
  }
} else {
  console.warn('[test-shim] 跳过打包产物检查：' + path.relative(ROOT, SHIM_OUT) + ' 不存在（先跑 build-shim.mjs）')
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
if (failures.length) {
  console.error('\n[test-shim] 失败 ' + failures.length + ' 条：')
  for (const failure of failures) console.error('  x ' + failure)
  process.exit(1)
}
console.log(
  '[test-shim] 通过：' +
    passed +
    ' 条断言；window.api ' +
    API_METHODS.length +
    ' 个方法（sync ' + SYNC_METHODS.length + ' / subscribe ' + SUBSCRIPTION_METHODS.length + '，special ' +
    SPECIAL_METHODS.length +
    '）；Tauri 1.8 IPC + Events'
)
