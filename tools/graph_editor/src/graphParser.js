import { ref, computed } from 'vue'

export const MAX_GRAPH_NODES = 600
export const MAX_GRAPH_EDGES = 2000

/**
 * 双栈撤销/重做管理器（纯数据结构，零外部重依赖）
 */
export function createGraphHistory(maxDepth = 50) {
  const undoStack = ref([])
  const redoStack = ref([])

  const canUndo = computed(() => undoStack.value.length > 0)
  const canRedo = computed(() => redoStack.value.length > 0)

  function push(snapshot) {
    if (!snapshot) return
    undoStack.value.push(snapshot)
    if (undoStack.value.length > maxDepth) {
      undoStack.value.shift()
    }
    redoStack.value = []
  }

  function popLatest() {
    return undoStack.value.pop() || null
  }

  function undo(currentSnapshot) {
    if (!undoStack.value.length) return null
    const prev = undoStack.value.pop()
    if (currentSnapshot) {
      redoStack.value.push(currentSnapshot)
      if (redoStack.value.length > maxDepth) redoStack.value.shift()
    }
    return prev
  }

  function redo(currentSnapshot) {
    if (!redoStack.value.length) return null
    const next = redoStack.value.pop()
    if (currentSnapshot) {
      undoStack.value.push(currentSnapshot)
      if (undoStack.value.length > maxDepth) undoStack.value.shift()
    }
    return next
  }

  function clear() {
    undoStack.value = []
    redoStack.value = []
  }

  return {
    undoStack,
    redoStack,
    canUndo,
    canRedo,
    push,
    popLatest,
    undo,
    redo,
    clear
  }
}

function parseNodeToken(raw, offset) {
  const str = String(raw ?? '').trim()
  if (!/^-?\d+$/.test(str)) {
    return { ok: false, error: `节点编号 "${str}" 须为整数` }
  }
  const num = Number(str)
  if (!Number.isSafeInteger(num)) {
    return { ok: false, error: `节点编号 "${str}" 超出安全整数范围` }
  }
  const id = num - offset + 1
  if (id < 1) {
    const hint = num === 0 && offset === 1 ? '（若数据为 0-indexed，请将「编号起始」切换为 0）' : ''
    return { ok: false, error: `节点编号 "${str}" 小于起始编号 ${offset}${hint}` }
  }
  if (id > MAX_GRAPH_NODES) {
    return { ok: false, error: `节点编号过多（映射后为 ${id}），上限为 ${MAX_GRAPH_NODES}` }
  }
  return { ok: true, id }
}

function chunkPairs(arr, size) {
  const out = []
  for (let i = 0; i + 1 < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

/**
 * 解析边列表文本或 JSON 数组，提供精确到行号/项号的中文错误提示。
 * @param {string} rawText
 * @param {number} offset 0 或 1
 */
export function parseGraphEdgeInput(rawText, offset = 1) {
  const text = String(rawText ?? '').trim()
  if (!text) {
    return { ok: true, empty: true, pairs: [], maxId: 0 }
  }

  const pairs = []
  let maxId = 0

  if (text.startsWith('[')) {
    let arr = null
    try {
      arr = JSON.parse(text)
    } catch {
      return { ok: false, error: 'JSON 语法有误：请检查括号与逗号，格式如 [[1, 2], [2, 3, 5]]' }
    }
    if (!Array.isArray(arr) || !arr.length) {
      return { ok: false, error: 'JSON 边列表须为非空数组，如 [[1, 2], [2, 3, 5]]' }
    }
    const rows = Array.isArray(arr[0]) ? arr : chunkPairs(arr, 2)
    if (!rows.length) {
      return { ok: false, error: 'JSON 数组元素不足以构成边对' }
    }
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx]
      if (!Array.isArray(row) || row.length === 0) {
        return { ok: false, error: `JSON 第 ${idx + 1} 项格式无效` }
      }
      if (row.length === 1) {
        const ru = parseNodeToken(row[0], offset)
        if (!ru.ok) return { ok: false, error: `JSON 第 ${idx + 1} 项：${ru.error}` }
        maxId = Math.max(maxId, ru.id)
      } else {
        const ru = parseNodeToken(row[0], offset)
        if (!ru.ok) return { ok: false, error: `JSON 第 ${idx + 1} 项起点：${ru.error}` }
        const rv = parseNodeToken(row[1], offset)
        if (!rv.ok) return { ok: false, error: `JSON 第 ${idx + 1} 项终点：${rv.error}` }
        const w = row.length > 2 && row[2] != null && String(row[2]).trim() !== '' ? String(row[2]).trim() : null
        pairs.push([ru.id, rv.id, w])
        maxId = Math.max(maxId, ru.id, rv.id)
        if (pairs.length > MAX_GRAPH_EDGES) {
          return { ok: false, error: `边数超过 ${MAX_GRAPH_EDGES} 条上限` }
        }
      }
    }
  } else {
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim()
      if (!s || s.startsWith('#') || s.startsWith('//')) continue
      const tok = s.split(/[\s,]+/).filter(Boolean)
      if (tok.length === 1) {
        const r = parseNodeToken(tok[0], offset)
        if (!r.ok) return { ok: false, error: `第 ${i + 1} 行：${r.error}` }
        maxId = Math.max(maxId, r.id)
      } else {
        const ru = parseNodeToken(tok[0], offset)
        if (!ru.ok) return { ok: false, error: `第 ${i + 1} 行起点：${ru.error}` }
        const rv = parseNodeToken(tok[1], offset)
        if (!rv.ok) return { ok: false, error: `第 ${i + 1} 行终点：${rv.error}` }
        const w = tok.length > 2 ? tok.slice(2).join(' ') : null
        pairs.push([ru.id, rv.id, w])
        maxId = Math.max(maxId, ru.id, rv.id)
        if (pairs.length > MAX_GRAPH_EDGES) {
          return { ok: false, error: `第 ${i + 1} 行：边数超过 ${MAX_GRAPH_EDGES} 条上限` }
        }
      }
    }
  }

  if (!maxId) {
    return { ok: true, empty: true, pairs: [], maxId: 0 }
  }

  return { ok: true, empty: false, pairs, maxId }
}
