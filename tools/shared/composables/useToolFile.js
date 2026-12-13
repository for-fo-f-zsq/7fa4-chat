/**
 * tools/shared/composables/useToolFile.js
 *
 * 统一的工具文件打开 / 保存 / 另存为通道。
 * 优先级：window.tool7fa4.files -> window.api -> 浏览器 <input>/<a download> 兜底。
 */

function bridgeApi() {
  if (typeof window === 'undefined') return {}
  return window.api || {}
}

function sdkFiles() {
  if (typeof window === 'undefined') return null
  return window.tool7fa4?.files || null
}

/**
 * 打开文件对话框并读取内容。
 * @returns {Promise<{ success: boolean, canceled?: boolean, name?: string, path?: string, text?: string, base64?: string, mime?: string, error?: string }>}
 */
export async function toolOpenFile({ accept = '', mode = 'text', filters, title } = {}) {
  const api = bridgeApi()
  try {
    if (mode === 'image' && typeof api.selectImage === 'function') {
      const r = await api.selectImage()
      if (!r || !r.success) return { success: false, canceled: !!(r && r.canceled), error: r?.error }
      return {
        success: true,
        name: r.name || 'image.png',
        path: r.path || '',
        base64: r.data || '',
        mime: r.mime || 'image/png',
      }
    }
    if (typeof api.selectFile === 'function') {
      const r = await api.selectFile(filters ? { filters, title } : undefined)
      if (!r || !r.success) return { success: false, canceled: !!(r && r.canceled), error: r?.error }
      let text = typeof r.text === 'string' ? r.text : ''
      if (!text && mode === 'text' && r.data) {
        try {
          const bin = atob(r.data)
          const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
          text = new TextDecoder('utf-8').decode(bytes)
        } catch {
          text = ''
        }
      }
      return {
        success: true,
        name: r.name || '',
        path: r.path || '',
        text,
        base64: r.data || '',
        mime: r.mime || '',
      }
    }
    const sdk = sdkFiles()
    if (sdk && typeof sdk.open === 'function') {
      const r = await sdk.open({ filters, title, encoding: mode === 'text' ? 'utf8' : 'base64' })
      if (!r || !r.success) return { success: false, canceled: !!(r && r.canceled), error: r?.error }
      return {
        success: true,
        name: r.name || '',
        path: r.path || '',
        text: typeof r.text === 'string' ? r.text : '',
        base64: r.base64 || r.data || '',
        mime: r.mime || '',
      }
    }
  } catch (e) {
    return { success: false, error: e?.message || '打开文件失败' }
  }

  // 纯浏览器兜底
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    if (accept) input.accept = accept
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return resolve({ success: false, canceled: true })
      const reader = new FileReader()
      reader.onerror = () => resolve({ success: false, error: '读取文件失败' })
      if (mode === 'text') {
        reader.onload = () => resolve({ success: true, name: file.name, text: String(reader.result || ''), mime: file.type })
        reader.readAsText(file, 'utf-8')
      } else {
        reader.onload = () => {
          const raw = String(reader.result || '')
          const base64 = raw.includes(',') ? raw.split(',')[1] : raw
          resolve({ success: true, name: file.name, base64, mime: file.type || 'application/octet-stream' })
        }
        reader.readAsDataURL(file)
      }
    }
    input.click()
  })
}

/**
 * 保存/覆盖写入文件；有 savedPath 时直接覆盖写入，否则弹出保存对话框。
 * @returns {Promise<{ success: boolean, canceled?: boolean, path?: string, name?: string, error?: string }>}
 */
export async function toolSaveFile({ name = 'untitled', savedPath = '', text, base64, mime = 'application/octet-stream' } = {}) {
  const api = bridgeApi()
  const payloadBase64 = typeof base64 === 'string'
    ? base64
    : (typeof text === 'string' ? btoa(unescape(encodeURIComponent(text))) : '')

  try {
    if (savedPath && typeof api.saveFileTo === 'function') {
      const r = await api.saveFileTo(savedPath, payloadBase64)
      if (r && r.success) return { success: true, path: r.path || savedPath, name }
      // 若原路径失效/不被信任，自动降级为另存为
      if (r && r.error !== 'unsupported' && !r.unsupported) {
        return { success: false, error: r.error || '保存失败' }
      }
    }
    if (typeof api.downloadFile === 'function') {
      const r = await api.downloadFile(payloadBase64, name, mime)
      if (!r || !r.success) return { success: false, canceled: !!(r && r.canceled), error: r?.error }
      return { success: true, path: r.path || '', name: r.name || name }
    }
    const sdk = sdkFiles()
    if (sdk && typeof sdk.save === 'function') {
      const r = await sdk.save({ name, text, base64: payloadBase64, mime })
      if (!r || !r.success) return { success: false, canceled: !!(r && r.canceled), error: r?.error }
      return { success: true, path: r.path || '', name }
    }
  } catch (e) {
    return { success: false, error: e?.message || '保存失败' }
  }

  // 纯浏览器兜底
  try {
    const bin = atob(payloadBase64)
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    const blob = new Blob([bytes], { type: mime })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return { success: true, path: '', name }
  } catch (e) {
    return { success: false, error: e?.message || '下载失败' }
  }
}
