import {
  assignChanged,
  pickReusableObject,
  syncKeyedCollection,
} from '../../../store.js'
import { usersJson } from '../../../utils/users.js'
import { setMaxMsgLength } from '../../../utils/media.js'
import { engineUsers } from '../../../engine/bridge.js'
import { hasCap } from '../../../platform/capabilities.js'
import { reuseGroupObject } from './convoLoader.js'

/**
 * 同步 oj-info / /chat/users 到 store（保持无变化对象引用稳定，避免会话列表集体失效）。
 */
export function createInfoSync({
  store,
  isEngine,
  isCurrentConvo,
  persistence,
  postGroup,
}) {
  let userListFetching = false

  async function fetchServerUserList() {
    if (!hasCap('canFetchUsers') || userListFetching) return
    userListFetching = true
    try {
      const data = isEngine
        ? await engineUsers()
        : await (await fetch('/chat/users', { credentials: 'include' })).json()
      if (!data || data.success === false || !Array.isArray(data.users)) return
      const nextIds = new Set()
      for (const u of data.users) {
        if (!u || u.id == null) continue
        const key = String(u.id)
        nextIds.add(key)
        const nextEntry = {
          name: u.real_name || '',
          nickname: u.nickname || u.username || '',
          username: u.username || '',
          email: u.email || '',
          information: u.information || '',
          school: u.school || '',
          school_short: u.school_short || '',
          grade_class: u.grade_class || '',
          grade: u.grade || '',
          graduate_year: u.graduate_year || 0,
          head_teacher: u.head_teacher || '',
          teacher: u.teacher || '',
          seat: u.seat || '',
          dorm: u.dorm || '',
          sex: u.sex || 0,
          is_admin: !!u.is_admin,
        }
        const prev = usersJson[u.id]
        if (
          !prev ||
          prev.name !== nextEntry.name ||
          prev.nickname !== nextEntry.nickname ||
          prev.username !== nextEntry.username ||
          prev.email !== nextEntry.email ||
          prev.information !== nextEntry.information ||
          prev.school !== nextEntry.school ||
          prev.school_short !== nextEntry.school_short ||
          prev.grade_class !== nextEntry.grade_class ||
          prev.grade !== nextEntry.grade ||
          prev.graduate_year !== nextEntry.graduate_year ||
          prev.seat !== nextEntry.seat ||
          prev.dorm !== nextEntry.dorm ||
          prev.sex !== nextEntry.sex ||
          prev.is_admin !== nextEntry.is_admin
        ) {
          usersJson[u.id] = nextEntry
        }
      }
      for (const k of Object.keys(usersJson)) {
        if (!nextIds.has(k)) delete usersJson[k]
      }
      store.userListLoaded = true
    } catch (e) {
      console.warn('[users] 拉取 /chat/users 失败:', e && e.message)
    } finally {
      userListFetching = false
    }
  }

  async function update(result) {
    if (!result || !result.user) return
    if (result.server && result.server.id) {
      const sid = String(result.server.id)
      store.serverId = sid
      if (isEngine && typeof window !== 'undefined' && typeof window.api?.syncServerId === 'function') {
        void window.api.syncServerId(sid)
      }
    }
    if (result.server && result.server.name) store.serverName = String(result.server.name)
    store.serverCaps = Array.isArray(result.caps) ? result.caps : []
    const fileLimit = Number(result.limit?.file_limit ?? result.limit?.fileLimit)
    store.fileLimit = Number.isFinite(fileLimit) && fileLimit > 0 ? fileLimit : 0
    if (hasCap('canFetchUsers')) {
      void fetchServerUserList()
    }
    if (result.limit && typeof result.limit === 'object') {
      // 同值不换引用：token 面板/气泡不会因为每轮 info 重算一遍。
      store.tokenLimit = pickReusableObject(store.tokenLimit, result.limit)
      const lenLimit = result.limit.length_limit ?? result.limit.lengthLimit
      if (lenLimit != null) setMaxMsgLength(lenLimit)
    }
    assignChanged(store.self, {
      ...result.user,
      uid: result.user.id,
      username: result.user.uid,
      student_no: result.user.username,
      nickname: result.user.nickname,
      realname: result.user.real_name,
      school: result.user.school,
      seat: result.user.seat,
    })
    try {
      localStorage.setItem('7fa4_self', JSON.stringify({
        uid: result.user.id,
        username: result.user.uid,
        nickname: result.user.nickname,
        realname: result.user.real_name,
      }))
      localStorage.setItem('7fa4_last_uid', String(result.user.id))
    } catch {}
    const localLoaded = persistence?.loadedDataUid ? Number(persistence.loadedDataUid.value) === Number(result.user.id) : true
    const allowReconcile = !store.initializing && localLoaded

    if (Array.isArray(result.friends)) {
      const friendsMap = Object.fromEntries(result.friends
        .filter((f) => f.watchee === true || f.watcher === true)
        .map((f) => {
          const old = store.users[f.id]
          const isCur = isCurrentConvo('user', f.id)
          const pinned = !!(store.pinnedConvos?.[`user_${f.id}`] ?? (old ? old.pinned : false))
          // 无变化的好友继续用原对象：会话列表的 props/shallowCompare 才不会集体失效。
          return [f.id, pickReusableObject(old, {
            uid: f.id,
            realname: f.real_name,
            username: f.username,
            nickname: f.nickname,
            grade: f.grade,
            grade_class: f.grade_class,
            seat: f.seat,
            watchee: f.watchee === true,
            watcher: f.watcher === true,
            note: old ? old.note : '',
            message_ids: old ? old.message_ids : [],
            unread: isCur ? 0 : (old ? old.unread : 0),
            pinned,
            lastSendTime: old ? old.lastSendTime : 0,
            _fetchedAt: old ? old._fetchedAt : undefined,
          })]
        }))
      const reconcileFriends = allowReconcile && !(result.friends.length === 0 && Object.keys(store.users).length > 0)
      if (reconcileFriends) {
        const hiddenUsers = {}
        for (const [key, u] of Object.entries(store.users)) {
          // 被设置隐藏、且不在好友列表里的会话仍然保留在 store 中。
          if (u.show === false && !friendsMap[u.uid]) hiddenUsers[key] = u
        }
        // 原地增量同步：容器对象 identity 不变、未变化的会话保持原引用，
        // 只有真正新增/变化的键才会触发会话列表与未读角标重算。
        syncKeyedCollection(store.users, { ...friendsMap, ...hiddenUsers })
      } else {
        // 首轮/恢复未完成/异常空列表：仅 upsert，不删除本地已有会话。
        for (const [k, v] of Object.entries(friendsMap)) {
          if (store.users[k] !== v) store.users[k] = v
        }
      }
    }

    if (Array.isArray(result.groups)) {
      const newGroupIds = new Set(result.groups.map((g) => g.id))
      const nextGroups = Object.fromEntries(result.groups.map((g) => {
        const old = store.groups[g.id]
        const isCur = isCurrentConvo('group', g.id)
        const pinned = !!(store.pinnedConvos?.[`group_${g.id}`] ?? (old ? old.pinned : false))
        return [g.id, reuseGroupObject(old, {
          gid: g.id,
          name: g.title,
          mute: g.mute,
          users: g.users.map(({ user_id, type, mute }) => ({ user_id, type, mute })),
          message_ids: old ? old.message_ids : [],
          unread: isCur ? 0 : (old ? old.unread : 0),
          pinned,
          mentioned: isCur ? false : (old ? old.mentioned : false),
          exited: false,
          blocked: old ? old.blocked : false,
          lastSendTime: old ? old.lastSendTime : 0,
        })]
      }))
      const reconcileGroups = allowReconcile && !(result.groups.length === 0 && Object.keys(store.groups).length > 0)
      for (const [gid, oldGroup] of Object.entries(store.groups)) {
        if (!newGroupIds.has(Number(gid))) {
          // 首轮/恢复未完成/异常空列表时不误标 exited: true。
          if (reconcileGroups) assignChanged(oldGroup, { exited: true })
          nextGroups[gid] = oldGroup
        }
      }
      for (const [gid, newGroup] of Object.entries(nextGroups)) {
        if (newGroup.blocked && !newGroup.exited) {
          try {
            const r = await postGroup({ type: 'leave', group_id: Number(gid), target_id: 0 })
            if (r && r.success) newGroup.exited = true
            else newGroup.blocked = false
          } catch {
            newGroup.blocked = false
          }
        }
      }
      syncKeyedCollection(store.groups, nextGroups)
    }
  }

  return {
    fetchServerUserList,
    update,
  }
}
