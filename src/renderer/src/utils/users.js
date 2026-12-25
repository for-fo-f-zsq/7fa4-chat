// 用户信息库、年级颜色体系、展示名与 ranklist 慢速同步
import { markRaw, shallowReactive } from 'vue'
import { store } from '../store.js'
import { engineRanklist } from '../engine/bridge.js'

// usersJson 是包含数千名用户的静态/整条替换映射表，仅需根级键响应性，避免对每条 15 字段对象套深 Proxy。
export const usersJson = shallowReactive({})
export const ranklistOrder = [] // 按 ranklist 顺序存储 uid

function toRawEntry(entry) {
  return entry && typeof entry === 'object' ? markRaw(entry) : entry
}

export async function loadUsersDb() {
  try {
    if (!window.api?.loadUsersDb) return false
    const r = await window.api.loadUsersDb()
    if (!r.success) {
      console.error('[users-db] 加载失败:', r.error)
      return false
    }
    const obj = r.data
    for (const k of Object.keys(usersJson)) delete usersJson[k]
    if (obj && typeof obj === 'object') {
      for (const k of Object.keys(obj)) usersJson[k] = toRawEntry(obj[k])
    }
    return true
  } catch (e) {
    console.error('[users-db] 加载失败:', e)
    return false
  }
}

// 独立页面（工具 iframe）里没有主进程，由宿主通过桥接把用户快照注入进来
export function applyUsersSnapshot(snapshot) {
  const users = snapshot && snapshot.users
  const names = snapshot && snapshot.usersJson
  const order = snapshot && snapshot.ranklistOrder
  if (users && typeof users === 'object') {
    if (!store.users || typeof store.users !== 'object') store.users = {}
    Object.assign(store.users, users)
  }
  if (names && typeof names === 'object') {
    for (const k of Object.keys(names)) usersJson[k] = toRawEntry(names[k])
  }
  if (Array.isArray(order)) {
    ranklistOrder.length = 0
    ranklistOrder.push(...order)
  }
}

// ========== 年级颜色系统 ==========
export const COLOR_KEYS = ['x4', 'x5', 'x6', 'c1', 'c2', 'c3', 'g1', 'g2', 'g3', 'd1', 'd2', 'd3', 'd4', 'by', 'jl', 'uk']

export const GRADE_LABELS = {
  x4: '小四', x5: '小五', x6: '小六',
  c1: '初一', c2: '初二', c3: '初三',
  g1: '高一', g2: '高二', g3: '高三',
  d1: '大一', d2: '大二', d3: '大三', d4: '大四',
  by: '毕业', jl: '教练', uk: '其他',
}

export const DEFAULT_PALETTE = {
  x4: '#D97E24', x5: '#C16A15', x6: '#A5530C',
  c1: '#10A093', c2: '#0B8379', c3: '#076A62',
  g1: '#3FA45B', g2: '#2D8F48', g3: '#1E7A38',
  d1: '#4B7AE8', d2: '#3762CC', d3: '#284DB2', d4: '#1D3A96',
  by: '#8D96A7', jl: '#CE4E82', uk: '#828B98',
}

const AVATAR_TINT_FALLBACK = ['#EDF1F9', '#F7EADF', '#EFF2E0', '#E3F0F6', '#F3E8EE', '#E6E9F5', '#F4EEE3', '#E2EFE9']
const USER_GRADE_PROGRESSION = ['x4', 'x5', 'x6', 'c1', 'c2', 'c3', 'g1', 'g2', 'g3', 'd1', 'd2', 'd3', 'd4', 'by']
const FIRST_GRADE_ACADEMIC_YEAR = 2025
const GRADE_STATUS_MAP = { 教练: 'jl', 毕业: 'by', 学前: 'uk', 其他: 'uk' }

export function getAvatarInitial(uid) {
  if (!uid) return '?'
  const user = store.users?.[uid]
  if (user?.realname) return user.realname.charAt(0)
  const name = usersJson?.[uid]?.name
  if (name) return name.charAt(0)
  if (user?.nickname) return user.nickname.charAt(0)
  if (user?.username) return user.username.charAt(0)
  return String(uid).charAt(0)
}

export function avatarTint(key) {
  const s = String(key ?? '')
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  const i = h % AVATAR_TINT_FALLBACK.length
  return `var(--avatar-tint-${i + 1}, ${AVATAR_TINT_FALLBACK[i]})`
}

