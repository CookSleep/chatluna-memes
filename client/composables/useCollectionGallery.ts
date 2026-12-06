import { computed, nextTick, onUnmounted, reactive, ref, watch, type Ref } from 'vue'
import { sendChatLunaMemes } from './rpc'
import { CollectionPageLoader } from './collectionResources'
import { settledBatch } from './batch'
import { useSelection } from './useSelection'
import { CROSS_ORIGIN_HINT, getExternalLinkLabel, isLinkValue } from '../utils/format'
import type { ClickModifiers } from '../utils/selection'
import type { ShowToast } from './useToast'
import type { DialogOptions } from './useDialog'
import type {
  CollectionResourceItem,
  ConsoleCollectionInfo as CollectionInfo,
} from '../../src/console-rpc'

export type CollectionFilter = 'all' | 'local' | 'external'

export interface CollectionPreviewState {
  loading: boolean
  images: string[]
}

export interface AssetGalleryItem {
  id: string
  type: 'local' | 'external'
  label: string
  src: string
  value: string
}

/** 合集列表与筛选计数共用同一套判断，避免两处条件漂移。 */
export function matchesCollectionFilter(item: Pick<CollectionInfo, 'localCount' | 'linkCount'>, filter: CollectionFilter): boolean {
  if (filter === 'local') return item.localCount > 0 && item.linkCount === 0
  if (filter === 'external') return item.linkCount > 0
  return true
}

interface CollectionGalleryDeps {
  loading: Ref<boolean>
  collections: Ref<CollectionInfo[]>
  currentCollection: Ref<CollectionInfo | null>
  showToast: ShowToast
  confirmDialog: (options: Omit<DialogOptions, 'input' | 'choices'>) => Promise<boolean>
  promptDialog: (options: DialogOptions & { input: NonNullable<DialogOptions['input']> }) => Promise<string | null>
  pickCollection: (title: string, message?: string, exclude?: string) => Promise<string | null>
  validateRouteName: (value: string) => string | void
  getBaseRedirectUrl: (name: string) => string
  getLocalImageApiUrl: (collection: string, filename: string) => string
  openImage: (url: string) => void
  fetchState: () => Promise<void>
  onResourcesLoaded: (collection: string, items: CollectionResourceItem[]) => void
}

