/**
 * 悬浮计时器同步层（TP2 能力调用 → 由 ./host.js 适配到 Electron bridge-client）。
 *
 * 本文件保留 TP2 时代的 tool.call('ext.timer.float.*') / tool.on(...) 调用形状，
 * 由 host.js 的 createTimerHost() 把 ext.* 方法名映射成宿主 RPC（timerFloatOpen 等）并探测能力；
 * Electron 5.0.0 宿主未实现这些方法时 timer.floatSupported 为 false，整层自动失效。
 *
 *
 * v1 里的 openTimerFloat / updateTimerFloat / updateTimerFloatConfig /
 * closeTimerFloat / isTimerFloatOpen / onTimerFloat* 桥接已替换为：
 *   tool.call('ext.timer.float.open' | 'update' | 'updateConfig' | 'isOpen' | 'close')
 *   tool.on('ext.timer.float.command' | 'closed' | 'moved')
 * 能力是否可用由 tool.supports('ext.timer.float.open') 探测（timer.floatSupported）。
 */

/** 把主题色变量解析成具体颜色值（悬浮窗没有主题 CSS） */
export function resolveColor(c) {
  const s = String(c || '').trim()
  if (!s) return '#3C8CE7'
  if (s.startsWith('var(')) {
    const name = s.slice(4, s.indexOf(')')).trim()
    const v = name ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() : ''
    return v || '#3C8CE7'
  }
  return s
}

export function buildFloatPayload(timer, panelUser, palette) {
  return {
    layout: timer.layout,
    panels: timer.panels.map((p, i) => ({
      index: i,
      name: panelUser(p)?.name || '未选择',
      task: String(p.task || '').trim(),
      color: resolveColor(palette[i]),
      running: p.running,
      done: p.done,
      deadline: p.deadline,
      remaining: p.remaining,
      total: p.total
    }))
  }
}

/** 推送完整计时状态：state 与 v1 updateTimerFloat(state) 一致，宿主原样转给悬浮窗（免回复用 notify） */
export function pushTimerFloatState(tool, timer, payloadFn) {
  if (!timer.floatSupported || !timer.float.on || !tool) return
  try {
    tool.notify('ext.timer.float.update', { state: payloadFn() })
  } catch { /* 宿主未就绪时忽略 */ }
}

/** 推送悬浮窗配置（位置 / 置顶 / 自由拖动后的坐标） */
export function pushTimerFloatConfig(tool, timer) {
  if (!timer.floatSupported || !timer.float.on || !tool) return
  tool.call('ext.timer.float.updateConfig', {
    config: {
      pos: timer.float.pos,
      onTop: timer.float.onTop,
      x: timer.float.x,
      y: timer.float.y
    }
  }).catch(() => {})
}

/** 打开悬浮窗并立刻同步一次状态 */
export function openTimerFloat(tool, timer, pushStateFn) {
  if (!timer.floatSupported || !tool) return
  tool.call('ext.timer.float.open', {
    pos: timer.float.pos,
    onTop: timer.float.onTop,
    x: timer.float.x,
    y: timer.float.y
  }).then(() => pushStateFn()).catch(() => { timer.float.on = false })
}

/** 关闭悬浮窗 */
export function closeTimerFloat(tool) {
  if (!tool) return
  tool.call('ext.timer.float.close', {}).catch(() => {})
}

/** 注册悬浮窗事件：命令（全部开始/暂停…）、关闭、拖动；并查询当前是否已打开 */
export function initFloatBridge(tool, timer, { toggleAll, resetAll, toggle, pushConfig, pushState }) {
  if (!timer.floatSupported || !tool) return
  tool.on('ext.timer.float.command', (payload) => {
    const t = payload && payload.type
    if (t === 'toggle-all') toggleAll()
    else if (t === 'reset-all') resetAll()
    else if (t === 'toggle-one') {
      const p = timer.panels[Number(payload.index)]
      if (p) toggle(p)
    } else if (t === 'toggle-pin') {
      timer.float.onTop = !timer.float.onTop
      pushConfig()
    }
  })
  tool.on('ext.timer.float.closed', () => { timer.float.on = false })
  tool.on('ext.timer.float.moved', (b) => {
    if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
      timer.float.x = b.x
      timer.float.y = b.y
    }
  })
  tool.call('ext.timer.float.isOpen', {}).then((r) => {
    if (r && r.open) {
      timer.float.on = true
      pushState()
    }
  }).catch(() => {})
}
