#!/usr/bin/env node
// WebKit 2.38 兼容性语法守卫（构建期）
//
// 目标引擎：NOILinux 自带的 WebKitGTK 2.38.6 = Safari 16.0（JSC 无 RegExp
// lookbehind，`(?<!` 会被当成 named group 解析 → 整个入口 chunk 解析失败 → #app 白屏）。
//
// 本脚本扫描构建产物（dist/assets/*.js、dist/index*.html），命中
// Safari < 16.4 才支持的语法就 exit 1，并打印 文件:行列 与命中片段，供 CI 直接拦截。
//
//   node scripts/tauri-shim/check-webkit-compat.mjs
//   node scripts/tauri-shim/check-webkit-compat.mjs --root dist
//   node scripts/tauri-shim/check-webkit-compat.mjs --root dist --json
//
// 检测项（语法级，不依赖运行引擎）：
//   - RegExp 负向后顾 `(?<!` 与正向后顾 `(?<=`
//   - Unicode property escape `\p{...}` / `\P{...}`
//   - RegExp `d`（hasIndices）与 `v`（unicodeSets）flag
//   - 同一正则内重复的命名捕获组（ES2025，Safari 16.4 之前不支持）
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback
}
const ROOT = process.cwd()
const TARGET = path.resolve(ROOT, opt('--root', 'dist'))
const AS_JSON = args.includes('--json')
const VERBOSE = args.includes('--verbose')
// 仓库里唯一的 \p{...} 用法是 message.js 的 /\p{Extended_Pictographic}/：该属性
// Safari 11.1+ 即支持（https://emojifyi.com/tr/stories/unicode-emoji-properties/ ），
// 但 property escape 无法被构建工具降级，保守起见默认仍按错误处理；构建钩子用
// --allow-unicode-props 降级为 warning，其余（lookbehind / d|v flag / 重复命名组）
// 在 WebKitGTK 2.38.6 上是解析期直接 SyntaxError，任何情况下都算错误。
const ALLOW_PROPS = args.includes('--allow-unicode-props')
// --all：递归扫描 root 下全部 .js/.mjs/.html（用于扫源码目录，如 markdown/vendor）。
const ALL = args.includes('--all')

const hits = []
const warnings = []
function addHit(file, text, index, kind, detail = '') {
  let line = 1
  let lineStart = 0
  for (let i = 0; i < index; i++) {
    if (text[i] === '\n') {
      line++
      lineStart = i + 1
    }
  }
  const col = index - lineStart + 1
  const snippet = text.slice(Math.max(0, index - 24), index + 48).replace(/\s+/g, ' ')
  const entry = { file, line, col, kind, detail, snippet }
  if (ALLOW_PROPS && kind === 'Unicode property escape') warnings.push(entry)
  else hits.push(entry)
}

// `\p{` 仅在反斜杠本身未被转义时才是 property escape（`\\p{` 是字面量反斜杠 + p）。
function backslashesBefore(text, index) {
  let n = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) n++
  return n
}

function scanLiteralPatterns(file, text) {
  // 先屏蔽字符串与注释：`new RegExp('(?<=a)b')` 这类 try/catch 内的运行期特性探测
  // 不是解析期语法错误（不会白屏），不应误报；真正会炸的是正则字面量。
  const masked = maskStringsAndComments(text)
  for (const needle of ['(?<!', '(?<=']) {
    let i = 0
    while ((i = masked.indexOf(needle, i)) !== -1) {
      addHit(file, text, i, needle.includes('!') ? 'RegExp 负向后顾' : 'RegExp 正向后顾', needle)
      i += needle.length
    }
  }
  for (let i = 0; i < masked.length - 2; i++) {
    if (masked[i] === '\\' && (masked[i + 1] === 'p' || masked[i + 1] === 'P') && masked[i + 2] === '{') {
      // 前面有偶数个反斜杠 → 这个 `\` 未被转义，是真正的 property escape。
      // （`\\p{` 是字符串里的字面量反斜杠 + p，不算；但若它最终喂给 new RegExp
      //  会在运行期变 property escape，这种用法请改用字面量正则以便被这里检出。）
      if (backslashesBefore(masked, i) % 2 === 0) addHit(file, text, i, 'Unicode property escape', `\\${masked[i + 1]}{`)
      i += 2
    }
  }
}

// 把字符串与注释内容替换为空格（保留长度与换行），用于上面的字面量扫描。
function maskStringsAndComments(text) {
  const out = text.split('')
  const n = text.length
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' '
  }
  let i = 0
  while (i < n) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') {
      const quote = c
      const start = i
      i++
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === quote) { i++; break }
        i++
      }
      blank(start + 1, i - 1)
      continue
    }
    if (c === '/' && text[i + 1] === '/') {
      const start = i
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? n : nl
      blank(start, i)
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const start = i
      const close = text.indexOf('*/', i + 2)
      i = close === -1 ? n : close + 2
      blank(start, i)
      continue
    }
    i++
  }
  return out.join('')
}

