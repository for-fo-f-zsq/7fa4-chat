import { compareVersion } from '../../utils.js'

export function isBelowMinApp(tool, appVersion) {
  if (!tool || !tool.minAppVersion || !appVersion) return false
  return compareVersion(appVersion, String(tool.minAppVersion)) < 0
}

export function buildRemoteCards({ remoteTools, installedMap, progressMap, busyMap, backgroundIds, appVersion }) {
  return remoteTools.map((tool) => {
    const installedInfo = installedMap[tool.id] || null
    const progress = progressMap[tool.id] || null
    const busy = busyMap[tool.id] || ''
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
      blocked: isBelowMinApp(tool, appVersion),
      state,
      isOfficial: authorUid === 991 || tool.isOfficial === true,
      source: installedInfo?.source || 'store',
      isRunningBackground: backgroundIds.has(tool.id),
    }
  })
}

/** 所有已安装工具（合并商店 + 本地导入），按用户自定义顺序排序，新装工具排在末尾 */
export function buildInstalledCards({ installedMap, remoteById, busyMap, progressMap, backgroundIds, toolsOrder }) {
  const out = []
  for (const [id, info] of Object.entries(installedMap || {})) {
    if (!info) continue
    const storeTool = remoteById[id] || null
    const busy = busyMap[id] || ''
    const progress = progressMap[id] || null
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
      isRunningBackground: backgroundIds.has(id),
    })
  }
  const orderIdx = new Map(toolsOrder.map((id, idx) => [id, idx]))
  out.sort((a, b) => {
    const ia = orderIdx.has(a.id) ? orderIdx.get(a.id) : Infinity
    const ib = orderIdx.has(b.id) ? orderIdx.get(b.id) : Infinity
    if (ia !== ib) return ia - ib
    return 0
  })
  return out
}

export function filterAndSortCards(cards, { searchQuery, selectedCategory, sortBy }) {
  const q = searchQuery.trim().toLowerCase()
  const cat = selectedCategory
  const filtered = cards.filter((c) => {
    if (cat && cat !== 'all' && c.category !== cat) return false
    if (!q) return true
    const hay = [c.id, c.name, c.summary, c.description, c.desc, c.authorName].filter(Boolean).join(' ').toLowerCase()
    return hay.includes(q)
  })
  if (sortBy === 'downloads') {
    filtered.sort((a, b) => (Number(b.downloads) || 0) - (Number(a.downloads) || 0))
  } else if (sortBy === 'recent') {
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
}
