// 消息媒体相关工具：语音已听状态、波形生成、媒体 URL 安全校验、文件图标与复制/下载动作
import { store } from '../store.js'
import { parseMsgContent } from './format.js'

const HEARD_VOICES_KEY = '7fa4_heard_voices_v1'
let heardVoicesSet = null

function ensureHeardVoices() {
  if (heardVoicesSet) return heardVoicesSet
  heardVoicesSet = new Set()
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(HEARD_VOICES_KEY) : null
    if (raw) {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr)) for (const id of arr) heardVoicesSet.add(String(id))
    }
  } catch {}
  return heardVoicesSet
}

export function isVoiceHeard(id) {
  if (id == null || id === '') return true
  return ensureHeardVoices().has(String(id))
}

export function markVoiceHeard(id) {
  if (id == null || id === '') return
  const set = ensureHeardVoices()
  const key = String(id)
  if (set.has(key)) return
  set.add(key)
  try {
    if (typeof localStorage !== 'undefined') {
      const arr = [...set]
      if (arr.length > 500) arr.splice(0, arr.length - 500)
      localStorage.setItem(HEARD_VOICES_KEY, JSON.stringify(arr))
    }
  } catch {}
}

const FILE_EXT_ICONS = {
  pdf: { icon: 'fa-file-pdf', color: '#e2574c' },
  doc: { icon: 'fa-file-word', color: '#2b579a' },
  docx: { icon: 'fa-file-word', color: '#2b579a' },
  xls: { icon: 'fa-file-excel', color: '#217346' },
  xlsx: { icon: 'fa-file-excel', color: '#217346' },
  csv: { icon: 'fa-file-excel', color: '#217346' },
  ppt: { icon: 'fa-file-powerpoint', color: '#d24726' },
  pptx: { icon: 'fa-file-powerpoint', color: '#d24726' },
  txt: { icon: 'fa-file-alt', color: '#8a8f98' },
  md: { icon: 'fa-file-alt', color: '#8a8f98' },
  rtf: { icon: 'fa-file-alt', color: '#8a8f98' },
  zip: { icon: 'fa-file-archive', color: '#c9a227' },
  rar: { icon: 'fa-file-archive', color: '#c9a227' },
  '7z': { icon: 'fa-file-archive', color: '#c9a227' },
  tar: { icon: 'fa-file-archive', color: '#c9a227' },
  gz: { icon: 'fa-file-archive', color: '#c9a227' },
  js: { icon: 'fa-file-code', color: '#e8a33d' },
  ts: { icon: 'fa-file-code', color: '#3178c6' },
  jsx: { icon: 'fa-file-code', color: '#e8a33d' },
  tsx: { icon: 'fa-file-code', color: '#3178c6' },
  html: { icon: 'fa-file-code', color: '#e44d26' },
  css: { icon: 'fa-file-code', color: '#264de4' },
  scss: { icon: 'fa-file-code', color: '#cd6799' },
  json: { icon: 'fa-file-code', color: '#5c8a3f' },
  py: { icon: 'fa-file-code', color: '#3572a5' },
  java: { icon: 'fa-file-code', color: '#e76f00' },
  c: { icon: 'fa-file-code', color: '#555555' },
  cpp: { icon: 'fa-file-code', color: '#f34b7d' },
  h: { icon: 'fa-file-code', color: '#555555' },
  hpp: { icon: 'fa-file-code', color: '#f34b7d' },
  sh: { icon: 'fa-terminal', color: '#4eaa25' },
  bash: { icon: 'fa-terminal', color: '#4eaa25' },
  sql: { icon: 'fa-database', color: '#e38c00' },
  yml: { icon: 'fa-file-code', color: '#8a8f98' },
  yaml: { icon: 'fa-file-code', color: '#8a8f98' },
  xml: { icon: 'fa-file-code', color: '#8a8f98' },
  mp3: { icon: 'fa-file-audio', color: '#e91e63' },
  wav: { icon: 'fa-file-audio', color: '#e91e63' },
  flac: { icon: 'fa-file-audio', color: '#e91e63' },
  aac: { icon: 'fa-file-audio', color: '#e91e63' },
  ogg: { icon: 'fa-file-audio', color: '#e91e63' },
  mp4: { icon: 'fa-file-video', color: '#9c27b0' },
  avi: { icon: 'fa-file-video', color: '#9c27b0' },
  mkv: { icon: 'fa-file-video', color: '#9c27b0' },
  mov: { icon: 'fa-file-video', color: '#9c27b0' },
  webm: { icon: 'fa-file-video', color: '#9c27b0' },
  wmv: { icon: 'fa-file-video', color: '#9c27b0' },
  exe: { icon: 'fa-cogs', color: '#4a4a4a' },
  msi: { icon: 'fa-cogs', color: '#4a4a4a' },
  deb: { icon: 'fa-cogs', color: '#a81c1c' },
  rpm: { icon: 'fa-cogs', color: '#a81c1c' },
  dmg: { icon: 'fa-cogs', color: '#8a8f98' },
  apk: { icon: 'fa-mobile-alt', color: '#3ddc84' },
  appimage: { icon: 'fa-cogs', color: '#8a8f98' },
  iso: { icon: 'fa-compact-disc', color: '#8a8f98' },
  log: { icon: 'fa-file-alt', color: '#8a8f98' },
}

