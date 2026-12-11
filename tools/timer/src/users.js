/**
 * 计时器的用户数据入口。
 *
 * 5.0.0 起工具与宿主渲染层彻底解耦：用户名单不再从主窗口的 utils.js 读，
 * 而是统一走 tools/shared/utils/users.js（各独立工具共用的快照 store），
 * 由宿主桥接 bridge-client 的 `window.__toolBridge.getUsers()` 注入。
 *
 * 与旧 4.0.3 views/tools/timer/users.js 的差异：
 *   - 不再重复实现头像首字 / 年级配色（改由 shared/utils/users.js 提供）；
 *   - 不再依赖宿主 store.self（快照里没有 selfUid，搜索下拉不标「（我）」）。
 */
import {
  store,
  usersJson,
  ranklistOrder,
  applyUsersSnapshot,
  getAvatarInitial,
  getGradeColor,
  getGradeLabel,
  getRealname,
  getUsername
} from '@shared/utils/users.js'

export {
  store,
  usersJson,
  ranklistOrder,
  applyUsersSnapshot,
  getAvatarInitial,
  getGradeColor,
  getGradeLabel,
  getRealname,
  getUsername
}

/**
 * 向宿主要一份用户快照填进本地 store。
 * 桥助未就绪时 bridge-client 会把 RPC 排队，tool:init 后自动 flush。
 */
export async function initUsers() {
  const bridge = typeof window !== 'undefined' ? window.__toolBridge : null
  if (!bridge || typeof bridge.getUsers !== 'function') return
  try {
    const snapshot = await bridge.getUsers()
    if (snapshot) applyUsersSnapshot(snapshot)
  } catch {
    /* 宿主未实现 getUsers 时忽略：计时器仍可只用自定义名称 */
  }
}
