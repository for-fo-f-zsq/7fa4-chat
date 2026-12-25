import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { buildInstalledCards, buildRemoteCards, filterAndSortCards } from '../tools/toolsCards.js'
import {
  formatDateTime,
  formatError,
  formatLastCheckedAt,
  formatPermissionLabel,
  formatPermissionSummary,
  progressFile,
  progressPercent,
  statusText,
  toolIcon,
} from '../tools/toolsFormat.js'
import { useToolsInstall } from '../tools/toolsInstall.js'
import {
  readInstalledCache,
  readLastCheckAt,
  readManifestCache,
  readToolsOrder,
  writeInstalledCache,
  writeLastCheckAt,
  writeManifestCache,
} from '../tools/toolsStorage.js'

export {
  formatPermissionLabel,
  formatPermissionSummary,
  progressFile,
  progressPercent,
  statusText,
  toolIcon,
}

const MANIFEST_AUTO_REFRESH_MS = 10 * 60 * 1000
const MANIFEST_MIN_REFRESH_GAP_MS = 30 * 1000
const MANIFEST_RETRY_MS = 60 * 1000
// 刷新按钮/自动刷新至少显示的时长：避免命中缓存时「刚点就结束」，让耗时观感稳定。
const MIN_LOADING_MS = 400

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
    buildRemoteCards({
      remoteTools: remoteTools.value,
      installedMap: installedMap.value,
      progressMap: progressMap.value,
      busyMap: busyMap.value,
      backgroundIds: backgroundIds.value,
      appVersion: appVersion.value,
    }),
  )

  const installedCards = computed(() =>
    buildInstalledCards({
      installedMap: installedMap.value,
      remoteById: remoteById.value,
      busyMap: busyMap.value,
      progressMap: progressMap.value,
      backgroundIds: backgroundIds.value,
      toolsOrder: toolsOrder.value,
    }),
  )

  const categories = computed(() => {
    const set = new Set()
    for (const c of remoteCards.value) {
      if (c.category) set.add(c.category)
    }
    return ['all', ...Array.from(set)]
  })

  const filteredCards = computed(() =>
    filterAndSortCards(remoteCards.value, {
      searchQuery: searchQuery.value,
      selectedCategory: selectedCategory.value,
      sortBy: sortBy.value,
    }),
  )

  const updatableCount = computed(() => installedCards.value.filter((c) => c.outdated).length)
  const updatedAtText = computed(() => formatDateTime(updatedAt.value))
  const manifestBuiltAtText = computed(() => formatDateTime(manifestBuiltAt.value))
  /** 最近一次「成功从商店拿到清单」的时间（无更新时也要给用户看）。 */
  const lastCheckedAtText = computed(() => formatLastCheckedAt(lastCheckedAt.value))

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

  const installActions = useToolsInstall({
    remoteCards,
    installedCards,
    busyMap,
    progressMap,
    actionError,
    toolsOrder,
    clearProgressSignature,
    refreshInstalled,
    refreshBackgroundTools,
    markChecked,
    onOpenTool,
  })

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
    load,
    refresh: load,
    refreshInstalled,
    refreshBackgroundTools,
    refreshSubmissions,
    checkUpdates,
    submitTool,
    dismissError,
    ...installActions,
  }
}
