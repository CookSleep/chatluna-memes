import { randomUUID } from 'crypto'
import fs from 'fs/promises'
import path from 'path'
import type { Context } from 'koishi'
import { MAX_IMAGE_BYTES } from './constants'
import { createDuplicateImageError } from './image-fingerprint'
import {
  IMAGE_EXTENSIONS,
  ensureSafeImageFilename,
  isAllowedImageBuffer,
  isAvifBuffer,
  isImageFile,
  mimeFromFilename,
} from './image-format'
import { groupSimilarImages } from './similarity'
import { removeWithRollback } from './storage'

export interface StagedImageInfo {
  id: string
  filename: string
  originalName: string
  source: string
  reason: string
  mime: string
  size: number
  createdAt: Date
  hash: string
  perceptualHash: string
}

export interface SimilarStagedImageGroup {
  id: string
  items: StagedImageInfo[]
  similarity: number
}

export interface SimilarStagedImagesResult {
  available: boolean
  threshold: number
  groups: SimilarStagedImageGroup[]
  message: string
}

interface ChatLunaMemesStagedImageRow {
  id: string
  filename: string
  original_name: string
  source: string
  reason: string
  mime: string
  size: number
  created_at: Date
  hash: string
  perceptual_hash: string
}

export interface PromoteStagedImageDeps {
  ctx: Context
  storageRoot: string
  ensureCollectionName: (name: string) => void
  collectionExists: (name: string) => Promise<boolean>
  addLocalImageBufferUnlocked: (
    collectionName: string,
    buffer: Buffer,
    originalName?: string,
    extHint?: string,
    precomputedFingerprints?: { hash: string; perceptual_hash: string },
  ) => Promise<{ id: string; filename: string; created?: boolean }>
  deleteImageFromCollectionUnlocked: (collectionName: string, filename: string) => Promise<boolean>
  onCreated?: (row: { id: string; collection: string; filename: string }) => void
}

function mapStagedImage(row: ChatLunaMemesStagedImageRow): StagedImageInfo {
  return {
    id: row.id,
    filename: row.filename,
    originalName: row.original_name || '',
    source: row.source || '',
    reason: row.reason || '',
    mime: row.mime || mimeFromFilename(row.filename),
    size: row.size || 0,
    createdAt: row.created_at,
    hash: row.hash || '',
    perceptualHash: row.perceptual_hash || '',
  }
}

function stagedImagePath(storageRoot: string, filename: string): string {
  return path.join(storageRoot, '.staging', ensureSafeImageFilename(filename))
}

function buildStagedFilename(originalName: string | undefined, extHint: string | undefined): string {
  const src = (originalName ?? '').trim()
  const rawExt = (path.parse(src).ext || (extHint ? `.${extHint}` : '') || '.png').toLowerCase()
  const normalizedExt = rawExt === '.jpeg' ? '.jpg' : rawExt
  const finalExt = IMAGE_EXTENSIONS.has(normalizedExt) ? normalizedExt : '.png'
  return `${Date.now()}-${randomUUID()}${finalExt}`
}

export function validateStagedImageBuffer(buffer: Buffer, originalName?: string): void {
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error('图片大小无效，单张图片不能超过 50MB')
  }
  const rawExt = path.extname(originalName ?? '').toLowerCase()
  const normalizedExt = rawExt === '.jpeg' ? '.jpg' : rawExt
  if (isAvifBuffer(buffer) || normalizedExt === '.avif') {
    throw new Error('暂不支持将 AVIF 图片放入待审区，请先转为 JPG、PNG、GIF 或 WEBP')
  }
  const checkExt = IMAGE_EXTENSIONS.has(normalizedExt) ? normalizedExt : '.png'
  if (!isAllowedImageBuffer(buffer, checkExt)) {
    throw new Error('不支持的图片格式或文件内容无效')
  }
}

