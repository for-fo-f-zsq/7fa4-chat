import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  buildNoticeUpdateUrl,
  normalizeNotice,
  normalizeNoticeFlag,
  normalizeNoticeTimestamp,
  parseNoticeTextSegments,
  parseNoticesPayload,
  resolveNoticeJumpUrl,
} from '../../src/utils/notices.js'

// 1. flag normalization handles 0/'0'/''/false vs 1/'1'/true/'true'
assert.equal(normalizeNoticeFlag(1), true)
assert.equal(normalizeNoticeFlag('1'), true)
assert.equal(normalizeNoticeFlag(true), true)
assert.equal(normalizeNoticeFlag('true'), true)
assert.equal(normalizeNoticeFlag(0), false)
assert.equal(normalizeNoticeFlag('0'), false)
assert.equal(normalizeNoticeFlag(''), false)
assert.equal(normalizeNoticeFlag(false), false)
assert.equal(normalizeNoticeFlag(null), false)

// 2. timestamp normalization (seconds vs ms)
assert.equal(normalizeNoticeTimestamp(1732291200), 1732291200)
assert.equal(normalizeNoticeTimestamp(1732291200123), 1732291200)
assert.equal(normalizeNoticeTimestamp('invalid'), 0)

// 3. normalizeNotice + parseNoticesPayload supports array & { success, notices }
const n1 = normalizeNotice({
  id: '15',
  user_id: 7,
  date: 1700000100,
  notice_text: '请完成本周作业',
  jump_url: '/problem/100',
  checked: 0,
  noticed: '0',
})
assert.deepEqual(n1, {
  id: 15,
  user_id: 7,
  date: 1700000100,
  notice_text: '请完成本周作业',
  jump_url: '/problem/100',
  checked: false,
  noticed: false,
})
assert.equal(normalizeNotice({ id: 0 }), null)

const fromArray = parseNoticesPayload([
  { id: 10, date: 100, notice_text: 'old', checked: 1, noticed: 1 },
  { id: 12, date: 200, notice_text: 'new', checked: 0, noticed: 0 },
  { id: 12, date: 200, notice_text: 'dup', checked: 1, noticed: 0 },
])
assert.equal(fromArray.ok, true)
assert.deepEqual(fromArray.notices.map((x) => x.id), [12, 10])
assert.equal(fromArray.notices[0].checked, true)

const fromEnvelope = parseNoticesPayload({
  success: true,
  notices: [{ id: 3, date: 300, notice_text: 'env', checked: false, noticed: false }],
})
assert.equal(fromEnvelope.ok, true)
assert.equal(fromEnvelope.notices.length, 1)
assert.equal(parseNoticesPayload({ success: false, notices: [] }).ok, false)

// 4. buildNoticeUpdateUrl supports '1' and ''
assert.equal(buildNoticeUpdateUrl(42, 'noticed', '1'), '/notice/42/noticed/1')
assert.equal(buildNoticeUpdateUrl(42, 'checked', '1'), '/notice/42/checked/1')
assert.equal(buildNoticeUpdateUrl(42, 'checked', ''), '/notice/42/checked/')
assert.equal(buildNoticeUpdateUrl(42, 'noticed', false), '/notice/42/noticed/')
assert.throws(() => buildNoticeUpdateUrl(0, 'checked', '1'))
assert.throws(() => buildNoticeUpdateUrl(5, 'other', '1'))

// 5. resolveNoticeJumpUrl handles relative OJ paths, full https URLs, and blocks XSS protocols
assert.equal(resolveNoticeJumpUrl('/contest/18', 'https://jx.7fa4.cn:8888'), 'https://jx.7fa4.cn:8888/contest/18')
assert.equal(resolveNoticeJumpUrl('https://jx.7fa4.cn:8888/problem/1', 'https://jx.7fa4.cn:8888'), 'https://jx.7fa4.cn:8888/problem/1')
assert.equal(resolveNoticeJumpUrl('javascript:alert(1)', 'https://jx.7fa4.cn:8888'), '')
assert.equal(resolveNoticeJumpUrl('//evil.example/x', 'https://jx.7fa4.cn:8888'), '')

// 6. parseNoticeTextSegments safely extracts links and strips unsafe tags
const segs = parseNoticeTextSegments(
  '比赛通知：<a href="/contest/9">点此进入</a>，勿信<script>alert(1)</script><a href="javascript:xss()">坏链接</a>',
  'https://jx.7fa4.cn:8888',
)
assert.deepEqual(segs, [
  { type: 'text', text: '比赛通知：' },
  { type: 'link', text: '点此进入', url: 'https://jx.7fa4.cn:8888/contest/9' },
  { type: 'text', text: '，勿信alert(1)坏链接' },
])

