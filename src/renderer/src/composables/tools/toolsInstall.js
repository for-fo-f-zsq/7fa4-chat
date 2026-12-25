import { computed, ref } from 'vue'
import { showConfirm } from '../useDialog.js'
import { formatError, formatPermissionLabel, formatPermissionSummary } from './toolsFormat.js'
import { writeToolsOrder } from './toolsStorage.js'

/** 权限名归一：去空白并转小写，用于新旧权限集合比较。 */
function normalizePermissionKey(permission) {
  return String(permission || '').trim().toLowerCase()
}

/** 归一权限列表：去空、去重，保留清单里的原始写法。 */
export function normalizePermissionList(list) {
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
export function addedPermissions(tool, prevPermissions = []) {
  const prevSet = new Set(normalizePermissionList(prevPermissions).map(normalizePermissionKey))
  return normalizePermissionList(tool?.permissions).filter((p) => !prevSet.has(normalizePermissionKey(p)))
}

/**
 * 传给宿主的完整授权集：旧授权 + 新声明权限。
 * 必须显式传参，否则宿主只保留旧授权里仍被声明的权限，新增权限会静默丢失。
 */
export function grantedPermissionList(prevPermissions, declaredPermissions) {
  return normalizePermissionList([...normalizePermissionList(prevPermissions), ...normalizePermissionList(declaredPermissions)])
}

export async function confirmToolPermissions(tool, isUpdate = false, prevPermissions = []) {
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

export function reorderToolIds(currentIds, fromId, toId, pos = 'before') {
  if (!fromId || !toId || fromId === toId) return null
  const ids = currentIds.slice()
  const fromIdx = ids.indexOf(fromId)
  if (fromIdx < 0 || !ids.includes(toId)) return null
  const [moved] = ids.splice(fromIdx, 1)
  let insertIdx = ids.indexOf(toId)
  if (insertIdx < 0) return null
  if (pos === 'after') insertIdx += 1
  ids.splice(insertIdx, 0, moved)
  return ids
}

export function useToolsInstall({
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
}) {
  function clearInstallState(id) {
    delete busyMap.value[id]
    delete progressMap.value[id]
    clearProgressSignature(id)
  }

  function reorderInstalledTools(fromId, toId, pos = 'before') {
    const next = reorderToolIds(installedCards.value.map((c) => c.id), fromId, toId, pos)
    if (!next) return
    toolsOrder.value = next
    writeToolsOrder(next)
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
      clearInstallState(meta.id)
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
    const deleteData = !!options.deleteData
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
        clearInstallState(card.id)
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
      clearInstallState(card.id)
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

  return {
    batchRunning,
    batchDone,
    batchTotal,
    batchDownloadCount,
    batchUpdateCount,
    batchActionable,
    batchLabel,
    batchTitle,
    installTool,
    updateTool,
    updateAll,
    removeTool,
    stopBackground,
    openRemote,
    importLocalTool,
    batchInstall,
    reorderInstalledTools,
  }
}
