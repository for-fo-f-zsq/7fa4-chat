// 网页版引擎后端单测：用 fake fetch + fake timers 验证与桌面引擎一致的行为。
//
// 跑法（仓库现有测试风格，不引入 vitest）：
//   node tests/web/web-engine.test.mjs
//   node --test tests/web/web-engine.test.mjs
//
// src/engine/web-engine.js 是 ESM 源码而仓库 package.json 没有 "type":"module"，
// 直接 import 会被 Node 当 CommonJS 解析；沿用 tests/unit 里其他用例的做法，
// 先用 esbuild 打成临时 ESM 再动态 import。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TMP_DIR = mkdtempSync(path.join(os.tmpdir(), '7fa4-web-engine-'));
const BUNDLE = path.join(TMP_DIR, 'web-engine.mjs');

await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/renderer/src/engine/web-engine.js')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  outfile: BUNDLE,
  logLevel: 'silent',
});
const { createWebEngine } = await import(pathToFileURL(BUNDLE).href);

process.on('exit', () => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

// ---------- 测试替身 ----------

function jsonResponse(data, status = 200) {
  return {
    ok: status < 400,
    status,
    redirected: false,
    headers: { get: () => 'application/json' },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function createFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const call = {
      url: parsed,
      path: parsed.pathname,
      query: parsed.searchParams,
      method: (init.method || 'GET').toUpperCase(),
      body: init.body,
      headers: init.headers || {},
    };
    calls.push(call);
    for (const route of routes) {
      const result = await route(call);
      if (result !== undefined) return result;
    }
    return jsonResponse({ success: false, message: `未模拟的请求 ${call.method} ${call.path}` }, 500);
  };
  return { fetchImpl, calls };
}

function createFakeTimers() {
  let clock = 0;
  let seq = 0;
  const pending = new Map();
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    now: () => clock,
    setTimeout(fn, delay) {
      const id = (seq += 1);
      pending.set(id, { at: clock + Math.max(0, Number(delay) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    async advance(ms) {
      const target = clock + Math.max(0, Number(ms) || 0);
      let guard = 0;
      while (guard < 20000) {
        guard += 1;
        let nextId = null;
        let next = null;
        for (const [id, item] of pending) {
          if (item.at <= target && (next == null || item.at < next.at)) {
            next = item;
            nextId = id;
          }
        }
        if (!next) break;
        pending.delete(nextId);
        clock = next.at;
        next.fn();
        await flush();
      }
      clock = target;
    },
  };
}

function makeChat(id, senderId, receiverId, sendTime) {
  return { id, sender_id: senderId, receiver_id: receiverId, send_time: sendTime, content: '{"text":"hi"}' };
}

function setup(routes) {
  const timers = createFakeTimers();
  const { fetchImpl, calls } = createFetch(routes);
  const engine = createWebEngine({
    fetchImpl,
    now: timers.now,
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
    baseUrl: 'http://oj.test',
  });
  const events = [];
  const close = engine.subscribe((name, payload) => events.push({ name, payload }));
  return { engine, timers, calls, events, close };
}

const INFO = {
  success: true,
  user: { id: 1, uid: 1, username: 'me', nickname: '我' },
  friends: [{ id: 2, username: 'friend' }],
  groups: [{ id: 3, title: '群' }],
  limit: { remain_token_count: 321 },
};

function baseRoutes(extra = []) {
  return [
    (call) => (call.path === '/chat/info' ? jsonResponse(INFO) : undefined),
    (call) => (call.path === '/chat/target-times' ? jsonResponse({ success: true, users: {}, groups: {} }) : undefined),
    (call) => (call.path === '/notices' ? jsonResponse([]) : undefined),
    ...extra,
  ];
}

// ---------- 用例 ----------

test('启动：探测 /chat/info → 发 oj-status，初始同步发 oj-info/oj-times/oj-initial-done（网页版首屏不拉消息）', async () => {
  const routes = baseRoutes([
    (call) => {
      if (call.path !== '/chat/chat') return undefined;
      const type = call.query.get('type');
      if (type === 'user') return jsonResponse({ success: true, chats: [makeChat(11, 2, 1, 100)] });
      if (type === 'send_user') return jsonResponse({ success: true, chats: [] });
      if (type === 'group') return jsonResponse({ success: true, chats: [makeChat(12, 2, 3, 50)] });
      return undefined;
    },
  ]);
  const { engine, timers, events } = setup(routes);

  const startResult = await engine.start({ pollInterval: 1000 });
  assert.equal(startResult.success, true);
  assert.equal(startResult.state.sessionValid, true);
  assert.ok(events.some((e) => e.name === 'oj-status'), '应广播连接状态');

  // 状态名必须与桌面端 status.rs 契约一致（ok/connecting/reconnecting/offline/rejected），
  // 否则可用率会全部记成「波动」、设置页也会落到兜底的「连接就绪」。
  const statuses = events.filter((e) => e.name === 'oj-status').map((e) => e.payload);
  assert.equal(statuses[0].state, 'connecting', '启动探测前应先广播 connecting');
  assert.equal(statuses[0].online, false, 'connecting 阶段不宣称已连接');
  const okStatus = statuses.find((s) => s.state === 'ok');
  assert.ok(okStatus, '探测成功后必须广播 state=ok');
  assert.equal(okStatus.online, true);
  assert.equal(okStatus.apiReachable, true);
  assert.equal(okStatus.sessionValid, true);
  assert.equal(okStatus.failCount, 0);

  // 手动重连：立即回到 connecting，不再伪装成 online，等真实探测结果再更新。
  const reconnect = await engine.rpc('oj-reconnect');
  assert.equal(reconnect.success, true);
  const lastStatus = events.filter((e) => e.name === 'oj-status').at(-1).payload;
  assert.equal(lastStatus.state, 'connecting');
  assert.equal(lastStatus.online, false);

  // 启动后立刻排了一轮初始同步（delay 0）。
  await timers.advance(0);
  await engine.whenIdle();

  const infoEvents = events.filter((e) => e.name === 'oj-info');
  assert.ok(infoEvents.length >= 1);
  assert.equal(infoEvents[0].payload.user.username, 'me');

  // Electron/网页版当前实现（src/renderer/src/engine/web-engine.js runInitialSync）刻意在首屏
  // 只建 target-times 基线、不拉任何消息：打开会话时才由渲染层按需拉 30 条。
  const initialChats = events.filter((e) => e.name === 'oj-chats' && e.payload.initial);
  assert.equal(initialChats.length, 0, '网页版首屏不拉消息，不应发 initial 的 oj-chats');

  const done = events.find((e) => e.name === 'oj-initial-done');
  assert.ok(done, '必须发 oj-initial-done，否则渲染层一直等初始同步');
  assert.equal(done.payload.ok, true);
  assert.equal(done.payload.totalFetched, 0);

  engine.dispose();
});

test('打开会话：oj-fetch-chats 拉最近 30 条，返回 chats/oldestSendTime/hasMore 并发 oj-chats', async () => {
  const pages = new Map();
  const routes = baseRoutes([
    (call) => {
      if (call.path !== '/chat/chat') return undefined;
      const take = Number(call.query.get('take'));
      const key = `${call.query.get('type')}:${call.query.get('target_id')}:${take}`;
      const chats = Array.from({ length: 30 }, (_, i) => makeChat(100 + i, 2, 1, 200 - i));
      pages.set(key, chats);
      return jsonResponse({ success: true, chats });
    },
  ]);
  const { engine, calls, events } = setup(routes);
  await engine.start({ pollInterval: 1000 });

  const result = await engine.rpc('oj-fetch-chats', {
    kind: 'user',
    cid: 2,
    endMs: 1000000,
    take: 30,
    allowPage: false,
  });

  assert.equal(result.success, true);
  assert.equal(result.chats.length, 30);
  assert.equal(result.oldestSendTime, 171);
  assert.equal(result.hasMore, true, '整页满 30 条说明可能还有更早的');

  const chatCall = calls.filter((c) => c.path === '/chat/chat').pop();
  assert.equal(chatCall.method, 'GET');
  assert.equal(chatCall.query.get('type'), 'user');
  assert.equal(chatCall.query.get('target_id'), '2');
  assert.equal(chatCall.query.get('take'), '30');
  assert.equal(chatCall.query.get('end_time'), '1001', 'end_time = floor(ms/1000)+1');

  const event = events.filter((e) => e.name === 'oj-chats').pop();
  assert.equal(event.payload.page, 'older');
  assert.equal(event.payload.initial, false);
  assert.equal(event.payload.chats.length, 30);

  engine.dispose();
});

test('翻页：首屏 take 用调用方值，后续页 take=100 且 end_time 按本页最小秒推进', async () => {
  const routes = baseRoutes([
    (call) => {
      if (call.path !== '/chat/chat') return undefined;
      if (call.query.get('type') !== 'group') return jsonResponse({ success: true, chats: [] });
      const endTime = Number(call.query.get('end_time'));
      if (endTime === 201) {
        return jsonResponse({
          success: true,
          chats: Array.from({ length: 10 }, (_, i) => makeChat(110 + i, 2, 3, 110 - i)),
        });
      }
      if (endTime === 102) {
        return jsonResponse({
          success: true,
          chats: Array.from({ length: 10 }, (_, i) => makeChat(120 + i, 2, 3, 100 - i)),
        });
      }
      return jsonResponse({ success: true, chats: [] });
    },
  ]);
  const { engine, calls } = setup(routes);
  await engine.start({ pollInterval: 1000 });

  const result = await engine.rpc('oj-fetch-chats', {
    kind: 'group',
    cid: 3,
    endMs: 200000,
    take: 10,
    allowPage: true,
  });

  assert.equal(result.success, true);
  assert.equal(result.chats.length, 20);

  const chatCalls = calls.filter((c) => c.path === '/chat/chat');
  assert.equal(chatCalls.length, 2);
  assert.equal(chatCalls[0].query.get('take'), '10');
  assert.equal(chatCalls[0].query.get('end_time'), '201');
  assert.equal(chatCalls[1].query.get('take'), '100', '后续页按 PAGE_TAKE=100 拉');
  assert.equal(chatCalls[1].query.get('end_time'), '102', '第二页结束点 = 首屏最小秒 + 1');

  engine.dispose();
});

test('发送：POST /chat/chat 成功后先发 oj-chats(page=new) 再发 oj-token，并返回 token', async () => {
  const routes = baseRoutes([
    (call) => {
      if (call.path !== '/chat/chat' || call.method !== 'POST') return undefined;
      return jsonResponse({
        success: true,
        chats: [makeChat(500, 1, 2, 300)],
        remain_token_count: 100,
        used_token_count: 5,
      });
    },
  ]);
  const { engine, calls, events } = setup(routes);
  await engine.start({ pollInterval: 1000 });

  const result = await engine.rpc('oj-send', { kind: 'user', cid: 2, content: '{"text":"hi"}' });

  assert.equal(result.success, true);
  assert.equal(result.chats.length, 1);
  assert.equal(result.token.remain, 100);
  assert.equal(result.token.total, 105);

  const postCall = calls.find((c) => c.method === 'POST' && c.path === '/chat/chat');
  assert.ok(postCall, '必须 POST /chat/chat');
  assert.deepEqual(JSON.parse(postCall.body), { type: 'user', target_id: 2, content: '{"text":"hi"}' });

  const chatEvent = events.find((e) => e.name === 'oj-chats');
  const tokenEvent = events.find((e) => e.name === 'oj-token');
  assert.ok(chatEvent && tokenEvent);
  assert.equal(chatEvent.payload.page, 'new');
  assert.equal(chatEvent.payload.initial, false);
  assert.deepEqual(tokenEvent.payload, { remain: 100, total: 105, timeLimit: 2400 });
  assert.ok(events.indexOf(chatEvent) < events.indexOf(tokenEvent), '先回灌消息再更新 token');

  engine.dispose();
});

test('隐藏标签页：轮询降频到 ≥10s，回到前台恢复按 pollInterval', async () => {
  const { engine } = setup(baseRoutes());
  await engine.start({ pollInterval: 1000 });

  assert.equal(engine.nextDelay(), 1000);
  await engine.rpc('oj-set-visibility', { hidden: true });
  assert.equal(engine.nextDelay(), 10000, '隐藏时不得低于 10s');

  await engine.rpc('oj-set-poll-interval', { ms: 3000 });
  assert.equal(engine.nextDelay(), 10000, '隐藏时取 max(pollInterval, 10s)');

  await engine.rpc('oj-set-visibility', { hidden: false });
  assert.equal(engine.nextDelay(), 3000);

  engine.dispose();
});

test('token 刷新节奏：约 15s 一次，未到期不重复发 oj-token', async () => {
  const routes = baseRoutes([
    (call) => (call.path === '/chat/chat' && call.method === 'GET' ? jsonResponse({ success: true, chats: [] }) : undefined),
    (call) => {
      if (call.path !== '/chat/chat' || call.method !== 'POST') return undefined;
      return jsonResponse({ success: true, chats: [], remain_token_count: 2400, used_token_count: 10 });
    },
  ]);
  const { engine, timers, events } = setup(routes);
  await engine.start({ pollInterval: 1000 });

  // 第一轮 tick 先完成初始同步（不涉及 token）。
  await timers.advance(0);
  await engine.whenIdle();
  const countToken = () => events.filter((e) => e.name === 'oj-token').length;
  const baseline = countToken();

  await timers.advance(1000);
  await engine.whenIdle();
  assert.equal(countToken(), baseline + 1, '启动后第一轮 tick 应续期一次 token');

  await timers.advance(14000);
  await engine.whenIdle();
  assert.equal(countToken(), baseline + 1, '15s 内不应重复续期');

  await timers.advance(1000);
  await engine.whenIdle();
  assert.equal(countToken(), baseline + 2, '满 15s 后再续期一次');

  engine.dispose();
});

test('轮询节拍：每轮 target-times，notices 每 2 轮一次（round % 2 === 1），info 与 users 每 5 轮一次（由渲染层随 oj-info 拉 users）', async () => {
  const { engine, timers, calls, events } = setup(baseRoutes());
  await engine.start({ pollInterval: 1000 });
  // 首轮是初始同步，只建基线
  await timers.advance(0);
  await engine.whenIdle();
  const count = (p) => calls.filter((c) => c.path === p).length;
  const infoBefore = count('/chat/info');
  const timesBefore = count('/chat/target-times');
  const noticesBefore = count('/notices');
  for (let i = 0; i < 10; i += 1) {
    await timers.advance(1000);
    await engine.whenIdle();
  }
  assert.equal(count('/chat/target-times') - timesBefore, 10, 'target-times 每轮一次');
  assert.equal(count('/notices') - noticesBefore, 5, 'notices 每 2 轮一次（NOTICES_EVERY_ROUNDS = 2，round % 2 === 1）');
  assert.equal(count('/chat/info') - infoBefore, 2, 'info 只在第 5、10 轮各刷新一次');
  assert.equal(events.filter((e) => e.name === 'oj-info').length, infoBefore + 2, 'info 事件与刷新次数一致');
  engine.dispose();
});

test('RPC：oj-users 透传 /chat/users；oj-edit-profile 表单提交并兼容 JSON/HTML 返回', async () => {
  const routes = baseRoutes([
    (call) => {
      if (call.path === '/chat/users') return jsonResponse({ success: true, users: [{ id: 1, username: 'me', grade: '高二' }] });
      if (call.path === '/user/1/edit') return jsonResponse({ success: true, user: { id: 1, nickname: '新昵称' }, passwordChanged: false });
      if (call.path === '/user/2/edit') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'text/html; charset=utf-8' },
          text: async () => '<div class="ui error message">昵称修改过于频繁</div>',
        };
      }
      return undefined;
    },
  ]);
  const { engine, calls } = setup(routes);
  await engine.start({ pollInterval: 1000 });

  const users = await engine.rpc('oj-users');
  assert.equal(users.success, true);
  assert.equal(users.users[0].grade, '高二');

  const edited = await engine.rpc('oj-edit-profile', {
    uid: 1,
    nickname: '新昵称',
    information: '你好',
    email: 'a@example.com',
    oldPasswordHash: 'oldhash',
    newPasswordHash: 'newhash',
  });
  assert.equal(edited.success, true);
  assert.equal(edited.user.nickname, '新昵称');
  const post = calls.find((c) => c.path === '/user/1/edit');
  assert.equal(post.method, 'POST');
  assert.equal(post.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const body = new URLSearchParams(post.body);
  assert.equal(body.get('nickname'), '新昵称');
  assert.equal(body.get('information'), '你好');
  assert.equal(body.get('email'), 'a@example.com');
  assert.equal(body.get('old_password'), 'oldhash');
  assert.equal(body.get('new_password'), 'newhash');

  const htmlFail = await engine.rpc('oj-edit-profile', { uid: 2, nickname: '太频繁' });
  assert.equal(htmlFail.success, false);
  assert.match(htmlFail.message, /昵称修改过于频繁/);
  engine.dispose();
});
