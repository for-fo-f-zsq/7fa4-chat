/**
 * tools/shared/bridge/api-client.js
 *
 * 统一 v2 SDK Surface (`window.tool7fa4`) 及各命名空间实现：
 * env / theme / storage.{kv,draft,blob} / files / clipboard /
 * window / system / audio / users / chat / tools / lifecycle。
 */

import {
  TOOL_ERROR_CODES,
  ToolError,
  withNoHostLocalFallback,
  withLegacyFallback
} from './errors.js'
import {
  BRIDGE_VERSION,
  PROTOCOL_VERSION,
  env,
  isReady,
  normalizePlatform,
  themeSnapshot,
  envSnapshot,
  applyTheme,
  subscribe,
  request,
  emitEvent
} from './rpc.js'

/* ------------------------------------------------------------------ *
 * localStorage 独立开发模式兜底（仅 code === 'no_host' 允许调用）
 * ------------------------------------------------------------------ */

function storageKeyPrefix(namespace = 'kv') {
  const id = env.toolId || (typeof location !== 'undefined' ? location.pathname : 'default')
  return namespace === 'kv' ? `tool7fa4:${id}:` : `tool7fa4:${namespace}:${id}:`
}

function localStorageGet(key, namespace = 'kv') {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const raw = localStorage.getItem(storageKeyPrefix(namespace) + String(key))
    return raw == null ? undefined : JSON.parse(raw)
  } catch {
    return undefined
  }
}

function localStorageSet(key, val, namespace = 'kv') {
  try {
    if (typeof localStorage === 'undefined') return false
    if (val === undefined) localStorage.removeItem(storageKeyPrefix(namespace) + String(key))
    else localStorage.setItem(storageKeyPrefix(namespace) + String(key), JSON.stringify(val))
    return true
  } catch {
    return false
  }
}

function localStorageRemove(key, namespace = 'kv') {
  try {
    if (typeof localStorage === 'undefined') return false
    localStorage.removeItem(storageKeyPrefix(namespace) + String(key))
    return true
  } catch {
    return false
  }
}

function localStorageClear(namespace = 'kv') {
  try {
    if (typeof localStorage === 'undefined') return false
    const prefix = storageKeyPrefix(namespace)
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k && k.startsWith(prefix)) localStorage.removeItem(k)
    }
    return true
  } catch {
    return false
  }
}

