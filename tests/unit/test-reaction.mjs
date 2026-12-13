// 扣表情（Reaction）纯函数与消息摘要过滤单测
import assert from 'node:assert/strict'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const stubCss = {
  name: 'stub-css',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }))
  },
}

const bundleEntry = `
export * from ${JSON.stringify(path.join(ROOT, 'src/renderer/src/utils/reaction.js'))};
export { isVoteActionMsg, getLastMessage } from ${JSON.stringify(path.join(ROOT, 'src/renderer/src/utils/message.js'))};
`
const outfile = path.join(os.tmpdir(), `reaction-test-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: { contents: bundleEntry, resolveDir: ROOT, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  plugins: [stubCss],
})

const mod = await import(pathToFileURL(outfile).href)
try {
  fs.unlinkSync(outfile)
} catch {}

const {
  DEFAULT_QUICK_REACTIONS,
  aggregateReactions,
  consumeOrphanReactions,
  hasUserReacted,
  makeReactionContent,
  mergeOrphanReaction,
  mergeReactionIntoMap,
  parseReaction,
  resolveQqface,
  isVoteActionMsg,
  getLastMessage,
} = mod

let passed = 0
function test(name, fn) {
  fn()
  console.log('PASS ', name)
  passed++
}

test('DEFAULT_QUICK_REACTIONS 全部为有效 QQ 表情', () => {
  assert.ok(DEFAULT_QUICK_REACTIONS.length >= 4)
  for (const code of DEFAULT_QUICK_REACTIONS) {
    const face = resolveQqface(code)
    assert.ok(face, `无效默认表情: ${code}`)
    assert.equal(face.code, code)
  }
})

test('parseReaction 仅接受 QQ 表情且仅支持 op=add', () => {
  assert.deepEqual(parseReaction({ type: 'react', target: 101, emoji: '/赞', op: 'add' }), {
    target: 101,
    emoji: '/赞',
    op: 'add',
  })
  assert.deepEqual(parseReaction({ type: 'react', target: '102', emoji: '/dz' }), {
    target: '102',
    emoji: '/点赞',
    op: 'add',
  })
  assert.equal(parseReaction({ type: 'react', target: 101, emoji: '😀', op: 'add' }), null)
  assert.equal(parseReaction({ type: 'react', target: 101, emoji: '/赞', op: 'remove' }), null)
  assert.equal(parseReaction({ type: 'react', target: null, emoji: '/赞' }), null)
  assert.equal(parseReaction({ type: 'vote', target: 101, emoji: '/赞' }), null)
})

test('makeReactionContent 生成规范 JSON 并拒绝非 QQ 表情', () => {
  const json = makeReactionContent(88, '/比心')
  assert.deepEqual(JSON.parse(json), { type: 'react', target: 88, emoji: '/比心', op: 'add' })
  assert.equal(makeReactionContent(88, 'not-a-qqface'), null)
})

test('mergeReactionIntoMap 幂等追加、不可取消', () => {
  const m1 = mergeReactionIntoMap(null, '/赞', 1001)
  assert.deepEqual(m1, { '/赞': ['1001'] })
  assert.equal(mergeReactionIntoMap(m1, '/赞', '1001'), null)
  const m2 = mergeReactionIntoMap(m1, '/赞', 1002)
  assert.deepEqual(m2, { '/赞': ['1001', '1002'] })
  const m3 = mergeReactionIntoMap(m2, '/流泪', 1001)
  assert.deepEqual(m3, { '/赞': ['1001', '1002'], '/流泪': ['1001'] })
  assert.equal(hasUserReacted(m3, '/赞', 1001), true)
  assert.equal(hasUserReacted(m3, '/流泪', 1002), false)
})

test('orphan reaction 先到达时缓冲并在目标消息入库后合并', () => {
  mergeOrphanReaction(500, '/庆祝', 10)
  mergeOrphanReaction(500, '/庆祝', 10)
  mergeOrphanReaction(500, '/庆祝', 20)
  const merged = consumeOrphanReactions(500, null)
  assert.deepEqual(merged, { '/庆祝': ['10', '20'] })
  assert.equal(consumeOrphanReactions(500, null), null)
})

test('aggregateReactions 按数量降序并标记自己已扣', () => {
  const list = aggregateReactions({ '/流泪': ['1'], '/赞': ['1', '2', '3'] }, 2)
  assert.equal(list.length, 2)
  assert.equal(list[0].code, '/赞')
  assert.equal(list[0].count, 3)
  assert.equal(list[0].reacted, true)
  assert.equal(list[1].code, '/流泪')
  assert.equal(list[1].count, 1)
  assert.equal(list[1].reacted, false)
})

test('react 动作消息不进入会话摘要（isVoteActionMsg / getLastMessage）', () => {
  const normal = { id: 1, sender: 10, send_time: 100, content: JSON.stringify({ type: 'text', content: 'hi' }) }
  const react = { id: 2, sender: 20, send_time: 200, content: makeReactionContent(1, '/赞') }
  assert.equal(isVoteActionMsg(react), true)
  assert.equal(getLastMessage([1, 2], { 1: normal, 2: react }), 'hi')
})

console.log(`\n${passed} 项 reaction 测试全部通过`)
