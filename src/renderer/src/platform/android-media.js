// Android Capacitor 媒体拉取、文件保存/分享、URL 下载与外链校验。

import { CapacitorHttp } from '@capacitor/core'
import { Filesystem, Directory } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { bytesToBase64 } from './shared-api-helpers.js'

const IMAGE_MAX_BYTES = 15 * 1024 * 1024

function sanitizeFileName(name, fallback = 'download') {
  const cleaned = String(name || fallback)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  return cleaned || fallback
}

export function isAllowedExternalUrl(raw) {
  try {
    const u = new URL(String(raw))
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:'
  } catch {
    return false
  }
}

export function isBlockedPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase()
  if (!h) return true
  if (h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.local')) return true
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(Array.isArray(v) ? v[0] : v || '')
  }
  return ''
}

/**
 * 通过 CapacitorHttp 拉取远程图片并转为 data URL（绕开 WebView CORS，限制最大体积）。
 */
export async function imageProxyFetch(url) {
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    return { success: false, error: '无效的图片地址' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { success: false, error: '不支持的协议' }
  }
  if (isBlockedPrivateHost(parsed.hostname)) {
    return { success: false, error: '禁止访问内网地址' }
  }
  try {
    const res = await CapacitorHttp.get({
      url: parsed.href,
      responseType: 'arraybuffer',
      connectTimeout: 15000,
      readTimeout: 20000,
    })
    if (!res || res.status < 200 || res.status >= 300) {
      return { success: false, error: `HTTP ${res?.status || 0}` }
    }
    const contentLength = Number(getHeader(res.headers, 'content-length') || 0)
    if (contentLength > IMAGE_MAX_BYTES) {
      return { success: false, error: '图片超过大小上限' }
    }
    const rawType = getHeader(res.headers, 'content-type').split(';')[0].trim().toLowerCase()
    const mime = rawType && rawType.startsWith('image/') ? rawType : 'image/png'
    let b64 = ''
    if (typeof res.data === 'string') {
      // Capacitor 原生 arraybuffer 响应在 Android 上会返回 base64 字符串
      b64 = res.data.replace(/^data:[^;]+;base64,/, '')
      const approxBytes = Math.floor((b64.length * 3) / 4)
      if (approxBytes > IMAGE_MAX_BYTES) {
        return { success: false, error: '图片超过大小上限' }
      }
    } else if (res.data instanceof ArrayBuffer) {
      if (res.data.byteLength > IMAGE_MAX_BYTES) {
        return { success: false, error: '图片超过大小上限' }
      }
      b64 = bytesToBase64(new Uint8Array(res.data))
    } else if (ArrayBuffer.isView(res.data)) {
      const view = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength)
      if (view.byteLength > IMAGE_MAX_BYTES) {
        return { success: false, error: '图片超过大小上限' }
      }
      b64 = bytesToBase64(view)
    } else {
      return { success: false, error: '图片数据格式异常' }
    }
    if (!b64) return { success: false, error: '图片数据为空' }
    return { success: true, dataUrl: `data:${mime};base64,${b64}`, mime }
  } catch (e) {
    return { success: false, error: String((e && e.message) || e || '图片拉取失败') }
  }
}

export async function saveAndShare(base64Data, suggestedName, mime) {
  const safeName = sanitizeFileName(suggestedName, `file-${Date.now()}`)
  const cleanB64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '')
  try {
    const writeRes = await Filesystem.writeFile({
      path: `downloads/${safeName}`,
      data: cleanB64,
      directory: Directory.Cache,
      recursive: true,
    })
    const uri = writeRes?.uri
    if (!uri) return { success: false, error: '写入缓存文件失败' }
    try {
      await Share.share({
        title: safeName,
        url: uri,
        dialogTitle: '保存或分享文件',
      })
    } catch {
      // 用户取消分享面板不视为写入失败
    }
    return { success: true, path: uri, mime: mime || 'application/octet-stream' }
  } catch (e) {
    // 兜底：若插件不可用，退回浏览器 a[download]
    try {
      const a = document.createElement('a')
      a.href = `data:${mime || 'application/octet-stream'};base64,${cleanB64}`
      a.download = safeName
      document.body.appendChild(a)
      a.click()
      a.remove()
      return { success: true, path: safeName }
    } catch {
      return { success: false, error: (e && e.message) || '保存失败' }
    }
  }
}

export function downloadFile(base64Data, suggestedName, mime) {
  return saveAndShare(base64Data, suggestedName, mime)
}

export async function downloadUrl(url, suggestedName) {
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    return { success: false, error: '无效的下载地址' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { success: false, error: '不支持的协议' }
  }
  try {
    const res = await CapacitorHttp.get({
      url: parsed.href,
      responseType: 'arraybuffer',
      connectTimeout: 15000,
      readTimeout: 60000,
    })
    if (!res || res.status < 200 || res.status >= 300) {
      return { success: false, error: `HTTP ${res?.status || 0}` }
    }
    const mime = getHeader(res.headers, 'content-type').split(';')[0].trim() || 'application/octet-stream'
    let b64 = ''
    if (typeof res.data === 'string') {
      b64 = res.data.replace(/^data:[^;]+;base64,/, '')
    } else if (res.data instanceof ArrayBuffer) {
      b64 = bytesToBase64(new Uint8Array(res.data))
    } else if (ArrayBuffer.isView(res.data)) {
      b64 = bytesToBase64(new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength))
    }
    if (!b64) return { success: false, error: '下载内容为空' }
    const fallbackName = parsed.pathname.split('/').pop() || `download-${Date.now()}`
    return await saveAndShare(b64, suggestedName || fallbackName, mime)
  } catch (e) {
    return { success: false, error: String((e && e.message) || e || '下载失败') }
  }
}

export async function exportData(data) {
  return saveAndShare(
    btoa(unescape(encodeURIComponent(String(data)))),
    `7fa4-chat-backup-${Date.now()}.json`,
    'application/json',
  )
}
