// QQ 表情库（本机 QQNT 9.9.38 面板配置 default_config.json + EmojiSystermResource，scripts/data/build-qqface.mjs 生成）一致性与资源完整性单元测试
//   node tests/unit/test-qqface.mjs
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { QQFACES, QUANCODE, qqfaceShortCode, qqfaceUrl } from '../../src/renderer/src/qqface-data.js'
import { UNICODE_EMOJI, UNICODE_EMOJI_GROUPS } from '../../src/renderer/src/unicode-emoji-data.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PUBLIC_QQFACE = path.join(ROOT, 'public', 'qqface')

const results = []
function chk(name, cond, detail = '') {
  results.push([name, !!cond, detail])
}

chk('数量：至少 180 个 QQ 表情（面板 188 个：小黄脸 147 + 超级 39 + 骰子/包剪锤 2）', QQFACES.length >= 180, String(QQFACES.length))
chk('不收录 QQ 的 emoji(unicode) 组（改为独立 unicode 面板）', QQFACES.every((f) => !f.file.startsWith('u')), QQFACES.filter((f) => f.file.startsWith('u')).length + ' 个残留')

const seenIds = new Set()
const seenCodes = new Set()
const seenFiles = new Set()
const seenKeys = new Map()
let emptyFields = 0
let roundTripFail = []
let missingFiles = []
let badPngHeader = []
let animatedCount = 0
const seenHashes = new Map()
let dupHashes = []

for (const f of QQFACES) {
  if (!Number.isInteger(f.id) || !f.code?.startsWith('/') || !f.name || !f.file) {
    emptyFields++
  }
  seenIds.add(f.id)
  seenCodes.add(f.code.toLowerCase())
  seenFiles.add(f.file)

  const keys = [f.code.toLowerCase(), ...(f.pinyin ? [('/' + f.pinyin).toLowerCase()] : []), ...f.alias.map((a) => ('/' + a).toLowerCase())]
  for (const k of keys) {
    if (seenKeys.has(k) && seenKeys.get(k) !== f.id) {
      chk(`无碰撞：${k}`, false, `id ${seenKeys.get(k)} vs ${f.id}`)
    }
    seenKeys.set(k, f.id)
    if (QUANCODE.get(k) !== f) {
      roundTripFail.push(`${f.id}:${k}`)
    }
  }

  const sc = qqfaceShortCode(f)
  if (!sc || QUANCODE.get(sc.toLowerCase()) !== f) {
    roundTripFail.push(`shortCode(${f.id})=${sc}`)
  }

  const fp = path.join(PUBLIC_QQFACE, f.file)
  if (!fs.existsSync(fp)) {
    missingFiles.push(f.file)
  } else {
    const buf = fs.readFileSync(fp)
    const head = buf.subarray(0, 12)
    // AVIF：offset 4 起为 'ftyp'，offset 8 起为主品牌（avif=静态图，avis=AVIF 序列/动图）
    if (head.subarray(4, 8).toString('latin1') !== 'ftyp') {
      badPngHeader.push(f.file)
    }
    const brand = head.subarray(8, 12).toString('latin1')
    if (brand === 'avis') animatedCount++
    else if (brand !== 'avif') badPngHeader.push(f.file)
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    if (seenHashes.has(sha)) {
      dupHashes.push(`${f.file}==${seenHashes.get(sha)}`)
    } else {
      seenHashes.set(sha, f.file)
    }
    if (buf.includes(Buffer.from('acTL'))) animatedCount++
  }
}

chk('字段完整：无空 id/code/name/file（全拼可缺省）', emptyFields === 0, String(emptyFields))
chk('ID 唯一', seenIds.size === QQFACES.length, `${seenIds.size}/${QQFACES.length}`)
chk('code 唯一', seenCodes.size === QQFACES.length, `${seenCodes.size}/${QQFACES.length}`)
chk('file 唯一', seenFiles.size === QQFACES.length, `${seenFiles.size}/${QQFACES.length}`)
chk('快捷码与 shortCode 全部无碰撞往返', roundTripFail.length === 0, roundTripFail.slice(0, 5).join(', '))
chk('AVIF 资源文件全部存在', missingFiles.length === 0, missingFiles.slice(0, 5).join(', '))
chk('AVIF 文件头全部合法（ftyp + avif/avis 品牌）', badPngHeader.length === 0, badPngHeader.slice(0, 5).join(', '))
chk('AVIF 内容无重复图片（QQ 源数据自带 2 组重复：龙年/龙舟系列）', dupHashes.length <= 4, dupHashes.slice(0, 5).join(', '))
chk('AVIF 动态表情已到位（avis 序列品牌）', animatedCount >= 150, `${animatedCount}/${QQFACES.length}`)

const diskFiles = fs.readdirSync(PUBLIC_QQFACE)
const extraFiles = diskFiles.filter((name) => !seenFiles.has(name))
chk('无旧版残留文件（s*.gif 等）', extraFiles.length === 0, extraFiles.slice(0, 5).join(', '))
chk('qqfaceUrl 路径正确', qqfaceUrl('0.avif') === '/qqface/0.avif?v=5', qqfaceUrl('0.avif'))

// ===== 独立 unicode emoji 面板数据 =====
chk('unicode emoji 数量：至少 1500 个', UNICODE_EMOJI.length >= 1500, String(UNICODE_EMOJI.length))
chk('unicode emoji 分组：9 组且名称非空', UNICODE_EMOJI_GROUPS.length === 9 && UNICODE_EMOJI_GROUPS.every((g) => g.name), JSON.stringify(UNICODE_EMOJI_GROUPS.map((g) => g.name)))
const uniChars = new Set()
let uniBad = 0
for (const e of UNICODE_EMOJI) {
  if (!e.c || !e.n || !Number.isInteger(e.g) || e.g < 0 || e.g >= UNICODE_EMOJI_GROUPS.length) uniBad++
  uniChars.add(e.c)
}
chk('unicode emoji 字段完整（字符/中文名/分组）', uniBad === 0, String(uniBad))
chk('unicode emoji 字符唯一', uniChars.size === UNICODE_EMOJI.length, `${uniChars.size}/${UNICODE_EMOJI.length}`)
chk('unicode emoji 无肤色组件（1F3FB-1F3FF）', UNICODE_EMOJI.every((e) => !/\u{1F3FB}|\u{1F3FC}|\u{1F3FD}|\u{1F3FE}|\u{1F3FF}/u.test(e.c)))

const failed = results.filter(([, ok]) => !ok)
for (const [name, ok, detail] of results) {
  console.log((ok ? '  ok  ' : 'FAIL  ') + name + (ok || !detail ? '' : ' :: ' + detail))
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)
