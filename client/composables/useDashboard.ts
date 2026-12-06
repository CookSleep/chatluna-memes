import { onMounted, onUnmounted, ref } from 'vue'
import { sendChatLunaMemes } from './rpc'
import { adminFetch } from './adminFetch'
import { useAnnotationStatus } from './useAnnotationStatus'
import { useCollectionGallery } from './useCollectionGallery'
import { useDialog } from './useDialog'
import { useEndpoints } from './useEndpoints'
import { useImageUpload } from './useImageUpload'
import { useMetadataEditor } from './useMetadataEditor'
import { usePreview } from './usePreview'
import { useSettings } from './useSettings'
import { useStaging } from './useStaging'
import { useToast } from './useToast'
import { readSessionOption } from '../utils/format'
import type {
  ConsoleCollectionInfo as CollectionInfo,
  ConsoleEndpointInfo as EndpointInfo,
  ConsoleSettingsSummary,
} from '../../src/console-rpc'

export type MainMenu = 'config' | 'resources' | 'distribution' | 'staging' | 'preview'

const RESERVED_ROUTE_NAMES = ['config', 'admin', 'admin-login', 'admin-logout', 'api', 'css', 'js', 'picture', 'view', 'project_bg', 'static']

export function useDashboard() {
  const activeMenu = ref<MainMenu>(readSessionOption('chatluna_memes_active_menu', 'resources', ['config', 'resources', 'distribution', 'staging', 'preview']))
  const loading = ref(true)
  // 首次加载完成前显示整页加载；之后的操作只显示顶部进度条，不卸载页面。
  const initialized = ref(false)
  const settings = ref<ConsoleSettingsSummary | null>(null)
  const authEnabled = ref(true)

  const backendPath = ref('/chatluna-memes')
  const baseUrl = ref('http://localhost:5140')
  const endpoints = ref<EndpointInfo[]>([])
  const collections = ref<CollectionInfo[]>([])
  const currentCollection = ref<CollectionInfo | null>(null)

  const { toast, showToast } = useToast()
  const dialogApi = useDialog()
  const { confirmDialog, promptDialog, chooseDialog } = dialogApi
  const annotation = useAnnotationStatus(showToast, confirmDialog)

  function getBackendBaseUrl(): string {
    const cleanBase = baseUrl.value.endsWith('/') ? baseUrl.value.slice(0, -1) : baseUrl.value
    const cleanPath = backendPath.value.startsWith('/') ? backendPath.value : `/${backendPath.value}`
    const formattedPath = cleanPath.endsWith('/') ? cleanPath.slice(0, -1) : cleanPath
    return `${cleanBase}${formattedPath}`
  }

  function getRouteDisplayPath(suffix: string): string {
    const cleanPath = backendPath.value.endsWith('/') ? backendPath.value.slice(0, -1) : backendPath.value
    return `${cleanPath}/${encodeURIComponent(suffix)}`
  }

  /** 展示用路径，不做百分号编码，便于阅读；复制时仍使用编码后的完整地址。 */
  function getDisplayPath(suffix: string): string {
    const cleanPath = backendPath.value.endsWith('/') ? backendPath.value.slice(0, -1) : backendPath.value
    return `${cleanPath}/${suffix}`
  }

  function getBaseRedirectUrl(suffix: string): string {
    return `${getBackendBaseUrl()}/${encodeURIComponent(suffix)}`
  }

  function getLocalImageApiUrl(collection: string, filename: string): string {
    return `${getBackendBaseUrl()}/api/collections/${encodeURIComponent(collection)}/images/${encodeURIComponent(filename)}`
  }

  function getStagedImageUrl(id: string): string {
    return `${getBackendBaseUrl()}/api/admin/staged-images/${encodeURIComponent(id)}`
  }

  function validateRouteName(value: string): string | void {
    if (!value) return '名称不能为空'
    if (/[\/\\?%*:|"<>.]/.test(value)) return '不能包含 / \\ ? % * : | " < > . 等字符'
    if (RESERVED_ROUTE_NAMES.includes(value)) return '这是保留名称，请换一个'
    if (collections.value.some((item) => item.name === value)) return '已有同名表情包'
    if (endpoints.value.some((item) => item.name === value)) return '已有同名外部图源'
  }

  async function pickCollection(title: string, message?: string, exclude?: string): Promise<string | null> {
    if (!collections.value.some((item) => item.name !== exclude)) {
      showToast('还没有可用的表情包，请先新建一个', 'error')
      return null
    }
    const choices = collections.value.map((item) => ({
      label: item.name,
      value: item.name,
      description: [item.description, `${item.totalCount} 张`].filter(Boolean).join(' · '),
      disabled: item.name === exclude,
    }))
    return chooseDialog({ title, message, confirmText: '确定', choices })
  }

  async function copyToClipboard(text: string, label = '链接') {
    try {
      await navigator.clipboard.writeText(text)
      showToast(`已复制${label}`, 'success')
    } catch {
      showToast('复制失败', 'error')
    }
  }

  function openImage(url: string) {
    if (url.startsWith(`${getBackendBaseUrl()}/api/admin/`)) {
      const previewWindow = window.open('', '_blank')
      void adminFetch(url).then(async (response) => {
        if (!response.ok) throw new Error('原图加载失败')
        const objectUrl = URL.createObjectURL(await response.blob())
        if (previewWindow) previewWindow.location.href = objectUrl
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000)
      }).catch((error) => { previewWindow?.close(); showToast(error.message, 'error') })
      return
    }
    window.open(url, '_blank', 'noopener')
  }

  const gallery = useCollectionGallery({
    loading, collections, currentCollection, showToast, confirmDialog, promptDialog,
    pickCollection, validateRouteName, getBaseRedirectUrl, getLocalImageApiUrl, openImage, fetchState,
    onResourcesLoaded: (name, items) => metadata.syncMetadataCache(name, items),
  })
  const metadata = useMetadataEditor({
    currentCollection, selectedImages: gallery.selectedLocalImages, selectedImageSet: gallery.selectedImageSet,
    getLocalImageApiUrl, showToast, confirmDialog,
  })
  const staging = useStaging({
    loading, currentCollection, showToast, confirmDialog, pickCollection, fetchState,
    loadCollectionResources: gallery.loadCollectionResources, invalidateCollectionPreview: gallery.invalidateCollectionPreview,
  })
  const upload = useImageUpload({
    currentCollection, showToast, getBackendBaseUrl, stageFilteredFiles: staging.stageFilteredFiles,
    invalidateCollectionPreview: gallery.invalidateCollectionPreview, loadCollectionResources: gallery.loadCollectionResources, fetchState,
  })
  const preview = usePreview({
    collections, endpoints, getRouteDisplayPath, getBaseRedirectUrl, getBackendBaseUrl,
    getCollectionPreviewImages: gallery.getCollectionPreviewImages, refreshAnnotationStatus: annotation.refreshAnnotationStatus, showToast,
  })
  const config = useSettings({ showToast, confirmDialog, onSaved: () => fetchState() })
  const endpointEditor = useEndpoints({ loading, showToast, confirmDialog, fetchState, validateRouteName, getBaseRedirectUrl })

  async function fetchState() {
    try {
      // 管理页和接口在同一个 Koishi 服务上，直接用当前页面的 origin；selfUrl 是机器人发图用的对外地址，不一定能从浏览器访问。
      baseUrl.value = window.location.origin

      const state = await sendChatLunaMemes('chatluna-memes/getState')
      if (state) {
        if (state.backendPath) backendPath.value = state.backendPath
        authEnabled.value = state.authEnabled !== false
        endpoints.value = Array.isArray(state.endpoints) ? state.endpoints : []
        collections.value = Array.isArray(state.collections) ? state.collections : []
        staging.stagedImages.value = Array.isArray(state.stagedImages) ? state.stagedImages : []
        settings.value = state.settings || null
        if (currentCollection.value) {
          const match = collections.value.find((c) => c.name === currentCollection.value?.name)
          if (match) currentCollection.value = match
        }
        void gallery.warmCollectionPreviews()
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '获取插件状态同步失败', 'error')
    }
  }

  async function switchMainMenu(menu: MainMenu) {
    if (menu === activeMenu.value) return
    if (activeMenu.value === 'config' && !await config.confirmLeaveConfig()) return
    activeMenu.value = menu
    sessionStorage.setItem('chatluna_memes_active_menu', menu)
    if (menu === 'staging') {
      void staging.refreshStagedImages()
    } else {
      staging.clearSelectedStaged()
    }
    if (menu === 'config') {
      void config.loadConfig()
    }
    if (menu === 'preview') {
      await preview.fetchSettingsPreview()
    }
  }

  /** 跳到「配置」并定位到指定的分区或设置项。 */
  async function openConfig(target: string) {
    config.configTarget.value = target
    await switchMainMenu('config')
  }

  /** 跳到「预览」并定位到指定卡片。等数据加载完再滚动，否则上方卡片变高会把目标挤走。 */
  async function openPreview(target: string) {
    await switchMainMenu('preview')
    if (activeMenu.value === 'preview') preview.previewTarget.value = target
  }

  /** 没有启用 auth 插件时提醒风险：每次打开浏览器提示一次，选「不再提示」后不再出现。 */
  async function warnAuthDisabled() {
    const dismissedKey = 'chatluna_memes_auth_notice_dismissed'
    const shownKey = 'chatluna_memes_auth_notice_shown'
    try {
      if (localStorage.getItem(dismissedKey) === '1' || sessionStorage.getItem(shownKey) === '1') return
      sessionStorage.setItem(shownKey, '1')
    } catch {}
    const dismissed = await confirmDialog({
      title: '未启用 auth 插件',
      message: [
        '现在打开 Koishi 控制台不需要登录。',
        '如果机器人不小心把图片地址以文字形式发到了别人看得到的地方，别人就能顺着这个地址找到你的控制台：不只能看到、改动这里的表情包和设置，还能操作整个 Koishi。',
        '建议启用 Koishi 的 auth 插件后再使用。如果你清楚这个风险，可以忽略这条提示。',
      ].join('\n\n'),
      cancelText: '我知道了',
      confirmText: '不再提示',
      warning: true,
    })
    if (dismissed) try { localStorage.setItem(dismissedKey, '1') } catch {}
  }

  onMounted(async () => {
    window.addEventListener('click', gallery.closeDropdowns)
    loading.value = true
    await fetchState()
    if (!authEnabled.value) void warnAuthDisabled()

    // 恢复刷新前打开的表情包详情。
    if (activeMenu.value === 'resources') {
      const savedCol = sessionStorage.getItem('chatluna_memes_active_collection')
      if (savedCol) {
        const col = collections.value.find((c) => c.name === savedCol)
        if (col) await gallery.enterCollectionDetail(col)
      }
    } else if (activeMenu.value === 'staging') {
      await staging.refreshStagedImages()
    } else if (activeMenu.value === 'preview') {
      await preview.fetchSettingsPreview()
    } else if (activeMenu.value === 'config') {
      await config.loadConfig()
    }

    loading.value = false
    initialized.value = true
  })

  onUnmounted(() => {
    window.removeEventListener('click', gallery.closeDropdowns)
  })

  return {
    ...annotation, ...dialogApi, ...gallery, ...metadata, ...staging, ...upload, ...preview, ...config, ...endpointEditor,
    toast, activeMenu, loading, initialized, settings, backendPath, endpoints, collections, currentCollection,
    switchMainMenu, openConfig, openPreview,
    getDisplayPath, getBaseRedirectUrl, getLocalImageApiUrl, getStagedImageUrl, copyToClipboard, openImage,
  }
}
