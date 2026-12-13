import { onMounted, ref } from 'vue'
import { store } from '../../store.js'
import { showAlert, showConfirm } from '../useDialog.js'
import { showToast } from '../useToast.js'

/**
 * 设置面板的数据备份、恢复与缓存清理逻辑。
 * @param {() => object|undefined} getSetting
 * @param {(patch: object) => void} onSettingChange
 * @param {boolean} isWeb
 */
const TOOL_DRAFT_PREFIX = '7fa4_tool_draft:'

function utf8ByteLength(text) {
  const s = String(text || '')
  try {
    return new TextEncoder().encode(s).length
  } catch {
    return s.length * 2
  }
}

function measureLocalToolDrafts() {
  let bytes = 0
  let count = 0
  try {
    if (typeof localStorage === 'undefined') return { bytes: 0, count: 0 }
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(TOOL_DRAFT_PREFIX)) {
        bytes += utf8ByteLength(k) + utf8ByteLength(localStorage.getItem(k) || '')
        count += 1
      }
    }
  } catch {
    /* ignore */
  }
  return { bytes, count }
}

function clearLocalToolDrafts() {
  let removed = 0
  try {
    if (typeof localStorage === 'undefined') return 0
    const keys = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(TOOL_DRAFT_PREFIX)) keys.push(k)
    }
    for (const k of keys) {
      localStorage.removeItem(k)
      removed += 1
    }
  } catch {
    /* ignore */
  }
  return removed
}