function textToBase64Utf8(text) {
  const bytes = new TextEncoder().encode(String(text == null ? '' : text))
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

/* ------------------------------------------------------------------ *
 * 共享环境 / 主题 / 初始化查询
 * ------------------------------------------------------------------ */

function getEnv() {
  const snapshot = envSnapshot()
  if (isReady() && (snapshot.appVersion || Object.keys(snapshot.theme.tokens).length > 0)) {
    return Promise.resolve(snapshot)
  }
  return request('getEnv', []).then((r) => {
    if (r && typeof r === 'object') {
      if (r.appVersion) env.appVersion = String(r.appVersion)
      const plat = normalizePlatform(r.platform)
      if (plat) env.platform = plat
      if (r.theme) applyTheme(r.theme)
    }
    return envSnapshot()
  })
}

function onTheme(cb) {
  const off = subscribe('theme', cb)
  if (isReady()) {
    const snapshot = themeSnapshot()
    Promise.resolve().then(() => {
      if (!isReady()) return
      try {
        cb(snapshot)
      } catch (e) {
        console.error('[tool-bridge] onTheme 回调异常', e)
      }
    })
  }
  return off
}

function getInit(timeoutMs = 1500) {
  if (isReady()) return Promise.resolve(envSnapshot())
  return new Promise((resolve) => {
    let settled = false
    const off = subscribe('bridge-ready', () => {
      if (settled) return
      settled = true
      off()
      resolve(envSnapshot())
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      off()
      resolve(envSnapshot())
    }, timeoutMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

function subscribeAction(cb) {
  const off = subscribe('action', cb)
  if (isReady() && env.action != null) {
    const act = env.action
    Promise.resolve().then(() => {
      try {
        cb(act)
      } catch (e) {
        console.error('[tool7fa4] onAction 回调异常', e)
      }
    })
  }
  return off
}

/* ------------------------------------------------------------------ *
 * 存储命名空间（kv / draft / blob）
 * ------------------------------------------------------------------ */

const storageKv = {
  get(key, opts) {
    return withNoHostLocalFallback(request('storageGet', [String(key)], opts), () => localStorageGet(key, 'kv'))
  },
  set(key, val, opts) {
    return withNoHostLocalFallback(request('storageSet', [String(key), val], opts), () => localStorageSet(key, val, 'kv'))
  },
  remove(key, opts) {
    return withNoHostLocalFallback(request('storageRemove', [String(key)], opts), () => localStorageRemove(key, 'kv'))
  },
  clear(opts) {
    return withNoHostLocalFallback(request('storageClear', [], opts), () => localStorageClear('kv'))
  }
}

const storageDraft = {
  get(key, opts) {
    return withNoHostLocalFallback(
      withLegacyFallback(request('storageDraftGet', [String(key)], opts), () =>
        request('storageGet', [String(key)], opts)
      ),
      () => localStorageGet(key, 'draft')
    )
  },
  set(key, val, opts) {
    return withNoHostLocalFallback(
      withLegacyFallback(request('storageDraftSet', [String(key), val], opts), () =>
        request('storageSet', [String(key), val], opts)
      ),
      () => localStorageSet(key, val, 'draft')
    )
  },
  remove(key, opts) {
    return withNoHostLocalFallback(
      withLegacyFallback(request('storageDraftRemove', [String(key)], opts), () =>
        request('storageRemove', [String(key)], opts)
      ),
      () => localStorageRemove(key, 'draft')
    )
  },
  clear(opts) {
    return withNoHostLocalFallback(
      withLegacyFallback(request('storageDraftClear', [], opts), () =>
        request('storageClear', [], opts)
      ),
      () => localStorageClear('draft')
    )
  }
}

const storageBlob = {
  get(key, opts) {
    return request('storageBlobGet', [String(key)], opts)
  },
  set(key, data, meta = {}, opts = {}) {
    const reqOpts = { ...(opts || {}) }
    if (data instanceof ArrayBuffer && !reqOpts.transfer) {
      reqOpts.transfer = [data]
    } else if (ArrayBuffer.isView(data) && !reqOpts.transfer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
      reqOpts.transfer = [data.buffer]
    }
    return request('storageBlobSet', [String(key), data, meta && typeof meta === 'object' ? meta : {}], reqOpts)
  },
  remove(key, opts) {
    return request('storageBlobRemove', [String(key)], opts)
  },
  list(opts) {
    return request('storageBlobList', [], opts)
  }
}

/* ------------------------------------------------------------------ *
 * window.tool7fa4 —— 统一 v2 SDK Surface
 * ------------------------------------------------------------------ */

const tool7fa4 = {
  version: BRIDGE_VERSION,
  protocolVersion: PROTOCOL_VERSION,
  ToolError,
  errorCodes: TOOL_ERROR_CODES,
  request,

  env: {
    getInit,
    get: () => getEnv(),
    get ready() { return isReady() },
    get platform() { return env.platform },
    get appVersion() { return env.appVersion },
    get toolId() { return env.toolId },
    get version() { return env.version },
    get permissions() { return [...env.permissions] },
    get grantedPermissions() { return [...env.grantedPermissions] },
    get capabilities() { return [...env.capabilities] },
    get protocolVersion() { return env.protocolVersion },
    get minProtocolVersion() { return env.minProtocolVersion },
    get hostSettings() { return { ...env.hostSettings } },
    hasPermission(perm) {
      return env.grantedPermissions.includes(perm) || env.permissions.includes(perm)
    },
    hasCapability(method) {
      return env.capabilities.includes(method)
    }
  },

  /** compat alias */
  getInit,

  theme: {
    get() {
      return getEnv().then((e) => e.theme)
    },
    onChange(cb) {
      return onTheme(cb)
    }
  },

  storage: {
    kv: storageKv,
    draft: storageDraft,
    blob: storageBlob,
    // compat aliases -> storage.kv
    get: storageKv.get,
    set: storageKv.set,
    remove: storageKv.remove,
    clear: storageKv.clear
  },

  files: {
    open(opts = {}, reqOpts) {
      return withLegacyFallback(request('filesOpen', [opts], reqOpts), () => {
        if (opts && opts.accept === 'image') return request('selectImage', [], reqOpts)
        return request('selectFile', [], reqOpts)
      })
    },
    save(opts = {}, reqOpts) {
      const payload = { ...opts }
      const effectiveOpts = { ...(reqOpts || {}) }
      if (payload.buffer instanceof ArrayBuffer && !effectiveOpts.transfer) {
        effectiveOpts.transfer = [payload.buffer]
      }
      if (!payload.base64 && !payload.buffer && typeof payload.text === 'string') {
        payload.base64 = textToBase64Utf8(payload.text)
      }
      return withLegacyFallback(request('filesSave', [payload], effectiveOpts), () =>
        request('downloadFile', [
          payload.base64 || '',
          payload.name || 'file.txt',
          payload.mime || 'application/octet-stream'
        ], effectiveOpts)
      )
    },
    saveTo(filePath, data, reqOpts) {
      return request('saveFileTo', [String(filePath || ''), data], reqOpts)
    },
    exportMarkdownPng(suggestedName, html, reqOpts) {
      return request('exportMarkdownPng', [suggestedName, html], reqOpts)
    }
  },

  clipboard: {
    readText(reqOpts) {
      return request('clipboardReadText', [], reqOpts)
    },
    writeText(text, reqOpts) {
      return request('clipboardWriteText', [String(text ?? '')], reqOpts)
    }
  },

  /** compat top-level helpers */
  notify(title, body = '', reqOpts) {
    return request('notify', [String(title ?? ''), String(body ?? '')], reqOpts)
  },
  openExternal(url, reqOpts) {
    return request('openExternal', [String(url ?? '')], reqOpts)
  },

  window: {
    setTitle(title, reqOpts) {
      const t = String(title ?? '')
      if (typeof document !== 'undefined') document.title = t
      return request('windowSetTitle', [t], reqOpts)
    },
    setDirty(dirty, reqOpts) {
      return request('windowSetDirty', [Boolean(dirty)], reqOpts)
    },
    onCloseRequested(cb) {
      return subscribe('window-close-requested', cb)
    },
    confirmClose(allow = true, reqOpts) {
      return withLegacyFallback(
        request('windowConfirmClose', [Boolean(allow)], reqOpts),
        () => request('closeTool', [], reqOpts)
      )
    },
    setOptions(options = {}, reqOpts) {
      return request('windowSetOptions', [options && typeof options === 'object' ? options : {}], reqOpts)
    },
    show(reqOpts) {
      return request('windowShow', [], reqOpts)
    },
    hide(reqOpts) {
      return request('windowHide', [], reqOpts)
    },
    setBounds(bounds = {}, reqOpts) {
      return request('windowSetBounds', [bounds && typeof bounds === 'object' ? bounds : {}], reqOpts)
    },
    setAlwaysOnTop(enabled = true, level, reqOpts) {
      return request('windowSetAlwaysOnTop', level ? [Boolean(enabled), String(level)] : [Boolean(enabled)], reqOpts)
    },
    setIgnoreMouseEvents(ignore = true, options = {}, reqOpts) {
      return request('windowSetIgnoreMouseEvents', [Boolean(ignore), options && typeof options === 'object' ? options : {}], reqOpts)
    },
    requestClose(reqOpts) {
      return request('closeTool', [], reqOpts)
    }
  },

  system: {
    getDisplayInfo(reqOpts) {
      return request('getDisplayInfo', [], reqOpts)
    },
    getAutoStart(reqOpts) {
      return request('autostartGet', [], reqOpts)
    },
    setAutoStart(enabled = true, options = {}, reqOpts) {
      return request('autostartSet', [Boolean(enabled), options && typeof options === 'object' ? options : {}], reqOpts)
    },
    notify(title, body = '', reqOpts) {
      return request('notify', [String(title ?? ''), String(body ?? '')], reqOpts)
    },
    openExternal(url, reqOpts) {
      return request('openExternal', [String(url ?? '')], reqOpts)
    },
    log(level, message, reqOpts) {
      return request('log', [String(level || 'info'), String(message == null ? '' : message)], reqOpts)
    }
  },

  audio: {
    play(options = {}, reqOpts) {
      return request('playSound', [options && typeof options === 'object' ? options : { type: 'beep' }], reqOpts)
    }
  },

  users: {
    list(reqOpts) {
      return request('getUsers', [], reqOpts)
    }
  },

  chat: {
    shareImage(dataUrl, reqOpts) {
      return withLegacyFallback(
        request('chatShareImage', [String(dataUrl ?? '')], reqOpts),
        () => {
          emitEvent('sendImage', { dataUrl: String(dataUrl ?? '') })
          return { success: true }
        }
      )
    },
    shareFile(payload = {}, reqOpts) {
      return request('chatShareFile', [payload && typeof payload === 'object' ? payload : {}], reqOpts)
    },
    insertDraft(draft = {}, reqOpts) {
      return request('chatInsertDraft', [draft && typeof draft === 'object' ? draft : {}], reqOpts)
    },
    getActiveContext(reqOpts) {
      return request('chatGetActiveContext', [], reqOpts)
    }
  },

  tools: {
    invoke(toolId, action, payload, reqOpts) {
      return request('toolsInvoke', [String(toolId || ''), String(action || ''), payload], reqOpts)
    }
  },

  lifecycle: {
    onAction: subscribeAction,
    onCloseRequested(cb) {
      return subscribe('window-close-requested', cb)
    },
    onUpdated(cb) {
      return subscribe('tool-updated', cb)
    },
    onPermissionChanged(cb) {
      return subscribe('permission-changed', cb)
    },
    onVisibility(cb) {
      return subscribe('visibility', cb)
    },
    onReady(cb) {
      const off = subscribe('bridge-ready', cb)
      if (isReady()) {
        Promise.resolve().then(() => {
          try { cb(envSnapshot()) } catch (e) { console.error('[tool7fa4] onReady 回调异常', e) }
        })
      }
      return off
    },
    onEvent(name, cb) {
      return subscribe(String(name || ''), cb)
    },
    emitEvent(name, data, transfer) {
      return emitEvent(name, data, transfer)
    }
  },

  /** compat top-level helpers */
  onAction: subscribeAction,
  log(level, message, reqOpts) {
    return request('log', [String(level || 'info'), String(message == null ? '' : message)], reqOpts)
  }
}

export { tool7fa4, getEnv, onTheme, getInit }
