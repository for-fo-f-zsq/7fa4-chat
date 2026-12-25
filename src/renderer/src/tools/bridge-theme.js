/**
 * 工具宿主桥接 — 主题快照、变化监听与平台探测。
 */
import { getRuntimeProfile } from '../platform/capabilities.js'

/**
 * getEnv().theme.tokens 中携带的 CSS 变量清单。
 * 全部取自 themes/default.css（:root），各主题会覆盖同名变量；
 * 工具侧按同名 CSS 变量注入即可跟随应用换肤。
 */
export const TOOL_THEME_TOKENS = Object.freeze([
  '--bg-app',
  '--bg-sidebar',
  '--bg-sidebar-hover',
  '--bg-input',
  '--bg-input-focus',
  '--bg-code-block',
  '--bg-code-inline',
  '--bg-gradient-end',
  '--bg-modal-overlay',
  '--border-light',
  '--border-row',
  '--text-primary',
  '--text-secondary',
  '--text-placeholder',
  '--text-link',
  '--text-error',
  '--text-hint',
  '--text-on-accent',
  '--accent',
  '--accent-hover',
  '--accent-active',
  '--accent-light',
  '--accent-outline',
  '--message-self-bg',
  '--message-self-text',
  '--message-other-bg',
  '--shadow-card',
  '--shadow-card-hover',
  '--shadow-dropdown',
  '--shadow-modal',
  '--shadow-input',
  '--radius',
  '--radius-lg',
  '--font-size-base',
  '--font-size-small',
  '--font-size-large',
  '--danger',
  '--danger-hover',
  '--success',
  '--warning',
  '--scrollbar-thumb',
  '--scrollbar-thumb-hover',
  '--divider-bg',
  '--bg-group-detail',
  '--palette-1',
  '--palette-2',
  '--palette-3',
  '--palette-4',
])

function getDocument() {
  return typeof document !== 'undefined' ? document : null
}

/** 按 --bg-app 的亮度判断是否深色（与 useThemeEditor.js 的 isDarkTheme 口径一致） */
export function isDarkColor(color) {
  if (typeof color !== 'string' || !color) return false
  const c = color.trim()
  let r = 255
  let g = 255
  let b = 255
  if (c.startsWith('#')) {
    const hex = c.slice(1)
    // #RGB / #RGBA 逐位扩展；#RRGGBB / #RRGGBBAA 直接取前 6 位
    const expanded = hex.length === 3 || hex.length === 4 ? hex.split('').map((x) => x + x).join('') : hex
    const full = expanded.slice(0, 6)
    if (full.length < 6) return false
    r = parseInt(full.slice(0, 2), 16)
    g = parseInt(full.slice(2, 4), 16)
    b = parseInt(full.slice(4, 6), 16)
    if ([r, g, b].some((n) => Number.isNaN(n))) return false
  } else {
    const nums = c.match(/\d+/g)
    if (!nums || nums.length < 3) return false
    r = Number(nums[0])
    g = Number(nums[1])
    b = Number(nums[2])
  }
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5
}

/**
 * 读取当前应用主题的 CSS 变量。
 * @param {Document} [doc]
 * @returns {Record<string, string>} CSS 变量名 → 计算值
 */
export function collectThemeTokens(doc = getDocument()) {
  const tokens = {}
  const docEl = doc && doc.documentElement
  if (!docEl) return tokens
  const view = doc.defaultView || (typeof window !== 'undefined' ? window : null)
  let style = null
  try {
    style = view && view.getComputedStyle ? view.getComputedStyle(docEl) : null
  } catch {
    style = null
  }
  // Chromium 支持 for...of 枚举 CSSStyleDeclaration 的全部自定义属性，全量下发可避免漏 token；
  // 失败时退回 TOOL_THEME_TOKENS 白名单（老引擎 / 测试环境）。
  if (style) {
    try {
      for (const name of style) {
        if (typeof name === 'string' && name.startsWith('--')) {
          const value = style.getPropertyValue(name).trim()
          if (value) tokens[name] = value
        }
      }
    } catch {
      /* ignore */
    }
  }
  for (const name of TOOL_THEME_TOKENS) {
    if (tokens[name]) continue
    const value = style ? style.getPropertyValue(name).trim() : ''
    if (value) tokens[name] = value
  }
  // 自定义主题（setting.theme='custom'）通过 root.style.setProperty 写入内联样式，不在样式表里
  const inline = docEl.style
  if (inline && typeof inline.length === 'number') {
    for (let i = 0; i < inline.length; i += 1) {
      const name = inline[i]
      if (typeof name === 'string' && name.startsWith('--')) {
        const value = inline.getPropertyValue(name).trim()
        if (value) tokens[name] = value
      }
    }
  }
  return tokens
}

/**
 * 当前主题快照：tokens + 深色标记 + 主题名。
 * 形状与工具侧 bridge-client 约定一致：{ tokens, name, dark }；
 * 因为 JSON 可序列化，也用于 watchAppTheme 的比较。
 */
export function collectThemeState(doc = getDocument()) {
  const docEl = doc && doc.documentElement
  const tokens = collectThemeTokens(doc)
  let name = 'default'
  const className = docEl && typeof docEl.className === 'string' ? docEl.className : ''
  const match = /(?:^|\s)theme-([A-Za-z0-9_-]+)/.exec(className)
  if (match) name = match[1]
  return {
    tokens,
    name,
    dark: isDarkColor(tokens['--bg-app']),
  }
}

export function normalizeTheme(rawTheme) {
  const theme = rawTheme && typeof rawTheme === 'object' ? rawTheme : {}
  const tokens = theme.tokens && typeof theme.tokens === 'object' ? theme.tokens : {}
  let name = 'default'
  if (typeof theme.name === 'string' && theme.name) name = theme.name
  else if (typeof theme.theme === 'string' && theme.theme) name = theme.theme
  return { tokens, name, dark: !!theme.dark }
}

function serializeTheme(doc) {
  try {
    return JSON.stringify(collectThemeState(doc))
  } catch {
    return ''
  }
}

/**
 * 监听应用主题变化（换主题 / 自定义变量变化）。
 * 仅依赖 MutationObserver + 宿主主动推送（已移除 1.5s 轮询定时器）。
 * @param {(state: ReturnType<typeof collectThemeState>) => void} onChange
 * @param {{ doc?: Document }} [options]
 * @returns {() => void} 停止监听
 */
export function watchAppTheme(onChange, options = {}) {
  const { doc = getDocument() } = options
  const target = doc && doc.documentElement
  if (!target || typeof onChange !== 'function') return () => {}
  let disposed = false
  let last = serializeTheme(doc)

  function check() {
    if (disposed) return
    const next = serializeTheme(doc)
    if (next === last) return
    last = next
    try {
      onChange(collectThemeState(doc))
    } catch (err) {
      // 主题推送失败不能影响工具使用
      console.warn('[tool-bridge] theme push failed:', err)
    }
  }

  let observer = null
  try {
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(check)
      observer.observe(target, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    }
  } catch {
    observer = null
  }

  return function stop() {
    disposed = true
    try {
      if (observer) observer.disconnect()
    } catch {
      /* ignore */
    }
  }
}

/** 探测平台：复用 platform/capabilities.js 的 getRuntimeProfile() */
export function detectPlatform(win = typeof window !== 'undefined' ? window : null) {
  try {
    const { target } = getRuntimeProfile({ window: win })
    if (target === 'android') return 'android'
    if (target === 'electron') return 'desktop'
    if (target === 'web' || target === 'self-hosted-web') return 'web'
  } catch {
    /* ignore */
  }
  return 'desktop'
}
