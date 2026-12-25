// 主题 CSS 变量定义、颜色解析/亮度计算与根元素主题类管理

const NON_COLOR_VARS = [
  '--radius',
  '--shadow-card',
  '--shadow-card-hover',
  '--shadow-modal',
  '--arrow-border',
  '--arrow-border-left',
  '--arrow-border-right',
]

export function isColorVar(name) {
  return !NON_COLOR_VARS.includes(name)
}

export const RAW_VAR_GROUPS = [
  {
    label: '背景',
    vars: [
      { name: '--bg-app', label: '应用背景' },
      { name: '--bg-sidebar', label: '侧栏背景' },
      { name: '--bg-sidebar-hover', label: '侧栏悬停' },
      { name: '--bg-sidebar-active', label: '侧栏激活' },
      { name: '--bg-conversation-hover', label: '会话悬停' },
      { name: '--bg-conversation-active', label: '会话激活' },
      { name: '--bg-conversation-press', label: '会话按下' },
      { name: '--bg-input', label: '输入框背景' },
      { name: '--bg-input-focus', label: '输入框聚焦' },
      { name: '--bg-settings-info', label: '设置卡片背景' },
      { name: '--bg-group-detail', label: '抬升面板背景' },
      { name: '--bg-table-header', label: '表头背景' },
      { name: '--bg-code-block', label: '代码块背景' },
      { name: '--bg-code-inline', label: '行内代码背景' },
      { name: '--bg-modal-overlay', label: '模态遮罩' },
      { name: '--bg-gradient-end', label: '渐变终止色' },
    ],
  },
  {
    label: '文字',
    vars: [
      { name: '--text-primary', label: '主要文字' },
      { name: '--text-secondary', label: '次要文字' },
      { name: '--text-sidebar', label: '侧栏文字' },
      { name: '--text-link', label: '链接文字' },
      { name: '--text-placeholder', label: '占位文字' },
      { name: '--text-error', label: '错误文字' },
      { name: '--text-unread-badge', label: '未读角标文字' },
      { name: '--text-on-accent', label: '强调上文字' },
      { name: '--text-blockquote', label: '引用文字' },
    ],
  },
  {
    label: '强调色',
    vars: [
      { name: '--accent', label: '主强调色' },
      { name: '--accent-hover', label: '强调悬停' },
      { name: '--accent-active', label: '强调激活' },
      { name: '--accent-light', label: '强调浅色' },
      { name: '--accent-outline', label: '强调轮廓' },
      { name: '--gradient-accent', label: '强调渐变' },
      { name: '--gradient-subtle', label: '微弱渐变' },
    ],
  },
  {
    label: '消息气泡',
    vars: [
      { name: '--message-self-bg', label: '自己气泡背景' },
      { name: '--message-self-text', label: '自己气泡文字' },
      { name: '--message-other-bg', label: '他人气泡背景' },
      { name: '--mention-color', label: '@提及文字' },
      { name: '--mention-soft', label: '@提及底色' },
    ],
  },
  {
    label: '边框',
    vars: [
      { name: '--border-light', label: '浅边框' },
      { name: '--border-table', label: '表格边框' },
      { name: '--border-row', label: '行边框' },
    ],
  },
  {
    label: '头像色板',
    vars: [
      { name: '--avatar-tint-1', label: '头像色 1' },
      { name: '--avatar-tint-2', label: '头像色 2' },
      { name: '--avatar-tint-3', label: '头像色 3' },
      { name: '--avatar-tint-4', label: '头像色 4' },
      { name: '--avatar-tint-5', label: '头像色 5' },
      { name: '--avatar-tint-6', label: '头像色 6' },
      { name: '--avatar-tint-7', label: '头像色 7' },
      { name: '--avatar-tint-8', label: '头像色 8' },
      { name: '--avatar-tint-text', label: '头像文字色' },
    ],
  },
  {
    label: '主题色板',
    vars: [
      { name: '--palette-1', label: '色板 1' },
      { name: '--palette-2', label: '色板 2' },
      { name: '--palette-3', label: '色板 3' },
      { name: '--palette-4', label: '色板 4' },
    ],
  },
  {
    label: '滚动条',
    vars: [
      { name: '--scrollbar-thumb', label: '滚动条滑块' },
      { name: '--scrollbar-thumb-hover', label: '滚动条悬停' },
    ],
  },
  {
    label: '阴影',
    vars: [
      { name: '--shadow-card', label: '卡片阴影' },
      { name: '--shadow-card-hover', label: '卡片悬停阴影' },
      { name: '--shadow-modal', label: '模态阴影' },
    ],
  },
  {
    label: '其他',
    vars: [
      { name: '--divider-bg', label: '分隔线' },
      { name: '--radius', label: '圆角' },
      { name: '--logout-hover-bg', label: '退出按钮悬停' },
      { name: '--btn-ripple', label: '按钮涟漪' },
    ],
  },
]

