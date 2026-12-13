// 用本机 QQ（QQNT 9.9.x）表情资源重建 QQ 表情库：
//   1) 读取 QQ 面板配置 default_config.json（官方表情清单：超级表情 / 小黄脸 / emoji / 骰子）
//   2) 从 EmojiSystermResource 取图，生成 src/renderer/src/qqface-data.js
//   3) 输出 .tmp/qqface-convert.json 给 scripts/data/convert-qqface-avif.py 转码
//
// 用法：node scripts/data/build-qqface.mjs "<EmojiSystermResource 目录>" ["<default_config.json 路径>"]
//   - EmojiSystermResource 目录示例：
//     <QQ数据目录>/nt_qq/nt_data/Emoji/BaseEmojiSyastems/EmojiSystermResource
//   - 第二个参数可省略，默认从 QQNT 安装目录的 versions/*/resources/app/resource/default-emojis/default_config.json 找。
// 只读 QQ 资源；写入项目内 qqface-data.js 与 .tmp/qqface-convert.json。
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const QQ = process.argv[2]
if (!QQ || !fs.existsSync(QQ)) {
  console.error('用法: node scripts/data/build-qqface.mjs "<EmojiSystermResource 目录>" ["<default_config.json 路径>"]')
  process.exit(1)
}

function findDefaultConfig() {
  if (process.argv[3]) return process.argv[3]
  const versions = 'C:\\Program Files\\Tencent\\QQNT\\versions'
  if (!fs.existsSync(versions)) return ''
  const dirs = fs
    .readdirSync(versions, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(versions, d.name, 'resources/app/resource/default-emojis/default_config.json'))
    .filter((p) => fs.existsSync(p))
    .sort()
  return dirs[dirs.length - 1] || ''
}

const configPath = findDefaultConfig()
if (!configPath || !fs.existsSync(configPath)) {
  console.error('找不到 default_config.json，请作为第二个参数传入（QQNT 安装目录 versions/*/resources/app/resource/default-emojis/default_config.json）')
  process.exit(1)
}

// 旧库（QFace）里的全拼/缩写，按中文码复用；补充部分历史手工映射
const PINYIN_FALLBACK = {
  '/拍桌': 'paizhuo', '/糊脸': 'hulian', '/啵啵': 'bobo', '/抱抱': 'baobao', '/托脸': 'tuolian',
  '/颤抖': 'chandou', '/生日快乐': 'shengrikuaile', '/偷看': 'toukan', '/舔一舔': 'tianyitian',
  '/掐一掐': 'qiayiqia', '/佛系': 'foxi', '/扇脸': 'shanlian', '/扯一扯': 'cheyiche', '/撩一撩': 'liaoyiliao',
  '/嘲讽': 'chaofeng', '/不开心': 'bukaixin', '/飙泪': 'biaolei', '/大笑': 'daxiao', '/吃': 'chi',
  '/求求': 'qiuqiu', '/敲开心': 'qiaokaixin', '/开枪': 'kaiqiang', '/干杯': 'ganbei', '/顶呱呱': 'dingguagua',
  '/蹭一蹭': 'cengyiceng', '/拍手': 'paishou', '/拍头': 'paitou', '/哼': 'heng', '/扔狗': 'renggou',
  '/暴击': 'baoji', '/甩头': 'shuaitou', '/我不看': 'wobukan', '/让我康康': 'rangwoangkang', '/喷脸': 'penlian',
  '/惊喜': 'jingxi', '/爱你': 'aini', '/无聊': 'wuliao', '/汗': 'han', '/好闪': 'haoshan', '/请': 'qing',
  '/拒绝': 'jujue', '/呃': 'e', '/福萝卜': 'fuluobo', '/害怕': 'haipa', '/原谅': 'yuanliang'
}

