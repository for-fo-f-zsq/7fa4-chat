/**
 * tools/shared/composables/useToolDraftCache.js
 *
 * 统一的工具草稿/状态缓存 composable (SDK v2)：
 * - 优先走宿主隔离草稿存储（window.tool7fa4.storage.draft），其次 window.tool7fa4.storage；
 * - 仅在独立调试无宿主模式（无 storage API 或 error.code === 'no_host'）下回退到 localStorage；
 * - permission_denied / quota_exceeded 等错误直接抛出，绝不静默降级到 localStorage；
 * - 支持防抖自动保存（scheduleSave）、立即落盘（saveNow）、启动恢复（load）与清除（clear）；
 * - 监听 pagehide / beforeunload / visibilitychange，在退出/隐藏时尽量同步落盘。
 */
import { onBeforeUnmount, onMounted } from 'vue'

function getStorageApi() {
  if (typeof window === 'undefined' || !window.tool7fa4?.storage) return null
  if (window.tool7fa4.storage.draft) return window.tool7fa4.storage.draft
  return window.tool7fa4.storage
}

function isNoHostError(err) {
  return Boolean(err && err.code === 'no_host')
}

function lsKey(key) {
  return `7fa4_tool_draft:${key}`
}

export async function readToolDraft(key) {
  const storage = getStorageApi()
  if (storage) {
    try {
      const res = await storage.get(key)
      const val = res && typeof res === 'object' && 'value' in res ? res.value : res
      // 宿主存储可用时以宿主为准（null 表示未保存或已被清理，不再回退读旧 localStorage）
      return val != null ? val : null
    } catch (err) {
      if (!isNoHostError(err)) throw err
    }
  }
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(lsKey(key)) : null
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export async function writeToolDraft(key, value) {
  if (value == null) return clearToolDraft(key)
  const storage = getStorageApi()
  if (storage) {
    try {
      await storage.set(key, value)
      try { if (typeof localStorage !== 'undefined') localStorage.removeItem(lsKey(key)) } catch {}
      return true
    } catch (err) {
      if (!isNoHostError(err)) throw err
    }
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(lsKey(key), JSON.stringify(value))
      return true
    }
  } catch {
    /* ignore quota error on standalone localStorage */
  }
  return false
}

export async function clearToolDraft(key) {
  const storage = getStorageApi()
  if (storage) {
    try {
      await storage.remove(key)
      try { if (typeof localStorage !== 'undefined') localStorage.removeItem(lsKey(key)) } catch {}
      return true
    } catch (err) {
      if (!isNoHostError(err)) throw err
    }
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(lsKey(key))
    return true
  } catch {
    return false
  }
}

/**
 * @param {object} opts
 * @param {string} opts.key 缓存键（如 'image:last-canvas' / 'markdown:draft' / 'graph:draft'）
 * @param {() => any} opts.serialize 返回可 JSON 序列化的快照对象（返回 null 表示跳过）
 * @param {number} [opts.delayMs=800] 防抖间隔
 */
export function useToolDraftCache({ key, serialize, delayMs = 800 }) {
  let timer = null

  async function saveNow() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (typeof serialize !== 'function') return false
    let payload = null
    try {
      payload = serialize()
    } catch {
      return false
    }
    if (payload == null) return false
    return writeToolDraft(key, payload)
  }

  function scheduleSave() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      saveNow()
    }, delayMs)
  }

  function onVisibilityChange() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      saveNow()
    }
  }

  function onBeforeUnload() {
    saveNow()
  }

  onMounted(() => {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', onBeforeUnload)
      window.addEventListener('pagehide', onBeforeUnload)
    }
  })

  onBeforeUnmount(() => {
    saveNow()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('pagehide', onBeforeUnload)
    }
  })

  return {
    load: () => readToolDraft(key),
    saveNow,
    scheduleSave,
    clear: () => clearToolDraft(key)
  }
}
