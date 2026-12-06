import path from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_IMAGE_BYTES } from '../src/constants'
import { CHATLUNA_MEMES_IMAGES_UPDATED } from '../src/service'
import { withStorageLock } from '../src/storage'

const mocks = vi.hoisted(() => ({
  downloadImage: vi.fn(),
}))

vi.mock('koishi', async () => {
  const { createRequire } = await import('node:module')
  return createRequire(import.meta.url)('koishi')
})

vi.mock('../src/download', () => ({
  downloadImage: mocks.downloadImage,
}))

import { registerCommands } from '../src/commands'

const PNG_BUFFER = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)])

function createCommandHost() {
  const actions = new Map<string, Function>()
  const command = (name: string): any => ({
    subcommand: (child: string) => command(child),
    alias() { return this },
    option() { return this },
    action(handler: Function) { actions.set(name.split(' ')[0], handler); return this },
  })
  return { actions, command }
}

beforeEach(() => {
  mocks.downloadImage.mockReset()
  mocks.downloadImage.mockResolvedValue(PNG_BUFFER)
})

describe('批量标注命令取消', () => {
  it('整批只入队一次，取消后不会继续创建后续分块任务', async () => {
    const { actions, command } = createCommandHost()
    const rows = Array.from({ length: 50 }, (_, id) => ({ id: String(id), type: 'local', tags: '[]' }))
    const queueAnnotation = vi.fn(async () => ({ success: 2, fail: 0, skipped: 0, cancelled: 48 }))
    const ctx: any = { command, database: { get: async () => rows }, chatluna_memes: { ready: Promise.resolve(), annotator: {}, queueAnnotation } }
    registerCommands(ctx, {} as any)
    const result = await actions.get('.tagall')!({ session: { send: vi.fn() }, options: {} })
    expect(queueAnnotation).toHaveBeenCalledTimes(1)
    expect(queueAnnotation).toHaveBeenCalledWith(rows, expect.objectContaining({ force: true }))
    expect(result).toContain('已取消')
    expect(result).toContain('取消：48 张')
  })
})

describe('偷图命令 .stole', () => {
  it('使用 MAX_IMAGE_BYTES 下载，仅对新建图片入队标注，并在入队异常时记录 warn', async () => {
    const { actions, command } = createCommandHost()
    const warn = vi.fn()
    const error = vi.fn()
    const addLocalImageBuffer = vi.fn()
      .mockResolvedValueOnce({ id: 'new-1', filename: 'stole.png', created: true })
      .mockResolvedValueOnce({ id: 'dup-1', filename: 'existing.png', created: false })
    const queueAnnotation = vi.fn(async () => { throw new Error('queue boom') })
    const ctx: any = {
      command,
      logger: () => ({ warn, error }),
      chatluna_memes: {
        ready: Promise.resolve(),
        autoAnnotate: true,
        collectionExists: vi.fn(async () => true),
        addLocalImageBuffer,
        queueAnnotation,
      },
    }

    registerCommands(ctx, {} as any)
    const session = {
      elements: [
        { type: 'img', attrs: { src: 'https://example.com/1.png' } },
        { type: 'img', attrs: { src: 'https://example.com/2.png' } },
      ],
    }

    const result = await actions.get('.stole')!({ session }, 'cat')
    expect(result).toContain('成功偷了 2 张表情包')
    expect(mocks.downloadImage).toHaveBeenNthCalledWith(1, ctx, 'https://example.com/1.png', MAX_IMAGE_BYTES)
    expect(mocks.downloadImage).toHaveBeenNthCalledWith(2, ctx, 'https://example.com/2.png', MAX_IMAGE_BYTES)
    expect(queueAnnotation).toHaveBeenCalledTimes(1)
    expect(queueAnnotation).toHaveBeenCalledWith([
      { id: 'new-1', collection: 'cat', filename: 'stole.png' },
    ])

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('偷图后入队 AI 标注失败:', expect.any(Error))
    })
  })

  it('全部为重复图片时不触发 AI 标注队列', async () => {
    const { actions, command } = createCommandHost()
    const queueAnnotation = vi.fn()
    const ctx: any = {
      command,
      logger: () => ({ warn: vi.fn(), error: vi.fn() }),
      chatluna_memes: {
        ready: Promise.resolve(),
        autoAnnotate: true,
        collectionExists: vi.fn(async () => true),
        addLocalImageBuffer: vi.fn(async () => ({ id: 'dup-1', filename: 'existing.png', created: false })),
        queueAnnotation,
      },
    }

    registerCommands(ctx, {} as any)
    const session = { elements: [{ type: 'img', attrs: { src: 'https://example.com/dup.png' } }] }
    const result = await actions.get('.stole')!({ session }, 'cat')
    expect(result).toContain('成功偷了 1 张表情包')
    expect(queueAnnotation).not.toHaveBeenCalled()
  })
})