function gradeToColorKey(grade) {
  const map = {
    小四: 'x4', 小五: 'x5', 小六: 'x6',
    初一: 'c1', 初二: 'c2', 初三: 'c3',
    高一: 'g1', 高二: 'g2', 高三: 'g3',
    大一: 'd1', 大二: 'd2', 大三: 'd3', 大四: 'd4',
    毕业: 'by', 教练: 'jl', 学前: 'uk',
  }
  return map[String(grade == null ? '' : grade).trim()] || ''
}

export function currentGradeAcademicYear() {
  const now = new Date()
  return Math.max(FIRST_GRADE_ACADEMIC_YEAR, now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1)
}

export function graduateYearToColorKey(graduateYear) {
  const year = Number(graduateYear)
  if (!Number.isSafeInteger(year) || year < 1900 || year > 2100) return ''
  const index = currentGradeAcademicYear() + 9 - year
  if (index < 0) return ''
  return USER_GRADE_PROGRESSION[Math.min(index, USER_GRADE_PROGRESSION.length - 1)] || ''
}

export function colorKeyToGraduateYear(colorKey) {
  const index = USER_GRADE_PROGRESSION.indexOf(colorKey)
  if (index < 0 || index >= USER_GRADE_PROGRESSION.length - 1) return undefined
  return currentGradeAcademicYear() + 9 - index
}

export function localGradeColorKey(uid) {
  const info = usersJson?.[uid]
  if (!info) return ''
  // /chat/users 与 OJ 对齐下发中文年级文本 grade；官方镜像 users.json 用 camelCase（graduateYear），
  // 自建后端旧缓存可能仍是 snake_case（graduate_year），都作为兼容回退。
  return info.colorKey || gradeToColorKey(info.grade) || graduateYearToColorKey(info.graduateYear ?? info.graduate_year) || GRADE_STATUS_MAP[info.status] || ''
}

export function isLocalCoach(uid) {
  const info = usersJson?.[uid]
  return !!info && (info.status === '教练' || info.colorKey === 'jl')
}

function coachOverrides(uid, remoteGrade) {
  if (!isLocalCoach(uid)) return false
  const remote = String(remoteGrade == null ? '' : remoteGrade).trim()
  return !remote || remote === '毕业'
}

function colorKeyOf(uid) {
  const localKey = localGradeColorKey(uid)
  const g = store.users?.[uid]?.grade
  if (coachOverrides(uid, g)) return 'jl'
  return gradeToColorKey(g) || localKey
}

function paletteColor(colorKey) {
  if (!colorKey) return ''
  const customPalette = store.setting?.gradeColors || {}
  if (customPalette[colorKey]) return customPalette[colorKey]
  const cssVar = getComputedStyle(document.documentElement).getPropertyValue(`--grade-${colorKey}`).trim()
  if (cssVar) return cssVar
  return DEFAULT_PALETTE[colorKey] || ''
}

export function getGradeColor(uid) {
  return paletteColor(colorKeyOf(uid))
}

export function getGradeLabel(uid) {
  const colorKey = colorKeyOf(uid)
  if (!colorKey) return ''
  return GRADE_LABELS[colorKey] || ''
}

export function getRealname(user) {
  if (!user) return ''
  return user.realname || usersJson?.[user.uid]?.name || ''
}

export function getUsername(uid, users) {
  if (!uid) return ''
  const source = users || store.users
  const user = source ? source[uid] : null
  if (!user) {
    const info = usersJson?.[uid]
    if (info && info.name) return info.name
    if (store.self && Number(store.self.uid) === Number(uid)) {
      return store.self.nickname || store.self.username || store.self.realname || 'User_' + uid
    }
    return 'User_' + uid
  }
  const nickname = user.note || user.nickname || user.username
  const real = getRealname(user)
  return real ? nickname + '(' + real + ')' : nickname || uid
}

export function displayName(user) {
  if (!user) return ''
  const uid = user.uid
  const nick = user.note || user.nickname || user.username || (uid ? 'User_' + uid : '') || ''
  const real = getRealname(user)
  if (real) return `${nick}(${real})`
  if (uid && usersJson?.[uid]?.name) return usersJson[uid].name
  return nick
}