export function parseStagedBase64(base64Data: string, originalName?: string): { buffer: Buffer; name?: string } {
  const trimmed = base64Data.trim()
  let base64 = trimmed
  let extHint: string | undefined
  if (trimmed.startsWith('data:')) {
    const matched = /^data:image\/([a-zA-Z0-9+.-]+);base64,/i.exec(trimmed)
    const raw = matched?.[1]?.toLowerCase()
    extHint = !raw ? 'png' : raw === 'jpeg' ? 'jpg' : raw
    const index = trimmed.indexOf(',')
    base64 = index >= 0 ? trimmed.slice(index + 1) : trimmed
  }
  if (base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw new Error('Image exceeds 50MB limit')
  return {
    buffer: Buffer.from(base64, 'base64'),
    name: originalName || (extHint ? `filtered.${extHint}` : undefined),
  }
}

export async function addStagedImageBufferUnlocked(
  ctx: Context,
  storageRoot: string,
  buffer: Buffer,
  originalName: string | undefined,
  source: string,
  reason: string,
  fingerprints: { hash: string; perceptual_hash: string },
  findDuplicate: (hash: string) => Promise<string | null>,
): Promise<StagedImageInfo> {
  const duplicate = await findDuplicate(fingerprints.hash)
  if (duplicate) {
    throw createDuplicateImageError(duplicate)
  }

  const extHint = path.parse(originalName ?? '').ext.replace('.', '') || undefined
  const filename = buildStagedFilename(originalName, extHint)
  const mime = mimeFromFilename(filename)
  const targetPath = stagedImagePath(storageRoot, filename)
  const now = new Date()

  await fs.mkdir(path.join(storageRoot, '.staging'), { recursive: true })
  await fs.writeFile(targetPath, buffer, { flag: 'wx' })

  const row = {
    id: randomUUID(),
    filename,
    original_name: originalName || filename,
    source: source || 'filter',
    reason: reason || '',
    mime,
    size: buffer.length,
    ...fingerprints,
    created_at: now,
  }

  try {
    await ctx.database.create('chatluna_memes_staged_images', row)
  } catch (error) {
    await fs.unlink(targetPath)
    throw error
  }
  return mapStagedImage(row)
}

export async function getStagedImages(ctx: Context): Promise<StagedImageInfo[]> {
  const rows = await ctx.database.get('chatluna_memes_staged_images', {})
  return rows
    .map((row) => mapStagedImage(row as ChatLunaMemesStagedImageRow))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
}

export async function getStagedImageBuffer(
  ctx: Context,
  storageRoot: string,
  id: string,
): Promise<{ buffer: Buffer; mime: string; filename: string } | null> {
  const rows = await ctx.database.get('chatluna_memes_staged_images', { id })
  if (!rows.length) return null
  const row = rows[0] as ChatLunaMemesStagedImageRow

  try {
    const buffer = await fs.readFile(stagedImagePath(storageRoot, row.filename))
    return { buffer, mime: row.mime || mimeFromFilename(row.filename), filename: row.filename }
  } catch {
    return null
  }
}

async function deleteStagedImageRowUnlocked(
  ctx: Context,
  storageRoot: string,
  row: ChatLunaMemesStagedImageRow,
): Promise<void> {
  await removeWithRollback(
    storageRoot,
    stagedImagePath(storageRoot, row.filename),
    () => ctx.database.remove('chatluna_memes_staged_images', { id: row.id }),
  )
}

export async function deleteStagedImageUnlocked(ctx: Context, storageRoot: string, id: string): Promise<boolean> {
  const rows = await ctx.database.get('chatluna_memes_staged_images', { id })
  if (!rows.length) return false
  await deleteStagedImageRowUnlocked(ctx, storageRoot, rows[0] as ChatLunaMemesStagedImageRow)
  return true
}

export async function deleteExpiredStagedImagesUnlocked(
  ctx: Context,
  storageRoot: string,
  retentionDays: number,
): Promise<number> {
  if (retentionDays <= 0) return 0
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
  const rows = await ctx.database.get('chatluna_memes_staged_images', {})
  const expired = rows.filter((row) => new Date(row.created_at).getTime() < cutoff.getTime())
  if (!expired.length) return 0

  let deleted = 0
  for (const row of expired) {
    await deleteStagedImageRowUnlocked(ctx, storageRoot, row as ChatLunaMemesStagedImageRow)
    deleted++
  }
  return deleted
}

export async function deleteAllStagedImagesUnlocked(ctx: Context, storageRoot: string): Promise<number> {
  const rows = await ctx.database.get('chatluna_memes_staged_images', {})
  if (!rows.length) return 0

  let deleted = 0
  for (const row of rows) {
    await deleteStagedImageRowUnlocked(ctx, storageRoot, row as ChatLunaMemesStagedImageRow)
    deleted++
  }
  return deleted
}

export async function getSimilarStagedImages(
  ctx: Context,
  threshold: number,
  backfill: () => Promise<void>,
): Promise<SimilarStagedImagesResult> {
  const normalizedThreshold = Math.min(1, Math.max(0.5, Number(threshold) || 0.9))
  await backfill()
  const rows = await ctx.database.get('chatluna_memes_staged_images', {})
  const items = rows
    .map((row) => mapStagedImage(row as ChatLunaMemesStagedImageRow))
    .filter((item) => item.perceptualHash)

  if (!items.length) {
    return {
      available: true,
      threshold: normalizedThreshold,
      groups: [],
      message: rows.length ? '待审区图片暂未生成可比较的感知哈希' : '待审区暂无图片',
    }
  }

  const groups = groupSimilarImages(items, normalizedThreshold)
    .map((group) => ({
      id: `similar-${group.items[0].id}`,
      ...group,
    }))
    .sort((a, b) => b.items.length - a.items.length || b.similarity - a.similarity)

  return {
    available: true,
    threshold: normalizedThreshold,
    groups,
    message: groups.length ? `找到 ${groups.length} 组相似图片` : '待审区没有达到阈值的相似图片',
  }
}

export async function promoteStagedImageUnlocked(
  id: string,
  collectionName: string,
  deps: PromoteStagedImageDeps,
): Promise<string | null> {
  const { ctx, storageRoot } = deps
  deps.ensureCollectionName(collectionName)
  if (!(await deps.collectionExists(collectionName))) {
    throw new Error(`表情包不存在：${collectionName}`)
  }

  const rows = await ctx.database.get('chatluna_memes_staged_images', { id })
  if (!rows.length) return null
  const row = rows[0] as ChatLunaMemesStagedImageRow
  let buffer: Buffer
  try {
    buffer = await fs.readFile(stagedImagePath(storageRoot, row.filename))
  } catch {
    return null
  }

  // 写入表情包成功后才删除待审区图片；中途失败则撤销本次新建的图片。
  let savedResult: { id: string; filename: string; created?: boolean } | undefined
  try {
    const originalName = isImageFile(row.original_name) ? row.original_name : row.filename
    const precomputed = row.hash && row.perceptual_hash
      ? { hash: row.hash, perceptual_hash: row.perceptual_hash }
      : undefined
    savedResult = await deps.addLocalImageBufferUnlocked(collectionName, buffer, originalName, undefined, precomputed)

    await deleteStagedImageRowUnlocked(ctx, storageRoot, row)
  } catch (error) {
    if (savedResult?.created) {
      await deps.deleteImageFromCollectionUnlocked(collectionName, savedResult.filename)
    }
    ctx.logger('chatluna-memes').error(`Failed to promote staged image ${id}:`, error)
    throw error
  }

  if (savedResult.created) {
    deps.onCreated?.({ id: savedResult.id, collection: collectionName, filename: savedResult.filename })
  }

  return savedResult.filename
}
