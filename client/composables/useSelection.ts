import { computed, ref } from 'vue'
import { applyClickSelection, type ClickModifiers } from '../utils/selection'

/** 图库与待审区共用的多选状态机：Shift 连选、Ctrl/⌘ 切换、批量全选与清空。 */
export function useSelection(getVisibleIds: () => string[]) {
  const selectedSet = ref<Set<string>>(new Set())
  let anchor: string | null = null

  const selected = computed(() => Array.from(selectedSet.value))
  // Set 保留插入顺序，序号即用户的选择顺序。
  const selectionOrder = computed(() => new Map(Array.from(selectedSet.value, (id, index) => [id, index + 1])))
  const allVisibleSelected = computed(() => {
    const ids = getVisibleIds()
    return ids.length > 0 && ids.every((id) => selectedSet.value.has(id))
  })

  function isSelected(id: string): boolean {
    return selectedSet.value.has(id)
  }

  function getSelectionIndex(id: string): number {
    return selectionOrder.value.get(id) || 0
  }

  function toggle(id: string) {
    anchor = id
    const next = new Set(selectedSet.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    selectedSet.value = next
  }

  /** 返回 false 表示本次点击不是选择操作，由调用方执行默认行为（如打开原图）。 */
  function handleClick(id: string, orderedIds: string[], event?: ClickModifiers): boolean {
    const result = applyClickSelection(selectedSet.value, id, orderedIds, anchor, event)
    if (!result) return false
    selectedSet.value = result.next
    anchor = result.anchor
    return true
  }

  function selectAll(ids = getVisibleIds()) {
    const next = new Set(selectedSet.value)
    for (const id of ids) next.add(id)
    selectedSet.value = next
  }

  function toggleBatch(ids = getVisibleIds()) {
    const next = new Set(selectedSet.value)
    const all = ids.length > 0 && ids.every((id) => next.has(id))
    for (const id of ids) all ? next.delete(id) : next.add(id)
    selectedSet.value = next
  }

  function remove(...ids: string[]) {
    if (anchor !== null && ids.includes(anchor)) anchor = null
    if (!ids.some((id) => selectedSet.value.has(id))) return
    const next = new Set(selectedSet.value)
    for (const id of ids) next.delete(id)
    selectedSet.value = next
  }

  function replace(ids: Iterable<string>) {
    selectedSet.value = new Set(ids)
    anchor = null
  }

  function clear() {
    selectedSet.value = new Set()
    anchor = null
  }

  return {
    selectedSet,
    selected,
    allVisibleSelected,
    isSelected,
    getSelectionIndex,
    toggle,
    handleClick,
    selectAll,
    toggleBatch,
    remove,
    replace,
    clear,
  }
}
