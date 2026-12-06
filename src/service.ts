import { randomUUID } from 'crypto'
import { constants as fsConstants } from 'fs'
import fs from 'fs/promises'
import path from 'path'
import { Context, Service, Eval } from 'koishi'
import type { Settings } from './settings'
import type { AIAnnotator } from './aiAnnotator'
import {
  BACKFILL_CONCURRENCY,
  MAX_IMAGE_BYTES,
  MAX_METADATA_ALIASES,
  MAX_METADATA_TAGS,
  MAX_METADATA_ITEM_LENGTH,
} from './constants'
import { downloadImage } from './download'
import { sanitizeFilename } from './filename'
import { getImageFingerprints, hashImageBuffer } from './image-fingerprint'
import {
  IMAGE_EXTENSIONS,
  ensureSafeImageFilename,
  isAllowedImageBuffer,
  isAvifBuffer,
  mimeFromFilename,
} from './image-format'
import { mapPool, normalizeMetadataList, parseJsonStringArray } from './utils'
import {
  SAFE_ROUTE_NAME_REGEXP,
  getNextCollectionIndex,
  getStorageRoot,
  isReservedPath,
  isValidCollectionName,
  removeWithRollback,
  unusedFilename,
  withStorageLock,
} from './storage'
import { AnnotationQueue } from './annotation-queue'
import { defineMetaTable, migrateLegacyData } from './migration'
import type { ImageMetadataPayload, ImageMetadataResult, CollectionPageQuery, CollectionResourcePage } from './console-rpc'
import {
  backfillImagesFingerprints,
  backfillStagedFingerprints,
  syncExistingFilesToDatabase,
} from './service-sync'
import {
  addStagedImageBufferUnlocked,
  deleteAllStagedImagesUnlocked,
  deleteExpiredStagedImagesUnlocked,
  deleteStagedImageUnlocked,
  getSimilarStagedImages,
  getStagedImageBuffer,
  getStagedImages,
  parseStagedBase64,
  promoteStagedImageUnlocked,
  validateStagedImageBuffer,
  type SimilarStagedImagesResult,
  type StagedImageInfo,
} from './service-staging'
import {
  addEndpointUnlocked,
  buildRouteInventory,
  deleteEndpointUnlocked,
  getEndpointByName,
  getEndpoints,
  updateEndpointUnlocked,
  type ApiEndpoint,
  type ApiEndpointInput,
} from './service-endpoints'

export const CHATLUNA_MEMES_IMAGES_UPDATED = 'chatluna-memes/images-updated'

export { sanitizeFilename } from './filename'
export {
  DUPLICATE_IMAGE_ERROR_CODE,
  hashImageBuffer,
  isDuplicateImageError,
  loadOptionalSharp,
  loadPhoton,
} from './image-fingerprint'
export { isReservedPath } from './storage'
export type { ApiEndpoint, ApiEndpointInput } from './service-endpoints'
export type { SimilarStagedImageGroup, SimilarStagedImagesResult, StagedImageInfo } from './service-staging'

export interface CollectionInfo {
  name: string
  description: string
  totalCount: number
  localCount: number
  linkCount: number
  hasContent: boolean
  createdAt?: Date
  updatedAt?: Date
  cover?: string
}

export interface CollectionResource {
  type: 'local' | 'external'
  filename?: string
  value: string
  public_url?: string
}

// $or 查询包含 local/external 双分支，单批 200 确保参数总量远低于 SQLite 999 上限。
const QUERY_BATCH_SIZE = 200

export interface ChatLunaMemesServiceOptions {
  settings: Settings
  /** 首次启动时是否迁移 memesluna 的数据，见 migrateLegacyData。 */
  migrateLegacyData: boolean
}

export class ChatLunaMemesService extends Service {
  declare config: Settings
  private _readyPromise: Promise<void>
  private _readyResolve: () => void
  private _readyReject: (error: unknown) => void
  private _annotator: AIAnnotator | null = null
  private _disposed = false
  /** 批量和手动标注共享生命周期及进度统计。 */
  private _annotationQueue = new AnnotationQueue()

  constructor(ctx: Context, options: ChatLunaMemesServiceOptions) {
    super(ctx, 'chatluna_memes', true)
    this.config = options.settings
    this.defineDatabase()

    this._readyPromise = new Promise((resolve, reject) => {
      this._readyResolve = resolve
      this._readyReject = reject
    })
    void this._readyPromise.catch(() => {})

    ctx.on('ready', async () => {
      try {
        await withStorageLock(this.getStorageRoot(), async () => {
          // 迁移失败时不继续启动：同步目录会给已复制的图片另建记录，下次重试时就和原记录冲突了。
          await migrateLegacyData(ctx, this.getStorageRoot(), options.migrateLegacyData).catch((error) => {
            ctx.logger('chatluna-memes').error('迁移 memesluna 的数据失败，插件没有启动，排查后重启 Koishi 会重新迁移:', error)
            throw error
          })
          await this.ensureStorage()
        })
        this._readyResolve()
      } catch (error) {
        this._readyReject(error)
        throw error
      }
    })
    ctx.on('dispose', () => {
      this._disposed = true
      this._annotationQueue.dispose()
      this._annotator?.dispose()
    })
  }

  static inject = ['database']

  get ready() {
    return this._readyPromise
  }

  private notifyImagesChanged() {
    ;(this.ctx as any).emit(CHATLUNA_MEMES_IMAGES_UPDATED)
  }

  setAnnotator(annotator: AIAnnotator): void {
    if (this._disposed) {
      annotator.dispose()
      return
    }
    this._annotator = annotator
  }

  clearAnnotator(annotator: AIAnnotator): void {
    if (this._annotator === annotator) this._annotator = null
  }

  get annotator(): AIAnnotator | null {
    return this._annotator
  }

