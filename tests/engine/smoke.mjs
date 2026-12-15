// 主进程聊天引擎冒烟测试（零依赖，node tests/engine/smoke.mjs）。
//
// 用假 fetch + 假 storage 驱动：start → 首次同步（info/target-times/首爬）→ 增量 tick → RPC 分派 → stop/flush。
// 断言事件序列、RPC 返回形状、baseline/seq 落盘（kv）、错误码。

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createEngine } = require('../../src/main/engine/index.js');

// ===== 测试时钟 / 计时器 =====

function createFakeTimers() {
  let id = 0;
  const jobs = new Map();
  return {
    setTimeout(fn, ms) {
      id += 1;
      jobs.set(id, { fn, ms: Number(ms) || 0 });
      return id;
    },
    clearTimeout(handle) {
      jobs.delete(handle);
    },
    get size() {
      return jobs.size;
    },
    async runNext() {
      const first = jobs.entries().next();
      if (first.done) return false;
      const [handle, job] = first.value;
      jobs.delete(handle);
      job.fn();
      await new Promise((resolve) => setImmediate(resolve));
      return true;
    },
  };
}

// ===== 假后端 =====

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    async json() {
      return data;
    },
    async text() {
      return JSON.stringify(data);
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

function textResponse(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'text/html' },
    async json() {
      throw new Error('not json');
    },
    async text() {
      return text;
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

function createFakeBackend() {
  const state = {
    times: { users: { 2: 1000 }, groups: { 3: 1002 } },
    incrementalUserChats: null,
    incrementalGroupChats: null,
    sent: null,
    loginCalls: 0,
  };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const parsed = new URL(String(url));
    const path = parsed.pathname;
    const method = (init.method || 'GET').toUpperCase();
    if (path === '/chat/info') {
      return jsonResponse({
        success: true,
        user: { id: 1, username: 'me' },
        friends: [{ id: 2, username: 'peer', nickname: 'Peer' }],
        groups: [{ id: 3, name: 'team' }],
        limit: { time_limit: 2400 },
        remain_token_count: 100,
        used_token_count: 5,
      });
    }
    if (path === '/chat/target-times') {
      return jsonResponse({ success: true, users: state.times.users, groups: state.times.groups });
    }
    if (path === '/chat/chat' && method === 'GET') {
      const type = parsed.searchParams.get('type');
      const target = parsed.searchParams.get('target_id');
      let chats = [];
      if (type === 'user') chats = [{ id: 101, send_time: 1000, sender_id: 2, receiver_id: 1, content: 'hi' }];
      else if (type === 'send_user') chats = [{ id: 102, send_time: 1001, sender_id: 1, receiver_id: 2, content: 'yo' }];
      else if (type === 'group') chats = [{ id: 201, send_time: 1002, sender_id: 2, receiver_id: 0, content: 'g' }];
      if (type === 'user' && target === '2' && state.incrementalUserChats) chats = state.incrementalUserChats;
      if (type === 'group' && target === '3' && state.incrementalGroupChats) chats = state.incrementalGroupChats;
      return jsonResponse({ success: true, chats });
    }
    if (path === '/chat/chat' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      if (body.type === 'none') {
        return jsonResponse({ success: true, remain_token_count: 100, used_token_count: 5, time_limit: 2400 });
      }
      state.sent = body;
      return jsonResponse({
        success: true,
        chats: [{
          id: 301,
          send_time: 1010,
          sender_id: 1,
          receiver_id: Number(body.target_id) || 0,
          content: body.content,
        }],
        remain_token_count: 99,
        used_token_count: 6,
        time_limit: 2400,
      });
    }
    if (path === '/notices') return jsonResponse({ success: true, notices: [{ id: 'n1', read: false }] });
    if (path.startsWith('/notice/')) return textResponse('ok');
    if (path === '/ranklist') {
      return textResponse(
        '<table><tr><td class="rank">1</td><td class="username"><a href="/user/2">peer</a></td>'
        + '<td class="nickname">Peer</td><td class="grade">2024</td><td class="score">1500</td></tr></table>',
      );
    }
    if (path === '/api/login') {
      state.loginCalls += 1;
      return jsonResponse({ error_code: 1 });
    }
    if (path === '/logout') return textResponse('ok');
    if (path === '/chat/group') return jsonResponse({ success: true });
    if (path.startsWith('/user/') && path.endsWith('/friend/json')) return jsonResponse({ success: true });
    return jsonResponse({ success: false, message: 'not found' }, 404);
  };
  return { fetchImpl, calls, state };
}

// ===== 假存储 =====

function createFakeStore() {
  const kv = new Map();
  return {
    kv,
    calls: [],
    getKV(key) {
      this.calls.push(['getKV', key]);
      return { success: true, data: kv.has(key) ? kv.get(key) : null };
    },
    setKV(key, value) {
      this.calls.push(['setKV', key]);
      kv.set(key, String(value));
      return { success: true };
    },
    hasMessagesForUid(uid) {
      this.calls.push(['hasMessagesForUid', uid]);
      return { success: true, data: false };
    },
  };
}

// ===== 主干流程 =====

const clock = { now: 1_000_000_000 }; // 毫秒；对应秒 1_000_000
const timers = createFakeTimers();
const backend = createFakeBackend();
const store = createFakeStore();
const events = [];

const engine = createEngine({
  session: null,
  store,
  logger: { warn() {}, error() {}, log() {} },
  fetchImpl: backend.fetchImpl,
  timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  now: () => clock.now,
});

const unsubscribe = engine.on('event', (event) => {
  assert.equal(typeof event.name, 'string');
  events.push(event);
});
assert.equal(typeof unsubscribe, 'function');

function eventsOf(name) {
  return events.filter((e) => e.name === name);
}

// 1) 启动：oj-start 幂等入口，内部会 start 并调度首轮 tick
const startResult = await engine.rpc('oj-start', { pollInterval: 50 });
assert.equal(startResult.success, true);
assert.equal(eventsOf('oj-status').length >= 1, true);
assert.equal(engine._internals.state.running, true);
assert.equal(timers.size > 0, true, 'start 后应已调度 tick');

// 2) 首次同步：info → target-times → 首爬（user/send_user/group）→ oj-initial-done
await engine._internals.runInitialSync();
const initialDone = eventsOf('oj-initial-done');
assert.equal(initialDone.length, 1);
assert.deepEqual(initialDone[0].data, { ok: true, totalFetched: 3 });

const initialChats = eventsOf('oj-chats');
assert.equal(initialChats.length >= 1, true);
for (const event of initialChats) {
  assert.equal(event.data.initial, true);
  assert.equal(event.data.page, 'new');
  assert.equal(event.data.id, 0);
  assert.equal(typeof event.data.seq, 'number');
  assert.equal(event.data.seq > 0, true);
  assert.equal(event.data.kind === 'user' || event.data.kind === 'group', true);
}
assert.equal(eventsOf('oj-info').length, 1);
const snapshot0 = engine.snapshot();
assert.equal(snapshot0.initialDone, true);
assert.equal(snapshot0.initialFetchCount, 3);
assert.equal(snapshot0.lastSendTimes.user[2], 1000);
assert.equal(snapshot0.lastSendTimes.group[3], 1002);

// 基线已落 kv（persistBaselines 在首爬成功后调用）
assert.equal(store.kv.has('engine-baselines:1'), true);

// 3) 增量 tick：target-times 出现更新的秒 → pull_one → oj-chats{initial:false}
clock.now += 20000; // 让 token 周期（15s）到期，验证轮询中的周期任务
backend.state.times = { users: { 2: 1005 }, groups: { 3: 1002 } };
backend.state.incrementalUserChats = [
  { id: 103, send_time: 1005, sender_id: 2, receiver_id: 1, content: 'new' },
];
const before = eventsOf('oj-chats').length;
await engine._internals.runTick();
const afterChats = eventsOf('oj-chats').slice(before);
const incremental = afterChats.filter((e) => e.data.initial === false);
assert.equal(incremental.length >= 1, true, '增量 tick 应发出 oj-chats{initial:false}');
const userEvent = incremental.find((e) => e.data.kind === 'user' && e.data.id === 2);
assert.ok(userEvent, '应收到 user 会话的增量事件');
assert.equal(userEvent.data.chats.some((c) => c.id === 103), true);
assert.equal(engine.snapshot().lastSendTimes.user[2], 1005);
// 周期任务也应在同一轮 tick 内补齐（notices/token 首次到期）
assert.equal(eventsOf('oj-notices').length >= 1, true);
assert.equal(eventsOf('oj-token').length >= 1, true);

// 4) 幂等 start：补发 oj-initial-done
const initialDoneBefore = eventsOf('oj-initial-done').length;
await engine.rpc('oj-start', { pollInterval: 50 });
assert.equal(eventsOf('oj-initial-done').length, initialDoneBefore + 1);

// 5) RPC：翻页拉取
const fetched = await engine.rpc('oj-fetch-chats', { kind: 'user', cid: 2, endMs: clock.now, take: 10, allowPage: true });
assert.equal(fetched.success, true);
assert.equal(Array.isArray(fetched.chats), true);
assert.equal(fetched.chats.length >= 1, true);
assert.equal('hasMore' in fetched, true);
assert.equal(Number.isFinite(Number(fetched.oldestSendTime)), true);

// 6) RPC：发送消息（含 token 回写 + oj-chats 事件）
const sent = await engine.rpc('oj-send', { type: 'user', targetId: 2, msgObj: JSON.stringify({ content: 'hello' }) });
assert.equal(sent.success, true);
assert.equal(sent.chats.length, 1);
assert.equal(backend.state.sent.type, 'user');
assert.equal(backend.state.sent.target_id, 2);
assert.equal(sent.token.remain, 99);
assert.equal(sent.token.total, 105);

// 7) RPC：token 续期
const token = await engine.rpc('oj-send-token-refresh');
assert.deepEqual({ success: token.success, remain: token.remain, total: token.total }, { success: true, remain: 100, total: 105 });

// 8) RPC：通知拉取 / 置已读
const notices = await engine.rpc('oj-notices-fetch', { silent: false });
assert.equal(notices.success, true);
assert.equal(notices.notices.length, 1);
const noticeSet = await engine.rpc('oj-notice-set', { id: 1, field: 'read', value: true });
assert.equal(noticeSet.success, true);
assert.equal(eventsOf('oj-notice-updated').length >= 1, true);

// 9) RPC：排行榜（HTML 解析）
const ranklist = await engine.rpc('oj-ranklist', { page: 1 });
assert.equal(ranklist.success, true);
assert.equal(ranklist.users.length, 1);
assert.deepEqual(
  { uid: ranklist.users[0].uid, username: ranklist.users[0].username, score: ranklist.users[0].score },
  { uid: 2, username: 'peer', score: 1500 },
);
assert.equal(ranklist.hasNext, false);

// 10) RPC：图片代理（内网地址必须被拒）
const image = await engine.rpc('image-proxy', { url: 'http://127.0.0.1:9/x.png' });
assert.equal(image.ok, false);
assert.equal(/内网/.test(image.error), true);

// 11) RPC：可见性 / 轮询间隔（clamp 200-60000）/ active no-op
const visibility = await engine.rpc('oj-set-visibility', { hidden: true });
assert.deepEqual(visibility, { success: true, hidden: true });
assert.equal(engine._internals.state.hidden, true);
await engine.rpc('oj-set-visibility', { hidden: false });
assert.equal(engine._internals.state.hidden, false);
const poll = await engine.rpc('oj-set-poll-interval', { ms: 100 });
assert.equal(poll.pollInterval, 200);
assert.equal(engine._internals.state.pollInterval, 200);
assert.deepEqual(await engine.rpc('oj-set-active', { kind: 'user', id: 2 }), { success: true });

// 12) 未知方法 → 抛带 code 的 Error
await assert.rejects(
  () => engine.rpc('oj-not-exist'),
  (error) => error && error.code === 'unsupported',
);
await assert.rejects(
  () => engine.rpc('oj-fetch-chats', {}),
  (error) => error && error.code === 'invalid_args',
);

// 13) 会话失效 → 自动重登：用 401 后端 + 设置里的凭据，验证 oj-relogin{state:'ok'} 与状态恢复
{
  const reloginEvents = [];
  const failBackend = async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/chat/target-times') return jsonResponse({ success: false }, 401);
    if (parsed.pathname === '/api/login') return jsonResponse({ error_code: 1 });
    return backend.fetchImpl(url, init);
  };
  const reloginEngine = createEngine({
    session: null,
    store: createFakeStore(),
    logger: { warn() {}, error() {}, log() {} },
    fetchImpl: failBackend,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    now: () => clock.now,
    getSettings: () => ({ username: 'me', password: 'secret' }),
  });
  reloginEngine.on('event', (event) => reloginEvents.push(event));
  await reloginEngine.rpc('oj-start', { pollInterval: 1000 });
  await reloginEngine._internals.runInitialSync(); // info 正常，首爬正常
  const statusBefore = reloginEngine.getStatus().state;
  await reloginEngine._internals.runTick(); // target-times 401 → 会话失效 → 自动重登
  const relogin = reloginEvents.filter((e) => e.name === 'oj-relogin');
  assert.equal(relogin.length >= 1, true, '会话失效后应发出 oj-relogin');
  assert.equal(relogin[0].data.state, 'ok');
  assert.equal(reloginEvents.some((e) => e.name === 'oj-error' && e.data.code === 'session_invalid'), true);
  assert.equal(reloginEngine.getStatus().sessionValid, true);
  assert.equal(typeof statusBefore, 'string');
  reloginEngine.dispose();
}

