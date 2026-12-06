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
