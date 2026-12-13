// 引擎/启动诊断记录（加载页「查看详情」用）。
//
// 为什么需要它：启动阶段一旦卡住（引擎没起来、服务端不可达、会话失效），
// 用户只能看到「正在加载消息…」；没有耗时与错误信息就没法判断卡在哪一步。
// 这里只记「方法名 / 耗时 / 成功失败 / 错误码」这类元信息，**不记参数与消息内容**，
// 既足够排查，也不会把聊天数据写进可复制的诊断文本。
import { reactive } from 'vue'

const MAX_RPC = 40
const MAX_EVENT = 30

export const diagnostics = reactive({
  /** 当前启动阶段（人话，直接展示给用户） */
  stage: '应用启动',
  stageAt: Date.now(),
  /** 最近一次引擎给的状态快照（oj-status / oj-snapshot） */
  status: null,
  /** 最近 RPC：{ at, method, ms, ok, error } */
  rpc: [],
  /** 最近事件：{ at, name, summary } */
  events: [],
})

export function resetDiagnostics() {
  diagnostics.stage = '启动同步引擎'
  diagnostics.stageAt = Date.now()
  diagnostics.rpc.splice(0, diagnostics.rpc.length)
  diagnostics.events.splice(0, diagnostics.events.length)
}

export function recordStage(name, detail = '') {
  diagnostics.stage = detail ? `${name}（${detail}）` : name
  diagnostics.stageAt = Date.now()
  recordEvent('stage', name)
}

export function recordRpc({ method, ms, ok, error = '' }) {
  diagnostics.rpc.push({
    at: Date.now(),
    method: String(method || ''),
    ms: Math.max(0, Math.round(Number(ms) || 0)),
    ok: !!ok,
    error: String(error || ''),
  })
  if (diagnostics.rpc.length > MAX_RPC) diagnostics.rpc.splice(0, diagnostics.rpc.length - MAX_RPC)
}

export function recordStatus(status) {
  if (!status || typeof status !== 'object') return
  diagnostics.status = { ...status, at: Date.now() }
}

export function recordEvent(name, summary = '') {
  diagnostics.events.push({ at: Date.now(), name: String(name || ''), summary: String(summary || '') })
  if (diagnostics.events.length > MAX_EVENT) diagnostics.events.splice(0, diagnostics.events.length - MAX_EVENT)
}

/** 给「复制诊断」生成纯文本（不含消息内容/凭据）。 */
export function diagnosticsText() {
  const pad = (n) => String(n).padStart(2, '0')
  const time = (t) => {
    const d = new Date(t || Date.now())
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`
  }
  const lines = []
  lines.push(`[7FA4 启动诊断] ${new Date().toISOString()}`)
  lines.push(`阶段: ${diagnostics.stage}`)
  if (diagnostics.status) {
    const s = diagnostics.status
    lines.push(
      `引擎状态: state=${s.state ?? '-'} online=${s.online ?? '-'} sessionValid=${s.sessionValid ?? '-'}` +
        ` apiReachable=${s.apiReachable ?? '-'} failCount=${s.failCount ?? '-'} lastError=${s.lastError || '-'}`,
    )
  }
  lines.push('RPC（最近）:')
  for (const r of diagnostics.rpc.slice(-20)) {
    lines.push(`  ${time(r.at)} ${r.method} ${r.ms}ms ${r.ok ? 'ok' : 'FAIL ' + (r.error || '')}`)
  }
  lines.push('事件（最近）:')
  for (const e of diagnostics.events.slice(-12)) lines.push(`  ${time(e.at)} ${e.name}${e.summary ? ' ' + e.summary : ''}`)
  return lines.join('\n')
}
