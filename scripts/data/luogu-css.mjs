/**
 * scripts/data/luogu-css.mjs —— 上游 luogu-markdown-editor CSS 块切分、选择器过滤与变量改写。
 *
 * 纯函数模块，无文件 I/O 副作用，被 scripts/data/sync-luogu.mjs 调用。
 */

// 上游变量 → 本地 --lg-* 取值。主题变量挂在 html 上按主题切换，var() 在计算值阶段生效。
const VAR_MAP = {
  '--bg-primary': 'transparent',
  '--bg-secondary': 'var(--bg-code-block)',
  '--bg-tertiary': 'var(--bg-table-header)',
  '--border-color': 'var(--border-light)',
  '--code-bg': 'var(--bg-code-block)',
  '--code-fg': 'var(--text-primary)',
  '--font-mono': '"Cascadia Code","Fira Code",Consolas,"Courier New",monospace',
  '--luogu-blue': 'var(--brand)',
  '--luogu-blue-dark': 'var(--brand-hover)',
  '--luogu-blue-light': 'var(--brand-soft)',
  '--luogu-green': 'var(--success)',
  '--luogu-green-light': 'color-mix(in srgb, var(--success) 14%, transparent)',
  '--luogu-orange': 'var(--warning)',
  '--luogu-orange-light': 'color-mix(in srgb, var(--warning) 14%, transparent)',
  '--luogu-red': 'var(--danger)',
  '--luogu-red-light': 'color-mix(in srgb, var(--danger) 14%, transparent)',
  '--luogu-purple': 'var(--notice)',
  '--radius-sm': '4px',
  '--radius-md': '6px',
  '--shadow-sm': '0 1px 3px rgba(0,0,0,0.05)',
  '--shadow-md': '0 4px 6px -1px rgba(0,0,0,0.1),0 2px 4px -1px rgba(0,0,0,0.06)',
  '--text-primary': 'var(--text-primary)',
  '--text-secondary': 'var(--text-secondary)',
  '--text-muted': 'var(--text-placeholder)',
}

const BRAND_COLORS = {
  '#3498db': 'var(--lg-luogu-blue)',
  '#2980b9': 'var(--lg-luogu-blue-dark)',
  '#2ecc71': 'var(--lg-luogu-green)',
  '#27ae60': 'var(--lg-luogu-green-dark)',
  '#e67e22': 'var(--lg-luogu-orange)',
  '#e74c3c': 'var(--lg-luogu-red)',
  '#9b59b6': 'var(--lg-luogu-purple)',
}

const KEEP_SELECTOR = /(^|[\s,>+~(])\.(luogu-|preview-content)/
const TYPORA_SELECTOR = /typora/i
const ROOT_CLASS_FROM = '.preview-content'
const ROOT_CLASS_TO = '.luogu-md'
const CODE_BLOCK_CLASS_RE = /\.luogu-code-/
const LANGUAGE_PRE_CODE_RE = /(?:^|[\s>+~])(?:pre|code)\[class\*=["']?language-/
const WRAP_PROPS_RE = /(?:white-space|word-break|overflow-wrap|word-wrap)\s*:/

/** 把 CSS 切成顶层块；正确跳过注释与字符串，避免注释里的花括号破坏配平。 */
function splitTopLevel(css) {
  const blocks = []
  let depth = 0
  let start = 0
  let i = 0
  const n = css.length
  while (i < n) {
    const c = css[i]
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (c === '"' || c === "'") {
      const quote = c
      i++
      while (i < n && css[i] !== quote) {
        if (css[i] === '\\') i++
        i++
      }
      i++
      continue
    }
    if (c === '{') {
      depth++
    } else if (c === '}') {
      depth--
      if (depth === 0) {
        blocks.push(css.slice(start, i + 1))
        start = i + 1
      }
    }
    i++
  }
  return blocks.map((b) => b.trim()).filter(Boolean)
}

function selectorOf(block) {
  const idx = block.indexOf('{')
  return idx === -1 ? '' : block.slice(0, idx).trim()
}

/** 按顶层逗号切分选择器列表（忽略 [] / () / 引号内的逗号）。 */
function splitSelectorList(sel) {
  const parts = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (c === ',' && depth === 0) {
      parts.push(sel.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(sel.slice(start).trim())
  return parts.filter(Boolean)
}

/** 该选择器（列表中的一项）是否属于代码块外观，应交给 code-block.css。 */
function isCodeBlockSelector(part, body) {
  const stripped = part.replace(/:not\([^)]*\)/g, '').replace(/\[[^\]]*\]/g, '')
  if (CODE_BLOCK_CLASS_RE.test(stripped)) return true
  return LANGUAGE_PRE_CODE_RE.test(part) && WRAP_PROPS_RE.test(body)
}

/** 规则块里引用的上游变量，按 --lg-* 改名。 */
function renameVars(text) {
  return text.replace(/var\(\s*(--[a-zA-Z0-9_-]+)/g, (m, name) =>
    VAR_MAP[name] !== undefined || name.startsWith('--lg-') ? `var(--lg-${name.slice(2)}` : m
  )
}

/** 规则块里硬编码的洛谷品牌色，替换成对应 --lg-* 变量（跟随应用主题）。 */
function replaceBrandColors(text) {
  return text.replace(/#[0-9a-fA-F]{6}\b/g, (hex) => BRAND_COLORS[hex.toLowerCase()] || hex)
}

/** 从上游 CSS 提取并改写 .luogu-* / .preview-content 规则，过滤代码块与 typora 规则。 */
function extractLuoguRules(upstreamCss) {
  const blocks = splitTopLevel(upstreamCss)
  const picked = []
  const darkOverrides = []
  let filteredSelectors = 0
  let filteredBlocks = 0
  for (const block of blocks) {
    const sel = selectorOf(block)
    if (!sel || sel.startsWith('@')) continue
    if (sel.includes('[data-theme=')) {
      if (/luogu-tuack-table/.test(sel)) darkOverrides.push(block)
      continue
    }
    const body = block.slice(block.indexOf('{'))
    const selectorParts = splitSelectorList(sel).filter((part) => !TYPORA_SELECTOR.test(part))
    const keptParts = selectorParts.filter((part) => !isCodeBlockSelector(part, body))
    filteredSelectors += selectorParts.length - keptParts.length
    if (!keptParts.length) {
      filteredBlocks++
      continue
    }
    const keptSel = keptParts.join(', ')
    if (!KEEP_SELECTOR.test(keptSel) && !keptSel.includes(ROOT_CLASS_FROM)) continue
    const renamedSel = keptSel.split(ROOT_CLASS_FROM).join(ROOT_CLASS_TO)
    picked.push(replaceBrandColors(renameVars(`${renamedSel} ${body}`)))
  }
  return { blocks, picked, darkOverrides, filteredSelectors, filteredBlocks }
}

export {
  BRAND_COLORS,
  KEEP_SELECTOR,
  ROOT_CLASS_FROM,
  ROOT_CLASS_TO,
  TYPORA_SELECTOR,
  VAR_MAP,
  extractLuoguRules,
  isCodeBlockSelector,
  renameVars,
  replaceBrandColors,
  selectorOf,
  splitSelectorList,
  splitTopLevel,
}