export function getFileIconInfo(name) {
  const ext = (String(name == null ? '' : name).split('.').pop() || '').toLowerCase()
  return FILE_EXT_ICONS[ext] || { icon: 'fa-file', color: '#8a8f98' }
}

export function resolveRemoteMediaUrl(raw) {
  if (!raw || typeof raw !== 'string') return ''
  if (/^https?:\/\//i.test(raw)) return raw
  const base = String(store.setting?.apiUrl || '').trim().replace(/\/+$/, '')
  return base ? `${base}${raw.startsWith('/') ? '' : '/'}${raw}` : raw
}

/**
 * 消息里的媒体地址能否直接绑定为 src：
 * - data:/blob:/相对路径（同后端）→ 允许；
 * - 公网 http(s) → 允许（OJ 里贴外链图片是常态）；
 * - 本机/内网/链路本地（含 localhost、127.x、10.x、192.168.x、169.254.x、::1）→ 不允许，
 *   否则任意消息就能驱动客户端探测内网（SSRF）。
 */
export function isAllowedMediaUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return false
  if (/^(data|blob):/i.test(s)) return true
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) return true // 相对路径，按当前后端 origin 解析
  if (!/^https?:\/\//i.test(s)) return false
  let host = ''
  try {
    host = new URL(s).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return false
  }
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return false
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 0 || a === 10 || a === 127) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 100 && b >= 64 && b <= 127) return false
  }
  // IPv6 ULA / 链路本地
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe80:/i.test(host)) return false
  return true
}

export function isAudioFileObj(obj) {
  if (!obj || obj.type !== 'file') return false
  return /^audio\//.test(obj.mime || '') || /\.(webm|ogg|mp3|wav|m4a|aac)$/i.test(obj.name || '')
}

export function buildVoiceWaveformBars(rawWaveform, seedKey, dur) {
  if (Array.isArray(rawWaveform) && rawWaveform.length > 0) {
    return rawWaveform.slice(0, 32).map((v) => {
      const n = Number(v)
      if (!Number.isFinite(n)) return 0.35
      return Math.min(1, Math.max(0.14, n))
    })
  }
  // 历史消息没有 waveform 字段时，按消息 id/时长生成稳定的装饰波形
  const count = Math.min(20, Math.max(8, 8 + Math.round((dur || 0) / 2)))
  let seed = 0
  const s = String(seedKey ?? dur ?? 1)
  for (let i = 0; i < s.length; i++) seed = (seed * 31 + s.charCodeAt(i)) >>> 0
  const bars = []
  for (let i = 0; i < count; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const r = (seed & 0xffff) / 0xffff
    const env = Math.sin(((i + 0.5) / count) * Math.PI)
    bars.push(Number((0.22 + (0.28 + 0.5 * r) * (0.45 + 0.55 * env)).toFixed(2)))
  }
  return bars
}

/** 复制消息内容（文本 / 表情 / 文件 / 自定义表情），供消息列表与预览栏共用 */
export async function copyMsgContent(content) {
  const obj = parseMsgContent(content)
  if (obj && obj.type === 'file' && !obj.data && obj.url) {
    await window.api.clipboardWriteText(resolveRemoteMediaUrl(obj.url))
    return
  }
  if (obj && obj.type === 'file' && obj.data) {
    const isImage = /^image\//.test(obj.mime || '')
    if (isImage) {
      const r = await window.api.clipboardWriteImage(obj.data)
      if (!r.success) await window.api.clipboardWriteText(obj.name || '')
    } else {
      await window.api.clipboardWriteText(obj.name || '')
    }
    return
  }
  if (obj && obj.type === 'sticker' && obj.data) {
    const r = await window.api.clipboardWriteImage(obj.data)
    if (!r.success) await window.api.clipboardWriteText(obj.name || '')
    return
  }
  let text = ''
  if (obj) {
    if (obj.type === 'text' || obj.type === 'emoji') text = obj.content
    else text = content
  } else {
    text = content
  }
  await window.api.clipboardWriteText(text)
}

/** 下载消息内嵌的文件 / 图片，供消息列表与预览栏共用 */
export function downloadMsgContent(content) {
  const obj = parseMsgContent(content)
  if (obj && (obj.type === 'file' || obj.type === 'sticker')) {
    if (obj.data) {
      window.api.downloadFile(obj.data, obj.name || 'download', obj.mime)
    } else if (obj.url) {
      const fullUrl = resolveRemoteMediaUrl(obj.url)
      if (typeof window.api?.downloadFileFromUrl === 'function') {
        window.api.downloadFileFromUrl(fullUrl, obj.name || 'download', obj.mime)
      } else {
        window.api.openExternal(fullUrl)
      }
    }
  }
}
