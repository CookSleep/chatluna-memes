import { createHash } from 'crypto'
import { createRequire } from 'node:module'
import { DHASH_HEIGHT, DHASH_WIDTH } from './constants'

const require = createRequire(import.meta.url)

export const DUPLICATE_IMAGE_ERROR_CODE = 'DUPLICATE_IMAGE'

export function createDuplicateImageError(duplicate: string): Error & { code: string } {
  return Object.assign(new Error(`图片已存在：${duplicate}`), { code: DUPLICATE_IMAGE_ERROR_CODE })
}

export function isDuplicateImageError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ((error as { code?: unknown }).code === DUPLICATE_IMAGE_ERROR_CODE) return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && (message.startsWith('Duplicate image') || message.startsWith('图片已存在：'))
}

export function hashImageBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

let cachedSharp: any = undefined
let cachedPhoton: any = undefined

export function loadOptionalSharp(): any | null {
  if (cachedSharp !== undefined) return cachedSharp
  try {
    const packageName = 'sharp'
    const sharpModule = require(packageName)
    cachedSharp = sharpModule.default || sharpModule
  } catch {
    cachedSharp = null
  }
  return cachedSharp
}

export function loadPhoton(): any | null {
  if (cachedPhoton !== undefined) return cachedPhoton
  try {
    const packageName = '@cf-wasm/photon/node'
    cachedPhoton = require(packageName)
  } catch {
    cachedPhoton = null
  }
  return cachedPhoton
}

function lumaFromRgba(data: Buffer | Uint8Array, offset: number): number {
  const alpha = data[offset + 3] / 255
  const r = data[offset] * alpha + 255 * (1 - alpha)
  const g = data[offset + 1] * alpha + 255 * (1 - alpha)
  const b = data[offset + 2] * alpha + 255 * (1 - alpha)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

function buildDhashFromRgbaPixels(raw: Buffer | Uint8Array): string {
  if (raw.length < DHASH_WIDTH * DHASH_HEIGHT * 4) return ''

  let bits = ''
  for (let y = 0; y < DHASH_HEIGHT; y++) {
    const row = y * DHASH_WIDTH * 4
    for (let x = 0; x < DHASH_WIDTH - 1; x++) {
      const left = lumaFromRgba(raw, row + x * 4)
      const right = lumaFromRgba(raw, row + (x + 1) * 4)
      bits += left > right ? '1' : '0'
    }
  }

  let hex = ''
  for (let i = 0; i < bits.length; i += 4) {
    hex += Number.parseInt(bits.slice(i, i + 4), 2).toString(16)
  }
  return hex
}

export async function getImagePerceptualHash(buffer: Buffer, onDebug?: (message: string) => void): Promise<string> {
  const photon = loadPhoton()
  if (photon) {
    let inputImage: any | null = null
    let resizedImage: any | null = null
    try {
      inputImage = photon.PhotonImage.new_from_byteslice(new Uint8Array(buffer))
      resizedImage = photon.resize(inputImage, DHASH_WIDTH, DHASH_HEIGHT, photon.SamplingFilter.Nearest)
      const hash = buildDhashFromRgbaPixels(resizedImage.get_raw_pixels())
      if (hash) return hash
    } catch (error) {
      onDebug?.(`Failed to calculate perceptual hash with photon: ${(error as Error).message}`)
    } finally {
      try {
        resizedImage?.free?.()
      } catch {}
      try {
        inputImage?.free?.()
      } catch {}
    }
  }

  const sharp = loadOptionalSharp()
  if (!sharp) return ''

  try {
    const raw = await sharp(buffer, { animated: false, failOn: 'none' })
      .resize(DHASH_WIDTH, DHASH_HEIGHT, { fit: 'fill' })
      .grayscale()
      .raw()
      .toBuffer()

    if (raw.length < DHASH_WIDTH * DHASH_HEIGHT) return ''

    let bits = ''
    for (let y = 0; y < DHASH_HEIGHT; y++) {
      const row = y * DHASH_WIDTH
      for (let x = 0; x < DHASH_WIDTH - 1; x++) {
        bits += raw[row + x] > raw[row + x + 1] ? '1' : '0'
      }
    }

    let hex = ''
    for (let i = 0; i < bits.length; i += 4) {
      hex += Number.parseInt(bits.slice(i, i + 4), 2).toString(16)
    }
    return hex
  } catch (error) {
    onDebug?.(`Failed to calculate perceptual hash: ${(error as Error).message}`)
    return ''
  }
}

export async function getImageFingerprints(
  buffer: Buffer,
  onDebug?: (message: string) => void,
): Promise<{ hash: string; perceptual_hash: string }> {
  return {
    hash: hashImageBuffer(buffer),
    perceptual_hash: await getImagePerceptualHash(buffer, onDebug),
  }
}
