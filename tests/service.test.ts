import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { ChatLunaMemesService, DUPLICATE_IMAGE_ERROR_CODE, hashImageBuffer, isDuplicateImageError } from '../src/service'
import * as downloadModule from '../src/download'
import { MAX_IMAGE_BYTES } from '../src/constants'

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const png = (tag: string) => Buffer.concat([PNG_HEADER, Buffer.from(tag)])

// Koishi 的 CJS loader 在 Vitest 的 ESM 转换中不兼容；使用生产入口。
vi.mock('koishi', async () => {
  const { createRequire } = await import('node:module')
  return createRequire(import.meta.url)('koishi')
})

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))) })

function matches(row: any, query: any): boolean {
  return Object.entries(query).every(([key, value]: [string, any]) => {
    if (key === '$or') return value.some((part: any) => matches(row, part))
    if (key === '$and') return value.every((part: any) => matches(row, part))
    if (Array.isArray(value)) return value.includes(row[key])
    if (value && typeof value === 'object' && '$exists' in value) return value.$exists ? row[key] !== undefined : row[key] === undefined
    if (value?.$regex) return value.$regex.test(row[key] || '')
    return row[key] === value
  })
}

async function fixture() {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatluna-memes-test-'))
  roots.push(baseDir)
  const root = path.join(baseDir, 'data/chatluna-memes')
  await fs.mkdir(path.join(root, 'source'), { recursive: true })
  await fs.mkdir(path.join(root, 'target'))
  await fs.mkdir(path.join(root, '.staging'))
  const tables: Record<string, any[]> = { chatluna_memes_images: [], chatluna_memes_staged_images: [], chatluna_memes_endpoints: [] }
  const database = {
    get: vi.fn(async (table: string, query: any, options?: any) => {
      let rows = tables[table].filter((row) => matches(row, query))
      if (options?.sort) rows = [...rows].sort((a, b) => {
        for (const [key, direction] of Object.entries(options.sort)) {
          const delta = typeof a[key] === 'number' ? a[key] - b[key] : String(a[key]).localeCompare(String(b[key]))
          if (delta) return direction === 'desc' ? -delta : delta
        }
        return 0
      })
      return rows.slice(options?.offset || 0, options?.limit ? (options.offset || 0) + options.limit : undefined)
    }),
    eval: vi.fn(async (table: string, _expression: any, query: any) => tables[table].filter((row) => matches(row, query)).length),
    create: vi.fn(async (table: string, row: any) => {
      if (table === 'chatluna_memes_images' && tables[table].some((item) => item.collection === row.collection && item.index === row.index)) throw new Error('Duplicate index')
      tables[table].push({ ...row })
      return row
    }),
    set: vi.fn(async (table: string, query: any, update: any) => { for (const row of tables[table]) if (matches(row, query)) Object.assign(row, update) }),
    remove: vi.fn(async (table: string, query: any) => { tables[table] = tables[table].filter((row) => !matches(row, query)) }),
  }
  const http = { get: vi.fn() }
  const service = Object.create(ChatLunaMemesService.prototype) as ChatLunaMemesService
  Object.assign(service, {
    ctx: { baseDir, database, http, emit: vi.fn(), logger: () => ({ warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
    config: { similarityThreshold: 0.9 },
    getImageFingerprints: async (buffer: Buffer) => ({ hash: hashImageBuffer(buffer), perceptual_hash: '' }),
    backfillStagedFingerprints: async () => {},
  })
  return { service, root, tables, database, http }
}

describe('图片存储一致性', () => {
  it('启动时规范化文件名不覆盖已有文件并保留标注', async () => {
    const { service, root, tables } = await fixture()
    await fs.writeFile(path.join(root, 'source/a b.png'), 'legacy')
    await fs.writeFile(path.join(root, 'source/a_b.png'), 'existing')
    tables.chatluna_memes_images.push({ id: 'legacy', index: 1, collection: 'source', filename: 'a b.png', value: 'a b.png', type: 'local', tags: '["旧标注"]' })
    await (service as any).syncExistingFilesToDatabase()
    expect(await fs.readFile(path.join(root, 'source/a_b.png'), 'utf8')).toBe('existing')
    expect(await fs.readFile(path.join(root, 'source/a_b_1.png'), 'utf8')).toBe('legacy')
    expect(tables.chatluna_memes_images.find((row) => row.id === 'legacy')).toMatchObject({ filename: 'a_b_1.png', tags: '["旧标注"]' })
  })
  it('重复上传保留原 id、文件名和标注；不合法后缀和魔数不入库也不删除原图', async () => {
    const { service, root, tables } = await fixture()
    const buffer = png('same image')
    const first = await service.addLocalImageBuffer('source', buffer, 'old.png')
    tables.chatluna_memes_images[0].aliases = '["已有别名"]'
    await expect(service.addLocalImageBuffer('source', buffer, 'bad.avif')).rejects.toThrow('AVIF')
    const avifBuffer = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x1c]), Buffer.from('ftypavif'), Buffer.alloc(8)])
    await expect(service.addLocalImageBuffer('source', avifBuffer, 'fake.png')).rejects.toThrow('AVIF')
    await expect(service.addLocalImageBuffer('source', Buffer.from('#!/bin/sh\nrm -rf /'), 'script.png')).rejects.toThrow('不支持的图片格式')
    await expect(service.addLocalImageBuffer('source', Buffer.from('<html><script>alert(1)</script></html>'), 'xss.svg')).rejects.toThrow('不支持的图片格式')
    // 2 字节 BMP 魔数不能绕过 .svg 校验。
    await expect(service.addLocalImageBuffer('source', Buffer.from('BM<script>alert(1)</script>'), 'bm-fake.svg')).rejects.toThrow('不支持的图片格式')
    await expect(service.addStagedImageBuffer(Buffer.from('BM<script>alert(1)</script>'), 'bm-fake.svg')).rejects.toThrow('不支持的图片格式')
    const svgResult = await service.addLocalImageBuffer('source', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'icon.svg')
    expect(svgResult.created).toBe(true)
    const doctypeSvg = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>')
    expect((await service.addLocalImageBuffer('source', doctypeSvg, 'doctype.svg')).created).toBe(true)
    const duplicate = await service.addLocalImageBuffer('source', buffer, 'new.png')
    expect(duplicate.id).toBe(first.id)
    expect(duplicate.filename).toBe('old.png')
    expect(tables.chatluna_memes_images).toHaveLength(3)
    expect(tables.chatluna_memes_images[0].aliases).toBe('["已有别名"]')
    expect(await fs.readFile(path.join(root, 'source/old.png'))).toEqual(buffer)
  })

  it('数据库插入失败时移除新文件', async () => {
    const { service, root, database } = await fixture()
    database.create.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(service.addLocalImageBuffer('source', png('a'), 'a.png')).rejects.toThrow('database unavailable')
    expect(await fs.readdir(path.join(root, 'source'))).toEqual([])
  })
  it('读取权限错误不能被当作文件丢失删除已有记录', async () => {
    const { service, database, tables } = await fixture()
    await service.addLocalImageBuffer('source', png('image'), 'a.png')
    const access = vi.spyOn(fs, 'access').mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }))
    try {
      await expect(service.addLocalImageBuffer('source', png('image'), 'a.png')).rejects.toThrow('permission denied')
      expect(database.remove).not.toHaveBeenCalled()
      expect(tables.chatluna_memes_images).toHaveLength(1)
    } finally { access.mockRestore() }
  })

  it('并发上传同名图片不会覆盖文件或分配重复 index', async () => {
    const { service, root, tables } = await fixture()
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => service.addLocalImageBuffer('source', png(String(index)), 'a.png')))
    expect(new Set(results.map((row) => row.filename)).size).toBe(8)
    expect(new Set(tables.chatluna_memes_images.map((row) => row.index)).size).toBe(8)
    for (let i = 0; i < results.length; i++) expect(await fs.readFile(path.join(root, 'source', results[i].filename))).toEqual(png(String(i)))
  })

  it('移动保留目标同名文件，包括未登记的磁盘文件', async () => {
    const { service, root } = await fixture()
    await service.addLocalImageBuffer('source', png('source'), '2.png')
    await fs.writeFile(path.join(root, 'target/2.png'), 'existing')
    const moved = await service.moveImageToCollection('source', 'target', '2.png')
    expect(moved).toBe('2_1.png')
    expect(await fs.readFile(path.join(root, 'target/2.png'), 'utf8')).toBe('existing')
    expect(await fs.readFile(path.join(root, 'target/2_1.png'))).toEqual(png('source'))
  })

  it('移动外链保留标注，目标已有同一外链时合并标注', async () => {
    const { service, tables } = await fixture()
    const link = 'https://example.com/a.png'
    await service.addLinksToCollection('source', [link, 'https://example.com/b.png'])
    await service.addLinksToCollection('target', ['https://example.com/b.png'])
    const tag = (value: string, collection: string, tags: string[]) => Object.assign(tables.chatluna_memes_images.find((row) => row.value === value && row.collection === collection), { tags: JSON.stringify(tags) })
    tag(link, 'source', ['猫'])
    tag('https://example.com/b.png', 'source', ['狗'])
    tag('https://example.com/b.png', 'target', ['柴犬'])

    expect(await service.moveLinkToCollection('source', 'target', link)).toBe(true)
    expect(await service.moveLinkToCollection('source', 'target', 'https://example.com/b.png')).toBe(true)
    expect(tables.chatluna_memes_images.filter((row) => row.collection === 'source')).toHaveLength(0)
    const target = tables.chatluna_memes_images.filter((row) => row.collection === 'target')
    expect(target).toHaveLength(2)
    expect(JSON.parse(target.find((row) => row.value === link).tags)).toEqual(['猫'])
    expect(JSON.parse(target.find((row) => row.value === 'https://example.com/b.png').tags)).toEqual(['柴犬', '狗'])
    expect(new Set(target.map((row) => row.filename)).size).toBe(2)
  })

  it('跨合集移图遇到同哈希重复图时删除源文件并合并标注，失败时回滚', async () => {
    const { service, root, database, tables } = await fixture()
    const same = png('duplicate-content')
    await service.addLocalImageBuffer('source', same, 'from.png')
    await service.addLocalImageBuffer('target', same, 'keep.png')
    await service.updateImageMetadata({ collectionName: 'source', filename: 'from.png', aliases: ['源别名', '共同'], tags: ['源标签', '共享'] })
    await service.updateImageMetadata({ collectionName: 'target', filename: 'keep.png', aliases: ['目标别名', '共同'], tags: ['目标标签', '共享'] })

    database.remove.mockRejectedValueOnce(new Error('remove failed'))
    await expect(service.moveImageToCollection('source', 'target', 'from.png')).rejects.toThrow('remove failed')
    expect(await fs.readFile(path.join(root, 'source/from.png'))).toEqual(same)
    expect(JSON.parse(tables.chatluna_memes_images.find((row) => row.collection === 'target').tags)).toEqual(['目标标签', '共享'])

    const moved = await service.moveImageToCollection('source', 'target', 'from.png')
    expect(moved).toBe('keep.png')
    expect(await fs.readdir(path.join(root, 'source'))).toEqual([])
    expect(tables.chatluna_memes_images.filter((row) => row.collection === 'source')).toHaveLength(0)
    const targetRows = tables.chatluna_memes_images.filter((row) => row.collection === 'target')
    expect(targetRows).toHaveLength(1)
    expect(JSON.parse(targetRows[0].aliases)).toEqual(['目标别名', '共同', '源别名'])
    expect(JSON.parse(targetRows[0].tags)).toEqual(['目标标签', '共享', '源标签'])
  })

  it('移动数据库更新失败时恢复源文件并移除目标副本', async () => {
    const { service, root, database, tables } = await fixture()
    await service.addLocalImageBuffer('source', png('source'), 'a.png')
    database.set.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(service.moveImageToCollection('source', 'target', 'a.png')).rejects.toThrow('database unavailable')
    expect(await fs.readFile(path.join(root, 'source/a.png'))).toEqual(png('source'))
    expect(await fs.readdir(path.join(root, 'target'))).toEqual([])
    expect(tables.chatluna_memes_images[0].collection).toBe('source')
  })

  it('合集改名同步目录、外链清单和数据库，失败时回滚', async () => {
    const { service, root, database, tables } = await fixture()
    await service.addLocalImageBuffer('source', png('source'), 'a.png')
    await fs.writeFile(path.join(root, 'source/source.txt'), 'https://example.com/a.png')
    await expect(service.renameCollection('source', 'target')).rejects.toThrow('已经有叫「target」的表情包了')

    database.set.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(service.renameCollection('source', 'renamed')).rejects.toThrow('database unavailable')
    expect(await fs.readFile(path.join(root, 'source/source.txt'), 'utf8')).toBe('https://example.com/a.png')
    expect(tables.chatluna_memes_images[0].collection).toBe('source')

    expect(await service.renameCollection('source', 'renamed')).toBe(true)
    expect(await fs.readFile(path.join(root, 'renamed/a.png'))).toEqual(png('source'))
    expect(await fs.readFile(path.join(root, 'renamed/renamed.txt'), 'utf8')).toBe('https://example.com/a.png')
    expect(tables.chatluna_memes_images[0].collection).toBe('renamed')
    await expect(fs.stat(path.join(root, 'source'))).rejects.toThrow()
  })

  it('删除数据库失败时恢复原文件', async () => {
    const { service, root, database } = await fixture()
    await service.addLocalImageBuffer('source', png('source'), 'a.png')
    database.remove.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(service.deleteImageFromCollection('source', 'a.png')).rejects.toThrow('database unavailable')
    expect(await fs.readFile(path.join(root, 'source/a.png'))).toEqual(png('source'))
  })

  it('归档待审区删除失败时撤销新图片，待审区保持可用', async () => {
    const { service, root, database, tables } = await fixture()
    const staged = await service.addStagedImageBuffer(png('source'), 'a.png')
    database.remove.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(service.promoteStagedImage(staged.id, 'source')).rejects.toThrow('database unavailable')
    expect(tables.chatluna_memes_images).toHaveLength(0)
    expect(tables.chatluna_memes_staged_images).toHaveLength(1)
    expect(await fs.readFile(path.join(root, '.staging', staged.filename))).toEqual(png('source'))
  })

  it('归档重复图片不重复触发自动标注，仅新建图片触发', async () => {
    const { service, tables } = await fixture()
    const queueAnnotation = vi.fn(async () => ({ success: 0, fail: 0, skipped: 0, cancelled: 0 }))
    Object.assign(service, {
      _annotator: {} as any,
      config: { similarityThreshold: 0.9, autoAnnotate: true },
      queueAnnotation,
    })

    const imgA = png('already-exists')
    await service.addLocalImageBuffer('source', imgA, 'a.png')
    const stagedDup = await service.addStagedImageBuffer(png('temp-dup'), 'dup.png')
    // 模拟待审区图片与合集内图片内容一致。
    const stagedRow = tables.chatluna_memes_staged_images.find((r) => r.id === stagedDup.id)
    const stagedPath = path.join((service as any).getStagingDir(), stagedRow.filename)
    await fs.writeFile(stagedPath, imgA)
    stagedRow.hash = hashImageBuffer(imgA)

    expect(await service.promoteStagedImage(stagedDup.id, 'source')).toBe('a.png')
    expect(queueAnnotation).not.toHaveBeenCalled()

    const stagedNew = await service.addStagedImageBuffer(png('brand-new'), 'new.png')
    expect(await service.promoteStagedImage(stagedNew.id, 'source')).toBe('new.png')
    expect(queueAnnotation).toHaveBeenCalledTimes(1)
  })

  it('追加标注从服务端现有数据合并，返回规范化结果', async () => {
    const { service, tables } = await fixture()
    await service.addLocalImageBuffer('source', png('image'), 'a.png')
    tables.chatluna_memes_images[0].tags = '["已有标签"]'
    const results = await Promise.all(['新标签一', '新标签二'].map((tag) => service.updateImageMetadata({ collectionName: 'source', filename: 'a.png', tags: [tag], mode: 'add' })))
    expect(results.every((result) => result.ok)).toBe(true)
    expect(JSON.parse(tables.chatluna_memes_images[0].tags)).toEqual(['已有标签', '新标签一', '新标签二'])
    expect(await service.updateImageMetadata({ collectionName: 'source', filename: 'missing.png', tags: [] })).toMatchObject({ ok: false })
  })

  it('分页返回当前页的标注、总数，支持筛选、特殊字符搜索和大批量选中分批查询', async () => {
    const { service, tables, database } = await fixture()
    await service.addLocalImageBuffer('source', png('a'), 'a.png')
    await service.addLocalImageBuffer('source', png('b'), 'b.png')
    await service.addLinksToCollection('source', ['https://example.com/c.png'])
    await service.updateImageMetadata({ collectionName: 'source', filename: 'b.png', tags: ['标签'] })
    expect(await service.getCollectionResourcePage('source', { type: 'local', offset: 1, limit: 1 })).toMatchObject({ total: 2, items: [{ filename: 'b.png', tags: ['标签'] }] })
    expect(await service.getCollectionResourcePage('source', { search: 'a.' })).toMatchObject({ total: 1, items: [{ filename: 'a.png' }] })
    expect(await service.getCollectionResourcePage('source', { selected: [] })).toMatchObject({ total: 0, items: [] })
    expect(await service.getCollectionResourcePage('source', { selected: ['b.png', 'https://example.com/c.png'] })).toMatchObject({
      total: 2, items: [{ filename: 'b.png' }, { type: 'external', value: 'https://example.com/c.png' }],
    })
    expect(await service.getCollectionResourcePage('source', { selected: ['a.png', 'https://example.com/c.png'], search: 'example' })).toMatchObject({
      total: 1, items: [{ value: 'https://example.com/c.png' }],
    })

    // 选中列表超过 200 项时分批查询，单批不超过 200；指定 type 时只构造单分支条件。
    const largeSelected = Array.from({ length: 450 }, (_, i) => `missing_${i}.png`)
    largeSelected[10] = 'a.png'
    largeSelected[440] = 'https://example.com/c.png'
    database.get.mockClear()
    const largePage = await service.getCollectionResourcePage('source', { selected: largeSelected, sort: 'nameDesc', offset: 0, limit: 10 })
    expect(largePage.total).toBe(2)
    expect(largePage.items.map((item) => item.value)).toEqual(['https://example.com/c.png', 'a.png'])
    expect(database.get).toHaveBeenCalledTimes(3)
    for (const [, query] of database.get.mock.calls) {
      for (const branch of query.$or) {
        const list = branch.filename || branch.value
        expect(list.length).toBeLessThanOrEqual(200)
      }
    }

    database.get.mockClear()
    const localOnlyPage = await service.getCollectionResourcePage('source', { type: 'local', selected: largeSelected })
    expect(localOnlyPage.total).toBe(1)
    expect(localOnlyPage.items[0].filename).toBe('a.png')
    expect(database.get).toHaveBeenCalledTimes(3)
    for (const [, query] of database.get.mock.calls) {
      expect(query.$or).toBeUndefined()
      expect(query.filename.length).toBeLessThanOrEqual(200)
    }
    expect(tables.chatluna_memes_images).toHaveLength(3)
  })

  it('外链读取走 downloadImage 的 SSRF 与大小限制校验', async () => {
    const { service } = await fixture()
    await service.addLinksToCollection('source', [
      'http://127.0.0.1/internal.png',
      'https://example.com/public.png',
    ])

    const spy = vi.spyOn(downloadModule, 'downloadImage')
    try {
      // 内网地址被 downloadImage 的 SSRF 防护拦截。
      expect(await service.getLocalImageBuffer('source', 'link_1')).toBeNull()
      expect(spy).toHaveBeenCalledWith(expect.anything(), 'http://127.0.0.1/internal.png', MAX_IMAGE_BYTES)

      const payload = png('remote')
      spy.mockResolvedValueOnce(payload)
      const fetched = await service.getLocalImageBuffer('source', 'link_2')
      expect(fetched?.buffer).toEqual(payload)
      expect(spy).toHaveBeenLastCalledWith(expect.anything(), 'https://example.com/public.png', MAX_IMAGE_BYTES)
    } finally {
      spy.mockRestore()
    }
  })

  it('外部图源新增与更新强制校验 http/https 协议', async () => {
    const { service } = await fixture()
    await expect(service.addEndpoint({ name: 'bad1', url: '' })).rejects.toThrow('请输入外部图源地址')
    await expect(service.addEndpoint({ name: 'bad2', url: 'not-a-url' })).rejects.toThrow('外部图源地址格式无效')
    await expect(service.addEndpoint({ name: 'bad3', url: 'javascript:alert(1)' })).rejects.toThrow('仅支持 http:// 或 https:// 协议')
    await expect(service.addEndpoint({ name: 'bad4', url: 'file:///etc/passwd' })).rejects.toThrow('仅支持 http:// 或 https:// 协议')

    await service.addEndpoint({ name: 'good', url: '  https://example.com/random  ' })
    expect((await service.getEndpointByName('good'))?.url).toBe('https://example.com/random')

    await expect(service.updateEndpoint('good', { url: 'ftp://example.com/img' })).rejects.toThrow('仅支持 http:// 或 https:// 协议')
    await expect(service.updateEndpoint('good', { url: '   ' })).rejects.toThrow('请输入外部图源地址')
    expect(await service.updateEndpoint('good', { url: 'http://example.com/next' })).toBe(true)
    expect((await service.getEndpointByName('good'))?.url).toBe('http://example.com/next')
  })

  it('backfillImagesFingerprints 忽略外链且不重复写已有哈希的本地记录', async () => {
    const { service, root, tables, database } = await fixture()
    await service.addLinksToCollection('source', ['https://example.com/ext.png'])
    const svgContent = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    await fs.writeFile(path.join(root, 'source/icon.svg'), svgContent)
    tables.chatluna_memes_images.push({
      id: 'svg-1',
      collection: 'source',
      index: 2,
      filename: 'icon.svg',
      type: 'local',
      value: 'icon.svg',
      mime: 'image/svg+xml',
      hash: '',
      perceptual_hash: '',
      aliases: '[]',
      tags: '[]',
      created_at: new Date(),
    })

    database.set.mockClear()
    await (service as any).backfillImagesFingerprints()
    // 仅给本地 SVG 写入一次 hash，外链被 type: 'local' 跳过。
    expect(database.set).toHaveBeenCalledTimes(1)
    expect(database.set).toHaveBeenCalledWith('chatluna_memes_images', { id: 'svg-1' }, {
      hash: hashImageBuffer(svgContent),
      perceptual_hash: '',
    })

    // 再次回填时 SVG 已有相同 hash 且无感知哈希，不应产生无意义写库。
    database.set.mockClear()
    await (service as any).backfillImagesFingerprints()
    expect(database.set).not.toHaveBeenCalled()
  })

  it('只读查重 getDuplicateImageByHash 遇到文件缺失不删库，批量清理待审区无 N+1 查询', async () => {
    const { service, root, database, tables } = await fixture()
    const content = png('missing-file')
    await service.addLocalImageBuffer('source', content, 'gone.png')
    await fs.unlink(path.join(root, 'source/gone.png'))

    database.remove.mockClear()
    expect(await service.getDuplicateImageByHash(hashImageBuffer(content))).toBeNull()
    expect(database.remove).not.toHaveBeenCalled()
    expect(tables.chatluna_memes_images).toHaveLength(1)

    await service.addStagedImageBuffer(png('s1'), 's1.png')
    // 待审区重复图片应抛出带 DUPLICATE_IMAGE code 的错误，兼容 isDuplicateImageError 判断。
    let dupErr: unknown
    try {
      await service.addStagedImageBuffer(png('s1'), 's1-dup.png')
    } catch (error) {
      dupErr = error
    }
    expect((dupErr as { code?: string })?.code).toBe(DUPLICATE_IMAGE_ERROR_CODE)
    expect(isDuplicateImageError(dupErr)).toBe(true)
    expect(isDuplicateImageError(new Error('Duplicate image already exists: a/b.png'))).toBe(true)
    expect(isDuplicateImageError(new Error('other error'))).toBe(false)

    await service.addStagedImageBuffer(png('s2'), 's2.png')
    database.get.mockClear()
    expect(await service.deleteAllStagedImages()).toBe(2)
    // 只查一次全表，不逐条 database.get。
    expect(database.get).toHaveBeenCalledTimes(1)
  })
})
