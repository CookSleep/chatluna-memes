import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { loadPhoton } from '../src/image-fingerprint'
import { applyServer } from '../src/http-server'
import { invalidateAllImagesCache } from '../src/search'
import { DEFAULT_SETTINGS, type Settings } from '../src/settings'
import { clearThumbnailCache, parseThumbnailSize, thumbnailImage } from '../src/thumbnail'
import { applyThumbnailOutbound, rewriteElementsForThumbnail, rewriteThumbnailUrl } from '../src/thumbnail-outbound'

vi.mock('koishi', async () => {
  const { createRequire } = await import('node:module')
  return createRequire(import.meta.url)('koishi')
})

const require = createRequire(import.meta.url)
const Koa = require('koa')
const Router = require('@koa/router')

function makePng(width: number, height: number, fillByte: number): Buffer {
  const photon = loadPhoton()
  const pixels = new Uint8Array(width * height * 4)
  pixels.fill(fillByte)
  const image = new photon.PhotonImage(pixels, width, height)
  try {
    return Buffer.from(image.get_bytes())
  } finally {
    image.free?.()
  }
}

function makeAnimatedWebp(): Buffer {
  // RIFF + size + WEBP + VP8X(10 字节) + ANIM(6 字节)
  const buf = Buffer.alloc(12 + 18 + 14)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(buf.length - 8, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf.write('ANIM', 30, 'ascii')
  buf.writeUInt32LE(6, 34)
  return buf
}

function sizeOf(buffer: Buffer): [number, number] {
  const photon = loadPhoton()
  const image = photon.PhotonImage.new_from_byteslice(new Uint8Array(buffer))
  try {
    return [image.get_width(), image.get_height()]
  } finally {
    image.free?.()
  }
}

const largeA = makePng(400, 200, 120)
const largeB = makePng(400, 200, 200)
const small = makePng(100, 50, 80)
const tiny = makePng(2, 2, 50)

const cleanup: Array<() => Promise<void>> = []
beforeEach(() => {
  clearThumbnailCache()
  invalidateAllImagesCache()
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanup.splice(0)) await fn()
})

describe('parseThumbnailSize', () => {
  it('解析合法像素并忽略缺省、full 与非法值', () => {
    expect(parseThumbnailSize(undefined)).toBeNull()
    expect(parseThumbnailSize('')).toBeNull()
    expect(parseThumbnailSize('full')).toBeNull()
    expect(parseThumbnailSize('31')).toBeNull()
    expect(parseThumbnailSize('1025')).toBeNull()
    expect(parseThumbnailSize('160.5')).toBeNull()
    expect(parseThumbnailSize('160px')).toBeNull()
    expect(parseThumbnailSize('32')).toBe(32)
    expect(parseThumbnailSize(' 160 ')).toBe(160)
    expect(parseThumbnailSize('1024')).toBe(1024)
  })
})

