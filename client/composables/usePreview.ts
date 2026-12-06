import { computed, ref, type Ref } from 'vue'
import { adminFetch } from './adminFetch'
import type { ShowToast } from './useToast'
import type {
  ConsoleCollectionInfo as CollectionInfo,
  ConsoleEndpointInfo as EndpointInfo,
} from '../../src/console-rpc'

export interface PreviewRouteRow {
  id: string
  type: 'collection' | 'endpoint'
  typeLabel: string
  name: string
  description: string
  path: string
  fullUrl: string
  previewImages: string[]
}

interface PreviewDeps {
  collections: Ref<CollectionInfo[]>
  endpoints: Ref<EndpointInfo[]>
  getRouteDisplayPath: (suffix: string) => string
  getBaseRedirectUrl: (suffix: string) => string
  getBackendBaseUrl: () => string
  getCollectionPreviewImages: (name: string) => string[]
  refreshAnnotationStatus: () => Promise<void>
  showToast: ShowToast
}

/** 预览页：路由清单、提示词渲染结果与跳转定位。 */
export function usePreview({
  collections,
  endpoints,
  getRouteDisplayPath,
  getBaseRedirectUrl,
  getBackendBaseUrl,
  getCollectionPreviewImages,
  refreshAnnotationStatus,
  showToast,
}: PreviewDeps) {
  const failedEndpointPreviewIds = ref<Set<string>>(new Set())
  const routeInventoryText = ref('')
  const llmPromptPreview = ref('')
  const previewError = ref('')
  const previewTarget = ref<string | null>(null)

  const previewRouteRows = computed<PreviewRouteRow[]>(() => {
    const collectionRows = collections.value
      .filter((item) => item.hasContent)
      .map((item) => ({
        id: `collection:${item.name}`,
        type: 'collection' as const,
        typeLabel: '表情包',
        name: item.name,
        description: item.description || `${item.name} 表情包`,
        path: getRouteDisplayPath(item.name),
        fullUrl: getBaseRedirectUrl(item.name),
        previewImages: getCollectionPreviewImages(item.name).slice(0, 3),
      }))

    const endpointRows = endpoints.value.map((item) => {
      const fullUrl = getBaseRedirectUrl(item.name)
      const previewImages = failedEndpointPreviewIds.value.has(`endpoint:${item.name}`) ? [] : [fullUrl]
      return {
        id: `endpoint:${item.name}`,
        type: 'endpoint' as const,
        typeLabel: '重定向',
        name: item.name,
        description: item.description || '302 重定向',
        path: getRouteDisplayPath(item.name),
        fullUrl,
        previewImages,
      }
    })

    return [...collectionRows, ...endpointRows]
  })

  function handlePreviewImageError(row: PreviewRouteRow) {
    if (row.type !== 'endpoint') return
    const next = new Set(failedEndpointPreviewIds.value)
    next.add(row.id)
    failedEndpointPreviewIds.value = next
  }

  let previewGeneration = 0

  async function fetchSettingsPreview() {
    const generation = ++previewGeneration
    await refreshAnnotationStatus()
    if (generation !== previewGeneration) return
    try {
      const response = await adminFetch(`${getBackendBaseUrl()}/api/homepage-data`)
      if (generation !== previewGeneration) return
      if (!response.ok) {
        routeInventoryText.value = ''
        llmPromptPreview.value = ''
        previewError.value = `获取预览数据失败（${response.status}）`
        showToast(previewError.value, 'error')
        return
      }
      const data = await response.json()
      if (generation !== previewGeneration) return
      routeInventoryText.value = data.routeInventory || ''
      llmPromptPreview.value = data.llmPrompt || ''
      previewError.value = ''
    } catch (err) {
      if (generation !== previewGeneration) return
      routeInventoryText.value = ''
      llmPromptPreview.value = ''
      previewError.value = err instanceof Error ? err.message : '获取预览数据失败'
      showToast(previewError.value, 'error')
    }
  }

  return {
    failedEndpointPreviewIds,
    routeInventoryText,
    llmPromptPreview,
    previewError,
    previewTarget,
    previewRouteRows,
    handlePreviewImageError,
    fetchSettingsPreview,
  }
}
