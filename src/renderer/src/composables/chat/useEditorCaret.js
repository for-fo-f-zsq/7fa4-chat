import { nextTick, onMounted, watch } from 'vue'

const GROW_MIN_H = 38
const GROW_MAX_H = 168

/**
 * 输入框光标读写、聚焦与自增高（带 (长度, 宽度) 缓存及预览展开旁路）。
 */
export function useEditorCaret({ inputEl, inputText, previewOpen }) {
  function focus() {
    inputEl.value?.focus()
  }

  function caretOffset() {
    const ta = inputEl.value
    if (!ta) return inputText.value.length
    return ta.selectionStart ?? ta.value.length
  }

  function insertAtCaret(text, caretDelta) {
    const ta = inputEl.value
    if (!ta) { inputText.value += text; return }
    const start = ta.selectionStart ?? ta.value.length
    const end = ta.selectionEnd ?? start
    ta.value = ta.value.slice(0, start) + text + ta.value.slice(end)
    const caret = start + (caretDelta === undefined ? text.length : caretDelta)
    ta.selectionStart = ta.selectionEnd = caret
    inputText.value = ta.value
    nextTick(() => ta.focus())
  }

  /* 编辑器自增高（审计 #11）。
     原实现每次触发都是「写 height=auto → 读 scrollHeight → 写 height」，即两次强制同步布局；
     而它每个键会被调用**两次**：onEditorInput 里同步一次，watch(inputText) 在 nextTick 里再一次
     （同一次按键、同样的文字与宽度，纯重复）。
     现在：① 用 (文字长度, 可用宽度) 作键，没变就直接返回 —— 顺带把上面那次重复吃掉；
          ② 已经顶到 max-height 且内容只增不减时，clamp 后高度不可能变化，整段测量跳过
             （长草稿从第 7 行起完全零成本）；
          ③ 双栏预览打开时高度由 CSS（.has-preview）接管，不再测量。
     语义不变：文本变短、窗口变窄、预览开关都会让缓存失效并重新测量。 */
  let growH = 0
  let growLen = -1
  let growWidth = -1

  function autoGrowEditor() {
    const ta = inputEl.value
    if (!ta) return
    if (previewOpen.value) {
      if (ta.style.height) ta.style.height = ''
      growH = 0
      growLen = -1
      growWidth = -1
      return
    }
    const len = inputText.value.length
    const width = ta.clientWidth
    if (len === growLen && width === growWidth) return
    if (growH >= GROW_MAX_H && len >= growLen) {
      growLen = len
      growWidth = width
      return
    }
    ta.style.height = 'auto'
    const raw = ta.scrollHeight || 0
    const h = Math.min(Math.max(raw, GROW_MIN_H), GROW_MAX_H)
    ta.style.height = h + 'px'
    growH = h
    growLen = len
    growWidth = width
  }

  watch([inputText, previewOpen], () => nextTick(autoGrowEditor))
  onMounted(() => nextTick(autoGrowEditor))

  return {
    focus,
    caretOffset,
    insertAtCaret,
    autoGrowEditor,
  }
}