  /** 上传、偷图和归档后是否自动排队标注。 */
  get autoAnnotate(): boolean {
    return !!this._annotator && this.config.autoAnnotate
  }

  getAnnotationStatus() {
    return { ...this._annotationQueue.stats, requests: this._annotator?.taskStats, usage: this._annotator?.getUsageStats() }
  }

  cancelAnnotations() {
    this._annotationQueue.cancel()
    this._annotator?.cancelPending()
    return true
  }

  async queueAnnotation(rows: any[], options?: {
    force?: boolean
    /** 手动单张标注不等待已排队的批量任务。 */
    immediate?: boolean
    /** 只生成标注交给调用方，不写入数据库（编辑弹窗里由用户确认后再保存）。 */
    onPreview?: (result: { aliases: string[]; tags: string[] }) => void
    onProgress?: (success: number, fail: number) => void | Promise<void>
  }): Promise<{ success: number; fail: number; skipped: number; cancelled: number }> {
    if (!this._annotator || !rows.length) return { success: 0, fail: 0, skipped: 0, cancelled: 0 }
    return this._annotationQueue.enqueue(rows, this.config.aiConcurrency || 2, async (row, signal) => {
      // 排队期间图片可能已移动/删除；始终读取当前记录。
      const stored = row.id ? await this.getImageById(row.id) : null
      if (!stored || stored.type !== 'local') return 'skipped'
      if (!options?.force && (parseJsonStringArray(stored.aliases).length || parseJsonStringArray(stored.tags).length)) return 'skipped'
      if (signal.aborted) return 'cancelled'
      const image = await this.getLocalImageBuffer(stored.collection, stored.filename)
      if (!image) return 'fail'
      if (signal.aborted) return 'cancelled'
      const result = await this._annotator!.annotate(image.buffer, {
        filename: stored.filename,
        collectionName: stored.collection,
        imageUrl: `${this.config.backendPath}/${encodeURIComponent(stored.collection)}/${encodeURIComponent(stored.filename)}`,
      })
      if (signal.aborted) return 'cancelled'
      if (!result) return 'fail'
      if (options?.onPreview) {
        options.onPreview(result)
        return 'success'
      }
      return await this.updateImageAnnotation(stored.id, result.aliases, result.tags) ? 'success' : 'skipped'
    }, options?.onProgress, (error) => this.ctx.logger('chatluna-memes').warn('Annotation task failed:', error), options?.immediate)
  }

  private defineDatabase() {
    defineMetaTable(this.ctx)
    this.ctx.database.extend(
      'chatluna_memes_endpoints',
      {
        id: 'string',
        name: 'string',
        group: 'string',
        description: 'string',
        url: 'string',
        method: 'string',
        url_construction: 'string',
        model_name: 'string',
        query_params: 'string',
        proxy_settings: 'string',
        created_at: 'timestamp',
        updated_at: 'timestamp',
      },
      {
        primary: 'id',
        unique: ['name'],
      }
    )

    this.ctx.database.extend(
      'chatluna_memes_images',
      {
        id: 'string',
        collection: 'string',
        index: 'integer',
        filename: 'string',
        type: 'string',
        value: 'string',
        public_url: 'string',
        mime: 'string',
        hash: 'string',
        perceptual_hash: 'string',
        aliases: { type: 'string', initial: '[]' },
        tags: { type: 'string', initial: '[]' },
        created_at: 'timestamp',
      },
      {
        primary: 'id',
        unique: [['collection', 'index']],
        indexes: ['hash', 'collection', 'perceptual_hash'],
      }
    )

    this.ctx.database.extend(
      'chatluna_memes_staged_images',
      {
        id: 'string',
        filename: 'string',
        original_name: 'string',
        source: 'string',
        reason: 'string',
        mime: 'string',
        size: 'integer',
        hash: 'string',
        perceptual_hash: 'string',
        created_at: 'timestamp',
      },
      {
        primary: 'id',
        unique: ['filename'],
        indexes: ['hash'],
      }
    )
  }

  private getStorageRoot() {
    return getStorageRoot(this.ctx.baseDir)
  }

  private getStagingDir() {
    return path.join(this.getStorageRoot(), '.staging')
  }

  private async syncExistingFilesToDatabase() {
    await syncExistingFilesToDatabase(this.ctx, this.getStorageRoot())
  }

  private async getImageFingerprints(buffer: Buffer): Promise<{ hash: string; perceptual_hash: string }> {
    return getImageFingerprints(buffer, (msg) => this.ctx.logger('chatluna-memes').debug(msg))
  }

  private async backfillImagesFingerprints() {
    await backfillImagesFingerprints(this.ctx, this.getStorageRoot(), (buffer) => this.getImageFingerprints(buffer))
  }

  private async backfillStagedFingerprints() {
    await backfillStagedFingerprints(this.ctx, this.getStorageRoot(), (buffer) => this.getImageFingerprints(buffer))
  }

  private async ensureStorage() {
    await fs.mkdir(this.getStorageRoot(), { recursive: true })
    await fs.mkdir(this.getStagingDir(), { recursive: true })
    await this.syncExistingFilesToDatabase()
    Promise.all([
      this.backfillImagesFingerprints(),
      this.backfillStagedFingerprints(),
    ]).catch((err) => {
      this.ctx.logger('chatluna-memes').warn('Failed to backfill image fingerprints in background:', err)
    })
  }