describe('清空标签命令 .untagall', () => {
  it('按每批最多 500 条分批清空 tags，并只触发一次缓存更新事件', async () => {
    const { actions, command } = createCommandHost()
    const taggedRows = Array.from({ length: 1200 }, (_, i) => ({
      id: `img-${i}`,
      collection: 'cat',
      filename: `${i}.png`,
      tags: '["开心"]',
    }))
    const untaggedRows = [{ id: 'empty-1', collection: 'cat', filename: 'e.png', tags: '[]' }]
    const databaseSet = vi.fn(async () => {})
    const emit = vi.fn()
    const updateImageAnnotation = vi.fn()
    const ctx: any = {
      baseDir: '/tmp/chatluna-memes-untag-test',
      command,
      emit,
      logger: () => ({ warn: vi.fn(), error: vi.fn() }),
      database: {
        get: vi.fn(async () => [...taggedRows, ...untaggedRows]),
        set: databaseSet,
      },
      chatluna_memes: {
        ready: Promise.resolve(),
        collectionExists: vi.fn(async () => true),
        updateImageAnnotation,
      },
    }

    registerCommands(ctx, {} as any)
    const send = vi.fn()
    const result = await actions.get('.untagall')!({ session: { send }, options: { collection: 'cat' } })

    expect(updateImageAnnotation).not.toHaveBeenCalled()
    expect(databaseSet).toHaveBeenCalledTimes(3)
    expect(databaseSet.mock.calls[0]).toEqual([
      'chatluna_memes_images',
      { id: taggedRows.slice(0, 500).map((r) => r.id) },
      { tags: '[]' },
    ])
    expect(databaseSet.mock.calls[1]).toEqual([
      'chatluna_memes_images',
      { id: taggedRows.slice(500, 1000).map((r) => r.id) },
      { tags: '[]' },
    ])
    expect(databaseSet.mock.calls[2]).toEqual([
      'chatluna_memes_images',
      { id: taggedRows.slice(1000, 1200).map((r) => r.id) },
      { tags: '[]' },
    ])
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(CHATLUNA_MEMES_IMAGES_UPDATED)
    expect(result).toBe('已成功清空 1200 张表情图片的标签！')
  })

  it('无需要清空的图片时不写库也不发事件', async () => {
    const { actions, command } = createCommandHost()
    const databaseSet = vi.fn()
    const emit = vi.fn()
    const ctx: any = {
      baseDir: '/tmp/chatluna-memes-untag-empty-test',
      command,
      emit,
      logger: () => ({ warn: vi.fn(), error: vi.fn() }),
      database: {
        get: vi.fn(async () => [{ id: '1', tags: '[]' }]),
        set: databaseSet,
      },
      chatluna_memes: {
        ready: Promise.resolve(),
        collectionExists: vi.fn(async () => true),
      },
    }

    registerCommands(ctx, {} as any)
    const result = await actions.get('.untagall')!({ session: { send: vi.fn() }, options: {} })
    expect(result).toBe('没有发现需要清空标签的图片。')
    expect(databaseSet).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })

  it('通过 withStorageLock 与同目录写操作串行互斥', async () => {
    const { actions, command } = createCommandHost()
    const baseDir = '/tmp/chatluna-memes-untag-lock-test'
    const storageRoot = path.resolve(baseDir, 'data/chatluna-memes')
    const order: string[] = []
    let releaseLock!: () => void
    const lockHeld = new Promise<void>((resolve) => { releaseLock = resolve })

    const ctx: any = {
      baseDir,
      command,
      emit: vi.fn(),
      logger: () => ({ warn: vi.fn(), error: vi.fn() }),
      database: {
        get: vi.fn(async () => {
          order.push('untag-read')
          return [{ id: '1', tags: '["开心"]' }]
        }),
        set: vi.fn(async () => { order.push('untag-write') }),
      },
      chatluna_memes: {
        ready: Promise.resolve(),
        collectionExists: vi.fn(async () => true),
      },
    }

    registerCommands(ctx, {} as any)

    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    const externalWrite = withStorageLock(storageRoot, async () => {
      order.push('other-start')
      markStarted()
      await lockHeld
      order.push('other-end')
    })

    await started
    const untagPromise = actions.get('.untagall')!({ session: { send: vi.fn() }, options: {} })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(order).toEqual(['other-start'])

    releaseLock()
    await Promise.all([externalWrite, untagPromise])
    expect(order).toEqual(['other-start', 'other-end', 'untag-read', 'untag-write'])
  })
})