const oldSrc = (() => {
  try {
    // 优先从 git HEAD 读取旧库（工作区可能已被本脚本重写过）
    return execSync('git show HEAD:src/renderer/src/qqface-data.js', { cwd: ROOT, encoding: 'utf8' })
  } catch {
    return fs.readFileSync(path.join(ROOT, 'src/renderer/src/qqface-data.js'), 'utf8')
  }
})()
const oldPinyin = new Map()
const oldAlias = new Map()
for (const m of oldSrc.matchAll(/code: "([^"]+)", name: "[^"]*", pinyin: "([^"]*)", alias: \[([^\]]*)\]/g)) {
  oldPinyin.set(m[1], m[2])
  const aliases = [...m[3].matchAll(/"([^"]+)"/g)].map((x) => x[1])
  if (aliases.length) oldAlias.set(m[1], aliases)
}

const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
const SUPER_GROUP = '超级表情'
const groups = []
for (const panel of Object.values(cfg)) {
  for (const g of panel.SysEmojiGroupList || []) groups.push({ name: g.groupName || '', list: g.SysEmojiList || [] })
}

// QQ 面板里“超级表情”与“小黄脸”会复用同一个中文码（同一表情的动/静两版），
// 我们的快捷码映射要求唯一：优先保留小黄脸/emoji 等常规组，超级表情仅在码未被占用时收录。
const candidates = []
let refSeq = 0
for (const g of groups) {
  for (const item of g.list) {
    const id = String(item.emojiId || '').trim()
    const code = String(item.describe || '').trim()
    if (!id || !code.startsWith('/')) continue
    if (item.isHide === true) continue // 与 QQ 面板一致：不展示已隐藏的季节性表情
    // QQ 面板的 emoji(unicode) 组不收录：应用内改用独立的 unicode emoji 面板（见 build-unicode-emoji.mjs）
    if (Number(item.emojiType) === 4) continue
    const unicode = !/^\d+$/.test(id)
    candidates.push({
      ref: refSeq++,
      idKey: unicode ? `u${item.qcid || id.codePointAt(0)}` : id,
      id: unicode ? Number(item.qcid) || id.codePointAt(0) : Number(id),
      code,
      name: code.slice(1),
      super: g.name === SUPER_GROUP || Number(item.emojiType) === 1 || Number(item.emojiType) === 3,
      file: unicode ? `u${item.qcid || id.codePointAt(0)}.avif` : `${id}.avif`,
      _src: unicode ? path.join(QQ, id, 'png', `${id}.png`) : path.join(QQ, id, 'apng', `${id}.png`)
    })
  }
}
const ordered = [...candidates].sort((a, b) => (Number(a.super) - Number(b.super)) || (a.ref - b.ref))
const usedIds = new Set(), usedCodes = new Set(), keepRefs = new Set()
for (const c of ordered) {
  if (usedIds.has(c.idKey) || usedCodes.has(c.code)) continue
  usedIds.add(c.idKey)
  usedCodes.add(c.code)
  keepRefs.add(c.ref)
}

const entries = candidates
  .filter((c) => keepRefs.has(c.ref))
  .map((c) => {
    const pinyin = oldPinyin.get(c.code) || PINYIN_FALLBACK[c.code] || ''
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      pinyin: pinyin || nameToPinyinFallback(c.name),
      super: c.super,
      file: c.file,
      alias: [...(oldAlias.get(c.code) || [])],
      _src: c._src
    }
  })

function nameToPinyinFallback(name) {
  // 旧库无此码时不给全拼，搜索仍可按中文名/代码命中
  return /^[a-z0-9]+$/i.test(name) ? name.toLowerCase() : ''
}

// 首字母缩写 alias：复用旧库（QFace）的缩写，按“先到先得”去冲突
const taken = new Set()
for (const e of entries) {
  taken.add(e.code.toLowerCase())
  if (e.pinyin) taken.add(('/' + e.pinyin).toLowerCase())
}
for (const e of entries) {
  e.alias = e.alias.filter((a) => {
    const key = ('/' + a).toLowerCase()
    if (taken.has(key)) return false
    taken.add(key)
    return true
  })
}

