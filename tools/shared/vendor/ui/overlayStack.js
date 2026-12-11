// LIFO 浮层与模态栈：统一管理嵌套 Modal / Popover / Dropdown / Menu / Tooltip / Lightbox 的
// Escape 逐层关闭（内层优先，绝不穿透到父级弹窗或背景会话快捷键）与顶层 Modal Tab 焦点陷阱归属。

let nextId = 0
const stack = []
const handledEvents = typeof WeakSet === 'function' ? new WeakSet() : null
let listenersBound = false

export function createOverlayId() {
  nextId += 1
  return nextId
}

function onEscapeKeydown(event) {
  if (!event || event.key !== 'Escape') return
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  if (handledEvents && handledEvents.has(event)) return
  if (!stack.length) return

  const top = stack[stack.length - 1]
  const res = top.onEscape?.(event)
  if (res !== false) {
    handledEvents?.add(event)
    event.preventDefault?.()
    event.stopPropagation?.()
    event.stopImmediatePropagation?.()
  }
}

function onDocumentCaptureKeydown(event) {
  if (!event || typeof document === 'undefined') return
  // 当事件目标就是 document / <html>（例如焦点脱离或单测直接向 document 派发事件）时，
  // 不经过 <body> 子元素，必须在捕获阶段先于 document 冒泡监听器拦截。
  if (event.target === document || event.target === document.documentElement) {
    onEscapeKeydown(event)
  }
}

function bindGlobalListeners() {
  if (listenersBound || typeof document === 'undefined') return
  document.addEventListener('keydown', onDocumentCaptureKeydown, true)
  document.documentElement?.addEventListener('keydown', onEscapeKeydown, false)
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onEscapeKeydown, false)
  }
  listenersBound = true
}

function unbindGlobalListeners() {
  if (!listenersBound || typeof document === 'undefined') return
  document.removeEventListener('keydown', onDocumentCaptureKeydown, true)
  document.documentElement?.removeEventListener('keydown', onEscapeKeydown, false)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onEscapeKeydown, false)
  }
  listenersBound = false
}

/**
 * 将浮层压入 LIFO 栈，返回幂等的清理函数（同时挂载 `.id`）。
 * @param {{ id?: number, modal?: boolean, onEscape?: (event: KeyboardEvent) => boolean | void }} [options]
 */
export function pushOverlay(options = {}) {
  const id = options.id ?? createOverlayId()
  const existingIdx = stack.findIndex((item) => item.id === id)
  if (existingIdx !== -1) stack.splice(existingIdx, 1)

  const entry = {
    id,
    modal: Boolean(options.modal),
    onEscape: options.onEscape || null,
  }
  stack.push(entry)
  bindGlobalListeners()

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    const idx = stack.findIndex((item) => item.id === id)
    if (idx !== -1) stack.splice(idx, 1)
    if (!stack.length) unbindGlobalListeners()
  }
  dispose.id = id
  return dispose
}

export function hasOverlay() {
  return stack.length > 0
}

export function isTopOverlay(id) {
  return stack.length > 0 && stack[stack.length - 1].id === id
}

export function isTopModal(id) {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i].modal) return stack[i].id === id
  }
  return false
}

export function getOverlayDepth() {
  return stack.length
}