  private async findDuplicateImageByHash(
    hash: string,
    options: { includeStaged?: boolean; includeImages?: boolean; ignoreStagedId?: string; collection?: string },
    cleanupMissing: boolean
  ): Promise<string | null> {
    if (!hash) return null

    const includeStaged = options.includeStaged ?? true
    const includeImages = options.includeImages ?? true

    if (includeStaged) {
      const stagedRows = await this.ctx.database.get('chatluna_memes_staged_images', { hash })
      for (const staged of stagedRows) {
        if (staged.id === options.ignoreStagedId) continue
        try {
          const fullPath = path.join(this.getStagingDir(), ensureSafeImageFilename(staged.filename))
          await fs.access(fullPath)
          return `待审区/${staged.original_name || staged.filename}`
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          if (cleanupMissing) {
            await this.ctx.database.remove('chatluna_memes_staged_images', { id: staged.id })
          }
        }
      }
    }

    if (includeImages) {
      const query: any = { hash }
      if (options.collection) {
        query.collection = options.collection
      }
      const imageRows = await this.ctx.database.get('chatluna_memes_images', query)
      for (const image of imageRows) {
        if (image.type === 'local') {
          try {
            const fullPath = this.resolveLocalImagePath(image.collection, image.value)
            await fs.access(fullPath)
            return `${image.collection}/${image.filename}`
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            if (cleanupMissing) {
              await this.ctx.database.remove('chatluna_memes_images', { id: image.id })
              this.notifyImagesChanged()
            }
          }
        } else {
          return `${image.collection}/${image.filename}`
        }
      }
    }

    return null
  }

  async getDuplicateImageByHash(
    hash: string,
    options: { includeStaged?: boolean; includeImages?: boolean; ignoreStagedId?: string; collection?: string } = {}
  ): Promise<string | null> {
    // 公开查重可能在不持锁路径调用，禁止顺手删库以免在改名或移图窗口期误删有效记录。
    return this.findDuplicateImageByHash(hash, options, false)
  }

  private async getExistingImageRowByHash(hash: string, collectionName: string): Promise<any | null> {
    if (!hash) return null

    const rows = await this.ctx.database.get('chatluna_memes_images', { collection: collectionName, hash })
    for (const row of rows) {
      if (row.type === 'local') {
        try {
          await fs.access(this.resolveLocalImagePath(row.collection, row.value || row.filename))
          return row
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          await this.ctx.database.remove('chatluna_memes_images', { id: row.id })
          this.notifyImagesChanged()
        }
      } else {
        return row
      }
    }

    return null
  }

  async getSimilarStagedImages(threshold = this.config.similarityThreshold || 0.9): Promise<SimilarStagedImagesResult> {
    return getSimilarStagedImages(this.ctx, threshold, () => this.backfillStagedFingerprints())
  }

  private ensureCollectionName(name: string) {
    if (!name || !SAFE_ROUTE_NAME_REGEXP.test(name)) {
      throw new Error('表情包名称无效，不能包含 /\\?%*:|"<>. 等特殊字符')
    }
    if (isReservedPath(name)) {
      throw new Error('表情包名称不能使用系统保留路径')
    }
  }

  private getCollectionDir(collectionName: string) {
    return path.join(this.getStorageRoot(), collectionName)
  }

  private getCollectionLinksFile(collectionName: string) {
    return path.join(this.getCollectionDir(collectionName), `${collectionName}.txt`)
  }

  private getCollectionDescriptionFile(collectionName: string) {
    return path.join(this.getCollectionDir(collectionName), '.description')
  }

  async getCollectionDescription(collectionName: string): Promise<string> {
    if (!isValidCollectionName(collectionName)) {
      return ''
    }
    try {
      return (await fs.readFile(this.getCollectionDescriptionFile(collectionName), 'utf8')).trim()
    } catch {
      return ''
    }
  }

