#!/usr/bin/env node
/**
 * 从上游 luogu-markdown-editor 同步 vendor 模块与样式表。
 *
 *   node scripts/data/sync-luogu.mjs [upstreamDir] [--out <css>] [--skip-vendor]
 *
 * upstreamDir 默认取 <repo>/../_ref/luogu-markdown-editor（不在版本库内）。
 * --out <css>    指定输出 CSS 路径（默认 src/renderer/src/markdown/luogu-theme.css）。
 * --skip-vendor  只生成 CSS，不复制 vendor/*.js（fixture 验证时避免改 src）。
 * CSS 块解析、选择器过滤（剔除 .luogu-code-*、强制换行规则及 typora 规则）与变量改写见 luogu-css.mjs。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { VAR_MAP, extractLuoguRules, selectorOf } from './luogu-css.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function fail(msg) {
  console.error('[sync-luogu] ' + msg)
  process.exit(1)
}

const cliArgs = process.argv.slice(2)
let upstreamArg = null
let outArg = null
let skipVendor = false
for (let i = 0; i < cliArgs.length; i++) {
  const arg = cliArgs[i]
  if (arg === '--skip-vendor') skipVendor = true
  else if (arg === '--out') {
    outArg = cliArgs[++i]
    if (!outArg) fail('--out 需要跟一个输出路径')
  } else if (arg.startsWith('--')) fail(`未知参数：${arg}`)
  else upstreamArg = arg
}

const UPSTREAM = path.resolve(upstreamArg || path.join(ROOT, '..', '_ref', 'luogu-markdown-editor'))
const VENDOR_DIR = path.join(ROOT, 'src', 'renderer', 'src', 'markdown', 'vendor')
const OUT_CSS = outArg
  ? path.resolve(outArg)
  : path.join(ROOT, 'src', 'renderer', 'src', 'markdown', 'luogu-theme.css')
const THEMES_DIR = path.join(ROOT, 'src', 'renderer', 'css', 'themes')

const VENDOR_FILES = [
  'luogu-parser.js',
  'luogu-linter.js',
  'luogu-math-cheatsheet.js',
  'luogu-templates.js',
]

/** 读取每个主题的 --bg-app 并判断明暗，用于生成暗色覆盖。 */
function detectDarkThemes() {
  const dark = []
  const light = []
  for (const file of fs.readdirSync(THEMES_DIR).filter((f) => f.endsWith('.css'))) {
    const css = fs.readFileSync(path.join(THEMES_DIR, file), 'utf8')
    const m = css.match(/--bg-app:\s*(#[0-9a-fA-F]{3,8})/)
    if (!m) continue
    let hex = m[1].slice(1)
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('')
    const r = parseInt(hex.slice(0, 2), 16) / 255
    const g = parseInt(hex.slice(2, 4), 16) / 255
    const b = parseInt(hex.slice(4, 6), 16) / 255
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const cls = '.theme-' + file.replace(/\.css$/, '')
    if (lum < 0.5) dark.push(cls)
    else light.push(cls)
  }
  return { dark, light }
}

if (!fs.existsSync(UPSTREAM)) {
  fail(`找不到上游检出目录：${UPSTREAM}\n  先 clone：git clone https://github.com/wudream813/luogu-markdown-editor.git "${UPSTREAM}"`)
}
const upstreamPkg = JSON.parse(fs.readFileSync(path.join(UPSTREAM, 'package.json'), 'utf8'))
const upstreamCss = fs.readFileSync(path.join(UPSTREAM, 'src', 'styles.css'), 'utf8')

// 1) vendor 复制（--skip-vendor 时只校验存在性）
if (!skipVendor) fs.mkdirSync(VENDOR_DIR, { recursive: true })
const copied = []
for (const name of VENDOR_FILES) {
  const src = path.join(UPSTREAM, 'src', name)
  if (!fs.existsSync(src)) fail(`上游缺少 ${name}`)
  if (!skipVendor) fs.copyFileSync(src, path.join(VENDOR_DIR, name))
  copied.push({
    name,
    sha: createHash('sha256').update(fs.readFileSync(src)).digest('hex').slice(0, 12),
  })
}

// 2) CSS 抽取
const { picked, darkOverrides, filteredSelectors, filteredBlocks } = extractLuoguRules(upstreamCss)
const { dark } = detectDarkThemes()
const darkSel = dark.length ? dark.join(',\n') : '.theme-dark'

// ---- 代码高亮配色：浅色主题用 One Light（按 WCAG AA 压深），暗色主题用 One Dark ----
const TOKEN_GROUPS = {
  comment: '.token.comment, .token.prolog, .token.cdata, .token.doctype',
  punctuation: '.token.punctuation',
  keyword: '.token.keyword, .token.selector, .token.important, .token.atrule, .token.rule',
  string: '.token.string, .token.char, .token.attr-value, .token.regex',
  number: '.token.number, .token.boolean, .token.constant, .token.symbol',
  function: '.token.function, .token.class-name, .token.title',
  property: '.token.property, .token.tag, .token.attr-name, .token.variable',
  operator: '.token.operator, .token.entity, .token.url',
  deleted: '.token.deleted',
  inserted: '.token.inserted',
}
const TOKEN_LIGHT = {
  comment: '#616a73',
  punctuation: '#383a42',
  keyword: '#a626a4',
  string: '#2f7a34',
  number: '#8a5c00',
  function: '#2a5fd0',
  property: '#c0392b',
  operator: '#01709e',
  deleted: '#c0392b',
  inserted: '#2f7a34',
}
const TOKEN_DARK = {
  comment: '#7f848e',
  punctuation: '#abb2bf',
  keyword: '#c678dd',
  string: '#98c379',
  number: '#d19a66',
  function: '#61afef',
  property: '#e06c75',
  operator: '#56b6c2',
  deleted: '#e06c75',
  inserted: '#98c379',
}
const tokenVars = (palette, indent) =>
  Object.keys(TOKEN_GROUPS).map((k) => `${indent}--lg-token-${k}: ${palette[k]};`).join('\n')
const tokenRules = Object.entries(TOKEN_GROUPS)
  .map(([k, sel]) => `${sel.split(', ').map((s) => `.luogu-md ${s}`).join(',\n')} {\n  color: var(--lg-token-${k});\n}`)
  .join('\n')

const tokenCss = `/* ---- 代码高亮 token 配色：随主题在 One Light / One Dark 之间切换 ----
   底色已跟随 --bg-code-block（浅色主题是浅底），token 必须一起换，否则浅底浅字看不见。
   暗色主题清单由 --bg-app 亮度自动判定。 ---- */
:root {
${tokenVars(TOKEN_LIGHT, '  ')}
}

${darkSel} {
${tokenVars(TOKEN_DARK, '  ')}
}

${tokenRules}

.luogu-md .token.bold { font-weight: 700; }
.luogu-md .token.italic { font-style: italic; }`

const tuackDark = darkOverrides
  .map((b) => {
    const rest = selectorOf(b).replace(/^\[data-theme="dark"\]\s*/, '')
    const body = b.slice(b.indexOf('{'))
    return `${darkSel.split(',\n').map((d) => `${d} ${rest}`).join(',\n')} ${body}`
  })
  .join('\n\n')

const mappingLines = Object.entries(VAR_MAP).map(([k, v]) => `  --lg-${k.slice(2)}: ${v};`).join('\n')

const header = `/*
 * 洛谷 Markdown 渲染样式 —— 由 scripts/sync-luogu.mjs 从上游自动生成，请勿手工编辑。
 *
 * 上游：wudream813/luogu-markdown-editor v${upstreamPkg.version}（MIT License）
 * https://github.com/wudream813/luogu-markdown-editor
 *
 * 本文件只含上游 styles.css 中 .luogu-* / .preview-content 相关规则
 * （共 ${picked.length} 条；聊天代码块外观已过滤，见 css/code-block.css）。
 * 上游的 :root 主题变量不在此处引入，改为下面的 --lg-* 映射层，
 * 取值全部落到 7fa4-chat 自己的主题变量上，因此自动跟随 21 套主题（含暗色）切换。
 */

/* ---- 变量映射层：上游变量名 → --lg-* → 7fa4-chat 主题变量 ---- */
:root {
${mappingLines}
  --lg-surface: var(--bg-app);
}

/* ---- 上游规则 ---- */
`

const footer = `

/* ---- 根类契约：.luogu-md 只借用上游的排版，不借用外壳布局 ---- */
.luogu-md {
  flex: initial;
  padding: 0;
  overflow: visible;
  min-height: 0;
  margin: 0;
  position: relative;
  line-height: 1.75;
  color: var(--lg-text-primary);
  word-break: break-word;
}

/* 气泡内不额外撑高；段落首尾不留多余外边距 */
.luogu-md > :first-child { margin-top: 0; }
.luogu-md > :last-child { margin-bottom: 0; }

/* ---- 代码块外观不在此文件：见 src/renderer/src/css/code-block.css ---- */

/* ---- 暗色主题覆盖（主题清单由 --bg-app 亮度自动判定）---- */
${tuackDark || '/* 上游未提供暗色覆盖 */'}

${darkSel
  .split(',\n')
  .map(
    (d) => `${d} .luogu-callout-info > .luogu-callout-summary { color: #79b8f3; }
${d} .luogu-callout-success > .luogu-callout-summary { color: #58d68d; }
${d} .luogu-callout-warning > .luogu-callout-summary { color: #f0b27a; }
${d} .luogu-callout-error > .luogu-callout-summary { color: #ec7063; }
${d} .luogu-cute-centered-table th { color: #79b8f3; }
${d} .luogu-unclosed-warning { color: #f0b27a; }
${d} .luogu-unclosed-warning code { background: rgba(255, 255, 255, 0.08); }
${d} .luogu-footnotes-title { color: var(--text-secondary); }`
  )
  .join('\n')}

${tokenCss}
`

const output = header + picked.join('\n\n') + '\n' + footer

// 3) 自检：var(--x) 可解析性 + 花括号配平
const projectVarSources = [
  path.join(THEMES_DIR, 'default.css'),
  path.join(ROOT, 'src', 'renderer', 'src', 'css', 'tokens.css'),
]
const projectVars = new Set(
  projectVarSources.flatMap((file) => [...fs.readFileSync(file, 'utf8').matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)]).map((m) => m[1])
)
const definedInFile = new Set([...output.matchAll(/(?:^|[;{\s>])(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]))
const unresolved = new Set()
for (const m of output.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
  if (!definedInFile.has(m[1]) && !projectVars.has(m[1])) unresolved.add(m[1])
}
if (unresolved.size) {
  fail(
    `以下变量无法解析，需补进 VAR_MAP 或定义在生成文件内：\n  ${[...unresolved].join('\n  ')}\n` +
      '（通常意味着上游新增/改名了主题变量，请检查上游 styles.css 的 :root）'
  )
}

let depth = 0
for (const ch of output) {
  if (ch === '{') depth++
  else if (ch === '}') depth--
}
if (depth !== 0) fail(`生成结果花括号不配平（depth=${depth}）`)

fs.writeFileSync(OUT_CSS, output, 'utf8')

console.log(`[sync-luogu] 上游版本 v${upstreamPkg.version}`)
if (skipVendor) console.log('  --skip-vendor：未复制 vendor/*.js')
for (const c of copied) console.log(`  vendor/${c.name}  sha256:${c.sha}`)
console.log(`  抽取规则 ${picked.length} 条 → ${path.relative(ROOT, OUT_CSS)}`)
if (filteredSelectors || filteredBlocks) {
  console.log(`  过滤代码块规则：${filteredSelectors} 条选择器（${filteredBlocks} 个整块）交给 css/code-block.css`)
}
console.log(`  判定暗色主题 ${dark.length} 套`)
