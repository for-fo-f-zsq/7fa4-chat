// web-api.js 与 android-api.js 共享的纯工具与跨平台实现。

import { assetUrl } from './asset-base.js'
import { gitlabWebBase, officialSiteUrl } from '../utils/env.js'
import { isOfficialOjUrl } from '../utils/server-profile.js'

export const SETTING_KEY = '7fa4_setting'
export const USERS_DB_PASSPHRASE = '7fa4-chat::users-db::v1'

// GitLab 项目 886：更新 release、CHANGELOG 都从这里读（与桌面/安卓同一数据源）。
// 注意基址是 `<主机名>:9080`（不含站点端口），公开站点在 :8888，两者不能混淆。
export function gitlabApiBase() {
  return `${gitlabWebBase()}/api/v4/projects/886`
}

export function gitlabLatestPackage() {
  return `${gitlabApiBase()}/packages/generic/7FA4-Chat/latest`
}

export function fetchWithTimeout(url, options = {}, ms = 15000) {
  const opts = { ...options }
  try {
    opts.signal = AbortSignal.timeout(ms)
  } catch {
    // 旧浏览器没有 AbortSignal.timeout 时退化为无超时
  }
  return fetch(url, opts)
}

export function createEmitter(tag = 'platform-api') {
  const listeners = Object.create(null)
  const on = (name) => (cb) => {
    if (typeof cb !== 'function') return () => {}
    if (!listeners[name]) listeners[name] = new Set()
    listeners[name].add(cb)
    return () => { listeners[name]?.delete(cb) }
  }
  const emit = (name, arg) => {
    const set = listeners[name]
    if (!set) return
    for (const cb of set) {
      try {
        cb(arg)
      } catch (e) {
        console.error(`[${tag}] 事件 ${name} 处理失败：`, e)
      }
    }
  }
  return { on, emit }
}

function scrubPasswords(obj) {
  let mutated = false
  if ('loginPassword' in obj) {
    delete obj.loginPassword
    mutated = true
  }
  if (obj.credentialsByServer && typeof obj.credentialsByServer === 'object') {
    for (const rec of Object.values(obj.credentialsByServer)) {
      if (rec && typeof rec === 'object' && 'password' in rec) rec.password = ''
    }
  }
  return mutated
}

export function readSetting() {
  try {
    const obj = JSON.parse(localStorage.getItem(SETTING_KEY) || '{}')
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
    if (scrubPasswords(obj)) {
      try { localStorage.setItem(SETTING_KEY, JSON.stringify(obj)) } catch {}
    }
    return obj
  } catch {
    return {}
  }
}

export async function saveSetting(data) {
  // 显式写 undefined 视为「删掉这个键」，否则历史明文/废弃键永远清不掉。
  const merged = { ...readSetting() }
  for (const [k, v] of Object.entries(data || {})) {
    if (v === undefined) delete merged[k]
    else merged[k] = v
  }
  scrubPasswords(merged)
  try {
    localStorage.setItem(SETTING_KEY, JSON.stringify(merged))
  } catch (e) {
    return { success: false, error: String((e && e.message) || e) }
  }
  return { success: true }
}

// users.7c 是官方后端的 UID→姓名映射表：只在官方后端可用，自建/第三方后端 UID 会撞号。
export function currentBackendUrl(forceAndroid = false) {
  if (forceAndroid || (typeof window !== 'undefined' && window.__7FA4_PLATFORM__ === 'android')) {
    try {
      const obj = JSON.parse(localStorage.getItem(SETTING_KEY) || '{}')
      return String(obj.apiUrl || 'https://jx.7fa4.cn')
    } catch {
      return 'https://jx.7fa4.cn'
    }
  }
  return typeof location !== 'undefined' ? location.origin : ''
}

// WebCrypto AES-256-GCM 解密（与主进程 crypto 模块同格式：{v:1,iv,tag,data} base64）
export async function deriveKey(passphrase) {
  const raw = new TextEncoder().encode(passphrase)
  const digest = await crypto.subtle.digest('SHA-256', raw)
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['decrypt'])
}

export function unb64(str) {
  const s = atob(str)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i)
  return out
}

export function bytesToBase64(bytes) {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

export async function aesDecrypt(passphrase, payload) {
  const key = await deriveKey(passphrase)
  const iv = unb64(payload.iv)
  const data = unb64(payload.data)
  const tag = unb64(payload.tag)
  const merged = new Uint8Array(data.length + tag.length)
  merged.set(data)
  merged.set(tag, data.length)
  const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, merged)
  return new TextDecoder().decode(buf)
}

