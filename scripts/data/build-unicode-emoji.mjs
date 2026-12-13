// 用 emojibase-data 的中文清单生成本地 unicode emoji 面板数据：
//   node scripts/data/build-unicode-emoji.mjs [<compact.json>]
// 输入默认 .tmp/emojibase-zh-compact.json（可从
//   https://cdn.jsdelivr.net/npm/emojibase-data@16.0.0/zh/compact.json 下载）
// 输出 src/renderer/src/unicode-emoji-data.js（提交入库，运行时零依赖）。
//
// 只保留标准 emoji：排除肤色组件（group=2）与区域指示符（无 group 的 🇦🇧 单字母）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const input = process.argv[2] || path.join(ROOT, '.tmp/emojibase-zh-compact.json')
if (!fs.existsSync(input)) {
  console.error(`找不到输入文件: ${input}`)
  console.error('请先下载 emojibase-data 中文清单，例如：')
  console.error('  curl -L -o .tmp/emojibase-zh-compact.json https://cdn.jsdelivr.net/npm/emojibase-data@16.0.0/zh/compact.json')
  process.exit(1)
}

// emojibase 的分组序号 → 面板分组（按常用顺序；不收录组件/肤色）
const GROUPS = [
  { id: 0, name: '表情' },
  { id: 1, name: '人物' },
  { id: 3, name: '动物与自然' },
  { id: 4, name: '食物与饮料' },
  { id: 5, name: '旅行与地点' },
  { id: 6, name: '活动' },
  { id: 7, name: '物品' },
  { id: 8, name: '符号' },
  { id: 9, name: '旗帜' }
]
const groupIndex = new Map(GROUPS.map((g, i) => [g.id, i]))

const raw = JSON.parse(fs.readFileSync(input, 'utf8'))
const seen = new Set()
const list = []
for (const e of raw) {
  const gi = groupIndex.get(e.group)
  if (gi === undefined) continue // 组件（肤色）、区域指示符等
  if (!e.unicode || !e.label) continue
  if (seen.has(e.unicode)) continue
  seen.add(e.unicode)
  const tags = (e.tags || []).filter((t) => typeof t === 'string' && t)
  list.push({ c: e.unicode, n: e.label, g: gi, t: tags.join(' ') })
}
if (list.length < 1500) {
  console.error(`解析结果过少（${list.length}），请检查输入文件`)
  process.exit(1)
}

const header = `// 由 scripts/data/build-unicode-emoji.mjs 生成，勿手改。
// 数据来源 emojibase-data zh/compact.json（CC-BY-4.0，https://emojibase.dev）。
// 运行时直接渲染系统 emoji 字体，不打包图片；搜索按中文名与关键词命中。

export const UNICODE_EMOJI_GROUPS = ${JSON.stringify(GROUPS, null, 2)}

export const UNICODE_EMOJI = [`
const body = list
  .map((e) => `  { c: ${JSON.stringify(e.c)}, n: ${JSON.stringify(e.n)}, g: ${e.g}${e.t ? `, t: ${JSON.stringify(e.t)}` : ''} },`)
  .join('\n')
const footer = `]
`
const out = path.join(ROOT, 'src/renderer/src/unicode-emoji-data.js')
fs.writeFileSync(out, header + '\n' + body + '\n' + footer, 'utf8')
console.log(JSON.stringify({ input, out, entries: list.length, groups: GROUPS.length }, null, 2))