// 轻量 JS 扫描：识别正则字面量，检查 flags 与命名组。逐字符遍历，避免被普通
// 字符串/除号误伤（误报会直接卡住 CI，所以宁可跳过可疑片段也不乱报）。
function scanRegexLiterals(file, text) {
  const isIdent = (c) => /[A-Za-z0-9_$]/.test(c)
  const regexKeywordBefore = /(?:^|[^\w$])(?:return|typeof|case|delete|void|new|in|of|instanceof|do|else|yield|await|throw)$/
  let canStartRegex = true
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') {
      // 跳过字符串/模板字面量（模板里的 ${...} 粗略跳过——不是正则起点）。
      const quote = c
      i++
      while (i < text.length) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === quote) break
        i++
      }
      canStartRegex = false
      continue
    }
    if (c === '/' && canStartRegex) {
      // 注释不是正则：`//...` 行注释、`/*...*/` 块注释（banner/placeholder 常见）。
      if (text[i + 1] === '/') {
        const nl = text.indexOf('\n', i)
        i = nl === -1 ? text.length : nl
        canStartRegex = true
        continue
      }
      if (text[i + 1] === '*') {
        const close = text.indexOf('*/', i + 2)
        i = close === -1 ? text.length : close + 1
        canStartRegex = true
        continue
      }
      let j = i + 1
      let inClass = false
      let closed = false
      let newline = false
      while (j < text.length) {
        const d = text[j]
        if (d === '\n') { newline = true; break }
        if (d === '\\') { j += 2; continue }
        if (d === '[') inClass = true
        else if (d === ']') inClass = false
        else if (d === '/' && !inClass) { closed = true; break }
        j++
      }
      if (closed) {
        let k = j + 1
        let flags = ''
        while (k < text.length && /[dgimsuvy]/.test(text[k])) { flags += text[k]; k++ }
        const body = text.slice(i + 1, j)
        if (/[dv]/.test(flags)) {
          addHit(file, text, i, 'RegExp flags', `/${body.slice(0, 40)}/${flags}`)
        }
        const names = new Map()
        const nameRe = /\(\?<([A-Za-z_$][\w$]*)>/g
        let nm
        while ((nm = nameRe.exec(body)) !== null) {
          names.set(nm[1], (names.get(nm[1]) || 0) + 1)
        }
        for (const [name, count] of names) {
          if (count > 1) addHit(file, text, i, '重复命名捕获组', `(?<${name}> ×${count})`)
        }
        i = k - 1
        canStartRegex = false
        continue
      }
      if (newline) { canStartRegex = true; continue }
      canStartRegex = false
      continue
    }
    if (/\s/.test(c)) continue
    if ('([{,;:=!&|?+-*%^~<>'.includes(c)) { canStartRegex = true; continue }
    if (c === ']' || c === ')' || c === '}') { canStartRegex = false; continue }
    if (isIdent(c)) {
      let s = i
      while (s > 0 && isIdent(text[s - 1])) s--
      const word = text.slice(s, i + 1)
      // 标识符/关键字后通常不是正则；return/typeof 等关键字后是。
      canStartRegex = regexKeywordBefore.test(word) || word === 'return'
      continue
    }
    canStartRegex = false
  }
}

function scanFile(file) {
  const text = readFileSync(file, 'utf8')
  scanLiteralPatterns(file, text)
  if (file.endsWith('.js') || file.endsWith('.mjs')) scanRegexLiterals(file, text)
  return text.length
}

function walk(dir, files) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) { walk(full, files); continue }
    if (!entry.isFile()) continue
    if (/\.(?:m?js|html)$/.test(entry.name)) files.push(full)
  }
}

function collectFiles() {
  const files = []
  if (ALL) {
    walk(TARGET, files)
    return files
  }
  const assets = path.join(TARGET, 'assets')
  if (existsSync(assets) && statSync(assets).isDirectory()) {
    for (const name of readdirSync(assets)) {
      if (name.endsWith('.js')) files.push(path.join(assets, name))
    }
  }
  if (existsSync(TARGET)) {
    for (const name of readdirSync(TARGET)) {
      if (/^index.*\.html$/.test(name)) files.push(path.join(TARGET, name))
    }
  }
  return files
}

if (!existsSync(TARGET)) {
  console.error(`[webkit-compat] 目标目录不存在：${TARGET}`)
  process.exit(1)
}

const files = collectFiles()
if (files.length === 0) {
  console.error(`[webkit-compat] ${TARGET} 下没有找到 index*.html 或 assets/*.js 产物`)
  process.exit(1)
}

let bytes = 0
for (const file of files) bytes += scanFile(file)

const rel = (f) => path.relative(ROOT, f) || f
if (AS_JSON) {
  console.log(JSON.stringify({ target: rel(TARGET), files: files.length, bytes, hits, warnings }, null, 2))
} else {
  if (warnings.length) {
    console.warn(`[webkit-compat] 提示 ${warnings.length} 处 property escape（--allow-unicode-props 已降级；Safari 11.1+ 支持该属性）：`)
    for (const w of warnings) console.warn(`  ${rel(w.file)}:${w.line}:${w.col}  [${w.kind}] ${w.detail}`)
  }
  if (hits.length === 0) {
    console.log(`[webkit-compat] OK：扫描 ${files.length} 个文件（${(bytes / 1024).toFixed(1)} KB），未发现 Safari 16.0 不支持的语法`)
  } else {
    console.error(`[webkit-compat] 命中 ${hits.length} 处 Safari < 16.4 不支持的语法：`)
    for (const h of hits) {
      console.error(`  ${rel(h.file)}:${h.line}:${h.col}  [${h.kind}]${h.detail ? ` ${h.detail}` : ''}`)
      if (VERBOSE) console.error(`      …${h.snippet}…`)
    }
    console.error('[webkit-compat] WebKitGTK 2.38.6（Safari 16.0）会在解析期直接抛 SyntaxError，请改写该语法')
  }
}
process.exit(hits.length === 0 ? 0 : 1)