export const varGroups = RAW_VAR_GROUPS
  .map((g) => ({
    ...g,
    vars: g.vars.filter((v) => isColorVar(v.name)),
  }))
  .filter((g) => g.vars.length > 0)

export const ALLOWED_THEME_VARS = new Set(varGroups.flatMap((g) => g.vars.map((v) => v.name)))

export function isValidThemeVarValue(val) {
  return typeof val === 'string' && val.length > 0 && !/[;{}]/.test(val)
}

/**
 * 解析常见 CSS 颜色格式 (#rgb/#rrggbb/#rrggbbaa/rgb/rgba) 为 RGBA 通道对象。
 * @param {string} value
 * @returns {{ r: number, g: number, b: number, a: number, hasAlpha: boolean } | null}
 */
export function parseCssColor(value) {
  const s = String(value || '').trim()
  if (!s) return null
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
        hasAlpha: false,
      }
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1,
        hasAlpha: false,
      }
    }
    if (/^[0-9a-fA-F]{8}$/.test(hex)) {
      const a = Math.round((parseInt(hex.slice(6, 8), 16) / 255) * 100) / 100
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a,
        hasAlpha: a < 1,
      }
    }
    return null
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i)
  if (!m) return null
  let a = 1
  if (m[4] !== undefined) {
    a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
    if (!Number.isFinite(a)) a = 1
  }
  return {
    r: Math.max(0, Math.min(255, Math.round(Number(m[1])))),
    g: Math.max(0, Math.min(255, Math.round(Number(m[2])))),
    b: Math.max(0, Math.min(255, Math.round(Number(m[3])))),
    a: Math.max(0, Math.min(1, a)),
    hasAlpha: m[4] !== undefined && a < 1,
  }
}

/** 将任意 CSS 颜色值规范为 `<input type="color">` 所需的 `#rrggbb` 格式。 */
export function toHexColor(value, fallback = '#888888') {
  const c = parseCssColor(value)
  if (!c) return fallback
  const h = (n) => n.toString(16).padStart(2, '0')
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`
}

/** 用颜色选择器的新 hex 值更新原颜色值，若原值包含透明度则保留原 alpha。 */
export function mergePickedHex(currentValue, newHex) {
  const prev = parseCssColor(currentValue)
  const next = parseCssColor(newHex)
  if (!next) return newHex
  if (prev && prev.hasAlpha) {
    return `rgba(${next.r}, ${next.g}, ${next.b}, ${prev.a})`
  }
  return toHexColor(newHex)
}

export function isDarkColor(value) {
  const c = parseCssColor(value)
  if (!c) return false
  return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255 < 0.5
}

export function clearThemeClasses(root = document.documentElement) {
  for (const cls of Array.from(root.classList)) {
    if (cls.startsWith('theme-')) root.classList.remove(cls)
  }
}

export function clearCustomRootVars(extraKeys = [], root = document.documentElement) {
  for (const name of ALLOWED_THEME_VARS) root.style.removeProperty(name)
  for (const name of extraKeys) {
    if (typeof name === 'string' && name.startsWith('--')) root.style.removeProperty(name)
  }
}

export function applyThemeClass(value) {
  const root = document.documentElement
  clearThemeClasses(root)
  if (value && value !== 'default' && value !== 'custom') {
    root.classList.add(`theme-${value}`)
  }
}

/** 从导入的 CSS 文本中提取受支持且合法的主题变量键值对。 */
export function parseThemeCssText(text) {
  const matches = String(text || '').matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;{}]+);/g)
  const parsedVars = {}
  let applied = false
  for (const m of matches) {
    const name = m[1].trim()
    const val = m[2].trim()
    if (ALLOWED_THEME_VARS.has(name) && isValidThemeVarValue(val)) {
      parsedVars[name] = val
      applied = true
    }
  }
  return applied ? parsedVars : null
}