// 13b) 全局轮询节拍（与网页引擎一致）：每轮 target-times + notices，info 每 5 轮一次
{
  const countCalls = (p) => backend.calls.filter((c) => new URL(c.url).pathname === p).length;
  const infoEventsBefore = eventsOf('oj-info').length;
  const infoCallsBefore = countCalls('/chat/info');
  const timesCallsBefore = countCalls('/chat/target-times');
  const noticeCallsBefore = countCalls('/notices');
  for (let i = 0; i < 10; i += 1) {
    clock.now += 1000;
    await engine._internals.runTick();
  }
  assert.equal(countCalls('/chat/target-times') - timesCallsBefore, 10, '每轮都拉 target-times');
  assert.equal(countCalls('/notices') - noticeCallsBefore, 10, '每轮都拉 notices');
  assert.equal(countCalls('/chat/info') - infoCallsBefore, 2, 'info 每 5 轮一次');
  assert.equal(eventsOf('oj-info').length - infoEventsBefore, 2, '每次 info 刷新都推 oj-info，供渲染层拉 users');
}

// 14) stop / flush：基线 + seq 落 kv，计时器被清空
const stopResult = await engine.rpc('oj-stop');
assert.deepEqual(stopResult, { success: true });
assert.equal(engine._internals.state.running, false);
assert.equal(timers.size, 0, 'stop 后不应再有 tick 计时器');
engine.flush();
assert.equal(store.kv.has('engine-seq'), true);
assert.equal(Number(store.kv.get('engine-seq')) > 0, true);
const savedBaselines = JSON.parse(store.kv.get('engine-baselines:1'));
assert.equal(savedBaselines.version, 1);
assert.equal(Array.isArray(savedBaselines.lastSendTimes), true);
assert.equal(savedBaselines.lastSendTimes.some(([key]) => key === 'u:2'), true);

// 15) dispose 幂等且不抛
assert.deepEqual(engine.dispose(), { success: true });
assert.deepEqual(engine.dispose(), { success: true });

console.log('smoke ok: events=' + events.length
  + ', chats=' + eventsOf('oj-chats').length
  + ', rpc=' + Object.keys(engine.rpc.methods || {}).length
  + ', kvKeys=' + [...store.kv.keys()].join(','));
