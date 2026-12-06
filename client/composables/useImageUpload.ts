import { ref, type Ref } from 'vue'
import { adminFetch } from './adminFetch'
import { MAX_IMAGE_BYTES } from '../../src/constants'
import type { ShowToast } from './useToast'
import type { ConsoleCollectionInfo as CollectionInfo } from '../../src/console-rpc'

const STAGING_SIZE_THRESHOLD = 10 * 1024 * 1024

interface ImageUploadDeps {
  currentCollection: Ref<CollectionInfo | null>
  showToast: ShowToast
  getBackendBaseUrl: () => string
  stageFilteredFiles: (items: Array<{ file: File; reason: string }>) => Promise<number>
  invalidateCollectionPreview: (...names: string[]) => void
  loadCollectionResources: (name: string) => Promise<void>
  fetchState: () => Promise<void>
}

/** 表情包图片拖拽、选取、体积校验、超大转待审区与上传进度。 */
export function useImageUpload({
  currentCollection,
  showToast,
  getBackendBaseUrl,
  stageFilteredFiles,
  invalidateCollectionPreview,
  loadCollectionResources,
  fetchState,
}: ImageUploadDeps) {
  const dragOver = ref(false)
  const fileInput = ref<HTMLInputElement | null>(null)
  const uploadProgress = ref<{ done: number; total: number } | null>(null)

  function triggerFileInput() {
    fileInput.value?.click()
  }

  function onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement
    if (input.files) {
      void uploadFiles(input.files)
      input.value = ''
    }
  }

  function onDrop(event: DragEvent) {
    dragOver.value = false
    if (event.dataTransfer?.files) {
      void uploadFiles(event.dataTransfer.files)
    }
  }

  async function uploadFiles(files: FileList) {
    if (!currentCollection.value) return

    const destinationCollection = currentCollection.value.name
    const fileList = Array.from(files)
    if (fileList.length > 500) {
      showToast('一次最多上传 500 张，请分批上传', 'error')
      return
    }
    if (fileList.some((file) => file.size > MAX_IMAGE_BYTES)) {
      showToast('单张图片不能超过 50 MB', 'error')
      return
    }

    const imageFiles = fileList.filter((file) => {
      const name = file.name.toLowerCase()
      return file.type.startsWith('image/') || /\.(jpe?g|png|gif|bmp|webp|svg|tiff?|psd|avif)$/.test(name)
    })
    if (!imageFiles.length) {
      showToast('没有可上传的图片文件', 'error')
      return
    }

    const avifFiles = imageFiles.filter((file) => file.name.toLowerCase().endsWith('.avif'))
    const compatibleImageFiles = imageFiles.filter((file) => !file.name.toLowerCase().endsWith('.avif'))
    const stagingMap = new Map<File, string>()

    for (const file of compatibleImageFiles) {
      if (file.size > STAGING_SIZE_THRESHOLD) {
        stagingMap.set(file, '超过 10 MB，需人工确认')
      }
    }

    const stagingItems = Array.from(stagingMap, ([file, reason]) => ({ file, reason }))
    const uploadableFiles = compatibleImageFiles.filter((file) => !stagingMap.has(file))

    const stagedCount = stagingItems.length ? await stageFilteredFiles(stagingItems) : 0

    if (!uploadableFiles.length) {
      if (stagedCount > 0) {
        const avifHint = avifFiles.length ? `，${avifFiles.length} 张 AVIF 已直接拦截` : ''
        showToast(`${stagedCount} 张超大图片已放入待审区${avifHint}`, 'success')
      } else if (avifFiles.length) {
        showToast('暂不支持 AVIF，请先转成 JPG、PNG、GIF 或 WEBP', 'error')
      } else {
        showToast('超大图片放入待审区失败', 'error')
      }
      await fetchState()
      return
    }

    let successCount = 0
    let failedCount = 0

    for (let i = 0; i < uploadableFiles.length; i++) {
      const file = uploadableFiles[i]
      uploadProgress.value = { done: i, total: uploadableFiles.length }

      try {
        const formData = new FormData()
        formData.append('images', file)

        const response = await adminFetch(`${getBackendBaseUrl()}/api/admin/collections/${encodeURIComponent(destinationCollection)}/images`, {
          method: 'POST',
          body: formData,
        })

        if (response.ok) {
          const resData = await response.json()
          if (resData.ok && resData.uploaded?.length > 0) successCount++
          else failedCount++
        } else {
          failedCount++
        }
      } catch {
        failedCount++
      }
    }

    uploadProgress.value = null
    const stagedHint = stagedCount ? `，另有 ${stagedCount} 张进入待审区` : ''
    const avifHint = avifFiles.length ? `，${avifFiles.length} 张 AVIF 已直接拦截` : ''

    if (successCount > 0) {
      invalidateCollectionPreview(destinationCollection)
      showToast(`已上传 ${successCount} 张${failedCount ? `，${failedCount} 张失败` : ''}${stagedHint}${avifHint}`, failedCount ? 'error' : 'success')
    } else {
      showToast(`上传失败${stagedHint}${avifHint}`, 'error')
    }

    await loadCollectionResources(destinationCollection)
    await fetchState()
  }

  return {
    dragOver,
    fileInput,
    uploadProgress,
    triggerFileInput,
    onFileSelected,
    onDrop,
    uploadFiles,
  }
}
