import { describe, expect, it } from 'vitest'
import { getExtFromMagicBytes, getImageMimeFromBytes } from '../src/image-format'

describe('image-format 魔数识别', () => {
  it('正确识别 PNG / JPEG / GIF / WebP / BMP 的扩展名与 MIME', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
    const gif = Buffer.from('GIF89a', 'ascii')
    const webp = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBP', 'ascii')])
    const bmp = Buffer.from([0x42, 0x4d, 0x00, 0x00])

    expect(getExtFromMagicBytes(png)).toBe('.png')
    expect(getImageMimeFromBytes(png)).toBe('image/png')

    expect(getExtFromMagicBytes(jpg)).toBe('.jpg')
    expect(getImageMimeFromBytes(jpg)).toBe('image/jpeg')

    expect(getExtFromMagicBytes(gif)).toBe('.gif')
    expect(getImageMimeFromBytes(gif)).toBe('image/gif')

    expect(getExtFromMagicBytes(webp)).toBe('.webp')
    expect(getImageMimeFromBytes(webp)).toBe('image/webp')

    expect(getExtFromMagicBytes(bmp)).toBe('.bmp')
    expect(getImageMimeFromBytes(bmp)).toBe('image/bmp')
  })

  it('拒绝 AVIF 并对空或截断的短 buffer 返回 null / defaultMime', () => {
    const avif = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x1c]), Buffer.from('ftypavif', 'ascii')])
    const empty = Buffer.alloc(0)
    const oneByte = Buffer.from([0x42])
    const truncatedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])
    const truncatedWebp = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEB', 'ascii')])
    const unknown = Buffer.from('hello world', 'ascii')

    for (const buf of [avif, empty, oneByte, truncatedPng, truncatedWebp, unknown]) {
      expect(getExtFromMagicBytes(buf)).toBeNull()
      expect(getImageMimeFromBytes(buf)).toBe('image/png')
      expect(getImageMimeFromBytes(buf, 'application/octet-stream')).toBe('application/octet-stream')
    }
  })
})