// 校验
const errs = []
const ids = new Set(), codes = new Set(), files = new Set()
for (const e of entries) {
  if (ids.has(e.id)) errs.push(`重复 id ${e.id}`)
  if (codes.has(e.code)) errs.push(`重复 code ${e.code}`)
  if (files.has(e.file)) errs.push(`重复 file ${e.file}`)
  ids.add(e.id); codes.add(e.code); files.add(e.file)
}
if (errs.length) { console.error(errs.join('\n')); process.exit(1) }

const version = 5
const header = `// QQ 官方表情（${entries.length} 个），来源本机 QQNT 面板配置 default_config.json + EmojiSystermResource（syncedAt: ${new Date().toISOString()}）
// code=官方名称快捷码（/微笑）、pinyin=全拼快捷码（/weixiao）、alias=无冲突首字母缩写（/wx）。
import { assetUrl } from './platform/asset-base.js'

export const QQFACES = [`
const body = entries
  .map((e) => `  { id: ${e.id}, code: ${JSON.stringify(e.code)}, name: ${JSON.stringify(e.name)}, pinyin: ${JSON.stringify(e.pinyin)}, alias: ${JSON.stringify(e.alias)}, file: ${JSON.stringify(e.file)} },`)
  .join('\n')
const footer = `]

// 快捷码 → 表情（中文 + 全拼 + 缩写 全映射，生成期已保证无碰撞）
export const QUANCODE = new Map()
for (const f of QQFACES) {
  const codeKey = f.code.toLowerCase()
  if (!QUANCODE.has(codeKey)) QUANCODE.set(codeKey, f)
  if (f.pinyin) {
    const pyKey = ('/' + f.pinyin).toLowerCase()
    if (!QUANCODE.has(pyKey)) QUANCODE.set(pyKey, f)
  }
  for (const a of f.alias) {
    const aliasKey = ('/' + a).toLowerCase()
    if (!QUANCODE.has(aliasKey)) QUANCODE.set(aliasKey, f)
  }
}

export function qqfaceUrl(file) { return assetUrl('qqface/' + file) + '?v=${version}' }

/**
 * 取表情的最短快捷码（用于点击表情时默认插入的文本）。
 * 候选：中文码 code、全拼码 "/pinyin"、以及全部 alias（"/alias"）。
 * 在全部候选中选 JS 长度最小的；长度相同时优先 alias > pinyin > code。
 */
export function qqfaceShortCode(f) {
  if (!f) return ''
  const cands = []
  if (f.code) cands.push({ s: f.code, pri: 3 })
  if (f.pinyin) cands.push({ s: '/' + f.pinyin, pri: 2 })
  for (const a of (f.alias || [])) cands.push({ s: '/' + a, pri: 1 })
  if (!cands.length) return ''
  cands.sort((x, y) => (x.s.length - y.s.length) || (x.pri - y.pri))
  return cands[0].s
}
`
fs.writeFileSync(path.join(ROOT, 'src/renderer/src/qqface-data.js'), header + '\n' + body + '\n' + footer, 'utf8')

// 转码清单
const convert = []
for (const e of entries) {
  if (fs.existsSync(e._src)) convert.push({ file: e.file, src: e._src })
  else console.warn('资源缺失:', e.id, e.code, e._src)
}
fs.mkdirSync(path.join(ROOT, '.tmp'), { recursive: true })
fs.writeFileSync(path.join(ROOT, '.tmp/qqface-convert.json'), JSON.stringify(convert, null, 2), 'utf8')
console.log(JSON.stringify({
  config: configPath,
  entries: entries.length,
  superEmoji: entries.filter((e) => e.super).length,
  convert: convert.length,
  missing: entries.length - convert.length
}, null, 2))
