import path from 'path'

/** 仅识别常用位图格式；刻意不识别 AVIF，避免后续压缩和展示环节不兼容。 */
function detectImageFormat(buffer: Buffer): { ext: string; mime: string } | null {
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504e47 && buffer.readUInt32BE(4) === 0x0d0a1a0a) {
    return { ext: '.png', mime: 'image/png' }
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' }
  }
  if (buffer.length >= 4 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return { ext: '.gif', mime: 'image/gif' }
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' }
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return { ext: '.bmp', mime: 'image/bmp' }
  }
  return null
}

export function getExtFromMagicBytes(buffer: Buffer): string | null {
  return detectImageFormat(buffer)?.ext ?? null
}

export function getImageMimeFromBytes(buffer: Buffer, defaultMime = 'image/png'): string {
  return detectImageFormat(buffer)?.mime ?? defaultMime
}

export const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.webp',
  '.svg',
  '.tif',
  '.tiff',
  '.psd',
])

export function isImageFile(filename: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filename).toLowerCase())
}

export function ensureSafeImageFilename(filename: string): string {
  const normalized = path.basename(filename || '')
  if (!filename || normalized !== filename || filename.includes('/') || filename.includes('\\') || !isImageFile(normalized)) {
    throw new Error('Invalid image filename')
  }
  return normalized
}

export function isAvifBuffer(buffer: Buffer): boolean {
  if (buffer.length < 12 || buffer.toString('ascii', 4, 8) !== 'ftyp') return false
  const brand = buffer.toString('ascii', 8, 12)
  return brand === 'avif' || brand === 'avis'
}

export function isAllowedImageBuffer(buffer: Buffer, ext: string): boolean {
  if (ext === '.svg') {
    const head = buffer.subarray(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trimStart()
    return /^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)
  }
  if (ext === '.tif' || ext === '.tiff') {
    if (buffer.length < 4) return false
    const magic4 = buffer.toString('ascii', 0, 4)
    return magic4 === 'II*\0' || magic4 === 'MM\0*'
  }
  if (ext === '.psd') {
    return buffer.length >= 4 && buffer.toString('ascii', 0, 4) === '8BPS'
  }
  return !!getExtFromMagicBytes(buffer)
}

export function mimeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  switch (ext) {
    case '.png': return 'image/png'
    case '.gif': return 'image/gif'
    case '.webp': return 'image/webp'
    case '.bmp': return 'image/bmp'
    case '.svg': return 'image/svg+xml'
    case '.tif':
    case '.tiff': return 'image/tiff'
    case '.jpg':
    case '.jpeg':
    default: return 'image/jpeg'
  }
}
