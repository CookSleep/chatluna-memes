import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type Settings } from '../src/settings'

const mocks = vi.hoisted(() => ({ downloadImage: vi.fn() }))

vi.mock('koishi', async () => {
  const { createRequire } = await import('node:module')
  return createRequire(import.meta.url)('koishi')
})
vi.mock('../src/download', () => ({ downloadImage: mocks.downloadImage }))

import { applyAutoCollect, getCollectableImages, getMessageStickerImages } from '../src/auto-collect'
import { DUPLICATE_IMAGE_ERROR_CODE } from '../src/service'

// 合法 PNG 头部 + 填充数据，超过默认 4 KB 最小体积。
const PNG_BUFFER = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 1)])

beforeEach(() => {
  mocks.downloadImage.mockReset()
  mocks.downloadImage.mockResolvedValue(PNG_BUFFER)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('getCollectableImages', () => {
  const sampleElements = [
    { type: 'img', attrs: { src: 'https://example.com/photo.png', sub_type: 0, summary: '[图片]' } },
    { type: 'img', attrs: { src: 'https://example.com/plain.png' } },
    { type: 'image', attrs: { url: 'https://example.com/image-plain.png' } },
    { type: 'face', attrs: { id: '14' }, children: [{ type: 'img', attrs: { src: 'https://example.com/qface.png' } }] },
    { type: 'quote', attrs: { id: '1' }, children: [{ type: 'img', attrs: { src: 'https://example.com/quoted.png', sub_type: 1 } }] },
    { type: 'forward', attrs: { id: '2' }, children: [{ type: 'img', attrs: { src: 'https://example.com/forwarded.png' } }] },
    { type: 'img', attrs: { src: 'https://example.com/qq-num.gif', sub_type: 1 } },
    { type: 'img', attrs: { src: 'https://example.com/qq-str.gif', sub_type: '1' } },
    { type: 'img', attrs: { src: 'https://example.com/qq-camel.gif', subType: 1 } },
    { type: 'img', attrs: { src: 'https://example.com/qq-summary.gif', summary: '[动画表情]' } },
    { type: 'img', attrs: { src: 'https://example.com/qq-market.gif', emoji_id: 'abc' } },
    { type: 'mface', attrs: { url: 'https://example.com/mface.gif', emoji_id: 'def' } },
    { type: 'sticker', attrs: { id: 's1' }, children: [{ type: 'img', attrs: { src: 'https://example.com/discord-sticker.webp' } }] },
    { type: 'img', attrs: { src: 'https://example.com/tg-sticker.webp', setName: 'cats' } },
    { type: 'image', attrs: { url: 'https://example.com/image-sticker.webp', sticker: true } },
    { type: 'img', attrs: { src: 'https://example.com/custom.webp', sticker: true } },
  ]

  it('stickers 模式提取表情包图片并跳过普通图片、内置表情与引用转发内容', () => {
    expect(getMessageStickerImages(sampleElements)).toEqual([
      'https://example.com/qq-num.gif',
      'https://example.com/qq-str.gif',
      'https://example.com/qq-camel.gif',
      'https://example.com/qq-summary.gif',
      'https://example.com/qq-market.gif',
      'https://example.com/mface.gif',
      'https://example.com/discord-sticker.webp',
      'https://example.com/tg-sticker.webp',
      'https://example.com/image-sticker.webp',
      'https://example.com/custom.webp',
    ])
  })

  it('all 模式提取普通图片与表情包，仍跳过内置表情、引用与转发内容', () => {
    expect(getCollectableImages(sampleElements, 'all')).toEqual([
      'https://example.com/photo.png',
      'https://example.com/plain.png',
      'https://example.com/image-plain.png',
      'https://example.com/qq-num.gif',
      'https://example.com/qq-str.gif',
      'https://example.com/qq-camel.gif',
      'https://example.com/qq-summary.gif',
      'https://example.com/qq-market.gif',
      'https://example.com/mface.gif',
      'https://example.com/discord-sticker.webp',
      'https://example.com/tg-sticker.webp',
      'https://example.com/image-sticker.webp',
      'https://example.com/custom.webp',
    ])
  })
})

describe('applyAutoCollect', () => {
  function setupCollector(overrides: Partial<Settings>) {
    let listener: ((session: any) => Promise<void>) | undefined
    const addStagedImageBuffer = vi.fn(async () => ({}))
    const getDuplicateImageByHash = vi.fn(async () => null)
    const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn() }
    const ctx: any = {
      chatluna_memes: { ready: Promise.resolve(), addStagedImageBuffer, getDuplicateImageByHash },
      on: (event: string, fn: (session: any) => Promise<void>) => { if (event === 'message') listener = fn },
      setInterval: vi.fn(),
      logger: () => logger,
    }
    applyAutoCollect(ctx, { ...DEFAULT_SETTINGS, autoCollect: true, ...overrides })
    return { listener: listener!, addStagedImageBuffer, getDuplicateImageByHash, logger }
  }

  it('按黑白名单过滤会话并仅收集表情包图片', async () => {
    const { listener, addStagedImageBuffer, getDuplicateImageByHash, logger } = setupCollector({
      autoCollectFilterMode: 'whitelist',
      autoCollectSessionList: ['onebot:10001'],
    })

    // 私聊跳过
    await listener({ isDirect: true, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/1.png', sub_type: 1 } }] })
    // 非白名单群跳过
    await listener({ isDirect: false, platform: 'onebot', guildId: '20002', elements: [{ type: 'img', attrs: { src: 'https://a/2.png', sub_type: 1 } }] })
    // 白名单群的普通图片跳过
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/3.png', sub_type: 0 } }] })
    expect(mocks.downloadImage).not.toHaveBeenCalled()

    // 白名单群的表情包正常收集，且不在锁外预先调用 getDuplicateImageByHash
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/4.png', sub_type: 1 } }] })
    expect(mocks.downloadImage).toHaveBeenCalledTimes(1)
    expect(getDuplicateImageByHash).not.toHaveBeenCalled()
    expect(addStagedImageBuffer).toHaveBeenCalledWith(PNG_BUFFER, expect.stringMatching(/^auto-\d+\.png$/), 'auto:10001', '群聊自动收集表情包')
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('scope=stickers'))
  })

  it('scope 为 all 时收集普通图片并记录对应原因，重复图片不打 warn 且不消耗每日上限', async () => {
    const { listener, addStagedImageBuffer, logger } = setupCollector({
      autoCollectScope: 'all',
      groupAutoCollectLimit: 1,
    })

    addStagedImageBuffer.mockRejectedValueOnce(new Error('Duplicate image'))
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/dup.png', sub_type: 0 } }] })
    expect(logger.warn).not.toHaveBeenCalled()

    const secondBuffer = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 2)])
    mocks.downloadImage.mockResolvedValueOnce(secondBuffer)
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/new.png', sub_type: 0 } }] })
    expect(addStagedImageBuffer).toHaveBeenLastCalledWith(secondBuffer, expect.stringMatching(/^auto-\d+\.png$/), 'auto:10001', '群聊自动收集图片')
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('scope=all'))
  })

  it('黑名单模式下排除命中会话并放行其他群聊', async () => {
    const { listener, addStagedImageBuffer } = setupCollector({
      autoCollectFilterMode: 'blacklist',
      autoCollectSessionList: ['10001'],
    })

    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/1.png', sub_type: 1 } }] })
    expect(mocks.downloadImage).not.toHaveBeenCalled()

    await listener({ isDirect: false, platform: 'onebot', guildId: '20002', elements: [{ type: 'img', attrs: { src: 'https://a/2.png', sub_type: 1 } }] })
    expect(addStagedImageBuffer).toHaveBeenCalledTimes(1)
  })

  it('写入待审区抛非重复异常时撤销 staged 标记并记录 warn，再次出现可重试收集', async () => {
    const { listener, addStagedImageBuffer, logger } = setupCollector({})
    addStagedImageBuffer.mockRejectedValueOnce(new Error('disk full'))

    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/1.png', sub_type: 1 } }] })
    expect(logger.warn).toHaveBeenCalledWith('Auto collect image failed: disk full')

    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/1.png', sub_type: 1 } }] })
    expect(addStagedImageBuffer).toHaveBeenCalledTimes(2)
  })

  it('跨自然日回滚每日限额时不会误扣新一天的计数', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T23:59:59.000Z'))

    let rejectDay1!: (err: Error) => void
    const { listener, addStagedImageBuffer } = setupCollector({ groupAutoCollectLimit: 1 })
    addStagedImageBuffer.mockImplementationOnce(() => new Promise((_, reject) => { rejectDay1 = reject }))

    const day1Task = listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/d1.png', sub_type: 1 } }] })
    await vi.waitFor(() => expect(addStagedImageBuffer).toHaveBeenCalledTimes(1))

    // 跨到第二天，并占满当天的 1 张限额。
    vi.setSystemTime(new Date('2026-06-02T00:00:01.000Z'))
    const day2Buf1 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 3)])
    mocks.downloadImage.mockResolvedValueOnce(day2Buf1)
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/d2-1.png', sub_type: 1 } }] })
    expect(addStagedImageBuffer).toHaveBeenCalledTimes(2)

    // 第一天挂起的任务失败回滚，不能扣减第二天计数。
    rejectDay1(new Error('Duplicate image'))
    await day1Task

    const day2Buf2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 4)])
    mocks.downloadImage.mockResolvedValueOnce(day2Buf2)
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/d2-2.png', sub_type: 1 } }] })
    expect(addStagedImageBuffer).toHaveBeenCalledTimes(2)
  })

  it('service 抛出带 DUPLICATE_IMAGE 错误码的中文错误时静默跳过并回滚每日限额', async () => {
    const { listener, addStagedImageBuffer, logger } = setupCollector({
      groupAutoCollectLimit: 1,
    })

    const duplicateError = Object.assign(new Error('图片已存在：待审区/dup.png'), { code: DUPLICATE_IMAGE_ERROR_CODE })
    addStagedImageBuffer.mockRejectedValueOnce(duplicateError)

    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/dup.png', sub_type: 1 } }] })
    expect(logger.warn).not.toHaveBeenCalled()

    // 同一张重复图再次出现应直接跳过，不重复写库。
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/dup.png', sub_type: 1 } }] })
    expect(addStagedImageBuffer).toHaveBeenCalledTimes(1)

    // 每日限额已回滚，随后出现的新图片仍可正常入队待审区。
    const freshBuffer = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 9)])
    mocks.downloadImage.mockResolvedValueOnce(freshBuffer)
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/fresh.png', sub_type: 1 } }] })
    expect(addStagedImageBuffer).toHaveBeenCalledTimes(2)
    expect(addStagedImageBuffer).toHaveBeenLastCalledWith(freshBuffer, expect.stringMatching(/^auto-\d+\.png$/), 'auto:10001', '群聊自动收集表情包')
    expect(logger.warn).not.toHaveBeenCalled()
  })
})
