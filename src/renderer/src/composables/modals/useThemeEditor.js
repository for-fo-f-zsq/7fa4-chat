import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import { DEFAULT_PALETTE } from '../../utils.js'
import { THEMES } from '../constants.js'
import { showAlert } from '../useDialog.js'
import { showToast } from '../useToast.js'
import {
  varGroups,
  ALLOWED_THEME_VARS,
  isValidThemeVarValue,
  isDarkColor,
  clearThemeClasses,
  clearCustomRootVars,
  applyThemeClass,
  parseThemeCssText,
} from '../../utils/themeVars.js'

export {
  isColorVar,
  RAW_VAR_GROUPS,
  varGroups,
  ALLOWED_THEME_VARS,
  isValidThemeVarValue,
  parseCssColor,
  toHexColor,
  mergePickedHex,
  isDarkColor,
  clearThemeClasses,
  clearCustomRootVars,
  applyThemeClass,
  parseThemeCssText,
} from '../../utils/themeVars.js'

/**
 * 主题预设探针 + 自定义 CSS 变量与年级颜色状态管理。
 * @param {() => object|undefined} getSetting
 * @param {(patch: object) => void} onSettingChange
 */
export function useThemeEditor(getSetting, onSettingChange) {
  const customVars = reactive({})
  const savedSnapshot = reactive({})
  const selectedPresetBase = ref('')
  const themePreviewCache = reactive({})
  let previewTimer = null
  let isPreviewing = false
  let themeProbeFrame = null

  function snapshotCurrentVars() {
    for (const g of varGroups) {
      for (const v of g.vars) {
        savedSnapshot[v.name] = customVars[v.name] || ''
      }
    }
  }

  function ensureThemeProbe() {
    if (themeProbeFrame && themeProbeFrame.contentDocument) return themeProbeFrame
    const frame = document.createElement('iframe')
    frame.setAttribute('aria-hidden', 'true')
    frame.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;border:0;visibility:hidden'
    document.body.appendChild(frame)
    const doc = frame.contentDocument
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        const cssText = Array.from(sheet.cssRules || []).map((r) => r.cssText).join('\n')
        const st = doc.createElement('style')
        st.textContent = cssText
        doc.head.appendChild(st)
      } catch {
        if (sheet.href) {
          const link = doc.createElement('link')
          link.rel = 'stylesheet'
          link.href = sheet.href
          doc.head.appendChild(link)
        }
      }
    }
    themeProbeFrame = frame
    return frame
  }

  function readProbeStyle(presetValue) {
    const frame = ensureThemeProbe()
    const doc = frame.contentDocument
    const rootEl = doc.documentElement
    rootEl.className = presetValue === 'default' ? '' : `theme-${presetValue}`
    return frame.contentWindow.getComputedStyle(rootEl)
  }

  function themeVarsOf(value) {
    if (!themePreviewCache[value]) {
      const fallback = { bg: '#ffffff', side: '#eeeeee', accent: '#888888', text: '#333333' }
      try {
        const s = readProbeStyle(value)
        themePreviewCache[value] = {
          bg: s.getPropertyValue('--bg-app').trim() || fallback.bg,
          side: s.getPropertyValue('--bg-sidebar').trim() || fallback.side,
          accent: s.getPropertyValue('--accent').trim() || fallback.accent,
          text: s.getPropertyValue('--text-primary').trim() || fallback.text,
        }
      } catch {
        themePreviewCache[value] = fallback
      }
    }
    return themePreviewCache[value]
  }

  function isDarkTheme(value) {
    return isDarkColor(themeVarsOf(value).bg)
  }

  function loadCurrentVars() {
    const style = getComputedStyle(document.documentElement)
    for (const g of varGroups) {
      for (const v of g.vars) {
        customVars[v.name] = style.getPropertyValue(v.name).trim()
      }
    }
    snapshotCurrentVars()
  }

  function initVars() {
    const setting = getSetting()
    if (setting?.theme === 'custom' && setting?.customVars) {
      const style = getComputedStyle(document.documentElement)
      for (const g of varGroups) {
        for (const v of g.vars) {
          customVars[v.name] = setting.customVars[v.name] || style.getPropertyValue(v.name).trim()
        }
      }
      selectedPresetBase.value = ''
      snapshotCurrentVars()
    } else {
      selectedPresetBase.value = setting?.theme || 'default'
      loadCurrentVars()
    }
  }

  function loadPresetIntoCustom(presetValue) {
    try {
      const s = readProbeStyle(presetValue)
      for (const g of varGroups) {
        for (const v of g.vars) {
          customVars[v.name] = s.getPropertyValue(v.name).trim()
        }
      }
      selectedPresetBase.value = presetValue
      const label = THEMES.find((t) => t.value === presetValue)?.label || presetValue
      showToast(`已载入「${label}」配色至自定义预览`, 'info')
    } catch {
      loadCurrentVars()
    }
  }

  function updateCustomVar(name, value) {
    customVars[name] = value
    selectedPresetBase.value = ''
  }

  const isCustomDark = computed(() => isDarkColor(customVars['--bg-app'] || '#ffffff'))

  const hasUnsavedChanges = computed(() => {
    const setting = getSetting()
    const notCustomActive = setting?.theme !== 'custom'
    for (const g of varGroups) {
      for (const v of g.vars) {
        if ((customVars[v.name] || '') !== (savedSnapshot[v.name] || '')) return true
      }
    }
    return notCustomActive && selectedPresetBase.value !== (setting?.theme || 'default')
  })

  function selectTheme(value) {
    clearTimeout(previewTimer)
    isPreviewing = false
    const prevCustomKeys = Object.keys(getSetting()?.customVars || {})
    clearCustomRootVars(prevCustomKeys)
    applyThemeClass(value)
    onSettingChange({ theme: value, customVars: null })
    selectedPresetBase.value = value
    loadCurrentVars()
  }

  function previewTheme(value) {
    clearTimeout(previewTimer)
    previewTimer = setTimeout(() => {
      isPreviewing = true
      clearCustomRootVars(Object.keys(getSetting()?.customVars || {}))
      applyThemeClass(value)
    }, 500)
  }

  function restoreTheme() {
    clearTimeout(previewTimer)
    if (isPreviewing) {
      isPreviewing = false
      const setting = getSetting()
      const customKeys = Object.keys(setting?.customVars || {})
      clearCustomRootVars(customKeys)
      applyThemeClass(setting?.theme === 'custom' ? 'default' : setting?.theme || 'default')
      if (setting?.theme === 'custom' && setting?.customVars) {
        const root = document.documentElement
        for (const [k, v] of Object.entries(setting.customVars)) {
          if (ALLOWED_THEME_VARS.has(k) && isValidThemeVarValue(v)) {
            root.style.setProperty(k, v)
          }
        }
      }
    }
  }

  function applyCustom() {
    const root = document.documentElement
    const prevCustomKeys = Object.keys(getSetting()?.customVars || {})
    clearThemeClasses(root)
    clearCustomRootVars(prevCustomKeys, root)
    const savedVars = {}
    for (const g of varGroups) {
      for (const v of g.vars) {
        const val = String(customVars[v.name] || '').trim()
        if (val && isValidThemeVarValue(val)) {
          root.style.setProperty(v.name, val)
          savedVars[v.name] = val
        }
      }
    }
    snapshotCurrentVars()
    onSettingChange({ theme: 'custom', customVars: savedVars })
    showToast('已应用自定义主题', 'success')
  }

  function resetCustom() {
    const root = document.documentElement
    const prevCustomKeys = Object.keys(getSetting()?.customVars || {})
    clearThemeClasses(root)
    clearCustomRootVars(prevCustomKeys, root)
    selectedPresetBase.value = 'default'
    loadCurrentVars()
    onSettingChange({ theme: 'default', customVars: null })
    showToast('已重置为默认主题', 'info')
  }

  function buildThemeCSS() {
    const style = getComputedStyle(document.documentElement)
    let css = ':root {\n'
    for (const g of varGroups) {
      for (const v of g.vars) {
        const val = String(customVars[v.name] || '').trim() || style.getPropertyValue(v.name).trim()
        if (val) css += `  ${v.name}: ${val};\n`
      }
    }
    css += '}'
    return css
  }

  function exportTheme() {
    const payload = JSON.stringify(
      {
        kind: 'theme',
        version: 1,
        css: buildThemeCSS(),
      },
      null,
      2,
    )
    const blob = new Blob([payload], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'custom-theme.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function applyCSSText(text) {
    const parsedVars = parseThemeCssText(text)
    if (!parsedVars) return false
    const root = document.documentElement
    const prevCustomKeys = Object.keys(getSetting()?.customVars || {})
    clearThemeClasses(root)
    clearCustomRootVars(prevCustomKeys, root)
    for (const [name, val] of Object.entries(parsedVars)) {
      customVars[name] = val
      root.style.setProperty(name, val)
    }
    selectedPresetBase.value = ''
    snapshotCurrentVars()
    onSettingChange({ theme: 'custom', customVars: parsedVars })
    return true
  }

  function importThemeText(text) {
    let j = null
    try {
      j = JSON.parse(String(text || '').trim())
    } catch {
      j = null
    }
    if (!j || typeof j !== 'object' || typeof j.css !== 'string' || (j.kind != null && j.kind !== 'theme')) {
      showAlert({
        title: '导入失败',
        message: '这不是有效的主题配置文件（应为导出的 custom-theme.json）。',
      })
      return
    }
    if (!applyCSSText(j.css)) {
      showAlert({
        title: '导入失败',
        message: '主题配置中未包含有效的受支持配色变量。',
      })
      return
    }
    showToast('主题配置已导入并应用', 'success')
  }

  watch(
    () => [getSetting()?.theme || 'default', JSON.stringify(getSetting()?.customVars || null)],
    () => {
      if (!isPreviewing) initVars()
    },
  )

  function getGradeColorValue(key) {
    const setting = getSetting()
    if (setting?.gradeColors?.[key]) return setting.gradeColors[key]
    const cssVar = getComputedStyle(document.documentElement).getPropertyValue(`--grade-${key}`).trim()
    return cssVar || DEFAULT_PALETTE[key] || '#888888'
  }

  function onGradeColorChange(key, value) {
    const current = { ...getSetting()?.gradeColors }
    current[key] = value
    onSettingChange({ gradeColors: current })
  }

  function onGradeColorHexChange(key, value) {
    if (/^#[0-9a-fA-F]{6}$/.test(value)) {
      onGradeColorChange(key, value)
    }
  }

  function resetGradeColors() {
    onSettingChange({ gradeColors: {} })
    showToast('年级颜色已恢复默认', 'info')
  }

  onUnmounted(() => {
    clearTimeout(previewTimer)
    try {
      themeProbeFrame?.remove()
    } catch {
      /* ignore */
    }
    themeProbeFrame = null
  })

  return {
    customVars,
    selectedPresetBase,
    isCustomDark,
    hasUnsavedChanges,
    themeVarsOf,
    isDarkTheme,
    initVars,
    loadPresetIntoCustom,
    updateCustomVar,
    selectTheme,
    previewTheme,
    restoreTheme,
    applyCustom,
    resetCustom,
    exportTheme,
    importThemeText,
    getGradeColorValue,
    onGradeColorChange,
    onGradeColorHexChange,
    resetGradeColors,
  }
}
