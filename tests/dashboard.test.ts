import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { useDashboard } from '../client/composables/useDashboard'
import { useDialog } from '../client/composables/useDialog'
import { DEFAULT_SETTINGS } from '../src/settings'

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  adminFetch: vi.fn(),
  cleanup: [] as Array<() => void>,
}))
vi.mock('../client/composables/rpc', () => ({ sendChatLunaMemes: mocks.send }))
vi.mock('../client/composables/adminFetch', () => ({ adminFetch: mocks.adminFetch }))
vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof import('vue')>()
  return { ...vue, onMounted: () => {}, onUnmounted: (callback: () => void) => mocks.cleanup.push(callback) }
})

beforeEach(() => {
  vi.useFakeTimers()
  mocks.send.mockReset()
  mocks.adminFetch.mockReset()
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  vi.stubGlobal('window', { location: { origin: 'http://localhost', href: 'http://localhost/console' }, addEventListener: vi.fn(), removeEventListener: vi.fn() })
})
afterEach(() => {
  for (const callback of mocks.cleanup.splice(0)) callback()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const collection: any = { name: 'collection', description: '', totalCount: 50, localCount: 50, linkCount: 0, hasContent: true }

describe('Dashboard 分页及标注交互', () => {
  it('只加载当前页及其标注，翻页请求新页且保留完整合集数量', async () => {
    mocks.send.mockImplementation(async (event, _name, query) => {
      if (event !== 'chatluna-memes/getCollectionResources') throw new Error('Unexpected RPC')
      return {
        total: 50, offset: query.offset || 0, limit: query.limit,
        items: Array.from({ length: Math.min(query.limit, 50 - (query.offset || 0)) }, (_, index) => ({ id: String(index), type: 'local', filename: `image${(query.offset || 0) + index}.png`, value: '', tags: ['已加载标签'], aliases: ['别名'] })),
      }
    })
    const dashboard = useDashboard()
    await dashboard.enterCollectionDetail(collection)
    expect(dashboard.galleryItems.value).toHaveLength(24)
    expect(dashboard.totalPages.value).toBe(3)
    expect(dashboard.currentCollectionTotalCount.value).toBe(50)
    expect(dashboard.getImageTags('image0.png')).toEqual(['已加载标签'])
    dashboard.currentPage.value = 2
    await nextTick()
    await vi.advanceTimersByTimeAsync(120)
    expect(dashboard.galleryItems.value).toHaveLength(24)
    expect(dashboard.galleryItems.value[0].value).toBe('image24.png')
    expect(mocks.send).toHaveBeenLastCalledWith('chatluna-memes/getCollectionResources', 'collection', expect.objectContaining({ offset: 24, limit: 24 }))
  })

  it('再次进入表情包详情时重置 tab 且不触发双重请求', async () => {
    mocks.send.mockResolvedValue({
      total: 1, offset: 0, limit: 24,
      items: [{ id: '1', type: 'local', filename: 'a.png', value: '', tags: [], aliases: [] }],
    })
    const dashboard = useDashboard()
    dashboard.currentGalleryTab.value = 'external'
    dashboard.gallerySearch.value = 'old'
    dashboard.currentPage.value = 3
    await nextTick()
    mocks.send.mockClear()

    await dashboard.enterCollectionDetail(collection)
    await vi.advanceTimersByTimeAsync(300)
    expect(dashboard.currentGalleryTab.value).toBe('all')
    expect(dashboard.galleryItems.value).toHaveLength(1)
    expect(mocks.send).toHaveBeenCalledTimes(1)
  })

  it('读取图片标注失败时弹出错误并中止打开弹窗', async () => {
    mocks.send.mockResolvedValueOnce({ ok: false, error: '图片不存在' })
    const dashboard = useDashboard()
    await dashboard.openTagEditor('collection', 'missing.png')
    expect(dashboard.tagEditorVisible.value).toBe(false)
    expect(dashboard.toast.type).toBe('error')
    expect(dashboard.toast.message).toBe('图片不存在')

    mocks.send.mockRejectedValueOnce(new Error('网络异常'))
    await dashboard.openTagEditor('collection', 'broken.png')
    expect(dashboard.tagEditorVisible.value).toBe(false)
    expect(dashboard.toast.message).toBe('网络异常')
  })

  it('批量追加不依赖本地标注缓存，业务失败项与外链保持选中并同步维护多选锚点', async () => {
    mocks.send.mockImplementation(async (event, payload) => {
      if (event !== 'chatluna-memes/updateImageMetadata') throw new Error('Unexpected RPC')
      return payload.filename === 'b.png' ? { ok: false, error: '图片不存在' } : { ok: true, tags: ['已有标签', '新标签'], aliases: ['已有别名'] }
    })
    const dashboard = useDashboard()
    dashboard.currentCollection.value = collection
    dashboard.detailResources.images = ['a.png', 'b.png', 'c.png']
    dashboard.detailResources.links = ['https://example.com/ext.png']
    // 通过 toggle 建立锚点在 a.png，同时选中 b.png 和外链。
    dashboard.toggleImageSelection('b.png')
    dashboard.toggleImageSelection('https://example.com/ext.png')
    dashboard.toggleImageSelection('a.png')
    dashboard.bulkTagEditorTags.value = ['新标签']
    dashboard.bulkTagOperationMode.value = 'add'
    await dashboard.saveBulkTagEditor()
    expect(mocks.send).toHaveBeenCalledWith('chatluna-memes/updateImageMetadata', expect.objectContaining({ filename: 'a.png', tags: ['新标签'], mode: 'add' }))
    expect(dashboard.selectedImages.value).toEqual(['b.png', 'https://example.com/ext.png'])
    expect(dashboard.imageTagsCache.value['collection/a.png']).toEqual(['已有标签', '新标签'])
    expect(dashboard.toast.message).toContain('成功 1 张，失败 1 张')
    expect(dashboard.imageTagsCache.value['collection/b.png']).toBeUndefined()

    // a.png 已成功移除，原锚点被清空：此时 Shift 点击 c.png 只应选中 c.png，不应把 a.png 重新连选回来。
    const itemC = dashboard.galleryItems.value.find((item) => item.value === 'c.png')!
    dashboard.handleGalleryItemClick(itemC, { shiftKey: true })
    expect(dashboard.selectedImages.value).toEqual(['b.png', 'https://example.com/ext.png', 'c.png'])
  })

  it('标注改为手动保存：编辑不发请求，保存时带上未回车的输入，保存中重复点击不重复提交', async () => {
    let finish: (value: any) => void
    mocks.send.mockResolvedValueOnce({ ok: true, tags: ['原有'], aliases: [] })
    const dashboard = useDashboard()
    await dashboard.openTagEditor('collection', 'a.png')
    expect(dashboard.tagEditorDirty.value).toBe(false)
    expect(dashboard.tagEditorImageUrl.value).toContain('/api/collections/collection/images/a.png')

    dashboard.tagEditorInput.value = '新增'
    dashboard.addTagFromEditor()
    dashboard.aliasEditorInput.value = '没按回车的别名'
    expect(dashboard.tagEditorDirty.value).toBe(true)
    expect(mocks.send).toHaveBeenCalledTimes(1)

    mocks.send.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const saving = dashboard.saveTagEditor()
    void dashboard.saveTagEditor()
    expect(mocks.send).toHaveBeenCalledTimes(2)
    expect(mocks.send).toHaveBeenLastCalledWith('chatluna-memes/updateImageMetadata', expect.objectContaining({
      tags: ['原有', '新增'], aliases: ['没按回车的别名'],
    }))
    finish!({ ok: true, tags: ['原有', '新增'], aliases: ['没按回车的别名'] })
    await saving
    expect(dashboard.tagEditorVisible.value).toBe(false)
    expect(dashboard.tagEditorSaving.value).toBe(false)
  })
})

describe('配置页收集名单草稿与保存', () => {
  it('未按回车输入即触发脏状态，保存自动合并且隔离数组引用', async () => {
    const initial = { ...DEFAULT_SETTINGS, autoCollectSessionList: ['10001'] }
    mocks.send.mockImplementation(async (event, patch) => {
      if (event === 'chatluna-memes/getSettings') {
        return { settings: initial, models: [], chatlunaAvailable: false, annotatorReady: false, serverSelfUrl: '' }
      }
      if (event === 'chatluna-memes/updateSettings') {
        return { ok: true, settings: { ...initial, ...patch } }
      }
      if (event === 'chatluna-memes/getState') {
        return { backendPath: '/chatluna-memes', endpoints: [], collections: [], stagedImages: [], settings: {} }
      }
      throw new Error(`Unexpected RPC: ${event}`)
    })

    const dashboard = useDashboard()
    await dashboard.loadConfig()
    expect(dashboard.configDirty.value).toBe(false)

    dashboard.collectSessionInput.value = 'onebot:'
    expect(dashboard.configDirty.value).toBe(true)
    expect(dashboard.configValid.value).toBe(false)
    await dashboard.saveConfig()
    expect(mocks.send).not.toHaveBeenCalledWith('chatluna-memes/updateSettings', expect.anything())

    dashboard.collectSessionInput.value = 'onebot： 10002'
    expect(dashboard.configValid.value).toBe(true)
    await dashboard.saveConfig()
    expect(mocks.send).toHaveBeenCalledWith('chatluna-memes/updateSettings', {
      autoCollectSessionList: ['10001', 'onebot:10002'],
    })
    expect(dashboard.collectSessionInput.value).toBe('')
    expect(dashboard.configDirty.value).toBe(false)

    dashboard.restoreConfigDefault('autoCollectSessionList')
    dashboard.configDraft.value!.autoCollectSessionList.push('temp')
    expect(DEFAULT_SETTINGS.autoCollectSessionList).toEqual([])
    dashboard.collectSessionInput.value = '99999'
    dashboard.resetConfigDraft()
    expect(dashboard.collectSessionInput.value).toBe('')
    expect(dashboard.configDraft.value!.autoCollectSessionList).toEqual(['10001', 'onebot:10002'])
    expect(dashboard.configDraft.value!.autoCollectSessionList).not.toBe(dashboard.configData.value!.settings.autoCollectSessionList)
  })

  it('缩略图 Bot 名单输入参与脏检查、错误拦截、保存合并与重置', async () => {
    mocks.send.mockImplementation(async (event, patch) => {
      if (event === 'chatluna-memes/getSettings') {
        return {
          settings: { ...DEFAULT_SETTINGS, thumbnailBotList: ['qq'] },
          models: [], chatlunaAvailable: true, annotatorReady: false, serverSelfUrl: '',
        }
      }
      if (event === 'chatluna-memes/updateSettings') {
        return { ok: true, settings: { ...DEFAULT_SETTINGS, thumbnailBotList: ['qq'], ...patch } }
      }
      if (event === 'chatluna-memes/getState') {
        return { backendPath: '/chatluna-memes', authEnabled: true, endpoints: [], collections: [], stagedImages: [], settings: {} }
      }
      throw new Error(`Unexpected RPC: ${event}`)
    })

    const dashboard = useDashboard()
    await dashboard.loadConfig()
    expect(dashboard.configDirty.value).toBe(false)

    dashboard.thumbnailBotInput.value = 'qq:'
    expect(dashboard.configDirty.value).toBe(true)
    expect(dashboard.configErrors.value.thumbnailBotList).toContain('格式不正确')
    expect(dashboard.configValid.value).toBe(false)

    dashboard.thumbnailBotInput.value = 'OneBot： 123456, onebot:123456'
    expect(dashboard.configValid.value).toBe(true)
    await dashboard.saveConfig()
    expect(mocks.send).toHaveBeenCalledWith('chatluna-memes/updateSettings', {
      thumbnailBotList: ['qq', 'onebot:123456'],
    })
    expect(dashboard.thumbnailBotInput.value).toBe('')
    expect(dashboard.configDirty.value).toBe(false)

    dashboard.thumbnailBotInput.value = 'discord'
    dashboard.resetConfigDraft()
    expect(dashboard.thumbnailBotInput.value).toBe('')
    expect(dashboard.configDraft.value!.thumbnailBotList).toEqual(['qq', 'onebot:123456'])
  })

  it('体积下限不小于上限时校验报错，卸载时停止标注器轮询', async () => {
    mocks.send.mockImplementation(async (event, patch) => {
      if (event === 'chatluna-memes/getSettings') {
        return { settings: { ...DEFAULT_SETTINGS }, models: [], chatlunaAvailable: true, annotatorReady: false, serverSelfUrl: '' }
      }
      if (event === 'chatluna-memes/updateSettings') {
        return { ok: true, settings: { ...DEFAULT_SETTINGS, ...patch } }
      }
      if (event === 'chatluna-memes/getState') {
        return { backendPath: '/chatluna-memes', endpoints: [], collections: [], stagedImages: [], settings: {} }
      }
      throw new Error(`Unexpected RPC: ${event}`)
    })

    const dashboard = useDashboard()
    await dashboard.loadConfig()
    dashboard.configDraft.value!.minEmojiSize = 1024
    dashboard.configDraft.value!.maxEmojiSize = 1
    expect(dashboard.configErrors.value.minEmojiSize).toBe('最小体积需小于最大体积')
    expect(dashboard.configValid.value).toBe(false)

    dashboard.configDraft.value!.minEmojiSize = 4
    dashboard.configDraft.value!.model = 'openai/gpt-4o'
    await dashboard.saveConfig()
    mocks.send.mockClear()

    for (const callback of mocks.cleanup.splice(0)) callback()
    await vi.advanceTimersByTimeAsync(5000)
    expect(mocks.send).not.toHaveBeenCalled()
  })
})

describe('待审区与对话框边界行为', () => {
  it('单删待审图片后从选中集合移除，并发刷新忽略过期响应', async () => {
    const resolvers: Array<(value: any) => void> = []
    let deferStagedList = true
    mocks.send.mockImplementation((event) => {
      if (event === 'chatluna-memes/getStagedImages') {
        return deferStagedList ? new Promise((resolve) => { resolvers.push(resolve) }) : Promise.resolve([])
      }
      if (event === 'chatluna-memes/deleteStagedImage') return Promise.resolve(true)
      if (event === 'chatluna-memes/getState') {
        return Promise.resolve({ backendPath: '/chatluna-memes', endpoints: [], collections: [], stagedImages: [], settings: {} })
      }
      return Promise.resolve({ available: true, threshold: 0.9, groups: [], message: '' })
    })

    const dashboard = useDashboard()
    const first = dashboard.refreshStagedImages()
    const second = dashboard.refreshStagedImages()
    resolvers[1]([{ id: 'new', filename: 'new.png', originalName: 'new.png', source: 'auto:1', reason: '', mime: 'image/png', size: 100, createdAt: '' }])
    await second
    resolvers[0]([{ id: 'old', filename: 'old.png', originalName: 'old.png', source: 'auto:1', reason: '', mime: 'image/png', size: 100, createdAt: '' }])
    await first
    expect(dashboard.stagedImages.value.map((item) => item.id)).toEqual(['new'])

    deferStagedList = false
    dashboard.selectedStagedIds.value = new Set(['new', 'other'])
    const deleting = dashboard.deleteStagedImage(dashboard.stagedImages.value[0])
    dashboard.submitDialog()
    await deleting
    expect(Array.from(dashboard.selectedStagedIds.value)).toEqual(['other'])
  })

  it('单删/单移同步清理选中项，删合集清理 sessionStorage 与预览缓存，预览接口走 adminFetch', async () => {
    mocks.adminFetch.mockResolvedValue({ ok: true, json: async () => ({ routeInventory: 'inv', llmPrompt: 'prompt' }) })
    const removeItem = vi.fn()
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: vi.fn(), removeItem })
    mocks.send.mockImplementation(async (event) => {
      if (event === 'chatluna-memes/getCollectionResources') return { total: 0, offset: 0, limit: 24, items: [] }
      if (event === 'chatluna-memes/getState') {
        return { backendPath: '/chatluna-memes', endpoints: [], collections: [], stagedImages: [], settings: {} }
      }
      if (event === 'chatluna-memes/getAnnotationStatus') return { pending: 0, active: 0, success: 0, fail: 0, skipped: 0, cancelled: 0 }
      if (event === 'chatluna-memes/moveLocalImage') return 'a.png'
      return true
    })

    const dashboard = useDashboard()
    dashboard.currentCollection.value = collection
    dashboard.selectedImageSet.value = new Set(['a.png', 'b.png', 'https://example.com/c.png'])

    const delImg = dashboard.confirmDeleteImage('collection', 'a.png')
    dashboard.submitDialog()
    await delImg
    expect(Array.from(dashboard.selectedImageSet.value)).toEqual(['b.png', 'https://example.com/c.png'])

    await dashboard.moveImage('collection', 'other', 'b.png')
    expect(Array.from(dashboard.selectedImageSet.value)).toEqual(['https://example.com/c.png'])

    const delCol = dashboard.confirmDeleteCollection('collection')
    dashboard.submitDialog()
    await delCol
    expect(removeItem).toHaveBeenCalledWith('chatluna_memes_active_collection')
    expect(dashboard.selectedImageSet.value.size).toBe(0)

    await dashboard.fetchSettingsPreview()
    expect(mocks.adminFetch).toHaveBeenCalledWith(expect.stringContaining('/api/homepage-data'))
    expect(dashboard.routeInventoryText.value).toBe('inv')
    expect(dashboard.llmPromptPreview.value).toBe('prompt')

    // 预览接口返回非 2xx 时清空旧数据并提示错误，不静默残留旧值。
    mocks.adminFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
    await dashboard.fetchSettingsPreview()
    expect(dashboard.routeInventoryText.value).toBe('')
    expect(dashboard.llmPromptPreview.value).toBe('')
    expect(dashboard.previewError.value).toContain('500')
    expect(dashboard.toast.type).toBe('error')
  })

  it('新对话框顶掉旧对话框时按旧对话框类型取消', async () => {
    const dialog = useDialog()
    const firstConfirm = dialog.confirmDialog({ title: '确认？' })
    const secondPrompt = dialog.promptDialog({ title: '输入', input: {} })
    expect(await firstConfirm).toBe(false)

    const thirdConfirm = dialog.confirmDialog({ title: '再确认？' })
    expect(await secondPrompt).toBeNull()

    dialog.cancelDialog()
    expect(await thirdConfirm).toBe(false)
  })

  it('预览图加载中缓存失效不会抛错也不会回写旧响应，待审区归档后失效目标合集预览', async () => {
    const previewResolvers: Array<(value: any) => void> = []
    let previewCallCount = 0
    mocks.send.mockImplementation((event, name, query) => {
      if (event === 'chatluna-memes/getState') {
        return Promise.resolve({
          backendPath: '/chatluna-memes',
          endpoints: [],
          collections: [collection],
          stagedImages: [{ id: 's1', filename: 's1.png', originalName: 's1.png', source: 'auto:1', reason: '', mime: 'image/png', size: 100, createdAt: '' }],
          settings: {},
        })
      }
      if (event === 'chatluna-memes/getCollectionResources' && query?.limit === 9) {
        previewCallCount++
        if (previewCallCount === 1) {
          return new Promise((resolve) => { previewResolvers.push(resolve) })
        }
        return Promise.resolve({
          total: 1, offset: 0, limit: 9,
          items: [{ id: 'fresh', type: 'local', filename: `fresh-${previewCallCount}.png`, value: '', tags: [], aliases: [] }],
        })
      }
      if (event === 'chatluna-memes/getCollectionResources') {
        return Promise.resolve({ total: 0, offset: 0, limit: 24, items: [] })
      }
      if (event === 'chatluna-memes/deleteLocalImage') return Promise.resolve(true)
      if (event === 'chatluna-memes/promoteStagedImage') return Promise.resolve('promoted.png')
      if (event === 'chatluna-memes/getStagedImages') return Promise.resolve([])
      return Promise.resolve(true)
    })

    const dashboard = useDashboard()
    dashboard.currentCollection.value = collection
    await dashboard.refreshCollectionResources()
    // 第一次 warmCollectionPreviews 正在加载中。
    expect(dashboard.getCollectionPreviewState('collection')?.loading).toBe(true)

    // 加载期间删除图片触发 invalidateCollectionPreview，再启动新一次预览加载。
    const delImg = dashboard.confirmDeleteImage('collection', 'old.png')
    dashboard.submitDialog()
    await delImg
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(dashboard.getCollectionCardPreviewImages('collection')[0]).toContain('fresh-2.png')

    // 旧的第一次预览响应迟到返回，不能覆盖新缓存也不能抛错。
    previewResolvers[0]({
      total: 1, offset: 0, limit: 9,
      items: [{ id: 'stale', type: 'local', filename: 'stale.png', value: '', tags: [], aliases: [] }],
    })
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(dashboard.getCollectionCardPreviewImages('collection')[0]).toContain('fresh-2.png')

    // 待审区归档到该合集后，目标合集预览缓存失效并在 fetchState 中重新拉取。
    const stagedItem = dashboard.stagedImages.value[0]
    const beforeCalls = previewCallCount
    await dashboard.promoteStagedImage(stagedItem, 'collection')
    for (let i = 0; i < 6; i++) await Promise.resolve()
    expect(previewCallCount).toBeGreaterThan(beforeCalls)
    expect(dashboard.getCollectionCardPreviewImages('collection')[0]).toContain(`fresh-${previewCallCount}.png`)
  })
})