export function useDataBackup(getSetting, onSettingChange, isWeb) {
  const cacheSize = ref(null)
  const storageTotalSize = ref(0)
  const storageCategories = ref([])

  async function loadCacheSize() {
    const localDraft = measureLocalToolDrafts()
    try {
      const r = await window.api.getCacheSize()
      if (r && r.success) {
        const rawCats = Array.isArray(r.categories) ? r.categories.map((c) => ({ ...c })) : []
        const toolsCat = rawCats.find((c) => c.key === 'tools-data')
        if (toolsCat) {
          toolsCat.label = '工具草稿缓存与插件数据'
          toolsCat.size = (Number(toolsCat.size) || 0) + localDraft.bytes
          toolsCat.clearable = true
        } else if (rawCats.length > 0 || localDraft.bytes > 0) {
          rawCats.push({
            key: 'tools-data',
            label: '工具草稿缓存与插件数据',
            size: localDraft.bytes,
            color: '#14b8a6',
            clearable: true,
          })
        }
        cacheSize.value = r.size
        storageTotalSize.value = (Number(r.totalSize ?? r.size) || 0) + localDraft.bytes
        storageCategories.value = rawCats
        return
      }
    } catch {
      /* ignore */
    }
    if (isWeb || localDraft.bytes > 0) {
      storageTotalSize.value = localDraft.bytes
      storageCategories.value = localDraft.bytes > 0
        ? [{ key: 'tools-data', label: '工具草稿缓存与插件数据', size: localDraft.bytes, color: '#14b8a6', clearable: true }]
        : []
    }
  }

  async function clearCache() {
    const uid = store.self.uid
    if (!uid) {
      showToast('请先登录账号后再清理缓存', 'warning')
      return
    }
    const ok = await showConfirm({
      title: '清理本地缓存',
      message: '确定要清理缓存吗？这将删除所有本地聊天数据并从服务器重新拉取。',
      confirmText: '清理',
      danger: true,
    })
    if (!ok) return
    try {
      const r = await window.api.clearCache(uid)
      if (r && r.success) {
        cacheSize.value = 0
        await loadCacheSize()
        onSettingChange({ _clearCache: true })
        showToast('缓存已清理', 'success')
      } else {
        showToast(`清理缓存失败：${r?.error || '未知错误'}`, 'error')
      }
    } catch (e) {
      showToast(`清理缓存失败：${e?.message || '未知错误'}`, 'error')
    }
  }

  async function clearCacheCategories(keys = [], labelsMap = {}) {
    const list = Array.isArray(keys) ? keys.filter(Boolean) : []
    if (!list.length) {
      showToast('请先勾选要清理的数据分类', 'warning')
      return false
    }
    const uid = store.self.uid
    if (list.includes('chat') && !uid) {
      showToast('清理聊天记录需要先登录账号', 'warning')
      return false
    }
    const names = list.map((k) => labelsMap[k] || k).join('、')
    const ok = await showConfirm({
      title: '定向清理数据',
      message: `确定要清理「${names}」吗？${list.includes('chat') ? '聊天记录将从服务器重新拉取，' : ''}操作不可撤销。`,
      confirmText: '清理',
      danger: true,
    })
    if (!ok) return false
    try {
      const wantsToolsData = list.includes('tools-data')
      if (wantsToolsData) {
        clearLocalToolDrafts()
      }
      if (isWeb && list.every((k) => k === 'tools-data')) {
        await loadCacheSize()
        showToast(`已清理：${names}`, 'success')
        return true
      }
      const r = await window.api.clearCacheCategories({ uid, categories: list })
      if (r && r.success) {
        await loadCacheSize()
        if (list.includes('chat')) {
          cacheSize.value = 0
          onSettingChange({ _clearCache: true })
        }
        showToast(`已清理：${names}`, 'success')
        return true
      }
      await loadCacheSize()
      showToast(`清理失败：${r?.error || '未知错误'}`, 'error')
      return false
    } catch (e) {
      await loadCacheSize()
      showToast(`清理失败：${e?.message || '未知错误'}`, 'error')
      return false
    }
  }

  async function exportData() {
    try {
      const uid = store.self.uid
      if (!uid) {
        showToast('未登录，无法备份', 'warning')
        return
      }
      const r = await window.api.storeExportAll(uid)
      if (!r.success) {
        showAlert({ title: '备份失败', message: r.error || '存储不可用' })
        return
      }
      const prefs = { ...(r.prefs && typeof r.prefs === 'object' ? r.prefs : {}) }
      const data = JSON.stringify({
        kind: 'full',
        version: 1,
        users: r.users,
        groups: r.groups,
        messages: r.messages,
        prefs,
        setting: { ...(getSetting() || {}) },
      })
      const saveR = await window.api.exportData(data)
      if (saveR.success) {
        showAlert({ title: '备份成功', message: `已保存至：${saveR.path}` })
      }
    } catch (e) {
      showAlert({ title: '备份失败', message: e.message })
    }
  }

  async function importData() {
    try {
      const uid = store.self.uid
      if (!uid) {
        showToast('未登录，无法恢复', 'warning')
        return
      }
      const r = await window.api.importData()
      if (!r.success || !r.data) return
      const loaded = JSON.parse(r.data)
      const isPlainObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
      if (!isPlainObj(loaded)) {
        showAlert({ title: '恢复失败', message: '备份文件格式无效' })
        return
      }
      if (loaded.kind != null && loaded.kind !== 'full') {
        showAlert({ title: '恢复失败', message: '备份类型不匹配（请选择全量聊天备份文件）' })
        return
      }
      if (loaded.version != null && (!Number.isInteger(loaded.version) || loaded.version > 1)) {
        showAlert({ title: '恢复失败', message: `不支持的备份版本：${loaded.version}` })
        return
      }
      if (
        (loaded.users != null && !isPlainObj(loaded.users)) ||
        (loaded.groups != null && !isPlainObj(loaded.groups)) ||
        (loaded.messages != null && !isPlainObj(loaded.messages)) ||
        (loaded.prefs != null && !isPlainObj(loaded.prefs)) ||
        (loaded.setting != null && !isPlainObj(loaded.setting))
      ) {
        showAlert({ title: '恢复失败', message: '备份数据结构异常，已取消导入' })
        return
      }
      const ok = await showConfirm({
        title: '导入备份数据',
        message: '导入备份将合并/覆盖当前本地聊天记录与设置，是否继续？',
        confirmText: '导入',
        danger: true,
      })
      if (!ok) return
      // 先写盘校验成功再覆写内存状态，避免持久化失败导致内存与磁盘不一致
      const imp = await window.api.storeImportAll(uid, loaded)
      if (!imp.success) {
        showAlert({ title: '恢复警告', message: `写入本地存储失败（${imp.error || ''}）` })
        return
      }
      const incomingMsgs = loaded.messages ? Object.keys(loaded.messages).length : 0
      if (incomingMsgs > 0 && imp.messages === 0) {
        showAlert({ title: '恢复失败', message: '备份中的消息未能关联到任何会话，未覆盖当前数据' })
        return
      }
      if (loaded.users) store.users = loaded.users
      if (loaded.groups) store.groups = loaded.groups
      if (loaded.messages) store.messages = loaded.messages
      if (loaded.prefs) {
        const CORE = ['users', 'groups', 'messages', 'self', 'setting']
        for (const [k, v] of Object.entries(loaded.prefs)) {
          if (!CORE.includes(k) && k in store) store[k] = v
        }
      }
      if (loaded.setting) {
        onSettingChange(loaded.setting)
      }
      showToast('恢复成功', 'success')
    } catch (e) {
      showAlert({ title: '恢复失败', message: e.message })
    }
  }

  onMounted(() => {
    loadCacheSize()
  })

  return {
    cacheSize,
    storageTotalSize,
    storageCategories,
    loadCacheSize,
    clearCache,
    clearCacheCategories,
    exportData,
    importData,
  }
}
