import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { CollectionPageLoader } from '../client/composables/collectionResources'
import { settledBatch } from '../client/composables/batch'
import { matchesCollectionFilter } from '../client/composables/useCollectionGallery'
import { usePreview } from '../client/composables/usePreview'
import { useSelection } from '../client/composables/useSelection'

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  adminFetch: vi.fn(),
}))
vi.mock('../client/composables/rpc', () => ({ sendChatLunaMemes: mocks.send }))
vi.mock('../client/composables/adminFetch', () => ({ adminFetch: mocks.adminFetch }))

describe('前端请求及批量操作', () => {
  it('快速切换合集后只接受新请求结果，退出时丢弃结果', async () => {
    let finishOld: (value: any) => void
    const loader = new CollectionPageLoader(async (name) => name === 'old' ? new Promise((resolve) => { finishOld = resolve }) : { items: [], total: 2, offset: 0, limit: 24 })
    const old = loader.load('old', {})
    expect(await loader.load('new', {})).toMatchObject({ total: 2 })
    finishOld!({ items: [], total: 1, offset: 0, limit: 24 })
    expect(await old).toBeNull()
    const exited = loader.load('old', {})
    loader.invalidate()
    finishOld!({ items: [], total: 1, offset: 0, limit: 24 })
    expect(await exited).toBeNull()
  })

  it('批量操作限制并发、保留成功和失败项且等待全部任务结束', async () => {
    let active = 0
    let peak = 0
    const results = await settledBatch([0, 1, 2, 3, 4, 5], async (item) => {
      peak = Math.max(peak, ++active)
      await new Promise((resolve) => setTimeout(resolve, 2))
      active--
      if (item % 2) throw new Error('operation failed')
      return item
    }, 2)
    expect(peak).toBe(2)
    expect(active).toBe(0)
    expect(results.map((item) => item.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'rejected', 'fulfilled', 'rejected'])
  })

  it('共用多选状态机支持 Ctrl 切换、Shift 连选、全选反选、移除清理锚点与清空', () => {
    const visible = ['a', 'b', 'c', 'd']
    const selection = useSelection(() => visible)

    // 未选中且无修饰键时不消费点击。
    expect(selection.handleClick('a', visible)).toBe(false)
    expect(selection.selected.value).toEqual([])

    // Ctrl 点击建立锚点，Shift 点击连选区间。
    expect(selection.handleClick('b', visible, { ctrlKey: true })).toBe(true)
    expect(selection.handleClick('d', visible, { shiftKey: true })).toBe(true)
    expect(selection.selected.value).toEqual(['b', 'c', 'd'])
    expect(selection.getSelectionIndex('b')).toBe(1)
    expect(selection.getSelectionIndex('d')).toBe(3)
    expect(selection.allVisibleSelected.value).toBe(false)

    // 批量全选与反选。
    selection.toggleBatch()
    expect(selection.allVisibleSelected.value).toBe(true)
    expect(selection.selected.value).toEqual(['b', 'c', 'd', 'a'])
    selection.toggleBatch()
    expect(selection.selected.value).toEqual([])

    // remove 移除当前锚点时同步清理 anchor，避免后续 Shift 点击误连选旧区间。
    selection.toggle('c')
    selection.toggle('a')
    selection.remove('a')
    expect(selection.selected.value).toEqual(['c'])
    expect(selection.handleClick('d', visible, { shiftKey: true })).toBe(true)
    expect(selection.selected.value).toEqual(['c', 'd'])

    selection.clear()
    selection.toggle('a')
    selection.remove('a')
    expect(selection.selected.value).toEqual([])
    expect(selection.handleClick('d', visible, { shiftKey: true })).toBe(false)
    expect(selection.selected.value).toEqual([])
  })

  it('合集筛选判断区分全部、仅本地与含外链', () => {
    const localOnly = { localCount: 3, linkCount: 0 }
    const mixed = { localCount: 2, linkCount: 1 }
    const linkOnly = { localCount: 0, linkCount: 4 }
    const empty = { localCount: 0, linkCount: 0 }

    expect([localOnly, mixed, linkOnly, empty].map((item) => matchesCollectionFilter(item, 'all'))).toEqual([true, true, true, true])
    expect([localOnly, mixed, linkOnly, empty].map((item) => matchesCollectionFilter(item, 'local'))).toEqual([true, false, false, false])
    expect([localOnly, mixed, linkOnly, empty].map((item) => matchesCollectionFilter(item, 'external'))).toEqual([false, true, true, false])
  })

  it('usePreview 并发刷新按代际丢弃迟到的旧响应与旧错误', async () => {
    mocks.adminFetch.mockReset()
    const resolvers: Array<(value: any) => void> = []
    mocks.adminFetch.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve) }))
    const showToast = vi.fn()

    const preview = usePreview({
      collections: ref([]),
      endpoints: ref([]),
      getRouteDisplayPath: (suffix) => `/chatluna-memes/${suffix}`,
      getBaseRedirectUrl: (suffix) => `http://localhost/chatluna-memes/${suffix}`,
      getBackendBaseUrl: () => 'http://localhost/chatluna-memes',
      getCollectionPreviewImages: () => [],
      refreshAnnotationStatus: vi.fn().mockResolvedValue(undefined),
      showToast,
    })

    const first = preview.fetchSettingsPreview()
    await vi.waitFor(() => expect(resolvers).toHaveLength(1))
    const second = preview.fetchSettingsPreview()
    await vi.waitFor(() => expect(resolvers).toHaveLength(2))

    // 第二次请求先返回成功结果。
    resolvers[1]({ ok: true, json: async () => ({ routeInventory: 'new-inv', llmPrompt: 'new-prompt' }) })
    await second
    expect(preview.routeInventoryText.value).toBe('new-inv')
    expect(preview.llmPromptPreview.value).toBe('new-prompt')
    expect(preview.previewError.value).toBe('')

    // 第一次请求迟到返回非 2xx，不应覆盖新结果也不应弹出错误提示。
    resolvers[0]({ ok: false, status: 502, json: async () => ({}) })
    await first
    expect(preview.routeInventoryText.value).toBe('new-inv')
    expect(preview.llmPromptPreview.value).toBe('new-prompt')
    expect(preview.previewError.value).toBe('')
    expect(showToast).not.toHaveBeenCalled()
  })
})
