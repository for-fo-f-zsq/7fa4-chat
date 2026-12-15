// 官网 landing ?weburl= 覆盖逻辑单测（纯函数）
import assert from 'node:assert/strict'
import {
  DEFAULT_WEB_APP_URL,
  normalizeWebUrl,
  readWebUrl,
} from '../../site/web-src/src/utils/webAppUrl.js'

assert.equal(DEFAULT_WEB_APP_URL, 'https://jx.7fa4.cn:8888/7fa4-chat/web/')

// 规范化：补尾斜杠、去 query/hash、兼容大小写与空白
assert.equal(normalizeWebUrl('https://chat.forfof.cloud/web'), 'https://chat.forfof.cloud/web/')
assert.equal(normalizeWebUrl('  https://chat.forfof.cloud/web  '), 'https://chat.forfof.cloud/web/')
assert.equal(normalizeWebUrl('https://chat.forfof.cloud/web/'), 'https://chat.forfof.cloud/web/')
assert.equal(normalizeWebUrl('https://chat.forfof.cloud/web//?a=1#frag'), 'https://chat.forfof.cloud/web/')
assert.equal(normalizeWebUrl('https://chat.forfof.cloud'), 'https://chat.forfof.cloud/')
assert.equal(normalizeWebUrl('http://127.0.0.1:8090/web'), 'http://127.0.0.1:8090/web/')
assert.equal(normalizeWebUrl('HTTPS://Chat.ForFOf.Cloud/web'), 'https://chat.forfof.cloud/web/')

// 非法/非 http(s) 一律拒绝
for (const bad of ['', '   ', null, undefined, 'javascript:alert(1)', 'data:text/html,x', 'ftp://x/web', '//evil.com/web', '/web/', 'web/', 'chat.forfof.cloud/web', 'https://', 'not a url']) {
  assert.equal(normalizeWebUrl(bad), '', `应拒绝：${String(bad)}`)
}

// 查询串解析：原样或百分号编码都行
assert.equal(readWebUrl('?weburl=https://chat.forfof.cloud/web'), 'https://chat.forfof.cloud/web/')
assert.equal(readWebUrl('?weburl=' + encodeURIComponent('https://chat.forfof.cloud/web')), 'https://chat.forfof.cloud/web/')
assert.equal(readWebUrl('?page=tools&weburl=https://chat.forfof.cloud/web%2F#top'), 'https://chat.forfof.cloud/web/')
// 缺省、空值、非法值都回落 ''（调用方回落到默认入口）
for (const q of ['', '?page=tools', '?weburl=', '?weburl=javascript:alert(1)', '?weburl=/web/', '?webUrl=https://chat.forfof.cloud/web']) {
  assert.equal(readWebUrl(q), '', `参数应被忽略：${q}`)
}

console.log('test-site-weburl: ok')
