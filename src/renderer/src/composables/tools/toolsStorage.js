export const MANIFEST_CACHE_KEY = 'tools-manifest-cache-v1'
export const INSTALLED_CACHE_KEY = 'tools-installed-cache-v1'
export const TOOLS_ORDER_KEY = '7fa4_tools_order'
export const LAST_CHECK_KEY = 'tools-last-check-v1'

export function readJsonStorage(key, fallback, validator) {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    const data = JSON.parse(raw)
    if (typeof validator === 'function' && !validator(data)) return fallback
    return data
  } catch {
    return fallback
  }
}

export function writeJsonStorage(key, value, validator) {
  try {
    if (typeof validator === 'function' && !validator(value)) return
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* ignore */
  }
}

function readStringStorage(key, fallback = '') {
  try {
    return localStorage.getItem(key) || fallback
  } catch {
    return fallback
  }
}

function writeStringStorage(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* ignore */
  }
}

const isPlainObject = (data) => Boolean(data) && typeof data === 'object' && !Array.isArray(data)

export function readToolsOrder() {
  const arr = readJsonStorage(TOOLS_ORDER_KEY, [], Array.isArray)
  return arr.filter((x) => typeof x === 'string' && x)
}

export function writeToolsOrder(ids) {
  writeJsonStorage(TOOLS_ORDER_KEY, ids, Array.isArray)
}

export function readManifestCache() {
  return readJsonStorage(MANIFEST_CACHE_KEY, null, (data) => Boolean(data) && Array.isArray(data.tools))
}

export function writeManifestCache(tools, at, builtAt) {
  writeJsonStorage(MANIFEST_CACHE_KEY, {
    updatedAt: at || '',
    manifestBuiltAt: builtAt || '',
    tools,
  })
}

export function readLastCheckAt() {
  return readStringStorage(LAST_CHECK_KEY, '')
}

export function writeLastCheckAt(iso) {
  writeStringStorage(LAST_CHECK_KEY, iso)
}

export function readInstalledCache() {
  return readJsonStorage(INSTALLED_CACHE_KEY, {}, isPlainObject)
}

export function writeInstalledCache(installed) {
  writeJsonStorage(INSTALLED_CACHE_KEY, installed, isPlainObject)
}
