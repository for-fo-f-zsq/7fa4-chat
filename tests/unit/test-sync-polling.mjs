// 消息同步、HTML 鉴权/排课/比赛识别、时钟偏移补偿、同秒与非对称私聊分页、断线补洞及发送竞态单测
import { Window } from 'happy-dom'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const win = new Window({ url: 'https://jx.7fa4.cn:8888/7fa4-chat/web/' })
globalThis.window = win
globalThis.document = win.document
globalThis.HTMLElement = win.HTMLElement
globalThis.Element = win.Element
globalThis.Node = win.Node
globalThis.DOMParser = win.DOMParser
globalThis.requestAnimationFrame = win.requestAnimationFrame?.bind(win) || ((cb) => setTimeout(cb, 0))
globalThis.localStorage = win.localStorage
globalThis.location = win.location
if (!globalThis.navigator?.userAgent) {
  try {
    Object.defineProperty(globalThis, 'navigator', { value: win.navigator, writable: true, configurable: true })
  } catch {}
}

const outfile = path.join(os.tmpdir(), `sync-polling-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: `
      export { store } from './src/store.js'
      export * from './src/utils/chatSync.js'
      export { usePollingSync } from './src/composables/chat/usePollingSync.js'
      export { useChatPersistence } from './src/composables/chat/useChatPersistence.js'
      export { useNetworkBanners } from './src/composables/chat/useNetworkBanners.js'
      export { useTokenRecovery } from './src/composables/chat/useTokenRecovery.js'
      export { useChatActions } from './src/composables/chat/useChatActions.js'
      export { useCurrentMessages } from './src/composables/useCurrentMessages.js'
    `,
    resolveDir: ROOT,
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile,
  loader: { '.css': 'empty' },
  logLevel: 'silent',
})

const m = await import(pathToFileURL(outfile).href)
try { fs.rmSync(outfile, { force: true }) } catch {}

const results = []
function chk(name, cond, detail = '') {
  results.push([name, !!cond, detail])
}

function makeRes({ status = 200, ctype = 'application/json', body = '{}', url = '', date = '' }) {
  const headers = new Map([['content-type', ctype]])
  if (date) headers.set('date', date)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : `HTTP ${status}`,
    url,
    headers: { get: (k) => headers.get(String(k).toLowerCase()) || null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  }
}

// ===== 1. safeFetch + tryLogin 对 oj_web 5 种响应状态的精准分类 =====
{
  // (a) 502 Bad Gateway HTML -> 识别为网关故障，绝不标 _needLogin
  globalThis.fetch = async () => makeRes({
    status: 502,
    ctype: 'text/html; charset=utf-8',
    body: '<html><body><h1>502 Bad Gateway</h1></body></html>',
  })
  const r502 = await (await m.safeFetch('/chat/info')).json()
  chk('safeFetch：502 HTML 归类为 _gatewayError 而非登录失效', r502._gatewayError === true && !r502._needLogin && m.store.netError === true)

  // (b) 排课拦截 HTML（oj_web/modules/index.js:35）
  globalThis.fetch = async () => makeRes({
    status: 200,
    ctype: 'text/html; charset=utf-8',
    body: '<div class="ui negative icon message"><div class="header">当前无可用排课（课内无课，或课间前后均无课），请联系老师或使用校外入口登录。</div></div>',
  })
  const rClass = await (await m.safeFetch('/chat/info')).json()
  chk('safeFetch：排课拦截 HTML 精准识别 _classroomBlocked 且不误置 netError', rClass._classroomBlocked === true && m.store.netError === false)

  // (c) 比赛重定向 HTML（oj_web/modules/index.js:164 302 -> /contest/88）
  globalThis.fetch = async () => makeRes({
    status: 200,
    ctype: 'text/html; charset=utf-8',
    url: 'https://jx.7fa4.cn:8888/contest/88',
    body: '<html><title>NOIP 模拟赛</title></html>',
  })
  const rContest = await (await m.safeFetch('/chat/info')).json()
  chk('safeFetch：比赛重定向 /contest/88 识别为 _contestBlocked（绝不踢回登录页）', rContest._contestBlocked === true && !rContest._needLogin && m.store.netError === false)

  // (d) 真未登录 HTML（oj_web/modules/index.js:138）
  globalThis.fetch = async () => makeRes({
    status: 200,
    ctype: 'text/html; charset=utf-8',
    body: '<div class="header">请登录后继续。</div>',
  })
  const rLogin = await (await m.safeFetch('/chat/info')).json()
  chk('safeFetch：未登录 HTML 精准识别 _needLogin', rLogin._needLogin === true)

  // (e) tryLogin 服务端异常对象序列化为 {} 时不出现 [object Object]
  globalThis.fetch = async () => makeRes({
    status: 200,
    ctype: 'application/json',
    body: { error_code: { message: '用户名含非法字符' } },
  })
  const loginErr = await m.tryLogin(' bad ', 'hash')
  chk('tryLogin：对象型 error_code 归一为 -1 且提取 message', loginErr.error_code === -1 && loginErr.message === '用户名含非法字符')

  // (f) 服务端时钟偏移补偿（本机比服务器慢 120 秒）
  m.resetServerClockOffset()
  const futureDate = new Date(Date.now() + 120_000).toUTCString()
  globalThis.fetch = async () => makeRes({
    status: 200,
    ctype: 'application/json',
    date: futureDate,
    body: { success: true },
  })
  await m.safeFetch('/chat/target-times')
  const offsetSec = (m.estimatedServerNowMs() - Date.now()) / 1000
  chk('时钟偏移：从响应 Date 头学习服务端超前偏移（~120s）', offsetSec > 100 && offsetSec < 140, String(offsetSec))
  m.resetServerClockOffset()
}

// ===== 2. 发送竞态对账（轮询先于 POST 返回）+ 投票状态保护 + 增量脏标记 =====
{
  const s = m.store
  s.self = { uid: 1, nickname: '我' }
  s.tokenLimit = { length_limit: 102400, page_limit: 100, count_limit: 10, time_limit: 600 }
  s.groups = { 10: { gid: 10, name: '测试群', message_ids: [], lastSendTime: 0, lastReadId: 0 } }
  s.messages = {}
  m.clearAllDirtyMsgKeys()

  // 模拟：POST /chat/chat 在服务端已落库并被 1s 轮询先拉回，但 POST 自身网络超时失败
  globalThis.fetch = async (url, init) => {
    if (url === '/chat/chat' && init?.method === 'POST') {
      const sentBody = JSON.parse(init.body)
      // 模拟在 POST 等待期间，轮询已将该消息入库
      m.ingestMessage(s.groups[10], {
        id: 5001,
        sender_id: 1,
        receiver_type: 'Group',
        receiver_id: 10,
        send_time: 1700001000.6,
        content: sentBody.content,
      })
      const abortErr = new Error('The operation was aborted')
      abortErr.name = 'AbortError'
      throw abortErr
    }
    return makeRes({ body: { success: true } })
  }

  const sendRes = await m.sendChatMessage({
    type: 'group',
    targetId: 10,
    msgObj: { type: 'text', content: '竞态消息不重发' },
  })
  chk('发送竞态：轮询先拉回而 POST 超时时幂等判定为成功，杜绝重发产生重复气泡', sendRes.success === true && sendRes.chat?.id === 5001)
  chk('发送竞态：send_time 浮点值四舍五入对齐 MariaDB INT', s.messages[5001]?.send_time === 1700001001)
  chk('发送竞态：提前入库的本端消息仍正确标记 ownSentMsg 供滚动到底部消费', m.consumeOwnSentMsg(5001) === true)

  // Poll 消息再次入库时不冲掉已合并的投票记录
  const pollContent = JSON.stringify({ type: 'poll', content: '午饭吃什么', opts: ['米饭', '面条'], multi: false, until: 0 })
  m.ingestMessage(s.groups[10], { id: 6001, sender_id: 2, send_time: 1700002000, content: pollContent })
  const voteIng = m.ingestMessage(s.groups[10], {
    id: 6002,
    sender_id: 3,
    send_time: 1700002005,
    content: JSON.stringify({ type: 'vote', poll: '6001', pick: [1] }),
  })
  chk('投票入库：返回 updatedPollId=6001 供增量写盘定位', voteIng.kind === 'vote' && voteIng.updatedPollId === 6001)
  // 服务端历史翻页再次返回原始未含 votes 的 6001 消息
  m.ingestMessage(s.groups[10], { id: 6001, sender_id: 2, send_time: 1700002000, content: pollContent })
  const savedPoll = JSON.parse(s.messages[6001].content)
  chk('投票保护：重复入库原始 poll 消息不会抹除已合并的 votes', Array.isArray(savedPoll.votes?.['3']) && savedPoll.votes['3'][0] === 1)

  // 消息级增量脏区：写盘期间并发新脏消息不被误清
  m.clearAllDirtyMsgKeys()
  m.markMsgDirty('group', 10, 5001)
  const snap = m.peekDirtyMsgBatch()
  // 模拟写盘 IPC 挂起期间新消息 5002 到达
  m.markMsgDirty('group', 10, 5002)
  m.clearDirtyMsgBatch(snap)
  const remain = m.peekDirtyMsgBatch()
  chk('增量脏区：clearDirtyMsgBatch 仅清理已快照消息，保留并发新到达的 5002', remain && remain.partialMap.get('group:10')?.has(5002) && !remain.partialMap.get('group:10')?.has(5001))
  m.clearAllDirtyMsgKeys()
}

// ===== 3. Web 模式同秒爆发历史翻页（>=30 条同秒消息不卡死、不误标已到最早）+ 非对称私聊对齐 =====
{
  win.__7FA4_WEB__ = true
  win.__7FA4_NATIVE__ = false
  win.__7FA4_PLATFORM__ = 'web'

  const s = m.store
  s.logined = true
  s.initializing = false
  s.self = { uid: 1, nickname: '我' }
  s.tokenLimit = { page_limit: 100, length_limit: 102400, count_limit: 10, time_limit: 600 }
  s.groups = { 50: { gid: 50, name: '刷屏群', users: [], message_ids: [], unread: 0, lastReadId: 0 } }
  s.users = { 60: { uid: 60, nickname: '同学甲', watchee: true, watcher: true, message_ids: [], unread: 0, lastReadId: 0 } }
  s.messages = {}

  // 构造群 50：45 条全在同一秒 t=2000 的消息（id 101..145），外加 5 条更早的消息在 t=1500（id 1..5）
  const groupServerChats = []
  for (let i = 1; i <= 5; i++) {
    groupServerChats.push({ id: i, sender_id: 2, receiver_type: 'Group', receiver_id: 50, send_time: 1500, content: `old-${i}` })
  }
  for (let i = 101; i <= 145; i++) {
    groupServerChats.push({ id: i, sender_id: 2, receiver_type: 'Group', receiver_id: 50, send_time: 2000, content: `burst-${i}` })
  }

  // 构造私聊 60 非对称消息流：对方（user）只在 t=500 发过 1 条（id 201），而我自己（send_user）在 t=1001..1035 连发了 35 条（id 301..335）
  const dmIncoming = [{ id: 201, sender_id: 60, receiver_type: 'User', receiver_id: 1, send_time: 500, content: 'in-500' }]
  const dmOutgoing = []
  for (let i = 1; i <= 35; i++) {
    dmOutgoing.push({ id: 300 + i, sender_id: 1, receiver_type: 'User', receiver_id: 60, send_time: 1000 + i, content: `out-${i}` })
  }

  globalThis.fetch = async (rawUrl) => {
    const u = new URL(rawUrl, 'https://jx.7fa4.cn')
    if (u.pathname === '/chat/info') {
      return makeRes({
        body: {
          success: true,
          user: { id: 1, uid: 'me', username: 'me', nickname: '我', real_name: '我' },
          limit: { page_limit: 100, length_limit: 102400, count_limit: 10, time_limit: 600 },
          groups: [{ id: 50, title: '刷屏群', mute: 0, users: [{ user_id: 1, type: 'Member', mute: 0 }] }],
          friends: [{ id: 60, username: 'peer', nickname: '同学甲', real_name: '甲', watchee: true, watcher: true }],
        },
      })
    }
    if (u.pathname === '/chat/target-times') {
      return makeRes({ body: { success: true, groups: { 50: 2000 }, users: { 60: 1035 } } })
    }
    if (u.pathname === '/chat/chat') {
      if (!u.searchParams.get('type')) {
        return makeRes({ body: { success: true, remain_token_count: 10, used_token_count: 0 } })
      }
      const tp = u.searchParams.get('type')
      const endTime = Number(u.searchParams.get('end_time'))
      const take = Math.min(100, Number(u.searchParams.get('take') || 100))
      const src = tp === 'group' ? groupServerChats : tp === 'user' ? dmIncoming : dmOutgoing
      const filtered = src
        .filter((c) => c.send_time < endTime)
        .sort((a, b) => b.send_time - a.send_time || b.id - a.id)
        .slice(0, take)
      return makeRes({ body: { success: true, chats: filtered } })
    }
    return makeRes({ body: { success: true } })
  }

  let curPage = { pageType: 'group', pageId: 50 }
  win.api = {
    storeLoadPrefs: async () => ({ success: true, data: {} }),
    storeSaveAll: async () => ({ success: true }),
    loadSetting: async () => ({ pollInterval: 60000 }),
    saveSetting: async () => ({ success: true }),
    setBadgeCount: () => {},
    clearSessionCookies: async () => ({ success: true }),
  }
  const persistence = m.useChatPersistence()
  const banners = m.useNetworkBanners()
  const notifications = {
    notifyIncomingMessage: async () => {},
    updateBadgeCount: () => {},
    clearPendingNotifications: () => {},
  }
  const polling = m.usePollingSync({
    getPage: () => curPage,
    getSetting: () => ({ pollInterval: 60000 }),
    isChatPage: () => true,
    persistence,
    banners,
    notifications,
    postGroup: async () => ({ success: true }),
  })

  // 启动轮询首屏同步（随后唤醒退出避免驻留）
  const loopP = polling.startInfoLoop()
  await new Promise((r) => setTimeout(r, 80))

  chk('同秒翻页：首屏加载群 50 后未误标 webExhausted', !polling.webExhausted.has('g:50') && s.groups[50].message_ids.length === 30)
  await polling.loadOlderLite('group', 50)
  // 继续翻页越过 t=2000 秒取回 t=1500 的 5 条早期消息
  if (!polling.webExhausted.has('g:50')) await polling.loadOlderLite('group', 50)
  chk('同秒翻页：成功跨过 45 条同秒消息拉齐全部 50 条（含 t=1500 的 5 条历史）', s.groups[50].message_ids.length === 50, `len=${s.groups[50].message_ids.length}`)

  // 测试非对称私聊 60：切换并加载首屏 + 翻页，35 条发出消息与 1 条收到消息全部完整无空洞！
  curPage = { pageType: 'user', pageId: 60 }
  await polling.loadConversationLite('user', 60)
  if (!polling.webExhausted.has('u:60')) await polling.loadOlderLite('user', 60)
  chk('非对称私聊：35 条发出 + 1 条早期收到消息共 36 条无一漏拉', s.users[60].message_ids.length === 36, `len=${s.users[60].message_ids.length}`)

  // 验证 clearCacheAndReload 不会清空用户的收藏表情、草稿、免打扰与置顶！
  s.stickers = [{ name: '保留表情' }]
  s.drafts = { group_50: '未发送草稿' }
  s.mutedConvos = { group_50: true }
  s.pinnedConvos = { group_50: true }
  win.api.storeLoadPrefs = async () => ({
    success: true,
    data: {
      stickers: s.stickers,
      drafts: s.drafts,
      mutedConvos: s.mutedConvos,
      pinnedConvos: s.pinnedConvos,
    },
  })
  await polling.clearCacheAndReload()
  chk('清缓存重拉：保留收藏表情/草稿/免打扰且自动恢复置顶态', s.stickers.length === 1 && s.drafts.group_50 === '未发送草稿' && s.mutedConvos.group_50 === true && s.groups[50]?.pinned === true)

  polling.stopPolling()
  await loopP
}

// ===== 4. 多目标转发（useChatActions.onForwardConfirm targets 契约）+ Token 恢复统计 =====
{
  const s = m.store
  s.self = { uid: 1, nickname: '我' }
  s.users = { 2: { uid: 2, nickname: '好友A', message_ids: [] }, 3: { uid: 3, nickname: '好友B', message_ids: [] } }
  s.groups = { 9: { gid: 9, name: '群C', message_ids: [] } }
  s.messages = {}
  s.tokenLimit = { count_limit: 10, time_limit: 600, length_limit: 102400 }

  const postedTargets = []
  let nextChatId = 9000
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    postedTargets.push(`${body.type}:${body.target_id}`)
    nextChatId++
    return makeRes({
      body: {
        success: true,
        chat: { id: nextChatId, sender_id: 1, receiver_id: body.target_id, send_time: Math.floor(Date.now() / 1000), content: body.content },
        remain_token_count: 10 - postedTargets.length,
        used_token_count: postedTargets.length,
      },
    })
  }

  const footer = { errorMessage: '', tokenInfo: null, sending: false }
  const actions = m.useChatActions({
    getPage: () => ({ pageType: 'user', pageId: 2 }),
    getInputFooter: () => footer,
    onExitMultiSelect: () => {},
  })
  await actions.onForwardConfirm({
    type: 'user',
    targetId: 2,
    targets: [
      { type: 'user', targetId: 2 },
      { type: 'user', targetId: 3 },
      { type: 'group', targetId: 9 },
    ],
    msgContent: JSON.stringify({ type: 'poll', content: '周末安排', opts: ['刷题', '休息'], votes: { 99: [0] } }),
  })
  chk('多目标转发：依次向全部 3 个目标发送且剥离原投票状态', postedTargets.join(',') === 'user:2,user:3,group:9' && !JSON.parse(s.messages[9001].content).votes)

  // useTokenRecovery：跨端消耗 token 时（本地无消息记录但 remain=7/10）仍生成 3 个恢复倒计时槽位，绝不误报“全部可用”
  s.messages = {}
  const tr = m.useTokenRecovery()
  tr.tokenInfo.value = { remain: 7, total: 10 }
  tr.onTokenHover(true)
  chk('Token 恢复：跨端消耗但本地未加载消息时仍补齐 3 个恢复槽位', tr.tokenRecovery.value.length === 3)
  tr.onTokenHover(false)
}

// ===== 5. 断线重连 240 条爆发补洞（backfillMap 跨轮排空 + 用户抢先发消息不截断补洞）+ useCurrentMessages 去重对齐 =====
{
  win.__7FA4_WEB__ = false
  win.__7FA4_NATIVE__ = false
  delete win.__7FA4_PLATFORM__

  const s = m.store
  s.logined = true
  s.initializing = false
  s.self = { uid: 1, nickname: '我' }
  s.tokenLimit = { page_limit: 100, length_limit: 102400, count_limit: 10, time_limit: 600 }
  s.users = {}
  s.groups = { 77: { gid: 77, name: '竞赛群', users: [], message_ids: [], unread: 0, lastReadId: 1000 } }
  s.messages = {}

  // 初始服务端只有 id=1000 (t=1000)
  const burstChats = [
    { id: 1000, sender_id: 2, receiver_type: 'Group', receiver_id: 77, send_time: 1000, content: 'base-1000' },
  ]
  let maxTargetSec = 1000

  globalThis.fetch = async (rawUrl) => {
    const u = new URL(rawUrl, 'https://jx.7fa4.cn')
    if (u.pathname === '/chat/info') {
      return makeRes({
        body: {
          success: true,
          user: { id: 1, uid: 'me', username: 'me', nickname: '我', real_name: '我' },
          limit: { page_limit: 100, length_limit: 102400, count_limit: 10, time_limit: 600 },
          groups: [{ id: 77, title: '竞赛群', mute: 0, users: [{ user_id: 1, type: 'Member', mute: 0 }] }],
          friends: [],
        },
      })
    }
    if (u.pathname === '/chat/target-times') {
      return makeRes({ body: { success: true, groups: { 77: maxTargetSec }, users: {} } })
    }
    if (u.pathname === '/chat/chat') {
      if (!u.searchParams.get('type')) {
        return makeRes({ body: { success: true, remain_token_count: 10, used_token_count: 0 } })
      }
      const tp = u.searchParams.get('type')
      if (tp !== 'group') return makeRes({ body: { success: true, chats: [] } })
      const endTime = Number(u.searchParams.get('end_time'))
      const take = Math.min(100, Number(u.searchParams.get('take') || 100))
      const filtered = burstChats
        .filter((c) => c.send_time < endTime)
        .sort((a, b) => b.send_time - a.send_time || b.id - a.id)
        .slice(0, take)
      return makeRes({ body: { success: true, chats: filtered } })
    }
    return makeRes({ body: { success: true } })
  }

  const persistence = m.useChatPersistence()
  const banners = m.useNetworkBanners()
  const notifications = {
    notifyIncomingMessage: async () => {},
    updateBadgeCount: () => {},
    clearPendingNotifications: () => {},
  }
  const polling = m.usePollingSync({
    getPage: () => ({ pageType: 'group', pageId: 77 }),
    getSetting: () => ({ pollInterval: 60000 }),
    isChatPage: () => true,
    persistence,
    banners,
    notifications,
    postGroup: async () => ({ success: true }),
  })

  const loopP = polling.startInfoLoop()
  await new Promise((r) => setTimeout(r, 80))

  // 模拟断线期间群内爆发 240 条消息（id: 1001..1240，超过单轮 INCR_MAX_PAGES 容量），且用户刚上线先发了 id=1241
  for (let i = 1; i <= 240; i++) {
    burstChats.push({ id: 1000 + i, sender_id: 2, receiver_type: 'Group', receiver_id: 77, send_time: 1000 + i, content: `gap-${i}` })
  }
  const ownAfterGap = { id: 1241, sender_id: 1, receiver_type: 'Group', receiver_id: 77, send_time: 1245, content: '我上线刚发的' }
  burstChats.push(ownAfterGap)
  m.ingestMessage(s.groups[77], ownAfterGap)
  maxTargetSec = 1245

  // 第 1 次唤醒拉取头部并把剩余缺口挂入 backfillMap；第 2 次唤醒排空 backfillMap 直至与 id=1000 无缝闭合
  polling.notifyResume()
  await new Promise((r) => setTimeout(r, 80))
  polling.notifyResume()
  await new Promise((r) => setTimeout(r, 80))

  polling.stopPolling()
  await loopP

  // 注入一个重复 ID 与一个悬空 ID，验证 useCurrentMessages 自动去重、过滤悬空并严格按时间+ID 升序输出
  s.groups[77].message_ids.push(1005, 999999)
  const { currentMessages, currentMessagesLength } = m.useCurrentMessages(
    () => 'group',
    () => 77,
  )
  const ids = currentMessages.value.map((x) => x.id)
  const contiguous = ids.length === 242 && ids[0] === 1000 && ids[241] === 1241
  chk('断线补洞：240 条爆发缺口 + 用户抢先发消息场景下 242 条消息零漏拉无缝闭合', contiguous, `len=${ids.length}, first=${ids[0]}, last=${ids[ids.length - 1]}`)
  chk('消息视图：useCurrentMessages 自动去重/过滤悬空 ID 且长度严格对齐', currentMessagesLength.value === 242 && ids.indexOf(999999) === -1)
}

const failed = results.filter(([, ok]) => !ok)
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  -> ' + detail : ''}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
try { await win.happyDOM?.close?.() } catch {}
if (failed.length) process.exit(1)
