/**
 * 工具宿主桥接 — 权限规范化与严格校验（与 src/shared/tool-protocol.js 口径一致）。
 */

const PERMISSION_PARENTS = Object.freeze({
  'files.read': 'files',
  'files.write': 'files',
  'clipboard.read': 'clipboard',
  'clipboard.write': 'clipboard',
})

const PERMISSION_IMPLIED = Object.freeze({
  'window.overlay': Object.freeze(['timer.float']),
})

export function canonicalPermission(permission) {
  const lowered = String(permission || '').trim().toLowerCase()
  switch (lowered) {
    case 'files':
      return 'files'
    case 'files.read':
    case 'file.read':
      return 'files.read'
    case 'files.write':
    case 'file.write':
      return 'files.write'
    case 'clipboard':
      return 'clipboard'
    case 'clipboard.read':
    case 'clipboard-read':
      return 'clipboard.read'
    case 'clipboard.write':
    case 'clipboard-write':
      return 'clipboard.write'
    case 'notifications':
    case 'notify':
      return 'notify'
    case 'links':
    case 'links.open':
    case 'shell.open':
    case 'open-external':
      return 'shell.open'
    case 'timer.float':
    case 'timerfloat':
    case 'timer_float':
      return 'timer.float'
    case 'chat.share':
    case 'chat-share':
      return 'chat.share'
    case 'chat.insert':
    case 'chat-insert':
      return 'chat.insert'
    case 'chat.context':
    case 'chat-context':
      return 'chat.context'
    case 'chat.action':
    case 'chat-action':
      return 'chat.action'
    case 'users.read':
    case 'users':
      return 'users.read'
    case 'tools.call':
    case 'tools.invoke':
    case 'tool.invoke':
      return 'tools.invoke'
    case 'window.overlay':
    case 'overlay':
    case 'window.float':
    case 'alwaysontop':
    case 'always_on_top':
      return 'window.overlay'
    case 'autostart':
    case 'auto.start':
    case 'system.autostart':
      return 'autostart'
    case 'audio':
    case 'sound':
    case 'system.audio':
      return 'audio'
    case 'display':
    case 'system.display':
      return 'display'
    case 'theme':
    case 'storage':
    case 'logs':
    case 'window':
      return lowered
    default:
      return null
  }
}

export function permissionSatisfied(granted, required) {
  if (!granted || !required) return false
  if (granted === required) return true
  if (PERMISSION_PARENTS[required] === granted) return true
  const implied = PERMISSION_IMPLIED[required]
  return Array.isArray(implied) && implied.includes(granted)
}

export function hasToolPermission(grantedList, requiredPermission) {
  const required = canonicalPermission(requiredPermission)
  if (!required) return false
  if (!Array.isArray(grantedList)) return false
  return grantedList.some((item) => permissionSatisfied(canonicalPermission(item), required))
}

/** RPC 方法 → 所需细粒度权限映射（未列出的内置/基础方法无需额外权限） */
export const RPC_METHOD_PERMISSIONS = Object.freeze({
  getUsers: 'users.read',
  openExternal: 'shell.open',
  selectFile: 'files.read',
  selectImage: 'files.read',
  downloadFile: 'files.write',
  exportMarkdownPng: 'files.write',
  saveFileTo: 'files.write',
  filesOpen: 'files.read',
  filesSave: 'files.write',
  clipboardReadText: 'clipboard.read',
  clipboardWriteText: 'clipboard.write',
  notify: 'notify',
  windowSetOptions: 'window.overlay',
  windowSetBounds: 'window.overlay',
  windowSetAlwaysOnTop: 'window.overlay',
  windowSetIgnoreMouseEvents: 'window.overlay',
  getDisplayInfo: 'display',
  autostartGet: 'autostart',
  autostartSet: 'autostart',
  playSound: 'audio',
  chatShareImage: 'chat.share',
  chatShareFile: 'chat.share',
  chatInsertDraft: 'chat.insert',
  chatGetActiveContext: 'chat.context',
})