// 7. 桌面壳接线（Tauri Rust 侧）：通知反代、站内通知窗、无额外 UI、无自动关闭
const root = resolve(process.cwd())
// Rust 核心已下沉到 crates/7fa4-core（代理/RPC 等），桌面壳只保留窗口、更新等平台代码。
// 兼容旧布局：优先读新路径，找不到再回退旧路径，避免再因目录迁移导致测试失效。
const readRust = (...relPaths) => {
  for (const rel of relPaths) {
    try {
      return readFileSync(resolve(root, rel), 'utf8')
    } catch {
      /* 继续尝试下一个路径 */
    }
  }
  throw new Error(`缺少 Rust 源文件：${relPaths.join(' / ')}`)
}
const proxySrc = readRust('crates/7fa4-core/src/proxy.rs', 'src-tauri/src/proxy.rs')
const windowsSrc = readFileSync(resolve(root, 'src-tauri/src/windows.rs'), 'utf8')
const rpcSrc = readRust('crates/7fa4-core/src/rpc.rs', 'src-tauri/src/rpc.rs')
const shimSrc = readFileSync(resolve(root, 'src-tauri/shim/api-shim.src.js'), 'utf8')
const methodTableSrc = readFileSync(resolve(root, 'src/platform/tauri-api-methods.js'), 'utf8')
const siteNoticeCompat = readFileSync(resolve(root, 'src-tauri/shim/site-notice-compat.js'), 'utf8')
const siteNoticeHtml = readFileSync(resolve(root, 'site-notice.html'), 'utf8')
const popupSrc = readFileSync(resolve(root, 'src/components/modals/NoticePopup.vue'), 'utf8')
const navSrc = readFileSync(resolve(root, 'src/components/common/NavBar.vue'), 'utf8')
const settingsSrc = readFileSync(resolve(root, 'src/components/panels/SettingsPanel.vue'), 'utf8')
const pollingSrc = readFileSync(resolve(root, 'src/composables/chat/usePollingSync.js'), 'utf8')

assert.match(proxySrc, /"\/notices"/)
assert.match(proxySrc, /"\/notice"/)
assert.match(windowsSrc, /SITE_NOTICE_WIDTH: f64 = 380/)
assert.match(windowsSrc, /site_notice_sync/)
assert.match(windowsSrc, /site-notice-state/)
assert.match(windowsSrc, /always_on_top/)
assert.match(rpcSrc, /"site-notice-action"/)
const useNoticesSrc = readFileSync(resolve(root, 'src/composables/chat/useNotices.js'), 'utf8')
assert.match(useNoticesSrc, /!n\.noticed && !n\.checked/)
// 桌面端轮询已改为订阅 Rust 引擎事件（旧的 probeTargetTimes/NOTICE_EVERY_MS 已随 web 轮询一起删除）
assert.match(pollingSrc, /subscribeEngine/)
assert.match(pollingSrc, /engineFetchChats/)
assert.equal(/\bfetch\(/.test(pollingSrc), false, 'desktop polling must not fetch directly')
assert.match(shimSrc, /syncSiteNotice/)
assert.match(methodTableSrc, /onSiteNoticeAction/)
assert.match(methodTableSrc, /site-notice-action/)
assert.match(siteNoticeCompat, /window\.siteNotice/)
assert.match(siteNoticeCompat, /markRead/)
assert.match(siteNoticeCompat, /confirmCheck/)
assert.match(siteNoticeHtml, /--sn-bg/)
assert.match(siteNoticeHtml, /data-dark/)
assert.equal(/setTimeout|setInterval/.test(siteNoticeHtml), false, 'site-notice.html must not auto-close on a timer')
assert.equal(/setTimeout|setInterval/.test(popupSrc), false, 'NoticePopup must not auto-close on a timer')
assert.equal(existsSync(resolve(root, 'src/components/modals/NoticeModal.vue')), false)
assert.equal(/useNotices|openNoticeModal|fa-bell/.test(navSrc), false, 'NavBar must not add notice UI')
assert.match(settingsSrc, /sendTestSiteNotice/)
assert.match(settingsSrc, /不可关闭/)

console.log('test-notices passed')
