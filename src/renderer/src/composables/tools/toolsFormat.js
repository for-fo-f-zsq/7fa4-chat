export const STATUS_TEXT = {
  'not-installed': '未安装',
  downloading: '下载中',
  installed: '已安装',
  outdated: '有新版',
  delisted: '已下架',
}

export const FALLBACK_ICONS = {
  markdown: 'fas fa-file-lines',
  image: 'fas fa-image',
  graph_editor: 'fas fa-diagram-project',
  calculator: 'fas fa-calculator',
  math: 'fas fa-square-root-variable',
}

export const PERMISSION_LABELS = {
  // v2 细粒度权限
  'files.read': '读取本地文件（用户主动选择）',
  'files.write': '保存/写入本地文件',
  'clipboard.read': '读取剪贴板',
  'clipboard.write': '写入剪贴板',
  notify: '发送系统通知',
  'shell.open': '打开外部链接',
  'users.read': '读取只读用户名单快照',
  'chat.share': '分享图片/文件到聊天',
  'chat.insert': '向聊天输入框插入草稿',
  'chat.context': '读取当前会话上下文',
  'chat.action': '接收聊天消息操作',
  'window.overlay': '悬浮窗/置顶窗口控制',
  autostart: '随应用自启动',
  audio: '播放提示音',
  display: '读取屏幕信息',
  'tools.invoke': '调用其他工具',
  theme: '读取应用主题',
  storage: '使用隔离本地存储',
  logs: '写入诊断日志',
  window: '控制自身窗口标题与状态',
  // 历史兼容别名
  files: '文件读写（用户主动选择文件/保存位置）',
  clipboard: '剪贴板读写',
  notifications: '发送系统通知',
  links: '打开外部链接',
  'timer.float': '悬浮计时器窗口',
  'tools.call': '调用其他工具',
}

export function formatError(err) {
  if (!err) return '未知错误'
  if (typeof err === 'string') return err
  return err.message || String(err)
}

export function formatDateTime(raw) {
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return String(raw)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatLastCheckedAt(raw) {
  if (!raw) return ''
  const time = Date.parse(raw)
  if (Number.isNaN(time)) return ''
  const diff = Date.now() - time
  if (diff < 0) return formatDateTime(raw)
  if (diff < 60 * 1000) return '刚刚'
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`
  return formatDateTime(raw)
}

export function formatPermissionLabel(perm) {
  return PERMISSION_LABELS[perm] || String(perm)
}

export function formatPermissionSummary(tool) {
  const lines = []
  const perms = Array.isArray(tool?.permissions) ? tool.permissions : []
  if (perms.length) {
    lines.push('所需权限：' + perms.map(formatPermissionLabel).join('、'))
  } else {
    lines.push('所需权限：无特殊权限（仅主题与本地隔离存储）')
  }
  const domains = Array.isArray(tool?.network?.domains) ? tool.network.domains : []
  if (domains.length) {
    lines.push('允许联网域名：' + domains.join(', '))
  } else {
    lines.push('网络策略：完全离线（禁止联网）')
  }
  const cspFlags = []
  if (tool?.csp?.inlineScript) cspFlags.push('内联脚本')
  if (tool?.csp?.wasm) cspFlags.push('WebAssembly')
  if (Array.isArray(tool?.csp?.iframe) && tool.csp.iframe.length) cspFlags.push('嵌入 iframe')
  if (tool?.csp?.dataFont) cspFlags.push('data: 字体')
  if (cspFlags.length) lines.push('安全声明：' + cspFlags.join('、'))
  return lines.join('\n')
}

export function toolIcon(card) {
  return card?.icon || FALLBACK_ICONS[card?.id] || 'fas fa-puzzle-piece'
}

export function statusText(state) {
  return STATUS_TEXT[state] || state
}

export function progressPercent(card) {
  const progress = card.progress
  if (!progress) return 0
  if (progress.total > 0) {
    return Math.min(100, Math.max(0, Math.floor((progress.received / progress.total) * 100)))
  }
  if (progress.count > 0) {
    return Math.min(100, Math.max(0, Math.floor((progress.index / progress.count) * 100)))
  }
  return 0
}

export function progressFile(card) {
  const progress = card.progress
  if (!progress) return ''
  const base = progress.path ? String(progress.path).split(/[\\/]/).pop() : ''
  const label = base || '下载中'
  if (progress.count > 1) return `${label}（${progress.index}/${progress.count}）`
  return label
}
