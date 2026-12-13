import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { compareVersion } from '../../utils.js'
import { showConfirm } from '../useDialog.js'

const STATUS_TEXT = {
  'not-installed': '未安装',
  downloading: '下载中',
  installed: '已安装',
  outdated: '有新版',
  delisted: '已下架',
}

const FALLBACK_ICONS = {
  markdown: 'fas fa-file-lines',
  image: 'fas fa-image',
  graph_editor: 'fas fa-diagram-project',
  calculator: 'fas fa-calculator',
  math: 'fas fa-square-root-variable',
}

const PERMISSION_LABELS = {
  files: '文件读写（用户主动选择文件/保存位置）',
  clipboard: '剪贴板读写',
  notifications: '发送系统通知',
  links: '打开外部链接',
  'users.read': '读取只读用户名单快照',
  'chat.share': '分享图片到聊天',
  'tools.call': '调用其他工具',
}

const MANIFEST_CACHE_KEY = 'tools-manifest-cache-v1'
const INSTALLED_CACHE_KEY = 'tools-installed-cache-v1'
const TOOLS_ORDER_KEY = '7fa4_tools_order'
const LAST_CHECK_KEY = 'tools-last-check-v1'
const MANIFEST_AUTO_REFRESH_MS = 10 * 60 * 1000
const MANIFEST_MIN_REFRESH_GAP_MS = 30 * 1000
const MANIFEST_RETRY_MS = 60 * 1000
// 刷新按钮/自动刷新至少显示的时长：避免命中缓存时「刚点就结束」，让耗时观感稳定。
const MIN_LOADING_MS = 400