export async function loadUsersDb(forceAndroid = false) {
  if (!isOfficialOjUrl(currentBackendUrl(forceAndroid))) return { success: true, data: {} }
  try {
    const res = await fetch(assetUrl('users.7c'), { credentials: 'include' })
    const payload = await res.json().catch(() => null)
    if (!payload) throw new Error('用户数据库为空')
    const text = await aesDecrypt(USERS_DB_PASSPHRASE, payload)
    return { success: true, data: JSON.parse(text) }
  } catch (e) {
    return { success: false, error: (e && e.message) || '加载用户数据库失败' }
  }
}

export function pickFile(accept, capture) {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    if (accept) input.accept = accept
    if (capture) input.capture = 'environment'
    input.style.display = 'none'
    document.body.appendChild(input)
    let settled = false
    const cleanup = () => input.remove()
    input.addEventListener('change', () => {
      settled = true
      const file = input.files && input.files[0]
      cleanup()
      if (!file) return resolve({ success: false, canceled: true })
      const reader = new FileReader()
      reader.onload = () => {
        const b64 = String(reader.result || '').split(',')[1] || ''
        resolve({ success: true, name: file.name, size: file.size, data: b64, mime: file.type || 'application/octet-stream' })
      }
      reader.onerror = () => resolve({ success: false, error: '读取文件失败' })
      reader.readAsDataURL(file)
    })
    // 取消选择不一定触发 change：window 重新获得焦点且没拿到文件就按取消处理。
    window.addEventListener('focus', () => {
      setTimeout(() => {
        if (!settled && !(input.files && input.files.length)) {
          settled = true
          cleanup()
          resolve({ success: false, canceled: true })
        }
      }, 500)
    }, { once: true })
    input.click()
  })
}

export function normalizeNotifPayload(payloadOrTitle, bodyArg, chatTypeArg, targetIdArg) {
  if (payloadOrTitle && typeof payloadOrTitle === 'object') {
    const p = payloadOrTitle
    return {
      id: String(p.id || `${p.chatType === 'group' ? 'group' : 'user'}_${p.targetId ?? 'unknown'}`),
      title: String(p.title || '7FA4 Chat'),
      body: String(p.body || ''),
      chatType: p.chatType === 'group' ? 'group' : 'user',
      targetId: p.targetId,
      count: Math.max(1, Math.floor(Number(p.count) || 1)),
      test: p.test === true,
    }
  }
  return {
    id: `${chatTypeArg === 'group' ? 'group' : 'user'}_${targetIdArg ?? 'unknown'}`,
    title: String(payloadOrTitle || '7FA4 Chat'),
    body: String(bodyArg || ''),
    chatType: chatTypeArg === 'group' ? 'group' : 'user',
    targetId: targetIdArg,
    count: 1,
    test: false,
  }
}

export async function copyText(text) {
  const value = String(text == null ? '' : text)
  try {
    await navigator.clipboard.writeText(value)
    return { success: true }
  } catch {
    // 非安全上下文（http 的局域网地址）没有 navigator.clipboard，退回 execCommand。
    try {
      const ta = document.createElement('textarea')
      ta.value = value
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok ? { success: true } : { success: false, error: '复制失败' }
    } catch (e) {
      return { success: false, error: (e && e.message) || '复制失败' }
    }
  }
}

export async function copyImage(base64Data) {
  try {
    const blob = await (await fetch(`data:image/png;base64,${base64Data}`)).blob()
    await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
    return { success: true }
  } catch (e) {
    return { success: false, error: (e && e.message) || '复制图片失败' }
  }
}

export async function importJsonBackup() {
  const r = await pickFile('application/json,.json')
  if (!r.success) return { success: false, canceled: true }
  try {
    return { success: true, data: decodeURIComponent(escape(atob(r.data))) }
  } catch (e) {
    return { success: false, error: (e && e.message) || '读取失败' }
  }
}

export async function getStorageCacheSize() {
  try {
    const est = await navigator.storage.estimate()
    return { success: true, size: est.usage || 0 }
  } catch (e) {
    return { success: false, error: (e && e.message) || '无法读取缓存大小' }
  }
}