export function isUserHiddenBySetting(u) {
  if (store.setting?.hideNonMutual !== true) return false
  return !(u?.watchee === true && u?.watcher === true)
}

// ========== ranklist 慢速爬取 ==========
let _ranklistFetching = false
let _ranklistTimer = null
// 首爬（全量消息同步）完成前不爬 ranklist：否则每页都要占用 OJ 长连接，
// 和首屏同步抢带宽/会话，直接把首屏拖慢（旧 Electron 版本就是这个口径）。
let _ranklistReady = false
const RANKLIST_PAGE_DELAY = 1200

export function setRanklistReady(ready) {
  _ranklistReady = ready === true
  if (_ranklistReady) startRanklistFetch()
  else stopRanklistFetch()
}

export function startRanklistFetch() {
  if (!_ranklistReady) return
  // 登出后不复活：停止竞态里迟到的 setRanklistReady(true)（例如登出时仍在 runInitialSync
  // 等待首爬完成的调用）不能把定时器重新拉起来，否则会拿已清空的会话继续打 OJ。
  if (!store.logined) {
    stopRanklistFetch()
    return
  }
  if (_ranklistTimer) return
  _doFetchRanklist()
  _ranklistTimer = setInterval(_doFetchRanklist, 10 * 60 * 1000)
}

export function stopRanklistFetch() {
  if (_ranklistTimer) {
    clearInterval(_ranklistTimer)
    _ranklistTimer = null
  }
  _ranklistFetching = false
}

async function _doFetchRanklist() {
  if (!_ranklistReady) return
  if (!store.logined) {
    stopRanklistFetch()
    return
  }
  if (_ranklistFetching) return
  _ranklistFetching = true
  try {
    ranklistOrder.length = 0
    // 排行榜解析已迁入主进程 JS 引擎（oj-ranklist），渲染层不再抓 HTML / DOMParser。
    await fetchRanklistViaEngine()
  } catch (e) {
    console.error('[ranklist] fetch error:', e)
  }
  _ranklistFetching = false
}

/**
 * 把一行排行数据并进 store.users（保留本地既有字段；业务字段没变就不改写，
 * 避免 Vue 响应式与 saveAll 把数千名未变更用户反复重写落盘）。
 */
function applyRanklistRow(uid, row) {
  ranklistOrder.push(uid)
  const old = store.users[uid]
  const newData = {
    uid,
    realname: old?.realname || '',
    username: row.username || old?.username || '',
    nickname: row.nickname || old?.nickname || '',
    grade: row.grade || old?.grade || '',
    grade_class: old?.grade_class || '',
    seat: old?.seat || '',
    note: old?.note || '',
    message_ids: old?.message_ids || [],
    lastSendTime: old?.lastSendTime || 0,
    unread: old?.unread || false,
    pinned: old?.pinned || false,
    show: old ? old.show : false,
    watchee: old?.watchee === true,
    watcher: old?.watcher === true,
  }
  if (
    old &&
    old.username === newData.username &&
    old.nickname === newData.nickname &&
    old.seat === newData.seat &&
    old.grade === newData.grade
  ) {
    // 业务字段未变时跳过写入，避免触发 Vue 响应式与 saveAll 把数千名未变更用户反复重写落盘。
    return
  }
  store.users[uid] = newData
}

const MAX_RANKLIST_PAGES = 200

async function fetchRanklistViaEngine() {
  let page = 1
  let lastFirstUid = null
  while (page <= MAX_RANKLIST_PAGES) {
    if (!_ranklistReady || !store.logined) break
    const r = await engineRanklist(page)
    if (!_ranklistReady || !store.logined) break
    if (!r || r.success === false) break
    const users = Array.isArray(r.users) ? r.users : []
    if (users.length === 0) break
    let firstUid = null
    for (const user of users) {
      const uid = Number(user.uid)
      if (!uid) continue
      if (firstUid === null) firstUid = uid
      if (!user.nickname && !user.username) continue
      applyRanklistRow(uid, user)
    }
    if (firstUid !== null && firstUid === lastFirstUid) break
    lastFirstUid = firstUid
    if (!r.hasNext) break
    page++
    // 与 HTTP 路径保持同样的节流：排行榜页多，避免对 OJ 连发请求。
    await new Promise((resolve) => setTimeout(resolve, RANKLIST_PAGE_DELAY))
  }
}