/** 表情包列表、封面预热、详情页图库分页与资源增删移。 */
export function useCollectionGallery({
  loading,
  collections,
  currentCollection,
  showToast,
  confirmDialog,
  promptDialog,
  pickCollection,
  validateRouteName,
  getBaseRedirectUrl,
  getLocalImageApiUrl,
  openImage,
  fetchState,
  onResourcesLoaded,
}: CollectionGalleryDeps) {
  const collectionSearchQuery = ref('')
  const collectionFilter = ref<CollectionFilter>('all')
  const activeCollectionMenu = ref<string | null>(null)
  const externalLinksText = ref('')
  const detailResources = reactive({
    images: [] as string[],
    links: [] as string[],
  })
  const collectionPreviews = reactive<Record<string, CollectionPreviewState>>({})
  const galleryTotal = ref(0)
  const pageLoader = new CollectionPageLoader((name, query) => sendChatLunaMemes('chatluna-memes/getCollectionResources', name, query))
  const currentGalleryTab = ref<'all' | 'local' | 'external'>('all')
  const showImportLinks = ref(false)
  const gallerySearch = ref('')
  const gallerySort = ref<'name' | 'nameDesc'>('name')
  const galleryFilter = ref<'all' | 'selected'>('all')
  const galleryViewMode = ref<'grid' | 'list'>('grid')
  const galleryRefreshTick = ref(0)
  const apiPreviewUrl = ref('')
  const apiPreviewLoading = ref(false)
  const activeCardMenu = ref<string | null>(null)
  const currentPage = ref(1)
  const pageSize = ref(24)

  const galleryItems = computed<AssetGalleryItem[]>(() => {
    const collection = currentCollection.value
    if (!collection) return []

    const localItems = detailResources.images.map((filename) => ({
      id: `local:${filename}`,
      type: 'local' as const,
      label: filename,
      src: getLocalImageApiUrl(collection.name, filename),
      value: filename,
    }))
    const externalItems = detailResources.links.map((link) => ({
      id: `external:${link}`,
      type: 'external' as const,
      label: getExternalLinkLabel(link),
      src: link,
      value: link,
    }))

    if (currentGalleryTab.value === 'local') return localItems
    if (currentGalleryTab.value === 'external') return externalItems
    return [...localItems, ...externalItems]
  })
  const totalPages = computed(() => Math.max(1, Math.ceil(galleryTotal.value / pageSize.value)))

  const selection = useSelection(() => galleryItems.value.map((item) => item.value))
  // 选择集合里本地图片存文件名、外链存地址；文件名不含斜杠，两者不会混淆。
  const selectedImageSet = selection.selectedSet
  const selectedImages = selection.selected
  const selectedLocalImages = computed(() => selectedImages.value.filter((value) => !isLinkValue(value)))
  const selectedLinks = computed(() => selectedImages.value.filter(isLinkValue))
  const areAllCurrentPageImagesSelected = selection.allVisibleSelected

  const currentCollectionCoverUrl = computed(() => {
    if (!currentCollection.value) return ''
    const local = currentCollection.value.cover || detailResources.images[0]
    if (local) return getLocalImageApiUrl(currentCollection.value.name, local)
    return detailResources.links[0] || ''
  })
  const currentCollectionApiUrl = computed(() => currentCollection.value ? getBaseRedirectUrl(currentCollection.value.name) : '')
  const currentCollectionTotalCount = computed(() => currentCollection.value?.totalCount || 0)
  const totalLocalImages = computed(() => collections.value.reduce((sum, item) => sum + (item.localCount || 0), 0))
  const totalLinks = computed(() => collections.value.reduce((sum, item) => sum + (item.linkCount || 0), 0))
  const filteredCollections = computed(() => {
    const query = collectionSearchQuery.value.trim().toLowerCase()
    return collections.value.filter((item) => {
      const matchesQuery = !query
        || item.name.toLowerCase().includes(query)
        || (item.description || '').toLowerCase().includes(query)
      return matchesQuery && matchesCollectionFilter(item, collectionFilter.value)
    })
  })

  function toggleCardMenu(img: string) {
    activeCardMenu.value = activeCardMenu.value === img ? null : img
  }

  function closeCardMenu() {
    activeCardMenu.value = null
  }

  function toggleCollectionMenu(name: string) {
    activeCollectionMenu.value = activeCollectionMenu.value === name ? null : name
  }

  function closeDropdowns() {
    activeCollectionMenu.value = null
    activeCardMenu.value = null
  }

  function handleGalleryItemClick(item: AssetGalleryItem, event?: ClickModifiers) {
    const values = galleryItems.value.map((entry) => entry.value)
    if (!selection.handleClick(item.value, values, event)) openImage(item.src)
  }

  function getCollectionPreviewState(name: string): CollectionPreviewState | undefined {
    return collectionPreviews[name]
  }

  function getCollectionPreviewImages(name: string): string[] {
    return collectionPreviews[name]?.images || []
  }

  function getCollectionCardPreviewImages(name: string): string[] {
    return getCollectionPreviewImages(name).slice(0, 6)
  }

  function invalidateCollectionPreview(...names: string[]) {
    for (const name of names) delete collectionPreviews[name]
  }

  async function loadCollectionPreview(collection: CollectionInfo) {
    if (!collection.hasContent || collectionPreviews[collection.name]?.images.length || collectionPreviews[collection.name]?.loading) return
    const state = reactive<CollectionPreviewState>({ loading: true, images: [] })
    collectionPreviews[collection.name] = state

    try {
      const data = await sendChatLunaMemes('chatluna-memes/getCollectionResources', collection.name, { limit: 9 })
      if (collectionPreviews[collection.name] !== state) return
      state.images = data.items.map((item) => item.type === 'local'
        ? getLocalImageApiUrl(collection.name, item.filename) : item.value)
    } catch {
      if (collectionPreviews[collection.name] === state) state.images = []
    } finally {
      if (collectionPreviews[collection.name] === state) state.loading = false
    }
  }

  async function warmCollectionPreviews() {
    await settledBatch(collections.value.filter((item) => item.hasContent).slice(0, 24), loadCollectionPreview)
  }

  async function createCollection() {
    const name = await promptDialog({
      title: '新建表情包',
      message: '名称会出现在访问地址里，也会展示给 ChatLuna。',
      confirmText: '创建',
      input: { placeholder: '例如：猫猫', maxlength: 64, validate: validateRouteName },
    })
    if (!name) return

    try {
      loading.value = true
      const success = await sendChatLunaMemes('chatluna-memes/createCollection', name)
      if (!success) {
        showToast(`已存在名为「${name}」的表情包`, 'error')
        return
      }
      showToast(`已创建「${name}」`, 'success')
      await fetchState()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建失败', 'error')
    } finally {
      loading.value = false
    }
  }

  async function confirmDeleteCollection(name: string) {
    activeCollectionMenu.value = null
    if (!await confirmDialog({ title: `删除表情包「${name}」？`, message: '其中的本地图片文件和外链会一起删除，无法恢复。', confirmText: '删除', danger: true })) return

    try {
      loading.value = true
      await sendChatLunaMemes('chatluna-memes/deleteCollection', name)
      showToast(`已删除「${name}」`, 'success')
      invalidateCollectionPreview(name)
      exitCollectionDetail()
      await fetchState()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除失败', 'error')
    } finally {
      loading.value = false
    }
  }

  let galleryReloadTimer: ReturnType<typeof setTimeout> | undefined
  let suppressGalleryWatch = 0

  async function enterCollectionDetail(item: CollectionInfo) {
    activeCollectionMenu.value = null
    clearTimeout(galleryReloadTimer)
    pageLoader.invalidate()
    detailResources.images = []
    detailResources.links = []
    galleryTotal.value = 0
    currentCollection.value = item
    sessionStorage.setItem('chatluna_memes_active_collection', item.name)
    // 重置筛选与页码时不触发防抖 watcher，避免作废下面的首次加载或发双重请求。
    suppressGalleryWatch++
    try {
      currentGalleryTab.value = 'all'
      externalLinksText.value = ''
      gallerySearch.value = ''
      gallerySort.value = 'name'
      galleryFilter.value = 'all'
      galleryViewMode.value = 'grid'
      apiPreviewUrl.value = ''
      currentPage.value = 1
      selection.clear()
      await nextTick()
    } finally {
      suppressGalleryWatch--
    }
    await loadCollectionResources(item.name)
  }

  function exitCollectionDetail() {
    clearTimeout(galleryReloadTimer)
    pageLoader.invalidate()
    currentCollection.value = null
    detailResources.images = []
    detailResources.links = []
    galleryTotal.value = 0
    sessionStorage.removeItem('chatluna_memes_active_collection')
    apiPreviewUrl.value = ''
    selection.clear()
  }

  async function loadCollectionResources(name: string) {
    if (currentCollection.value?.name !== name) return
    try {
      const data = await pageLoader.load(name, {
        offset: (currentPage.value - 1) * pageSize.value,
        limit: pageSize.value,
        type: currentGalleryTab.value,
        search: gallerySearch.value,
        sort: gallerySort.value,
        selected: galleryFilter.value === 'selected' ? selectedImages.value : undefined,
      })
      if (!data || currentCollection.value?.name !== name) return
      galleryTotal.value = data.total
      if (currentPage.value > totalPages.value) {
        currentPage.value = totalPages.value
        return
      }
      detailResources.images = data.items.filter((item) => item.type === 'local').map((item) => item.filename)
      detailResources.links = data.items.filter((item) => item.type === 'external').map((item) => item.value)
      galleryRefreshTick.value++
      onResourcesLoaded(name, data.items)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加载表情包图片失败', 'error')
    }
  }

  async function refreshCollectionResources() {
    if (!currentCollection.value) return
    loading.value = true
    try {
      galleryRefreshTick.value++
      await loadCollectionResources(currentCollection.value.name)
      await fetchState()
      showToast('已刷新', 'success')
    } finally {
      loading.value = false
    }
  }

  /** 随机预览直接交给 <img> 加载：随机结果可能 302 到外链，用 fetch 跟随会被跨域策略拦下。 */
  function testCurrentCollectionApi() {
    if (!currentCollection.value) return
    apiPreviewLoading.value = true
    apiPreviewUrl.value = `${currentCollectionApiUrl.value}?_ml=${Date.now()}`
  }

  function onApiPreviewLoad() {
    apiPreviewLoading.value = false
  }

  function onApiPreviewError() {
    apiPreviewLoading.value = false
    apiPreviewUrl.value = ''
    showToast(CROSS_ORIGIN_HINT, 'error')
  }

  // 表情包信息编辑（名称与描述）
  const collectionEditor = reactive({ open: false, original: '', name: '', description: '', saving: false })
  const collectionEditorNameError = computed(() => {
    const name = collectionEditor.name.trim()
    if (!name || name === collectionEditor.original) return ''
    return validateRouteName(name) || ''
  })

  function openCollectionEditor(item: CollectionInfo) {
    activeCollectionMenu.value = null
    collectionEditor.original = item.name
    collectionEditor.name = item.name
    collectionEditor.description = item.description || ''
    collectionEditor.open = true
  }

  async function syncCollectionAfterEdit(oldName: string, name: string, renamed: boolean) {
    if (renamed) invalidateCollectionPreview(oldName, name)
    await fetchState()
    if (currentCollection.value?.name !== oldName) return
    const match = collections.value.find((item) => item.name === name)
    if (!match) return
    currentCollection.value = match
    sessionStorage.setItem('chatluna_memes_active_collection', name)
    if (renamed) await loadCollectionResources(name)
  }

  async function saveCollectionEditor() {
    const oldName = collectionEditor.original
    const name = collectionEditor.name.trim()
    const description = collectionEditor.description.trim()
    if (!name || collectionEditorNameError.value) return
    const renamed = name !== oldName
    if (renamed && !await confirmDialog({
      title: `把「${oldName}」改名为「${name}」？`,
      message: `随机图地址会变成 ${getBaseRedirectUrl(name)}，\n旧地址将无法访问，用到旧地址的地方需要一起改。`,
      confirmText: '改名并保存',
    })) return

    collectionEditor.saving = true
    // 改名成功后描述保存失败时，界面也要换成新名字，否则重试会拿旧名字再改一次。
    let renamedDone = false
    try {
      if (renamed) {
        if (!await sendChatLunaMemes('chatluna-memes/renameCollection', oldName, name)) throw new Error('表情包不存在，可能已被删除')
        renamedDone = true
        collectionEditor.original = name
      }
      const previous = collections.value.find((item) => item.name === oldName)?.description || ''
      if (description !== previous) await sendChatLunaMemes('chatluna-memes/setCollectionDescription', name, description)
      collectionEditor.open = false
      showToast('已保存表情包信息', 'success')
      await syncCollectionAfterEdit(oldName, name, renamed)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存表情包信息失败', 'error')
      if (renamedDone) await syncCollectionAfterEdit(oldName, name, true)
    } finally {
      collectionEditor.saving = false
    }
  }

  async function addExternalLinks() {
    if (!currentCollection.value) return
    const text = externalLinksText.value.trim()
    if (!text) {
      showToast('请至少填写一个链接', 'error')
      return
    }

    const name = currentCollection.value.name
    try {
      loading.value = true
      const count = await sendChatLunaMemes('chatluna-memes/addLinks', name, text)
      showToast(count ? `已导入 ${count} 个外链` : '没有新的外链（可能格式不对或已存在）', count ? 'success' : 'error')
      externalLinksText.value = ''
      if (count) {
        showImportLinks.value = false
        invalidateCollectionPreview(name)
      }
      await loadCollectionResources(name)
      await fetchState()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入失败', 'error')
    } finally {
      loading.value = false
    }
  }

  async function deleteExternalLink(collectionName: string, link: string) {
    if (!await confirmDialog({ title: '删除这个外链？', message: link, confirmText: '删除', danger: true })) return

    try {
      loading.value = true
      await sendChatLunaMemes('chatluna-memes/deleteLink', collectionName, link)
      showToast('已删除外链', 'success')
      if (currentCollection.value?.name === collectionName) selection.remove(link)
      invalidateCollectionPreview(collectionName)
      await loadCollectionResources(collectionName)
      await fetchState()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除链接失败', 'error')
    } finally {
      loading.value = false
    }
  }

  async function confirmDeleteImage(collectionName: string, filename: string) {
    if (!await confirmDialog({ title: '删除这张图片？', message: `${filename} 会从磁盘删除，无法恢复。`, confirmText: '删除', danger: true })) return

    try {
      loading.value = true
      await sendChatLunaMemes('chatluna-memes/deleteLocalImage', collectionName, filename)
      showToast('已删除图片', 'success')
      if (currentCollection.value?.name === collectionName) selection.remove(filename)
      invalidateCollectionPreview(collectionName)
      await loadCollectionResources(collectionName)
      await fetchState()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除失败', 'error')
    } finally {
      loading.value = false
    }
  }

  async function deleteSelectedImages() {
    if (!currentCollection.value || !selectedImages.value.length) return
    const names = selectedImages.value
    const localCount = selectedLocalImages.value.length
    const linkCount = selectedLinks.value.length
    const message = [
      localCount && `${localCount} 张本地图片会从磁盘删除，无法恢复。`,
      linkCount && `${linkCount} 个外链会从表情包里移除。`,
    ].filter(Boolean).join('\n')
    if (!await confirmDialog({ title: `删除选中的 ${names.length} 项？`, message, confirmText: '删除', danger: true })) return

    try {
      loading.value = true
      const source = currentCollection.value.name
      const results = await settledBatch(names, async (value) => {
        const ok = isLinkValue(value)
          ? await sendChatLunaMemes('chatluna-memes/deleteLink', source, value)
          : await sendChatLunaMemes('chatluna-memes/deleteLocalImage', source, value)
        if (!ok) throw new Error('删除失败')
      })
      const failed = names.filter((_, index) => results[index].status === 'rejected')
      showToast(failed.length ? `已删除 ${names.length - failed.length} 张，${failed.length} 张失败` : `已删除 ${names.length} 张`, failed.length ? 'error' : 'success')
      if (currentCollection.value?.name === source) selection.replace(failed)
      if (failed.length < names.length) invalidateCollectionPreview(source)
      await loadCollectionResources(source)
      await fetchState()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '批量删除失败', 'error')
    } finally {
      loading.value = false
    }
  }

  async function moveImage(source: string, target: string | null, filename: string) {
    target = target || await pickCollection('移动到表情包', filename, source)
    if (!target) return
    try {
      loading.value = true
      const newFilename = await sendChatLunaMemes('chatluna-memes/moveLocalImage', source, target, filename)
      if (newFilename) {
        showToast(`已移动到「${target}」`, 'success')
        if (currentCollection.value?.name === source) selection.remove(filename)
        invalidateCollectionPreview(source, target)
        await loadCollectionResources(source)
        await fetchState()
      } else {
        showToast('移动失败', 'error')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移动失败', 'error')
    } finally {
      loading.value = false
    }
  }

  async function moveSelectedImages() {
    if (!currentCollection.value || !selectedImages.value.length) return
    const source = currentCollection.value.name
    const target = await pickCollection(`移动选中的 ${selectedImages.value.length} 项`, '选择目标表情包', source)
    if (!target) return
    if (target === source) {
      showToast('不能移动到当前表情包', 'error')
      return
    }

    const names = selectedImages.value
    try {
      loading.value = true
      const results = await settledBatch(names, async (value) => {
        if (isLinkValue(value)) {
          if (!await sendChatLunaMemes('chatluna-memes/moveLink', source, target, value)) throw new Error('移动失败')
          return
        }
        if (!await sendChatLunaMemes('chatluna-memes/moveLocalImage', source, target, value)) throw new Error('移动失败')
      })
      const failed = names.filter((_, index) => results[index].status === 'rejected')
      showToast(failed.length ? `已移动 ${names.length - failed.length} 张到「${target}」，${failed.length} 张失败` : `已移动 ${names.length} 张到「${target}」`, failed.length ? 'error' : 'success')
      if (currentCollection.value?.name === source) selection.replace(failed)
      if (failed.length < names.length) invalidateCollectionPreview(source, target)
      await loadCollectionResources(source)
      await fetchState()
    } catch (err) {
      showToast(err instanceof Error ? err.message : '批量移动失败', 'error')
    } finally {
      loading.value = false
    }
  }

  watch([gallerySearch, gallerySort, galleryFilter, currentGalleryTab], () => {
    if (!suppressGalleryWatch) currentPage.value = 1
  })
  watch([gallerySearch, gallerySort, galleryFilter, currentGalleryTab, currentPage, pageSize], () => {
    if (suppressGalleryWatch || !currentCollection.value) return
    pageLoader.invalidate()
    clearTimeout(galleryReloadTimer)
    galleryReloadTimer = setTimeout(() => {
      if (currentCollection.value) void loadCollectionResources(currentCollection.value.name)
    }, 120)
  })
  watch(selectedImages, () => {
    if (!suppressGalleryWatch && galleryFilter.value === 'selected' && currentCollection.value) {
      void loadCollectionResources(currentCollection.value.name)
    }
  })
  watch([collectionSearchQuery, collectionFilter], () => {
    activeCollectionMenu.value = null
  })
  onUnmounted(() => {
    pageLoader.invalidate()
    clearTimeout(galleryReloadTimer)
  })

  return {
    totalLocalImages,
    totalLinks,
    collectionSearchQuery,
    collectionFilter,
    filteredCollections,
    activeCollectionMenu,
    toggleCollectionMenu,
    externalLinksText,
    detailResources,
    currentGalleryTab,
    showImportLinks,
    selectedImageSet,
    selectedImages,
    selectedLocalImages,
    selectedLinks,
    areAllCurrentPageImagesSelected,
    isImageSelected: selection.isSelected,
    getImageSelectionIndex: selection.getSelectionIndex,
    toggleImageSelection: selection.toggle,
    removeSelectedImages: selection.remove,
    clearSelectedImages: selection.clear,
    toggleSelectCurrentPage: () => selection.toggleBatch(),
    selectAllCurrentPageImages: () => selection.selectAll(),
    handleGalleryItemClick,
    gallerySearch,
    gallerySort,
    galleryFilter,
    galleryViewMode,
    galleryRefreshTick,
    apiPreviewUrl,
    apiPreviewLoading,
    activeCardMenu,
    toggleCardMenu,
    closeCardMenu,
    closeDropdowns,
    currentPage,
    galleryItems,
    totalPages,
    currentCollectionCoverUrl,
    currentCollectionApiUrl,
    currentCollectionTotalCount,
    getCollectionPreviewState,
    getCollectionPreviewImages,
    getCollectionCardPreviewImages,
    invalidateCollectionPreview,
    warmCollectionPreviews,
    createCollection,
    confirmDeleteCollection,
    enterCollectionDetail,
    exitCollectionDetail,
    loadCollectionResources,
    refreshCollectionResources,
    testCurrentCollectionApi,
    onApiPreviewLoad,
    onApiPreviewError,
    collectionEditor,
    collectionEditorNameError,
    openCollectionEditor,
    saveCollectionEditor,
    addExternalLinks,
    deleteExternalLink,
    confirmDeleteImage,
    deleteSelectedImages,
    moveImage,
    moveSelectedImages,
  }
}
