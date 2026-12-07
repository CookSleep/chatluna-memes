import { createHash } from 'crypto'
import { loadPhoton } from './image-fingerprint'
import { NUMBER_RULES } from './settings'

export interface ImageBuffer {
  buffer: Buffer
  mime: string
}

const MAX_THUMBNAIL_CACHE_ENTRIES = 500
const MAX_THUMBNAIL_CACHE_BYTES = 32 * 1024 * 1024

// 缓存缩放结果；原图未超上限时记为 'original'，避免小图被反复 WASM 解码。
const thumbnailCache = new Map<string, ImageBuffer | 'original'>()
let thumbnailCacheBytes = 0

function entrySize(value: ImageBuffer | 'original'): number {
  return value === 'original' ? 0 : value.buffer.byteLength
}

function rememberThumbnail(key: string, value: ImageBuffer | 'original') {
  const size = entrySize(value)
  if (size > MAX_THUMBNAIL_CACHE_BYTES) return

  const existing = thumbnailCache.get(key)
  if (existing !== undefined) {
    thumbnailCacheBytes -= entrySize(existing)
    thumbnailCache.delete(key)
  }

  while (
    thumbnailCache.size >= MAX_THUMBNAIL_CACHE_ENTRIES ||
    (thumbnailCacheBytes + size > MAX_THUMBNAIL_CACHE_BYTES && thumbnailCache.size > 0)
  ) {
    const oldestKey = thumbnailCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = thumbnailCache.get(oldestKey)
    if (oldest !== undefined) thumbnailCacheBytes -= entrySize(oldest)
    thumbnailCache.delete(oldestKey)
  }

  thumbnailCache.set(key, value)
  thumbnailCacheBytes += size
}

export function clearThumbnailCache() {
  thumbnailCache.clear()
  thumbnailCacheBytes = 0
}

/** 通过 MIME 和字节魔数识别 GIF 与动态 WebP，避免误标 MIME 的动图被压成静态 PNG。 */
function isAnimatedImage(image: ImageBuffer): boolean {
  if (image.mime === 'image/gif') return true
  const buf = image.buffer
  if (buf.length >= 6) {
    const head = buf.subarray(0, 6).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return true
  }
  if (
    buf.length >= 16 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    let offset = 12
    while (offset + 8 <= buf.length) {
      if (buf.subarray(offset, offset + 4).toString('ascii') === 'ANIM') return true
      const chunkSize = buf.readUInt32LE(offset + 4)
      offset += 8 + chunkSize + (chunkSize & 1)
    }
  }
  return false
}

/** 解析 ?size= 参数；缺省、full 或非法值返回 null（返回原图）。 */
export function parseThumbnailSize(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed === 'full' || !/^\d+$/.test(trimmed)) return null
  const value = Number.parseInt(trimmed, 10)
  const { min, max } = NUMBER_RULES.thumbnailMaxSize
  return value >= min && value <= max ? value : null
}

/**
 * 将长边超过 maxSize 的静态图片等比缩放为 PNG 缩略图。
 * 动图（GIF / 动态 WebP）、SVG、未超限原图、photon 不可用或解码失败时原样返回。
 */
export function thumbnailImage(image: ImageBuffer, maxSize: number): ImageBuffer {
  if (image.mime === 'image/svg+xml' || isAnimatedImage(image)) return image
  if (!Number.isInteger(maxSize) || maxSize <= 0) return image

  // 先按图片内容哈希和目标尺寸查缓存，命中时无需再解码原图。
  const cacheKey = `${image.mime}:${createHash('sha1').update(image.buffer).digest('base64')}:${maxSize}`
  const hit = thumbnailCache.get(cacheKey)
  if (hit === 'original') return image
  if (hit) return hit

  const photon = loadPhoton()
  if (!photon) return image

  let source: any = null
  let resized: any = null
  try {
    source = photon.PhotonImage.new_from_byteslice(new Uint8Array(image.buffer))
    const width = source.get_width()
    const height = source.get_height()
    const longest = Math.max(width, height)
    if (longest <= maxSize) {
      rememberThumbnail(cacheKey, 'original')
      return image
    }

    const scale = maxSize / longest
    resized = photon.resize(
      source,
      Math.max(1, Math.round(width * scale)),
      Math.max(1, Math.round(height * scale)),
      photon.SamplingFilter.Lanczos3,
    )
    const result: ImageBuffer = { buffer: Buffer.from(resized.get_bytes()), mime: 'image/png' }
    rememberThumbnail(cacheKey, result)
    return result
  } catch {
    return image
  } finally {
    try {
      resized?.free?.()
    } catch {}
    try {
      source?.free?.()
    } catch {}
  }
}