  async setCollectionDescription(collectionName: string, description: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => this.setCollectionDescriptionUnlocked(collectionName, description))
  }

  private async setCollectionDescriptionUnlocked(collectionName: string, description: string): Promise<boolean> {
    this.ensureCollectionName(collectionName)
    if (!(await this.collectionExists(collectionName))) {
      return false
    }
    await fs.writeFile(this.getCollectionDescriptionFile(collectionName), description.trim(), 'utf8')
    this.notifyImagesChanged()
    return true
  }

  async renameCollection(collectionName: string, newName: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => this.renameCollectionUnlocked(collectionName, newName))
  }

  private async renameCollectionUnlocked(collectionName: string, newName: string): Promise<boolean> {
    this.ensureCollectionName(collectionName)
    this.ensureCollectionName(newName)
    if (collectionName === newName) return true
    if (!(await this.collectionExists(collectionName))) return false
    if (await this.collectionExists(newName)) throw new Error(`已经有叫「${newName}」的表情包了`)
    if (await this.getEndpointByName(newName)) throw new Error(`「${newName}」已被外部图源占用`)

    const oldDir = this.getCollectionDir(collectionName)
    const newDir = this.getCollectionDir(newName)
    await fs.rename(oldDir, newDir)
    // 尚未导入的旧版外链清单文件以表情包名命名，需要跟着改名。
    const oldLinksFile = path.join(newDir, `${collectionName}.txt`)
    const linksRenamed = await fs.rename(oldLinksFile, this.getCollectionLinksFile(newName)).then(() => true, () => false)
    try {
      await this.ctx.database.set('chatluna_memes_images', { collection: collectionName }, { collection: newName })
    } catch (error) {
      if (linksRenamed) await fs.rename(this.getCollectionLinksFile(newName), oldLinksFile)
      await fs.rename(newDir, oldDir)
      throw error
    }
    this.notifyImagesChanged()
    return true
  }

  async collectionExists(collectionName: string): Promise<boolean> {
    if (!isValidCollectionName(collectionName)) {
      return false
    }
    const dir = this.getCollectionDir(collectionName)
    try {
      const stat = await fs.stat(dir)
      return stat.isDirectory()
    } catch {
      return false
    }
  }

  async getCollections(): Promise<string[]> {
    const root = this.getStorageRoot()
    try {
      const entries = await fs.readdir(root, { withFileTypes: true })
      return entries
        .filter((e) => e.isDirectory() && isValidCollectionName(e.name))
        .map((e) => e.name)
        .sort()
    } catch {
      return []
    }
  }

  async createCollection(collectionName: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => this.createCollectionUnlocked(collectionName))
  }

  private async createCollectionUnlocked(collectionName: string): Promise<boolean> {
    this.ensureCollectionName(collectionName)
    if (await this.getEndpointByName(collectionName)) {
      throw new Error(`「${collectionName}」已被外部图源占用`)
    }
    const dir = this.getCollectionDir(collectionName)
    try {
      await fs.mkdir(dir)
      this.notifyImagesChanged()
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return false
      }
      throw error
    }
  }

  async deleteCollection(collectionName: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => this.deleteCollectionUnlocked(collectionName))
  }

  private async deleteCollectionUnlocked(collectionName: string): Promise<boolean> {
    this.ensureCollectionName(collectionName)
    if (!(await this.collectionExists(collectionName))) return false
    // 文件或数据库失败需要让调用方看到真实错误，而不是当作“不存在”。
    await removeWithRollback(
      this.getStorageRoot(),
      this.getCollectionDir(collectionName),
      () => this.ctx.database.remove('chatluna_memes_images', { collection: collectionName }),
    )
    this.notifyImagesChanged()
    return true
  }

  private resolveLocalImagePath(collectionName: string, filename: string): string {
    return path.join(this.getCollectionDir(collectionName), ensureSafeImageFilename(filename))
  }

  async getLocalImageBuffer(
    collectionName: string,
    filename: string
  ): Promise<{ buffer: Buffer; mime: string } | null> {
    if (!(await this.collectionExists(collectionName))) {
      return null
    }

    const rows = await this.ctx.database.get('chatluna_memes_images', { collection: collectionName, filename })
    if (!rows.length) {
      return null
    }

    const image = rows[0]
    if (image.type === 'external') {
      try {
        const buffer = await downloadImage(this.ctx, image.value, MAX_IMAGE_BYTES)
        return { buffer, mime: image.mime }
      } catch {
        return null
      }
    }

    let fullPath: string
    try {
      fullPath = this.resolveLocalImagePath(collectionName, image.value)
    } catch {
      return null
    }

    try {
      const buffer = await fs.readFile(fullPath)
      return {
        buffer,
        mime: image.mime,
      }
    } catch {
      return null
    }
  }

  async addLinksToCollection(collectionName: string, links: string[]): Promise<number> {
    return withStorageLock(this.getStorageRoot(), () => this.addLinksToCollectionUnlocked(collectionName, links))
  }

  private async addLinksToCollectionUnlocked(collectionName: string, links: string[]): Promise<number> {
    this.ensureCollectionName(collectionName)
    if (!(await this.collectionExists(collectionName))) {
      throw new Error(`表情包不存在：${collectionName}`)
    }

    const normalized = links
      .map((link) => link.trim())
      .filter((link) => link.startsWith('http://') || link.startsWith('https://'))

    if (!normalized.length) {
      return 0
    }

    const existingLinks = await this.ctx.database.get(
      'chatluna_memes_images',
      { collection: collectionName, type: 'external' },
      ['value'],
    )
    const existingExternalValues = new Set(existingLinks.map((img) => img.value))
    let nextIndex = await getNextCollectionIndex(this.ctx, collectionName)

    let addedCount = 0
    for (const link of normalized) {
      if (!existingExternalValues.has(link)) {
        const index = nextIndex++
        await this.ctx.database.create('chatluna_memes_images', {
          id: randomUUID(),
          collection: collectionName,
          index,
          filename: `link_${index}`,
          type: 'external',
          value: link,
          mime: 'image/jpeg',
          hash: '',
          perceptual_hash: '',
          created_at: new Date(),
        })
        existingExternalValues.add(link)
        addedCount++
      }
    }
    if (addedCount > 0) this.notifyImagesChanged()
    return addedCount
  }

  async removeLinkFromCollection(collectionName: string, link: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => this.removeLinkFromCollectionUnlocked(collectionName, link))
  }

  private async removeLinkFromCollectionUnlocked(collectionName: string, link: string): Promise<boolean> {
    this.ensureCollectionName(collectionName)
    if (!(await this.collectionExists(collectionName))) {
      return false
    }

    const existing = await this.ctx.database.get('chatluna_memes_images', { collection: collectionName, value: link, type: 'external' })
    if (!existing.length) {
      return false
    }

    await this.ctx.database.remove('chatluna_memes_images', { collection: collectionName, value: link, type: 'external' })
    this.notifyImagesChanged()
    return true
  }

  private mergeMetadataJson(a: string, b: string, max: number): string {
    return JSON.stringify(normalizeMetadataList(
      [...parseJsonStringArray(a), ...parseJsonStringArray(b)],
      max,
      MAX_METADATA_ITEM_LENGTH,
    ))
  }

  /** 把外链连同标注移到另一个表情包；目标已有同一外链时合并两边的标注。 */
  async moveLinkToCollection(sourceCollection: string, targetCollection: string, link: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), async () => {
      this.ensureCollectionName(sourceCollection)
      this.ensureCollectionName(targetCollection)
      if (sourceCollection === targetCollection) return false
      if (!(await this.collectionExists(sourceCollection)) || !(await this.collectionExists(targetCollection))) return false
      const [row] = await this.ctx.database.get('chatluna_memes_images', { collection: sourceCollection, value: link, type: 'external' })
      if (!row) return false
      const [existing] = await this.ctx.database.get('chatluna_memes_images', { collection: targetCollection, value: link, type: 'external' })
      if (existing) {
        await this.ctx.database.set('chatluna_memes_images', { id: existing.id }, {
          aliases: this.mergeMetadataJson(existing.aliases, row.aliases, MAX_METADATA_ALIASES),
          tags: this.mergeMetadataJson(existing.tags, row.tags, MAX_METADATA_TAGS),
        })
        await this.ctx.database.remove('chatluna_memes_images', { id: row.id })
      } else {
        const index = await getNextCollectionIndex(this.ctx, targetCollection)
        await this.ctx.database.set('chatluna_memes_images', { id: row.id }, {
          collection: targetCollection,
          index,
          filename: await this.deduplicateDatabaseFilename(targetCollection, `link_${index}`),
        })
      }
      this.notifyImagesChanged()
      return true
    })
  }

  private validateLocalImageInput(buffer: Buffer, originalName?: string, extHint?: string): string {
    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
      throw new Error('图片大小无效，单张图片不能超过 50MB')
    }
    const rawExt = (path.parse(originalName ?? '').ext || (extHint ? `.${extHint}` : '') || '.png').toLowerCase()
    const finalExt = rawExt === '.jpeg' ? '.jpg' : rawExt
    if (isAvifBuffer(buffer) || finalExt === '.avif') {
      throw new Error('暂不支持 AVIF 图片，请先转为 JPG、PNG、GIF 或 WEBP')
    }
    if (!IMAGE_EXTENSIONS.has(finalExt) || !isAllowedImageBuffer(buffer, finalExt)) {
      throw new Error('不支持的图片格式或文件内容无效')
    }
    return finalExt
  }

  private async deduplicateDatabaseFilename(collectionName: string, filename: string): Promise<string> {
    return unusedFilename(this.getCollectionDir(collectionName), filename, async (candidate) => {
      const rows = await this.ctx.database.get('chatluna_memes_images', { collection: collectionName, filename: candidate })
      return rows.length > 0
    })
  }

  async addLocalImageBuffer(
    collectionName: string,
    buffer: Buffer,
    originalName?: string,
    extHint?: string,
  ): Promise<{ id: string; filename: string; created?: boolean }> {
    this.ensureCollectionName(collectionName)
    const finalExt = this.validateLocalImageInput(buffer, originalName, extHint)
    // 在获取全局存储锁前计算指纹，避免图像解码阻塞其他写操作。
    const fingerprints = await this.getImageFingerprints(buffer)
    return withStorageLock(
      this.getStorageRoot(),
      () => this.addLocalImageBufferUnlocked(collectionName, buffer, originalName, extHint, fingerprints, finalExt),
    )
  }

  private async addLocalImageBufferUnlocked(
    collectionName: string,
    buffer: Buffer,
    originalName?: string,
    extHint?: string,
    precomputedFingerprints?: { hash: string; perceptual_hash: string },
    validatedExt?: string,
  ): Promise<{ id: string; filename: string; created?: boolean }> {
    this.ensureCollectionName(collectionName)
    if (!(await this.collectionExists(collectionName))) {
      throw new Error(`表情包不存在：${collectionName}`)
    }

    const finalExt = validatedExt || this.validateLocalImageInput(buffer, originalName, extHint)
    const fingerprints = precomputedFingerprints || await this.getImageFingerprints(buffer)
    const duplicate = await this.getExistingImageRowByHash(fingerprints.hash, collectionName)
    if (duplicate) return { id: duplicate.id, filename: duplicate.filename, created: false }
    const index = await getNextCollectionIndex(this.ctx, collectionName)

    const baseName = originalName ? path.basename(originalName, path.extname(originalName)) : `image-${Date.now()}`
    const safeBase = sanitizeFilename(`${baseName}${finalExt}`)
    const finalName = await this.deduplicateDatabaseFilename(collectionName, safeBase)

    const id = randomUUID()
    const dir = this.getCollectionDir(collectionName)
    const destination = path.join(dir, finalName)
    await fs.writeFile(destination, buffer, { flag: 'wx' })
    try {
      await this.ctx.database.create('chatluna_memes_images', {
        id,
        collection: collectionName,
        index,
        filename: finalName,
        type: 'local',
        value: finalName,
        mime: mimeFromFilename(finalName),
        ...fingerprints,
        aliases: '[]',
        tags: '[]',
        created_at: new Date(),
      })
    } catch (error) {
      await fs.unlink(destination)
      throw error
    }
    this.notifyImagesChanged()

    return { id, filename: finalName, created: true }
  }

  async getCollectionResourcePage(collectionName: string, input: CollectionPageQuery = {}): Promise<CollectionResourcePage> {
    this.ensureCollectionName(collectionName)
    const limit = Math.max(1, Math.min(100, Math.floor(Number(input.limit) || 24)))
    const offset = Math.max(0, Math.floor(Number(input.offset) || 0))
    if (!Number.isFinite(offset)) throw new Error('无效的分页偏移量')
    const baseQuery: any = { collection: collectionName }
    if (input.type === 'local' || input.type === 'external') baseQuery.type = input.type
    let selected: string[] | undefined
    if (input.selected !== undefined) {
      if (!Array.isArray(input.selected) || input.selected.length > 5000 || input.selected.some((item) => typeof item !== 'string')) throw new Error('无效的选中列表')
      selected = Array.from(new Set(input.selected))
      if (!selected.length) return { items: [], total: 0, offset, limit }
    }
    const search = typeof input.search === 'string' ? input.search.trim().slice(0, 200) : ''
    const searchCondition = search
      ? { $or: [{ filename: { $regex: new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') } }, { value: { $regex: new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') } }] }
      : null

    const mapPageItem = (row: any) => ({
      id: row.id,
      type: (row.type === 'external' ? 'external' : 'local') as 'local' | 'external',
      filename: row.filename,
      value: row.type === 'external' ? row.value : row.filename,
      tags: parseJsonStringArray(row.tags),
      aliases: parseJsonStringArray(row.aliases),
    })

    const buildSelectedCondition = (list: string[]) => {
      if (input.type === 'local') return { filename: list }
      if (input.type === 'external') return { value: list }
      // 前端用本地图片的文件名、外链的地址作为选择标识。
      return { $or: [{ type: 'local', filename: list }, { type: 'external', value: list }] }
    }

    // SQLite 驱动（sql.js）单条大 IN 查询会在 wasm 里越界崩溃，超过阈值时分批查询。
    if (selected && selected.length > QUERY_BATCH_SIZE) {
      const matchedMap = new Map<string, any>()
      for (let i = 0; i < selected.length; i += QUERY_BATCH_SIZE) {
        const batch = selected.slice(i, i + QUERY_BATCH_SIZE)
        const conditions: any[] = [buildSelectedCondition(batch)]
        if (searchCondition) conditions.push(searchCondition)
        const batchQuery: any = { ...baseQuery }
        if (conditions.length === 1) Object.assign(batchQuery, conditions[0])
        else batchQuery.$and = conditions
        const batchRows = await this.ctx.database.get('chatluna_memes_images', batchQuery)
        for (const row of batchRows) matchedMap.set(row.id, row)
      }
      const direction = input.sort === 'nameDesc' ? -1 : 1
      const compareCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
      const matched = Array.from(matchedMap.values()).sort((a, b) => {
        const byName = compareCodePoint(String(a.filename), String(b.filename))
        if (byName) return byName * direction
        return compareCodePoint(String(a.id), String(b.id))
      })
      return {
        total: matched.length,
        offset,
        limit,
        items: matched.slice(offset, offset + limit).map(mapPageItem),
      }
    }

    const query: any = { ...baseQuery }
    const conditions: any[] = []
    if (selected) conditions.push(buildSelectedCondition(selected))
    if (searchCondition) conditions.push(searchCondition)
    if (conditions.length === 1) Object.assign(query, conditions[0])
    else if (conditions.length) query.$and = conditions
    const total = await this.ctx.database.eval('chatluna_memes_images', (row) => Eval.count(row.id), query)
    const rows = await this.ctx.database.get('chatluna_memes_images', query, {
      limit,
      offset,
      sort: { filename: input.sort === 'nameDesc' ? 'desc' : 'asc', id: 'asc' },
    })
    return {
      total,
      offset,
      limit,
      items: rows.map(mapPageItem),
    }
  }

  async updateImageMetadata(payload: ImageMetadataPayload): Promise<ImageMetadataResult> {
    return withStorageLock(this.getStorageRoot(), async () => {
      const { collectionName, filename, mode = 'replace' } = payload
      this.ensureCollectionName(collectionName)
      if (!filename || !['replace', 'add'].includes(mode)) return { ok: false, error: '参数不完整' }
      for (const list of [payload.aliases, payload.tags]) {
        if (list !== undefined && (!Array.isArray(list) || list.some((item) => typeof item !== 'string'))) return { ok: false, error: '标注必须为字符串数组' }
      }
      const rows = await this.ctx.database.get('chatluna_memes_images', { collection: collectionName, filename })
      if (!rows.length) return { ok: false, error: '图片不存在' }
      const row = rows[0]
      const merge = (existing: string, incoming: string[] | undefined, max: number) => normalizeMetadataList(
        incoming === undefined ? parseJsonStringArray(existing)
          : mode === 'add' ? [...parseJsonStringArray(existing), ...incoming] : incoming,
        max,
        MAX_METADATA_ITEM_LENGTH,
      )
      const aliases = merge(row.aliases, payload.aliases, MAX_METADATA_ALIASES)
      const tags = merge(row.tags, payload.tags, MAX_METADATA_TAGS)
      await this.ctx.database.set('chatluna_memes_images', { id: row.id }, { aliases: JSON.stringify(aliases), tags: JSON.stringify(tags) })
      this.notifyImagesChanged()
      return { ok: true, aliases, tags }
    })
  }

  async getImageById(id: string) {
    const rows = await this.ctx.database.get('chatluna_memes_images', { id })
    return rows[0] ?? null
  }

  async updateImageAnnotation(id: string, aliases?: string[], tags?: string[]): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => this.updateImageAnnotationUnlocked(id, aliases, tags))
  }

  private async updateImageAnnotationUnlocked(id: string, aliases?: string[], tags?: string[]): Promise<boolean> {
    const row = await this.getImageById(id)
    if (!row) return false
    const update: any = {}
    if (aliases !== undefined) update.aliases = JSON.stringify(aliases)
    if (tags !== undefined) update.tags = JSON.stringify(tags)
    await this.ctx.database.set('chatluna_memes_images', { id }, update)
    this.notifyImagesChanged()
    return true
  }

  async addStagedImageBuffer(buffer: Buffer, originalName?: string, source = 'filter', reason = ''): Promise<StagedImageInfo> {
    validateStagedImageBuffer(buffer, originalName)
    // 在获取全局存储锁前计算指纹，避免图像解码阻塞其他写操作。
    const fingerprints = await this.getImageFingerprints(buffer)
    return withStorageLock(this.getStorageRoot(), () => addStagedImageBufferUnlocked(
      this.ctx,
      this.getStorageRoot(),
      buffer,
      originalName,
      source,
      reason,
      fingerprints,
      (hash) => this.findDuplicateImageByHash(hash, { includeStaged: true, includeImages: true }, true),
    ))
  }

  async addStagedImageBase64(
    base64Data: string,
    originalName?: string,
    source = 'filter',
    reason = ''
  ): Promise<StagedImageInfo> {
    const { buffer, name } = parseStagedBase64(base64Data, originalName)
    return this.addStagedImageBuffer(buffer, name, source, reason)
  }

  async getStagedImages(): Promise<StagedImageInfo[]> {
    return getStagedImages(this.ctx)
  }

  async getStagedImageBuffer(id: string): Promise<{ buffer: Buffer; mime: string; filename: string } | null> {
    return getStagedImageBuffer(this.ctx, this.getStorageRoot(), id)
  }

  async deleteStagedImage(id: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => deleteStagedImageUnlocked(this.ctx, this.getStorageRoot(), id))
  }

  async deleteExpiredStagedImages(retentionDays: number): Promise<number> {
    return withStorageLock(this.getStorageRoot(), () => deleteExpiredStagedImagesUnlocked(this.ctx, this.getStorageRoot(), retentionDays))
  }

  async deleteAllStagedImages(): Promise<number> {
    return withStorageLock(this.getStorageRoot(), () => deleteAllStagedImagesUnlocked(this.ctx, this.getStorageRoot()))
  }

  async promoteStagedImage(id: string, collectionName: string): Promise<string | null> {
    return withStorageLock(this.getStorageRoot(), () => promoteStagedImageUnlocked(id, collectionName, {
      ctx: this.ctx,
      storageRoot: this.getStorageRoot(),
      ensureCollectionName: (name) => this.ensureCollectionName(name),
      collectionExists: (name) => this.collectionExists(name),
      addLocalImageBufferUnlocked: (col, buf, orig, ext, fp) => this.addLocalImageBufferUnlocked(col, buf, orig, ext, fp),
      deleteImageFromCollectionUnlocked: (col, filename) => this.deleteImageFromCollectionUnlocked(col, filename),
      onCreated: (row) => {
        if (this.autoAnnotate) void this.queueAnnotation([row])
      },
    }))
  }

  async deleteImageFromCollection(collectionName: string, filename: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), () => this.deleteImageFromCollectionUnlocked(collectionName, filename))
  }

  private async deleteImageFromCollectionUnlocked(collectionName: string, filename: string): Promise<boolean> {
    this.ensureCollectionName(collectionName)
    if (!(await this.collectionExists(collectionName))) {
      return false
    }

    let safeName: string
    try {
      safeName = ensureSafeImageFilename(filename)
    } catch {
      return false
    }

    const rows = await this.ctx.database.get('chatluna_memes_images', { collection: collectionName, filename: safeName })
    if (!rows.length) {
      return false
    }

    const image = rows[0]
    if (image.type === 'local') {
      const fullPath = path.join(this.getCollectionDir(collectionName), safeName)
      await removeWithRollback(
        this.getStorageRoot(),
        fullPath,
        () => this.ctx.database.remove('chatluna_memes_images', { id: image.id }),
      )
    } else {
      await this.ctx.database.remove('chatluna_memes_images', { id: image.id })
    }
    this.notifyImagesChanged()
    return true
  }

  async moveImageToCollection(sourceCollection: string, targetCollection: string, filename: string): Promise<string | null> {
    return withStorageLock(this.getStorageRoot(), () => this.moveImageToCollectionUnlocked(sourceCollection, targetCollection, filename))
  }

  private async moveImageToCollectionUnlocked(
    sourceCollection: string,
    targetCollection: string,
    filename: string
  ): Promise<string | null> {
    this.ensureCollectionName(sourceCollection)
    this.ensureCollectionName(targetCollection)
    if (!(await this.collectionExists(sourceCollection)) || !(await this.collectionExists(targetCollection))) {
      return null
    }

    let safeName: string
    try {
      safeName = ensureSafeImageFilename(filename)
    } catch {
      return null
    }

    const rows = await this.ctx.database.get('chatluna_memes_images', { collection: sourceCollection, filename: safeName })
    if (!rows.length) {
      return null
    }

    const image = rows[0]

    if (sourceCollection === targetCollection) return safeName
    if (image.type !== 'local') return null
    const sourcePath = path.join(this.getCollectionDir(sourceCollection), safeName)
    let imageHash: string = image.hash || ''
    if (!imageHash) {
      try {
        imageHash = hashImageBuffer(await fs.readFile(sourcePath))
      } catch {}
    }

    // 目标表情包已有同哈希图片时，合并两边的标注并移除源文件，避免产生同合集重复图。
    const existing = imageHash ? await this.getExistingImageRowByHash(imageHash, targetCollection) : null
    if (existing) {
      const prevAliases = existing.aliases ?? '[]'
      const prevTags = existing.tags ?? '[]'
      const mergedAliases = this.mergeMetadataJson(existing.aliases, image.aliases, MAX_METADATA_ALIASES)
      const mergedTags = this.mergeMetadataJson(existing.tags, image.tags, MAX_METADATA_TAGS)
      await removeWithRollback(this.getStorageRoot(), sourcePath, async () => {
        await this.ctx.database.set('chatluna_memes_images', { id: existing.id }, {
          aliases: mergedAliases,
          tags: mergedTags,
        })
        try {
          await this.ctx.database.remove('chatluna_memes_images', { id: image.id })
        } catch (error) {
          try {
            await this.ctx.database.set('chatluna_memes_images', { id: existing.id }, {
              aliases: prevAliases,
              tags: prevTags,
            })
          } catch (rollbackError) {
            this.ctx.logger('chatluna-memes').warn(`回滚目标图片 ${existing.id} 标注失败:`, rollbackError)
            this.notifyImagesChanged()
          }
          throw error
        }
      })
      this.notifyImagesChanged()
      return existing.filename
    }

    const targetIndex = await getNextCollectionIndex(this.ctx, targetCollection)
    const targetFilename = await this.deduplicateDatabaseFilename(targetCollection, safeName)
    const targetPath = path.join(this.getCollectionDir(targetCollection), targetFilename)
    await fs.copyFile(sourcePath, targetPath, fsConstants.COPYFILE_EXCL)
    try {
      await removeWithRollback(this.getStorageRoot(), sourcePath, () => this.ctx.database.set('chatluna_memes_images', { id: image.id }, {
        collection: targetCollection,
        index: targetIndex,
        filename: targetFilename,
        value: targetFilename,
        ...(!image.hash && imageHash ? { hash: imageHash } : {}),
      }))
    } catch (error) {
      await fs.unlink(targetPath)
      throw error
    }
    this.notifyImagesChanged()
    return targetFilename
  }

  async getCollectionInfos(names?: string[]): Promise<CollectionInfo[]> {
    const collections = names || await this.getCollections()
    if (!collections.length) return []
    const rows = await this.ctx.database.get('chatluna_memes_images', { collection: collections }, ['collection', 'filename', 'type', 'created_at'])
    const summaries = new Map<string, { local: number; external: number; cover?: string; first: number; last: number }>()
    for (const row of rows) {
      const summary = summaries.get(row.collection) || { local: 0, external: 0, first: Infinity, last: 0 }
      if (row.type === 'external') summary.external++
      else { summary.local++; summary.cover ||= row.filename }
      const time = new Date(row.created_at).getTime()
      if (Number.isFinite(time)) { summary.first = Math.min(summary.first, time); summary.last = Math.max(summary.last, time) }
      summaries.set(row.collection, summary)
    }
    const result = new Map<string, CollectionInfo>()
    await mapPool(collections, BACKFILL_CONCURRENCY, async (name) => {
      const summary = summaries.get(name) || { local: 0, external: 0, first: Infinity, last: 0 }
      // 表情包可能在列举后被并发删除，跳过即可，不应让整个列表失败。
      const stat = await fs.stat(this.getCollectionDir(name)).catch(() => null)
      if (!stat) return
      result.set(name, {
        name,
        description: await this.getCollectionDescription(name),
        localCount: summary.local,
        linkCount: summary.external,
        totalCount: summary.local + summary.external,
        hasContent: summary.local + summary.external > 0,
        cover: summary.cover,
        createdAt: new Date(Math.min(summary.first, stat.birthtimeMs)),
        updatedAt: new Date(Math.max(summary.last, stat.mtimeMs)),
      })
    })
    return collections.map((name) => result.get(name)).filter((info): info is CollectionInfo => !!info)
  }

  async getRandomResource(collectionName: string): Promise<CollectionResource | null> {
    if (!isValidCollectionName(collectionName)) {
      return null
    }
    if (!(await this.collectionExists(collectionName))) {
      return null
    }

    const count = await this.ctx.database.eval('chatluna_memes_images', (row) => Eval.count(row.id), { collection: collectionName })
    if (count === 0) {
      return null
    }

    const offset = Math.floor(Math.random() * count)
    const rows = await this.ctx.database.get('chatluna_memes_images', { collection: collectionName }, { limit: 1, offset })
    if (!rows.length) {
      return null
    }

    const image = rows[0]
    if (image.type === 'external') {
      return { type: 'external', value: image.value }
    }
    return {
      type: 'local',
      filename: image.filename,
      value: path.join(this.getCollectionDir(collectionName), image.filename),
    }
  }

  async getResourceByRow(image: any): Promise<CollectionResource | null> {
    if (image.type === 'external') {
      return { type: 'external', value: image.value }
    }
    return {
      type: 'local',
      filename: image.filename,
      value: path.join(this.getCollectionDir(image.collection), image.filename),
    }
  }

  async getEndpoints(): Promise<ApiEndpoint[]> {
    return getEndpoints(this.ctx)
  }

  async getEndpointByName(name: string): Promise<ApiEndpoint | null> {
    return getEndpointByName(this.ctx, name)
  }

  async addEndpoint(input: ApiEndpointInput): Promise<string> {
    return withStorageLock(this.getStorageRoot(), async () => {
      const id = await addEndpointUnlocked(this.ctx, input, (name) => this.collectionExists(name))
      this.notifyImagesChanged()
      return id
    })
  }

  async updateEndpoint(name: string, input: Partial<ApiEndpointInput>): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), async () => {
      const updated = await updateEndpointUnlocked(this.ctx, name, input, (col) => this.collectionExists(col))
      if (updated) this.notifyImagesChanged()
      return updated
    })
  }

  async deleteEndpoint(name: string): Promise<boolean> {
    return withStorageLock(this.getStorageRoot(), async () => {
      const deleted = await deleteEndpointUnlocked(this.ctx, name)
      if (deleted) this.notifyImagesChanged()
      return deleted
    })
  }

  /** 给 ChatLuna 的随机图清单：表情包和外部图源合成一张列表，每项给出完整地址。 */
  async buildRouteInventory(routeBaseUrl: string): Promise<string> {
    const [collections, endpoints] = await Promise.all([this.getCollectionInfos(), this.getEndpoints()])
    return buildRouteInventory(collections, endpoints, routeBaseUrl)
  }
}

declare module 'koishi' {
  interface Context {
    chatluna_memes: ChatLunaMemesService
  }

  interface Tables {
    chatluna_memes_endpoints: {
      id: string
      name: string
      group: string
      description: string
      url: string
      method: string
      url_construction: string
      model_name: string
      query_params: string
      proxy_settings: string
      created_at: Date
      updated_at: Date
    }
    chatluna_memes_images: {
      id: string
      collection: string
      index: number
      filename: string
      type: string
      value: string
      public_url: string
      mime: string
      hash: string
      perceptual_hash: string
      aliases: string
      tags: string
      created_at: Date
    }

    chatluna_memes_staged_images: {
      id: string
      filename: string
      original_name: string
      source: string
      reason: string
      mime: string
      size: number
      hash: string
      perceptual_hash: string
      created_at: Date
    }
  }
}