describe('thumbnailImage', () => {
  it('长边超限时等比缩放并按内容和尺寸缓存', () => {
    const first = thumbnailImage({ buffer: largeA, mime: 'image/png' }, 160)
    const second = thumbnailImage({ buffer: largeA, mime: 'image/png' }, 160)
    expect(first.mime).toBe('image/png')
    expect(sizeOf(first.buffer)).toEqual([160, 80])
    expect(second).toBe(first)

    const smaller = thumbnailImage({ buffer: largeA, mime: 'image/png' }, 80)
    expect(sizeOf(smaller.buffer)).toEqual([80, 40])
    expect(smaller).not.toBe(first)

    const changed = thumbnailImage({ buffer: largeB, mime: 'image/png' }, 160)
    expect(changed).not.toBe(first)
    expect(sizeOf(changed.buffer)).toEqual([160, 80])
  })

  it('原图未超限时原样返回并缓存结果，避免重复解码', () => {
    const photon = loadPhoton()
    const spy = vi.spyOn(photon.PhotonImage, 'new_from_byteslice')
    const image = { buffer: small, mime: 'image/png' }
    expect(thumbnailImage(image, 160)).toBe(image)
    expect(thumbnailImage(image, 160)).toBe(image)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('按 MIME 和字节魔数跳过动图与 SVG，且解码失败时原样退回', () => {
    const photon = loadPhoton()
    const spy = vi.spyOn(photon.PhotonImage, 'new_from_byteslice')
    const gif = { buffer: largeA, mime: 'image/gif' }
    const mislabeledGif = { buffer: Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16)]), mime: 'image/jpeg' }
    const animatedWebp = { buffer: makeAnimatedWebp(), mime: 'image/webp' }
    const svg = { buffer: Buffer.from('<svg/>'), mime: 'image/svg+xml' }
    expect(thumbnailImage(gif, 160)).toBe(gif)
    expect(thumbnailImage(mislabeledGif, 160)).toBe(mislabeledGif)
    expect(thumbnailImage(animatedWebp, 160)).toBe(animatedWebp)
    expect(thumbnailImage(svg, 160)).toBe(svg)
    expect(spy).not.toHaveBeenCalled()

    const broken = { buffer: Buffer.from('not an image'), mime: 'image/png' }
    expect(thumbnailImage(broken, 160)).toBe(broken)
  })

  it('超过条目上限时按 FIFO 逐条淘汰最旧缓存，而非整表清空', () => {
    const photon = loadPhoton()
    const image = { buffer: tiny, mime: 'image/png' }
    // 写入 501 个不同尺寸（200..700），第 1 条（200）应被淘汰，第 2 条（201）仍保留。
    for (let size = 200; size <= 700; size++) {
      thumbnailImage(image, size)
    }
    const spy = vi.spyOn(photon.PhotonImage, 'new_from_byteslice')
    thumbnailImage(image, 201)
    expect(spy).not.toHaveBeenCalled()
    thumbnailImage(image, 200)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe('缩略图 URL 改写与出站拦截', () => {
  const options = {
    baseUrls: ['https://bot.example.com', 'https://sub.example.com/koishi', 'http://127.0.0.1:5140'],
    backendPath: '/chatluna-memes',
    maxSize: 160,
  }

  it('仅改写指向本插件且未显式带 size 的链接，并兼容环回地址与子路径相对链接', () => {
    expect(rewriteThumbnailUrl('https://bot.example.com/chatluna-memes/cat', options))
      .toBe('https://bot.example.com/chatluna-memes/cat?size=160')
    expect(rewriteThumbnailUrl('https://bot.example.com/chatluna-memes?q=%E5%BC%80%E5%BF%83', options))
      .toBe('https://bot.example.com/chatluna-memes?q=%E5%BC%80%E5%BF%83&size=160')
    expect(rewriteThumbnailUrl('https://sub.example.com/koishi/chatluna-memes/cat/a.png', options))
      .toBe('https://sub.example.com/koishi/chatluna-memes/cat/a.png?size=160')
    expect(rewriteThumbnailUrl('/chatluna-memes/cat?q=hi', options))
      .toBe('/chatluna-memes/cat?q=hi&size=160')
    expect(rewriteThumbnailUrl('/koishi/chatluna-memes/cat', options))
      .toBe('/koishi/chatluna-memes/cat?size=160')
    expect(rewriteThumbnailUrl('http://localhost:5140/chatluna-memes/cat', options))
      .toBe('http://localhost:5140/chatluna-memes/cat?size=160')
    expect(rewriteThumbnailUrl('http://localhost:5141/chatluna-memes/cat', options))
      .toBe('http://localhost:5141/chatluna-memes/cat')

    // 已显式携带 size 时不覆盖。
    expect(rewriteThumbnailUrl('https://bot.example.com/chatluna-memes/cat?size=full', options))
      .toBe('https://bot.example.com/chatluna-memes/cat?size=full')
    expect(rewriteThumbnailUrl('https://bot.example.com/chatluna-memes/cat?q=hi&size=200', options))
      .toBe('https://bot.example.com/chatluna-memes/cat?q=hi&size=200')

    // 边界路由、管理接口和外站链接不得误改。
    expect(rewriteThumbnailUrl('https://bot.example.com/chatluna-memes-other/cat', options))
      .toBe('https://bot.example.com/chatluna-memes-other/cat')
    expect(rewriteThumbnailUrl('/chatluna-memes-other/cat', options))
      .toBe('/chatluna-memes-other/cat')
    expect(rewriteThumbnailUrl('https://bot.example.com/chatluna-memes/api/admin/staged-images/1', options))
      .toBe('https://bot.example.com/chatluna-memes/api/admin/staged-images/1')
    expect(rewriteThumbnailUrl('https://other.example.com/chatluna-memes/cat', options))
      .toBe('https://other.example.com/chatluna-memes/cat')
    expect(rewriteThumbnailUrl('//bot.example.com/chatluna-memes/cat', options))
      .toBe('//bot.example.com/chatluna-memes/cat')
  })

  it('递归改写元素树中的 img/image 并保持不可变，不污染原始节点', () => {
    const textNode = { type: 'text', attrs: { content: 'hi' } }
    const imgNode = { type: 'img', attrs: { src: 'https://bot.example.com/chatluna-memes/cat' } }
    const nestedImg = { type: 'image', attrs: { url: '/chatluna-memes/dog/1.png' } }
    const quoteNode = { type: 'quote', attrs: {}, children: [nestedImg] }
    const original = [textNode, imgNode, quoteNode]

    const result = rewriteElementsForThumbnail(original, options)
    expect(result.changed).toBe(true)
    expect(result.elements[0]).toBe(textNode)
    expect(result.elements[1]).not.toBe(imgNode)
    expect(result.elements[1].attrs?.src).toBe('https://bot.example.com/chatluna-memes/cat?size=160')
    expect(result.elements[2].children?.[0].attrs?.url).toBe('/chatluna-memes/dog/1.png?size=160')
    // 原始节点与属性未被原地修改。
    expect(imgNode.attrs.src).toBe('https://bot.example.com/chatluna-memes/cat')
    expect(nestedImg.attrs.url).toBe('/chatluna-memes/dog/1.png')
  })

  it('在 Koishi before-send 中通过 ctx.get("server") 取地址，同一消息多 Bot 发送互不污染', () => {
    const handlers: Array<(session: any) => void> = []
    const ctx: any = {
      get: (name: string) => name === 'server' ? { config: { selfUrl: 'https://bot.example.com' } } : undefined,
      on: (event: string, fn: any) => { if (event === 'before-send') handlers.push(fn) },
    }
    const config: Settings = {
      ...DEFAULT_SETTINGS,
      thumbnailEnabled: true,
      thumbnailMaxSize: 128,
      thumbnailFilterMode: 'whitelist',
      thumbnailBotList: ['qq:10001'],
    }
    applyThumbnailOutbound(ctx, config)
    expect(handlers).toHaveLength(1)

    const sharedElements = [{ type: 'img', attrs: { src: 'https://bot.example.com/chatluna-memes/cat' } }]
    const hitSession = { platform: 'qq', selfId: '10001', elements: sharedElements }
    handlers[0](hitSession)
    expect(hitSession.elements[0].attrs.src).toBe('https://bot.example.com/chatluna-memes/cat?size=128')

    // 未命中 Bot 复用同一元素数组时不受前面命中 Bot 影响。
    const missSession = { platform: 'onebot', selfId: '10001', elements: sharedElements }
    handlers[0](missSession)
    expect(missSession.elements[0].attrs.src).toBe('https://bot.example.com/chatluna-memes/cat')
    expect(sharedElements[0].attrs.src).toBe('https://bot.example.com/chatluna-memes/cat')
  })
})

describe('HTTP 路由 ?size= 行为', () => {
  async function createHttpFixture() {
    const router = new Router()
    const server: any = {}
    for (const method of ['get', 'post']) {
      server[method] = (route: string, ...handlers: any[]) => router[method](route, ...handlers)
    }
    const rows = [
      { id: '1', collection: 'cats', filename: 'meow.png', type: 'local', aliases: '["开心猫咪"]', tags: '["开心"]' },
    ]
    const ctx: any = {
      database: { get: vi.fn(async () => rows) },
      get: () => undefined,
      server,
      logger: () => ({ warn: vi.fn() }),
    }
    const service: any = {
      ready: Promise.resolve(),
      getEndpointByName: vi.fn(async (name: string) => name === 'ext' ? { name: 'ext', url: 'https://cdn.example.com/random.png' } : null),
      collectionExists: vi.fn(async (name: string) => name === 'cats' || name === 'extcol'),
      getRandomResource: vi.fn(async (name: string) => name === 'extcol'
        ? { type: 'external', value: 'https://cdn.example.com/ext.png' }
        : { type: 'local', filename: 'meow.png', value: 'meow.png' }),
      getResourceByRow: vi.fn(async () => ({ type: 'local', filename: 'meow.png', value: 'meow.png' })),
      getLocalImageBuffer: vi.fn(async () => ({ buffer: largeA, mime: 'image/png' })),
    }
    const config: Settings = { ...DEFAULT_SETTINGS, backendPath: '/chatluna-memes' }
    applyServer(ctx, config, service)

    const app = new Koa()
    app.use(router.routes())
    const http = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => http.once('listening', resolve))
    cleanup.push(() => new Promise<void>((resolve, reject) => {
      http.close((err: Error) => err ? reject(err) : resolve())
      http.closeAllConnections?.()
    }))
    const origin = `http://127.0.0.1:${http.address().port}`
    return { origin }
  }

  it('默认与 size=full 保持原图和重定向，带数字 size 时直接返回缩放图，且动态路由带 no-store', async () => {
    const { origin } = await createHttpFixture()

    const rawSingle = await fetch(`${origin}/chatluna-memes/cats/meow.png`)
    expect(rawSingle.status).toBe(200)
    expect(rawSingle.headers.get('cache-control')).toBeNull()
    expect(sizeOf(Buffer.from(await rawSingle.arrayBuffer()))).toEqual([400, 200])

    const fullSingle = await fetch(`${origin}/chatluna-memes/cats/meow.png?size=full`)
    expect(sizeOf(Buffer.from(await fullSingle.arrayBuffer()))).toEqual([400, 200])

    const thumbSingle = await fetch(`${origin}/chatluna-memes/cats/meow.png?size=160`)
    expect(thumbSingle.status).toBe(200)
    expect(thumbSingle.headers.get('cache-control')).toBeNull()
    expect(sizeOf(Buffer.from(await thumbSingle.arrayBuffer()))).toEqual([160, 80])

    const thumbApi = await fetch(`${origin}/chatluna-memes/api/collections/cats/images/meow.png?size=80`)
    expect(thumbApi.status).toBe(200)
    expect(thumbApi.headers.get('cache-control')).toBeNull()
    expect(sizeOf(Buffer.from(await thumbApi.arrayBuffer()))).toEqual([80, 40])

    // 表情包随机图：默认 302，带 size 直接返回 200 缩略图，均带 no-store。
    const rawRandom = await fetch(`${origin}/chatluna-memes/cats`, { redirect: 'manual' })
    expect(rawRandom.status).toBe(302)
    expect(rawRandom.headers.get('cache-control')).toBe('no-store')
    const thumbRandom = await fetch(`${origin}/chatluna-memes/cats?size=160`, { redirect: 'manual' })
    expect(thumbRandom.status).toBe(200)
    expect(thumbRandom.headers.get('cache-control')).toBe('no-store')
    expect(sizeOf(Buffer.from(await thumbRandom.arrayBuffer()))).toEqual([160, 80])

    // 表情包内搜索与全局搜索：带 size 直接返回 200 缩略图并带 no-store。
    const thumbInCol = await fetch(`${origin}/chatluna-memes/cats?q=${encodeURIComponent('开心')}&size=120`, { redirect: 'manual' })
    expect(thumbInCol.status).toBe(200)
    expect(thumbInCol.headers.get('cache-control')).toBe('no-store')
    expect(sizeOf(Buffer.from(await thumbInCol.arrayBuffer()))).toEqual([120, 60])

    const thumbGlobal = await fetch(`${origin}/chatluna-memes?q=${encodeURIComponent('开心')}&size=100`, { redirect: 'manual' })
    expect(thumbGlobal.status).toBe(200)
    expect(thumbGlobal.headers.get('cache-control')).toBe('no-store')
    expect(sizeOf(Buffer.from(await thumbGlobal.arrayBuffer()))).toEqual([100, 50])

    // 外部图源与外部链接即使带 size 仍保持 302 重定向并带 no-store。
    const extEndpoint = await fetch(`${origin}/chatluna-memes/ext?size=160`, { redirect: 'manual' })
    expect(extEndpoint.status).toBe(302)
    expect(extEndpoint.headers.get('cache-control')).toBe('no-store')
    expect(extEndpoint.headers.get('location')).toBe('https://cdn.example.com/random.png')

    const extItem = await fetch(`${origin}/chatluna-memes/extcol?size=160`, { redirect: 'manual' })
    expect(extItem.status).toBe(302)
    expect(extItem.headers.get('cache-control')).toBe('no-store')
    expect(extItem.headers.get('location')).toBe('https://cdn.example.com/ext.png')
  })
})