function readToolsOrder() {
  try {
    const raw = localStorage.getItem(TOOLS_ORDER_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : []
  } catch {
    return []
  }
}

function writeToolsOrder(ids) {
  try {
    if (!Array.isArray(ids)) return
    localStorage.setItem(TOOLS_ORDER_KEY, JSON.stringify(ids))
  } catch {
    /* ignore */
  }
}

function readManifestCache() {
  try {
    const raw = localStorage.getItem(MANIFEST_CACHE_KEY)
    if (!raw) return null
    const data = JSON.parse(raw)
    if (!data || !Array.isArray(data.tools)) return null
    return data
  } catch {
    return null
  }
}

function writeManifestCache(tools, at, builtAt) {
  try {
    localStorage.setItem(
      MANIFEST_CACHE_KEY,
      JSON.stringify({ updatedAt: at || '', manifestBuiltAt: builtAt || '', tools }),
    )
  } catch {
    /* ignore */
  }
}

function readLastCheckAt() {
  try {
    return localStorage.getItem(LAST_CHECK_KEY) || ''
  } catch {
    return ''
  }
}

function writeLastCheckAt(iso) {
  try {
    localStorage.setItem(LAST_CHECK_KEY, iso)
  } catch {
    /* ignore */
  }
}

function readInstalledCache() {
  try {
    const raw = localStorage.getItem(INSTALLED_CACHE_KEY)
    if (!raw) return {}
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    return data
  } catch {
    return {}
  }
}

function writeInstalledCache(installed) {
  try {
    if (!installed || typeof installed !== 'object' || Array.isArray(installed)) return
    localStorage.setItem(INSTALLED_CACHE_KEY, JSON.stringify(installed))
  } catch {
    /* ignore */
  }
}

function formatError(err) {
  if (!err) return '未知错误'
  if (typeof err === 'string') return err
  return err.message || String(err)
}

function formatDateTime(raw) {
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return String(raw)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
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

/**
 * 远端工具商店清单、本地安装状态（含本地导入）、下载进度、权限确认与开发者提交管理。
 * @param {(payload: object) => void} onOpenTool
 */
export function useToolsManager(onOpenTool) {
  const loading = ref(false)
  const loadError = ref('')
  const actionError = ref('')
  const remoteTools = ref([])
  const installedMap = ref(readInstalledCache())
  const backgroundIds = ref(new Set())
  const progressMap = ref({})
  const busyMap = ref({})
  const updatedAt = ref('')
  const manifestBuiltAt = ref('')
  const appVersion = ref('')
  const isCatalogCached = ref(false)
  const lastCheckedAt = ref(readLastCheckAt())

  // 商店筛选与排序
  const searchQuery = ref('')
  const selectedCategory = ref('all')
  const sortBy = ref('recommended')
  const detailTool = ref(null)
  const toolsOrder = ref(readToolsOrder())

  // 开发者提交记录
  const submissions = ref([])
  const submissionsLoading = ref(false)

  const cachedManifest = readManifestCache()
  if (cachedManifest) {
    remoteTools.value = cachedManifest.tools
    updatedAt.value = cachedManifest.updatedAt || ''
    manifestBuiltAt.value = cachedManifest.manifestBuiltAt || ''
    isCatalogCached.value = true
  }

  let manifestTimer = null
  let manifestRetryTimer = null
  let lastRefreshAt = 0
  // 单飞：同一时刻最多一个完整刷新在跑，重复触发复用同一个 Promise。
  let inflightRefresh = null
  let unsubscribeProgress = null
  let unsubscribeBg = null

  function pageVisible() {
    return typeof document === 'undefined' || document.visibilityState === 'visible'
  }

  /**
   * 自动刷新：与手动刷新走完全相同的「完整刷新」路径（用户要求新版本工具的全部刷新都等同于点一次完整刷新），
   * 只是额外受最小间隔约束，避免窗口聚焦/可见性变化时连续触发。
   */
  function autoRefresh() {
    if (!pageVisible() || inflightRefresh) return
    if (Date.now() - lastRefreshAt < MANIFEST_MIN_REFRESH_GAP_MS) return
    load({ auto: true })
  }

  function onVisibilityChange() {
    if (pageVisible()) autoRefresh()
  }

  function scheduleAutoRetry() {
    if (manifestRetryTimer || !pageVisible()) return
    manifestRetryTimer = setTimeout(() => {
      manifestRetryTimer = null
      load({ auto: true })
    }, MANIFEST_RETRY_MS)
  }

  function isBelowMinApp(tool) {
    if (!tool || !tool.minAppVersion || !appVersion.value) return false
    return compareVersion(appVersion.value, String(tool.minAppVersion)) < 0
  }

  const errorText = computed(() => loadError.value || actionError.value)
  const canRetry = computed(() => !!loadError.value)

  const remoteById = computed(() => {
    const map = {}
    for (const tool of remoteTools.value) {
      if (tool && tool.id) map[tool.id] = tool
    }
    return map
  })

  const remoteCards = computed(() =>
    remoteTools.value.map((tool) => {
      const installedInfo = installedMap.value[tool.id] || null
      const progress = progressMap.value[tool.id] || null
      const busy = busyMap.value[tool.id] || ''
      const outdated =
        !!installedInfo &&
        !!tool.version &&
        compareVersion(String(installedInfo.version || '0'), String(tool.version)) < 0
      let state = 'installed'
      if (progress) state = 'downloading'
      else if (!installedInfo) state = 'not-installed'
      else if (outdated) state = 'outdated'
      const authorUid = Number(tool.author ?? installedInfo?.author ?? 0)
      return {
        ...tool,
        raw: tool,
        installedInfo,
        progress,
        busy,
        outdated,
        blocked: isBelowMinApp(tool),
        state,
        isOfficial: authorUid === 991 || tool.isOfficial === true,
        source: installedInfo?.source || 'store',
        isRunningBackground: backgroundIds.value.has(tool.id),
      }
    }),
  )

  /** 所有已安装工具（合并商店 + 本地导入），按用户自定义顺序排序，新装工具排在末尾 */
  const installedCards = computed(() => {
    const out = []
    for (const [id, info] of Object.entries(installedMap.value || {})) {
      if (!info) continue
      const storeTool = remoteById.value[id] || null
      const busy = busyMap.value[id] || ''
      const progress = progressMap.value[id] || null
      const outdated =
        !!storeTool?.version &&
        compareVersion(String(info.version || '0'), String(storeTool.version)) < 0
      // 商店下架后本地仍安装：catalog 里没有该 id，但文件与授权都还在（可打开/卸载，不参与更新）
      const delisted = (info.source || 'store') === 'store' && !storeTool
      const authorUid = Number(info.author ?? storeTool?.author ?? 0)
      out.push({
        id,
        name: info.name || storeTool?.name || id,
        desc: info.description || info.summary || storeTool?.summary || storeTool?.description || storeTool?.desc || '',
        icon: info.icon || storeTool?.icon || '',
        category: info.category || storeTool?.category || 'other',
        version: info.version || '0.0.0',
        storeVersion: storeTool?.version || '',
        author: authorUid,
        authorName: info.authorName || storeTool?.authorName || (authorUid === 991 ? '官方' : authorUid ? `UID ${authorUid}` : '本地'),
        isOfficial: authorUid === 991 || storeTool?.isOfficial === true,
        source: info.source || 'store',
        permissions: Array.isArray(info.permissions) ? info.permissions : (storeTool?.permissions || []),
        network: info.network || storeTool?.network || null,
        csp: info.csp || storeTool?.csp || null,
        entry: info.entry || storeTool?.entry || 'index.html',
        size: info.size || storeTool?.size || 0,
        downloads: storeTool?.downloads || 0,
        installedInfo: info,
        raw: storeTool || { ...info, id },
        storeTool,
        outdated,
        delisted,
        progress,
        busy,
        state: progress ? 'downloading' : outdated ? 'outdated' : delisted ? 'delisted' : 'installed',
        isRunningBackground: backgroundIds.value.has(id),
      })
    }
    const orderIdx = new Map(toolsOrder.value.map((id, idx) => [id, idx]))
    out.sort((a, b) => {
      const ia = orderIdx.has(a.id) ? orderIdx.get(a.id) : Infinity
      const ib = orderIdx.has(b.id) ? orderIdx.get(b.id) : Infinity
      if (ia !== ib) return ia - ib
      return 0
    })
    return out
  })

  function reorderInstalledTools(fromId, toId, pos = 'before') {
    if (!fromId || !toId || fromId === toId) return
    const ids = installedCards.value.map((c) => c.id)
    const fromIdx = ids.indexOf(fromId)
    if (fromIdx < 0 || !ids.includes(toId)) return
    const [moved] = ids.splice(fromIdx, 1)
    let insertIdx = ids.indexOf(toId)
    if (insertIdx < 0) return
    if (pos === 'after') insertIdx += 1
    ids.splice(insertIdx, 0, moved)
    toolsOrder.value = ids
    writeToolsOrder(ids)
  }

  const categories = computed(() => {
    const set = new Set()
    for (const c of remoteCards.value) {
      if (c.category) set.add(c.category)
    }
    return ['all', ...Array.from(set)]
  })

  const filteredCards = computed(() => {
    const q = searchQuery.value.trim().toLowerCase()
    const cat = selectedCategory.value
    const filtered = remoteCards.value.filter((c) => {
      if (cat && cat !== 'all' && c.category !== cat) return false
      if (!q) return true
      const hay = [c.id, c.name, c.summary, c.description, c.desc, c.authorName].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(q)
    })
    if (sortBy.value === 'downloads') {
      filtered.sort((a, b) => (Number(b.downloads) || 0) - (Number(a.downloads) || 0))
    } else if (sortBy.value === 'recent') {
      filtered.sort((a, b) => {
        const ta = Date.parse(a.updatedAt || a.publishedAt || a.createdAt || 0) || 0
        const tb = Date.parse(b.updatedAt || b.publishedAt || b.createdAt || 0) || 0
        if (tb !== ta) return tb - ta
        return (Number(b.downloads) || 0) - (Number(a.downloads) || 0)
      })
    } else {
      // recommended: 官方与已安装优先，其次按下载量
      filtered.sort((a, b) => {
        const scoreA = (a.isOfficial ? 2 : 0) + (a.installedInfo ? 1 : 0)
        const scoreB = (b.isOfficial ? 2 : 0) + (b.installedInfo ? 1 : 0)
        if (scoreB !== scoreA) return scoreB - scoreA
        return (Number(b.downloads) || 0) - (Number(a.downloads) || 0)
      })
    }
    return filtered
  })

  const updatableCount = computed(() => installedCards.value.filter((c) => c.outdated).length)
  const updatedAtText = computed(() => formatDateTime(updatedAt.value))
  const manifestBuiltAtText = computed(() => formatDateTime(manifestBuiltAt.value))

  /** 最近一次「成功从商店拿到清单」的时间（无更新时也要给用户看）。 */
  const lastCheckedAtText = computed(() => {
    if (!lastCheckedAt.value) return ''
    const time = Date.parse(lastCheckedAt.value)
    if (Number.isNaN(time)) return ''
    const diff = Date.now() - time
    if (diff < 0) return formatDateTime(lastCheckedAt.value)
    if (diff < 60 * 1000) return '刚刚'
    if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`
    if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`
    return formatDateTime(lastCheckedAt.value)
  })

  function markChecked() {
    const iso = new Date().toISOString()
    lastCheckedAt.value = iso
    writeLastCheckAt(iso)
  }

  // 同一工具的下载进度事件可能被宿主重复投递（同一帧多次/重连补发），
  // 记录上一帧签名做去重，避免无意义的响应式更新与进度抖动。
  const progressSignatures = new Map()

  function clearProgressSignature(id) {
    progressSignatures.delete(id)
  }

  function handleProgress(evt) {
    if (!evt || !evt.id) return
    if (evt.phase && evt.phase !== 'download') return
    const next = {
      phase: evt.phase || 'download',
      index: Number(evt.index) || 0,
      count: Number(evt.count) || 0,
      path: typeof evt.path === 'string' ? evt.path : '',
      received: Number(evt.received) || 0,
      total: Number(evt.total) || 0,
    }
    const signature = `${next.phase}|${next.index}|${next.count}|${next.path}|${next.received}|${next.total}`
    if (progressSignatures.get(evt.id) === signature) return
    progressSignatures.set(evt.id, signature)
    progressMap.value[evt.id] = next
  }

  async function refreshBackgroundTools() {
    const api = window.api || {}
    if (typeof api.listBackgroundTools !== 'function') return
    try {
      const res = await api.listBackgroundTools()
      const ids = Array.isArray(res?.ids) ? res.ids : Array.isArray(res) ? res : []
      backgroundIds.value = new Set(ids)
    } catch {
      /* ignore */
    }
  }

  /**
   * 唯一的刷新入口：完整刷新。
   * - 手动刷新、自动刷新（定时器/可见性/聚焦/失败重试）都走这里，行为完全一致；
   * - 单飞：刷新进行中再次触发不会并发拉取，也不会出现「后发起的刷新结果覆盖先前的」；
   * - 返回同一个 Promise，调用方可以 await 到本次完整刷新的结束。
   */
  function load(options = {}) {
    const auto = options?.auto === true
    if (inflightRefresh) return inflightRefresh
    inflightRefresh = runRefresh(auto).finally(() => {
      inflightRefresh = null
    })
    return inflightRefresh
  }

  async function runRefresh(auto) {
    const startedAt = Date.now()
    loading.value = true
    if (!auto) {
      loadError.value = ''
      actionError.value = ''
    }
    const api = window.api || {}
    const errors = []

    const unsupported = () => Promise.reject(new Error('当前客户端不支持远端工具，请更新应用'))

    const versionTask = (async () => {
      try {
        if (typeof api.getVersion === 'function') {
          const value = await api.getVersion()
          if (typeof value === 'string') appVersion.value = value
        }
      } catch {
        /* ignore */
      }
    })()

    const manifestTask = (async () => {
      try {
        const res =
          typeof api.fetchToolsManifest === 'function'
            ? await api.fetchToolsManifest()
            : await unsupported()
        if (res && res.success) {
          remoteTools.value = Array.isArray(res.tools) ? res.tools : []
          manifestBuiltAt.value = res.updatedAt || ''
          updatedAt.value = new Date().toISOString()
          isCatalogCached.value = !!res.cached
          if (!res.cached) {
            writeManifestCache(remoteTools.value, updatedAt.value, manifestBuiltAt.value)
            markChecked()
          }
        } else {
          errors.push(`获取工具商店目录失败：${(res && res.error) || '未知错误'}`)
        }
      } catch (err) {
        errors.push(`获取工具商店目录失败：${formatError(err)}`)
      }
    })()

    const installedTask = (async () => {
      try {
        const res =
          typeof api.listInstalledTools === 'function'
            ? await api.listInstalledTools()
            : await unsupported()
        if (res && res.success) {
          const next = res.installed || {}
          installedMap.value = next
          writeInstalledCache(next)
        } else {
          errors.push(`获取已安装工具失败：${(res && res.error) || '未知错误'}`)
        }
      } catch (err) {
        errors.push(`获取已安装工具失败：${formatError(err)}`)
      }
    })()

    await Promise.allSettled([versionTask, manifestTask, installedTask, refreshBackgroundTools()])

    // 至少转一小会儿：命中服务端/网络缓存时避免「刚点就结束」，让刷新耗时的观感稳定。
    const remain = MIN_LOADING_MS - (Date.now() - startedAt)
    if (remain > 0) await new Promise((resolve) => setTimeout(resolve, remain))

    lastRefreshAt = Date.now()
    loading.value = false
    if (errors.length) {
      loadError.value = errors.join('；')
      scheduleAutoRetry()
    } else {
      loadError.value = ''
    }
  }

  async function refreshInstalled() {
    const api = window.api || {}
    if (typeof api.listInstalledTools !== 'function') return
    try {
      const res = await api.listInstalledTools()
      if (res && res.success) {
        const next = res.installed || {}
        installedMap.value = next
        writeInstalledCache(next)
      }
    } catch (err) {
      console.warn('[tools-view] 刷新已安装工具失败:', err)
    }
  }

  /** 权限名归一：去空白并转小写，用于新旧权限集合比较。 */
  function normalizePermissionKey(permission) {
    return String(permission || '').trim().toLowerCase()
  }

  /** 归一权限列表：去空、去重，保留清单里的原始写法。 */
  function normalizePermissionList(list) {
    const out = []
    const seen = new Set()
    for (const item of Array.isArray(list) ? list : []) {
      const value = String(item || '').trim()
      const key = normalizePermissionKey(value)
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(value)
    }
    return out
  }

  /** 本次安装/更新新增的权限（大小写不敏感去重）。 */
  function addedPermissions(tool, prevPermissions = []) {
    const prevSet = new Set(normalizePermissionList(prevPermissions).map(normalizePermissionKey))
    return normalizePermissionList(tool?.permissions).filter((p) => !prevSet.has(normalizePermissionKey(p)))
  }

  /**
   * 传给宿主的完整授权集：旧授权 + 新声明权限。
   * 必须显式传参，否则宿主只保留旧授权里仍被声明的权限，新增权限会静默丢失。
   */
  function grantedPermissionList(prevPermissions, declaredPermissions) {
    return normalizePermissionList([...normalizePermissionList(prevPermissions), ...normalizePermissionList(declaredPermissions)])
  }

  async function confirmToolPermissions(tool, isUpdate = false, prevPermissions = []) {
    const nextPerms = normalizePermissionList(tool?.permissions)
    const added = addedPermissions(tool, prevPermissions)
    if (isUpdate && added.length === 0) return true
    if (!isUpdate && nextPerms.length === 0) return true
    const title = isUpdate ? `更新「${tool.name || tool.id}」新增权限确认` : `安装「${tool.name || tool.id}」`
    const summary = formatPermissionSummary(tool)
    const msg = isUpdate
      ? `新版本新增以下权限：\n${added.map(formatPermissionLabel).join('、')}\n\n${summary}\n\n确认授予并继续更新吗？`
      : `${summary}\n\n确认安装该工具吗？`
    return await showConfirm({
      title,
      message: msg,
      confirmText: isUpdate ? '同意并更新' : '安装',
    })
  }

  async function installTool(card) {
    const api = window.api || {}
    if (typeof api.installTool !== 'function') {
      actionError.value = '当前客户端不支持安装远端工具，请更新应用'
      return
    }
    const rawTool = card.storeTool || card.raw || card
    const meta = JSON.parse(JSON.stringify(rawTool))
    const name = meta.name || meta.id
    if (busyMap.value[meta.id]) return
    const isUpdate = card.state === 'outdated' || card.outdated
    const prevPerms = normalizePermissionList(
      card.installedInfo?.grantedPermissions || card.installedInfo?.permissions || [],
    )
    const confirmed = await confirmToolPermissions(meta, isUpdate, prevPerms)
    if (!confirmed) return

    busyMap.value[meta.id] = 'install'
    actionError.value = ''
    try {
      const granted = grantedPermissionList(prevPerms, meta.permissions)
      const res =
        isUpdate && typeof api.updateTool === 'function'
          ? await api.updateTool(meta.id, granted)
          : await api.installTool(meta)
      if (!res || !res.success) throw new Error((res && res.error) || '安装失败')
      await refreshInstalled()
    } catch (err) {
      actionError.value = `${isUpdate ? '更新' : '安装'}「${name}」失败：${formatError(err)}`
    } finally {
      delete busyMap.value[meta.id]
      delete progressMap.value[meta.id]
      clearProgressSignature(meta.id)
    }
  }

  async function removeTool(card, options = {}) {
    const api = window.api || {}
    if (typeof api.removeTool !== 'function') {
      actionError.value = '当前客户端不支持卸载远端工具，请更新应用'
      return
    }
    if (busyMap.value[card.id]) return
    const name = card.name || card.id
    let deleteData = !!options.deleteData
    if (!options.skipConfirm) {
      const ok = await showConfirm({
        title: '卸载工具',
        message: `确定卸载「${name}」吗？卸载后默认保留工具本地数据，可随时重新安装。`,
        confirmText: '卸载',
        danger: true,
      })
      if (!ok) return
    }
    if (busyMap.value[card.id]) return
    busyMap.value[card.id] = 'remove'
    actionError.value = ''
    try {
      const res = await api.removeTool(card.id, deleteData)
      if (!res || !res.success) throw new Error((res && res.error) || '卸载失败')
      await refreshInstalled()
      await refreshBackgroundTools()
    } catch (err) {
      actionError.value = `卸载「${name}」失败：${formatError(err)}`
    } finally {
      delete busyMap.value[card.id]
    }
  }

  async function stopBackground(card) {
    const api = window.api || {}
    if (typeof api.stopBackgroundTool !== 'function') return
    try {
      await api.stopBackgroundTool(card.id)
      await refreshBackgroundTools()
    } catch (err) {
      actionError.value = `停止「${card.name || card.id}」失败：${formatError(err)}`
    }
  }

  async function openRemote(card) {
    const api = window.api || {}
    if (typeof api.getToolEntryUrl !== 'function') {
      actionError.value = '当前客户端不支持打开远端工具，请更新应用'
      return
    }
    if (busyMap.value[card.id]) return
    busyMap.value[card.id] = 'open'
    actionError.value = ''
    try {
      const res = await api.getToolEntryUrl(card.id, card.entry)
      if (!res || !res.success || !res.url) throw new Error((res && res.error) || '无法获取工具入口地址')
      const payload = {
        id: card.id,
        url: res.url,
        name: card.name || card.id,
        version: card.version || '',
      }
      if (typeof api.openToolWindow === 'function') {
        const winRes = await api.openToolWindow(payload)
        if (winRes && winRes.success === false) {
          throw new Error(winRes.error || '无法打开工具窗口')
        }
        return
      }
      onOpenTool?.({
        remote: true,
        ...payload,
      })
    } catch (err) {
      actionError.value = `打开「${card.name || card.id}」失败：${formatError(err)}`
    } finally {
      delete busyMap.value[card.id]
    }
  }

  async function importLocalTool() {
    const api = window.api || {}
    if (typeof api.importLocalTool !== 'function') {
      actionError.value = '当前客户端不支持导入本地工具包'
      return null
    }
    actionError.value = ''
    try {
      const res = await api.importLocalTool()
      if (!res) return null
      if (res.canceled) return res
      if (!res.success) throw new Error(res.error || '导入失败')
      await refreshInstalled()
      return res
    } catch (err) {
      actionError.value = `导入本地工具包失败：${formatError(err)}`
      return { success: false, error: formatError(err) }
    }
  }

  async function refreshSubmissions() {
    const api = window.api || {}
    if (typeof api.myToolSubmissions !== 'function') return
    submissionsLoading.value = true
    try {
      const res = await api.myToolSubmissions()
      if (res && res.success) {
        submissions.value = Array.isArray(res.items) ? res.items : Array.isArray(res.submissions) ? res.submissions : []
      }
    } catch {
      /* ignore */
    } finally {
      submissionsLoading.value = false
    }
  }

  async function submitTool(id, isUpdate = false) {
    const api = window.api || {}
    const fn = isUpdate && typeof api.updateRemoteTool === 'function' ? api.updateRemoteTool : api.submitTool
    if (typeof fn !== 'function') return { success: false, error: '当前客户端不支持提交工具' }
    actionError.value = ''
    try {
      const res = isUpdate && fn === api.updateRemoteTool ? await fn(id) : await fn(id, isUpdate)
      if (!res || !res.success) throw new Error((res && res.error) || '提交失败')
      await refreshSubmissions()
      return res
    } catch (err) {
      const msg = formatError(err)
      actionError.value = `${isUpdate ? '提交更新' : '审核发布'}失败：${msg}`
      return { success: false, error: msg }
    }
  }

  const batchRunning = ref(false)
  const batchDone = ref(0)
  const batchTotal = ref(0)
  const batchTargets = computed(() =>
    remoteCards.value.filter(
      (card) => !card.blocked && (card.state === 'not-installed' || card.state === 'outdated'),
    ),
  )
  const batchUpdateTargets = computed(() => installedCards.value.filter((c) => c.outdated))
  const batchDownloadCount = computed(
    () => batchTargets.value.filter((card) => card.state === 'not-installed').length,
  )
  const batchUpdateCount = computed(
    () => batchTargets.value.filter((card) => card.state === 'outdated').length,
  )
  const batchActionable = computed(() => !batchRunning.value && batchTargets.value.length > 0)
  const batchLabel = computed(() => {
    if (batchRunning.value) return `处理中 ${batchDone.value}/${batchTotal.value}`
    return batchUpdateCount.value > 0 ? '全部更新' : '全部下载'
  })
  const batchTitle = computed(() => {
    const parts = []
    if (batchUpdateCount.value > 0) parts.push(`${batchUpdateCount.value} 个可更新`)
    if (batchDownloadCount.value > 0) parts.push(`${batchDownloadCount.value} 个未安装`)
    return parts.length ? `一次性处理 ${parts.join('、')}` : ''
  })

  async function batchInstall(modeOrOnlyUpdates = false) {
    const api = window.api || {}
    if (typeof api.installTool !== 'function') {
      actionError.value = '当前客户端不支持安装远端工具，请更新应用'
      return
    }
    if (batchRunning.value) return
    let targets
    if (modeOrOnlyUpdates === true || modeOrOnlyUpdates === 'update') {
      targets = batchUpdateTargets.value.slice()
    } else if (modeOrOnlyUpdates === 'download') {
      targets = batchTargets.value.filter((c) => c.state === 'not-installed').slice()
    } else {
      targets = batchTargets.value.slice()
    }
    if (!targets.length) return
    batchRunning.value = true
    batchDone.value = 0
    batchTotal.value = targets.length
    actionError.value = ''
    for (const card of targets) {
      busyMap.value[card.id] = 'install'
    }
    const failed = []

    // 新安装：安装前聚合展示所有目标工具申请的权限（与单装行为一致）；
    // 更新：循环内逐个复用单更的「新增权限」确认，拒绝时只跳过该工具，不整批失败。
    const installPlans = targets
      .filter((card) => !(card.state === 'outdated' || card.outdated))
      .map((card) => {
        const meta = JSON.parse(JSON.stringify(card.storeTool || card.raw || card))
        return { card, meta, added: normalizePermissionList(meta.permissions) }
      })
      .filter((plan) => plan.added.length > 0)
    const skippedInstallIds = new Set()
    if (installPlans.length === 1) {
      // 只有一个待装工具时复用单装确认，文案与行为完全一致。
      const only = installPlans[0]
      const confirmed = await confirmToolPermissions(only.meta, false, [])
      if (!confirmed) skippedInstallIds.add(only.card.id)
    } else if (installPlans.length > 1) {
      const confirmed = await showConfirm({
        title: `安装 ${installPlans.length} 个工具前确认权限`,
        message: `以下工具申请了权限：\n${installPlans
          .map(
            (plan) =>
              `「${plan.card.name || plan.card.id}」：${plan.added.map(formatPermissionLabel).join('、')}`,
          )
          .join('\n')}\n\n同意授予并继续安装吗？拒绝则跳过这些工具，其余工具照常处理。`,
        confirmText: '同意并安装',
      })
      if (!confirmed) {
        for (const plan of installPlans) skippedInstallIds.add(plan.card.id)
      }
    }

    for (const card of targets) {
      try {
        const meta = JSON.parse(JSON.stringify(card.storeTool || card.raw || card))
        const isUpdate = card.state === 'outdated' || card.outdated
        const prevPerms = normalizePermissionList(
          card.installedInfo?.grantedPermissions || card.installedInfo?.permissions || [],
        )
        if (!isUpdate && skippedInstallIds.has(card.id)) {
          failed.push(`${card.name || card.id}：授权未确认，已跳过`)
          continue
        }
        if (isUpdate) {
          const ok = await confirmToolPermissions(meta, true, prevPerms)
          if (!ok) {
            failed.push(`${card.name || card.id}：新增权限未确认，已跳过`)
            continue
          }
        }
        const granted = grantedPermissionList(prevPerms, meta.permissions)
        const res =
          isUpdate && typeof api.updateTool === 'function'
            ? await api.updateTool(meta.id, granted)
            : await api.installTool(meta)
        if (!res || !res.success) throw new Error((res && res.error) || '安装失败')
        await refreshInstalled()
      } catch (err) {
        failed.push(`${card.name || card.id}：${formatError(err)}`)
      } finally {
        delete busyMap.value[card.id]
        delete progressMap.value[card.id]
        clearProgressSignature(card.id)
        batchDone.value += 1
      }
    }
    batchRunning.value = false
    if (failed.length) actionError.value = `批量处理完成，${failed.length} 个未处理 —— ${failed.join('；')}`
  }

  /** 单个工具更新：新增权限必须确认后，把完整授权集显式传给宿主（避免静默扩权）。 */
  async function updateTool(card) {
    const api = window.api || {}
    if (typeof api.updateTool !== 'function') {
      actionError.value = '当前客户端不支持更新远端工具，请更新应用'
      return
    }
    if (!card || busyMap.value[card.id]) return
    const meta = card.storeTool || card.raw || { ...card, id: card.id }
    const prevPerms = normalizePermissionList(
      card.installedInfo?.grantedPermissions || card.installedInfo?.permissions || [],
    )
    const confirmed = await confirmToolPermissions(meta, true, prevPerms)
    if (!confirmed) return
    busyMap.value[card.id] = 'install'
    actionError.value = ''
    try {
      const granted = grantedPermissionList(prevPerms, meta.permissions)
      const res = await api.updateTool(card.id, granted)
      if (!res || !res.success) throw new Error((res && res.error) || '更新失败')
      await refreshInstalled()
      markChecked()
    } catch (err) {
      actionError.value = `更新「${card.name || card.id}」失败：${formatError(err)}`
    } finally {
      delete busyMap.value[card.id]
      delete progressMap.value[card.id]
      clearProgressSignature(card.id)
    }
  }

  /** 全部更新：先走宿主批量接口；新增权限的工具单独确认后再逐个更新。 */
  async function updateAll() {
    const api = window.api || {}
    if (typeof api.updateAllTools !== 'function') {
      actionError.value = '当前客户端不支持批量更新，请更新应用'
      return
    }
    if (batchRunning.value) return
    const targets = installedCards.value.filter((c) => c.outdated)
    if (!targets.length) return
    actionError.value = ''
    batchRunning.value = true
    let payload = null
    try {
      payload = await api.updateAllTools()
    } catch (err) {
      actionError.value = `全部更新失败：${formatError(err)}`
      batchRunning.value = false
      return
    }
    if (!payload || payload.success === false) {
      actionError.value = `全部更新失败：${(payload && payload.error) || '未知错误'}`
      batchRunning.value = false
      return
    }
    const results = Array.isArray(payload.results) ? payload.results : []
    const needConfirm = results.filter((r) => r && r.success === false && r.needsPermissionConfirm)
    const failed = results
      .filter((r) => r && r.success === false && !r.needsPermissionConfirm)
      .map((r) => `${r.id}：${r.error || '更新失败'}`)

    if (needConfirm.length) {
      const lines = needConfirm.map((r) => {
        const card = installedCards.value.find((c) => c.id === r.id)
        const names = (Array.isArray(r.newPermissions) ? r.newPermissions : [])
          .map(formatPermissionLabel)
          .join('、')
        return `「${card?.name || r.id}」新增：${names || '未知权限'}`
      })
      const confirmed = await showConfirm({
        title: '更新全部工具',
        message: `以下工具的新版本申请了新增权限：\n${lines.join('\n')}\n\n同意授予并更新这些工具吗？拒绝则只更新其余工具。`,
        confirmText: '同意并更新',
      })
      for (const r of needConfirm) {
        if (!confirmed) {
          failed.push(`${r.id}：新增权限未确认，已跳过`)
          continue
        }
        const card = installedCards.value.find((c) => c.id === r.id)
        try {
          const granted = Array.from(
            new Set([
              ...(card?.installedInfo?.grantedPermissions || card?.installedInfo?.permissions || []),
              ...(Array.isArray(r.newPermissions) ? r.newPermissions : []),
            ]),
          )
          const res = await api.updateTool(r.id, granted)
          if (!res || !res.success) throw new Error((res && res.error) || '更新失败')
        } catch (err) {
          failed.push(`${card?.name || r.id}：${formatError(err)}`)
        }
      }
    }

    try {
      await refreshInstalled()
    } finally {
      batchRunning.value = false
      markChecked()
    }
    if (failed.length) {
      actionError.value = `全部更新完成，${failed.length} 个未更新 —— ${failed.join('；')}`
    }
  }

  /** 「检查更新」= 重新拉清单（静默失败不弹窗，但错误进 errorText）。 */
  async function checkUpdates() {
    await load()
  }

  function dismissError() {
    actionError.value = ''
  }

  onMounted(() => {
    const api = window.api || {}
    if (typeof api.onToolProgress === 'function') {
      try {
        const unsubscribe = api.onToolProgress(handleProgress)
        if (typeof unsubscribe === 'function') unsubscribeProgress = unsubscribe
      } catch (err) {
        console.warn('[tools-view] 订阅下载进度失败:', err)
      }
    }
    if (typeof api.onToolsBackgroundChanged === 'function') {
      try {
        const unsub = api.onToolsBackgroundChanged(() => refreshBackgroundTools())
        if (typeof unsub === 'function') unsubscribeBg = unsub
      } catch {}
    }
    load()
    // 定时自动刷新与手动刷新走同一条完整刷新路径；可见性/聚焦变化同样触发完整刷新（有最小间隔）。
    manifestTimer = setInterval(() => {
      if (pageVisible()) load({ auto: true })
    }, MANIFEST_AUTO_REFRESH_MS)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', autoRefresh)
  })

  onBeforeUnmount(() => {
    if (manifestTimer) {
      clearInterval(manifestTimer)
      manifestTimer = null
    }
    if (manifestRetryTimer) {
      clearTimeout(manifestRetryTimer)
      manifestRetryTimer = null
    }
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('focus', autoRefresh)
    if (typeof unsubscribeProgress === 'function') {
      try { unsubscribeProgress() } catch {}
    }
    unsubscribeProgress = null
    if (typeof unsubscribeBg === 'function') {
      try { unsubscribeBg() } catch {}
    }
    unsubscribeBg = null
    const api = window.api || {}
    if (typeof api.offToolProgress === 'function') {
      try { api.offToolProgress(handleProgress) } catch {}
    }
  })

  return {
    loading,
    errorText,
    canRetry,
    remoteCards,
    installedCards,
    filteredCards,
    categories,
    searchQuery,
    selectedCategory,
    sortBy,
    detailTool,
    isCatalogCached,
    updatableCount,
    lastCheckedAtText,
    submissions,
    submissionsLoading,
    updatedAtText,
    manifestBuiltAtText,
    batchRunning,
    batchDone,
    batchTotal,
    batchDownloadCount,
    batchUpdateCount,
    batchActionable,
    batchLabel,
    batchTitle,
    load,
    refresh: load,
    refreshInstalled,
    refreshBackgroundTools,
    refreshSubmissions,
    installTool,
    updateTool,
    updateAll,
    checkUpdates,
    removeTool,
    stopBackground,
    openRemote,
    importLocalTool,
    submitTool,
    batchInstall,
    reorderInstalledTools,
    dismissError,
  }
}
