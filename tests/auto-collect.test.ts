import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type Settings } from '../src/settings'

const mocks = vi.hoisted(() => ({ downloadImage: vi.fn() }))

vi.mock('koishi', async () => {
  const { createRequire } = await import('node:module')
  return createRequire(import.meta.url)('koishi')
})
vi.mock('../src/download', () => ({ downloadImage: mocks.downloadImage }))

import { applyAutoCollect, getMessageStickerImages } from '../src/auto-collect'

// 合法 PNG 头部 + 填充数据，超过默认 4 KB 最小体积。
const PNG_BUFFER = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5000, 1)])

beforeEach(() => {
  mocks.downloadImage.mockReset()
  mocks.downloadImage.mockResolvedValue(PNG_BUFFER)
})

describe('getMessageStickerImages', () => {
  it('提取表情包类型图片并跳过普通图片、系统小黄脸与引用内容', () => {
    const urls = getMessageStickerImages([
      { type: 'img', attrs: { src: 'https://example.com/photo.png', sub_type: 0, summary: '[图片]' } },
      { type: 'img', attrs: { src: 'https://example.com/plain.png' } },
      { type: 'face', attrs: { id: '14' }, children: [{ type: 'img', attrs: { src: 'https://example.com/qface.png' } }] },
      { type: 'quote', attrs: { id: '1' }, children: [{ type: 'img', attrs: { src: 'https://example.com/quoted.png', sub_type: 1 } }] },
      { type: 'img', attrs: { src: 'https://example.com/qq-num.gif', sub_type: 1 } },
      { type: 'img', attrs: { src: 'https://example.com/qq-str.gif', sub_type: '1' } },
      { type: 'img', attrs: { src: 'https://example.com/qq-camel.gif', subType: 1 } },
      { type: 'img', attrs: { src: 'https://example.com/qq-summary.gif', summary: '[动画表情]' } },
      { type: 'img', attrs: { src: 'https://example.com/qq-market.gif', emoji_id: 'abc' } },
      { type: 'mface', attrs: { url: 'https://example.com/mface.gif', emoji_id: 'def' } },
      { type: 'sticker', attrs: { id: 's1' }, children: [{ type: 'img', attrs: { src: 'https://example.com/discord-sticker.webp' } }] },
      { type: 'img', attrs: { src: 'https://example.com/tg-sticker.webp', setName: 'cats' } },
      { type: 'img', attrs: { src: 'https://example.com/custom.webp', sticker: true } },
    ])

    expect(urls).toEqual([
      'https://example.com/qq-num.gif',
      'https://example.com/qq-str.gif',
      'https://example.com/qq-camel.gif',
      'https://example.com/qq-summary.gif',
      'https://example.com/qq-market.gif',
      'https://example.com/mface.gif',
      'https://example.com/discord-sticker.webp',
      'https://example.com/tg-sticker.webp',
      'https://example.com/custom.webp',
    ])
  })
})

describe('applyAutoCollect', () => {
  function setupCollector(overrides: Partial<Settings>) {
    let listener: ((session: any) => Promise<void>) | undefined
    const addStagedImageBuffer = vi.fn(async () => ({}))
    const getDuplicateImageByHash = vi.fn(async () => null)
    const ctx: any = {
      chatluna_memes: { ready: Promise.resolve(), addStagedImageBuffer, getDuplicateImageByHash },
      on: (event: string, fn: (session: any) => Promise<void>) => { if (event === 'message') listener = fn },
      setInterval: vi.fn(),
      logger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn() }),
    }
    applyAutoCollect(ctx, { ...DEFAULT_SETTINGS, autoCollect: true, ...overrides })
    return { listener: listener!, addStagedImageBuffer }
  }

  it('按黑白名单过滤会话并仅收集表情包图片', async () => {
    const { listener, addStagedImageBuffer } = setupCollector({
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

    // 白名单群的表情包正常收集
    await listener({ isDirect: false, platform: 'onebot', guildId: '10001', elements: [{ type: 'img', attrs: { src: 'https://a/4.png', sub_type: 1 } }] })
    expect(mocks.downloadImage).toHaveBeenCalledTimes(1)
    expect(addStagedImageBuffer).toHaveBeenCalledWith(PNG_BUFFER, expect.stringMatching(/^auto-\d+\.png$/), 'auto:10001', '群聊自动收集表情包')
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
})