export async function exportMarkdownPngWith(saveFn, suggestedName, html) {
  try {
    const { default: html2canvas } = await import('html2canvas')
    const holder = document.createElement('div')
    holder.style.cssText = 'position:fixed;left:-99999px;top:0;width:800px;background:#fff;color:#222;padding:24px;z-index:-1;'
    holder.innerHTML = html
    document.body.appendChild(holder)
    const canvas = await html2canvas(holder, { backgroundColor: '#ffffff', scale: 2 })
    holder.remove()
    const base64 = canvas.toDataURL('image/png').split(',')[1] || ''
    return await saveFn(base64, suggestedName || 'markdown.png', 'image/png')
  } catch (e) {
    return { success: false, error: (e && e.message) || '导出图片失败' }
  }
}

export async function fetchVersionInfo() {
  try {
    const res = await fetchWithTimeout(`${gitlabApiBase()}/releases?per_page=1`, {
      headers: { Accept: 'application/json' },
    })
    const data = await res.json().catch(() => null)
    const rel = Array.isArray(data) ? data[0] : null
    if (!res.ok || !rel) return { success: false, error: (data && data.message) || `HTTP ${res.status}` }
    const links = rel.assets && Array.isArray(rel.assets.links) ? rel.assets.links : []
    const apk = links.find((l) => /\.apk$/i.test(l.name || '') || /\.apk($|\?)/i.test(l.url || ''))
    const latestVersion = String(rel.tag_name || '').replace(/^v/i, '')
    const artifacts = apk ? [{ platform: 'android', url: apk.direct_asset_url || apk.url, size: 0 }] : []
    return { success: true, latestVersion, artifacts, publishDate: rel.released_at || rel.created_at || '' }
  } catch (e) {
    return { success: false, error: (e && e.message) || '网络错误' }
  }
}

export async function fetchChangelog() {
  try {
    const res = await fetchWithTimeout(`${gitlabLatestPackage()}/CHANGELOG?t=${Date.now()}`, {
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    })
    if (!res.ok) return { success: false, error: `HTTP ${res.status}` }
    const markdown = await res.text()
    if (!markdown || !markdown.trim()) return { success: false, error: '更新日志为空' }
    return { success: true, markdown }
  } catch (e) {
    return { success: false, error: (e && e.message) || '获取更新日志失败' }
  }
}

export async function fetchSponsors() {
  try {
    const res = await fetchWithTimeout(`${officialSiteUrl()}api/sponsors?t=${Date.now()}`, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    })
    const data = await res.json().catch(() => null)
    const list = data && Array.isArray(data.list) ? data.list : null
    if (res.ok && list) return { success: true, list }
    return { success: false, list: [], error: (data && data.error) || `HTTP ${res.status}` }
  } catch (e) {
    return { success: false, list: [], error: (e && e.message) || '网络错误' }
  }
}

export function noopAsync(value) {
  return Promise.resolve(value)
}

export function unsupported() {
  return Promise.resolve({ success: false, unsupported: true })
}

export function unsubNoop() {
  return () => {}
}

export function createToolCenterStubs() {
  return {
    fetchToolsManifest: async () => ({ success: true, tools: [] }),
    listInstalledTools: async () => ({ success: true, tools: [] }),
    installTool: unsupported,
    updateTool: unsupported,
    updateAllTools: unsupported,
    importLocalTool: unsupported,
    submitTool: unsupported,
    myToolSubmissions: async () => ({ success: true, list: [] }),
    updateRemoteTool: unsupported,
    stopBackgroundTool: unsupported,
    listBackgroundTools: async () => ({ success: true, tools: [] }),
    removeTool: unsupported,
    getToolEntryUrl: async () => '',
    onToolProgress: unsubNoop,
    offToolProgress: () => {},
    openToolWindow: unsupported,
    setToolWindowTitle: () => {},
    setToolWindowDirty: () => {},
    confirmToolWindowClose: () => {},
    onToolAction: unsubNoop,
    onToolCloseRequested: unsubNoop,
    onToolsBackgroundChanged: unsubNoop,
    toolStorageGet: async () => ({ success: true, value: null }),
    toolStorageSet: async () => ({ success: true }),
    toolStorageRemove: async () => ({ success: true }),
    toolStorageClear: async () => ({ success: true }),
    toolGetUsersSnapshot: async () => ({ success: true, users: {}, usersJson: {}, ranklistOrder: [] }),
    toolGrantPermissions: async () => ({ success: true }),
    toolLog: () => {},
    onToolSendImage: unsubNoop,
    onToolUsersRequest: unsubNoop,
    replyToolUsers: async () => ({ success: true }),
    getToolWindowInit: async () => ({ success: false }),
    onToolWindowInit: unsubNoop,
    onToolWindowEvent: unsubNoop,
    onToolThemeChanged: unsubNoop,
    sendToolImage: unsupported,
    requestToolUsers: async () => ({ success: true }),
  }
}
