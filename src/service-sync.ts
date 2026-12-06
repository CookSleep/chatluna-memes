import { randomUUID } from 'crypto'
import { constants as fsConstants } from 'fs'
import fs from 'fs/promises'
import path from 'path'
import type { Context } from 'cordis'
import { BACKFILL_CONCURRENCY } from './constants'
import { sanitizeFilename } from './filename'
import { getImageFingerprints } from './image-fingerprint'
import { ensureSafeImageFilename, isImageFile, mimeFromFilename } from './image-format'
import { getNextCollectionIndex, isValidCollectionName, removeWithRollback, unusedFilename } from './storage'
import { mapPool } from './utils'

const REMOVE_BATCH_SIZE = 500

type FingerprintCalculator = (buffer: Buffer) => Promise<{ hash: string; perceptual_hash: string }>

export async function syncExistingFilesToDatabase(ctx: Context, storageRoot: string): Promise<void> {
  let folders: string[] = []
  try {
    const entries = await fs.readdir(storageRoot, { withFileTypes: true })
    folders = entries.filter((e) => e.isDirectory() && isValidCollectionName(e.name)).map((e) => e.name)
  } catch {
    return
  }

  const foldersSet = new Set(folders)
  try {
    const allDbImages = await ctx.database.get('chatluna_memes_images', {}, ['collection'])
    const dbCollections = new Set(allDbImages.map((img) => img.collection))
    const missingCollections = Array.from(dbCollections).filter((col) => !foldersSet.has(col))
    if (missingCollections.length > 0) {
      await ctx.database.remove('chatluna_memes_images', { collection: missingCollections })
    }
  } catch (err) {
    ctx.logger('chatluna-memes').warn('Failed to cleanup missing collections from database:', err)
  }

  await mapPool(folders, BACKFILL_CONCURRENCY, async (colName) => {
    const colDir = path.join(storageRoot, colName)
    let files: string[] = []
    try {
      const entries = await fs.readdir(colDir, { withFileTypes: true })
      files = entries.filter((e) => e.isFile() && isImageFile(e.name)).map((e) => e.name)
    } catch {
      return
    }

    const existingImages = await ctx.database.get('chatluna_memes_images', { collection: colName })
    const existingByFilename = new Map<string, any>()
    const existingNonExternalByFilename = new Map<string, any>()
    const existingExternalValues = new Set<string>()
    for (const img of existingImages) {
      if (!existingByFilename.has(img.filename)) existingByFilename.set(img.filename, img)
      if (img.type !== 'external' && !existingNonExternalByFilename.has(img.filename)) {
        existingNonExternalByFilename.set(img.filename, img)
      }
      if (img.type === 'external') existingExternalValues.add(img.value)
    }
    let nextIndex = await getNextCollectionIndex(ctx, colName)

    const physicalFilenames = new Set<string>()
    for (const filename of files) {
      const safeName = sanitizeFilename(filename)
      let currentName = filename

      // 初始化重命名也必须避免覆盖已经存在的文件，并保留原记录标注。
      const legacy = existingNonExternalByFilename.get(filename)
      if (safeName !== filename) {
        const availableName = await unusedFilename(colDir, safeName, async (candidate) => existingByFilename.has(candidate))
        const oldPath = path.join(colDir, filename)
        const newPath = path.join(colDir, availableName)
        await fs.copyFile(oldPath, newPath, fsConstants.COPYFILE_EXCL)
        try {
          await removeWithRollback(storageRoot, oldPath, async () => {
            if (legacy) await ctx.database.set('chatluna_memes_images', { id: legacy.id }, { filename: availableName, value: availableName, type: 'local' })
          })
        } catch (error) {
          await fs.unlink(newPath)
          throw error
        }
        currentName = availableName
        if (legacy) {
          if (existingByFilename.get(filename) === legacy) existingByFilename.delete(filename)
          existingNonExternalByFilename.delete(filename)
          Object.assign(legacy, { filename: currentName, value: currentName, type: 'local' })
          existingByFilename.set(currentName, legacy)
          existingNonExternalByFilename.set(currentName, legacy)
        }
      }
      physicalFilenames.add(currentName)

      // 更早版本的记录 type 可能不是 local，有本地文件时修正，否则 tagall 等只处理本地图片的操作会漏掉它们。
      const existing = existingByFilename.get(currentName)
      if (existing) {
        if (existing.type !== 'external' && (existing.type !== 'local' || existing.value !== currentName)) {
          const mime = mimeFromFilename(currentName)
          try {
            await ctx.database.set('chatluna_memes_images', { id: existing.id }, {
              type: 'local',
              value: currentName,
              mime,
            })
            Object.assign(existing, { type: 'local', value: currentName, mime })
          } catch {}
        }
        continue
      }

      const index = nextIndex++
      const row = {
        id: randomUUID(),
        collection: colName,
        index,
        filename: currentName,
        type: 'local',
        value: currentName,
        mime: mimeFromFilename(currentName),
        hash: '',
        perceptual_hash: '',
        created_at: new Date(),
      }
      try {
        await ctx.database.create('chatluna_memes_images', row)
        existingByFilename.set(currentName, row)
        existingNonExternalByFilename.set(currentName, row)
      } catch {}
    }

    const missingLocalImages = existingImages.filter(
      (img) => img.type === 'local' && !physicalFilenames.has(img.value || img.filename)
    )
    // SQLite 驱动（sql.js）遇到上千项的 IN 查询会在 wasm 里越界崩溃，所以分批删除。
    for (let i = 0; i < missingLocalImages.length; i += REMOVE_BATCH_SIZE) {
      await ctx.database.remove('chatluna_memes_images', {
        id: missingLocalImages.slice(i, i + REMOVE_BATCH_SIZE).map((img) => img.id),
      })
    }

    // 更早版本把外链存在表情包目录的清单文件里，导入数据库后删除该文件。
    const linksFile = path.join(colDir, `${colName}.txt`)
    try {
      const text = await fs.readFile(linksFile, 'utf8')
      const links = text
        .split(/\r?\n/g)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('http://') || line.startsWith('https://'))

      for (const link of links) {
        if (!existingExternalValues.has(link)) {
          const index = nextIndex++
          await ctx.database.create('chatluna_memes_images', {
            id: randomUUID(),
            collection: colName,
            index,
            filename: `link_${index}`,
            type: 'external',
            value: link,
            mime: 'image/jpeg',
            hash: '',
            perceptual_hash: '',
            created_at: new Date(),
          })
          existingExternalValues.add(link)
        }
      }
      await fs.rm(linksFile, { force: true })
    } catch {}
  })
}

export async function backfillImagesFingerprints(
  ctx: Context,
  storageRoot: string,
  computeFingerprints: FingerprintCalculator = (buffer) => getImageFingerprints(buffer, (msg) => ctx.logger('chatluna-memes').debug(msg)),
): Promise<void> {
  const images = await ctx.database.get('chatluna_memes_images', {
    type: 'local',
    $or: [
      { hash: '' },
      { hash: { $exists: false } },
      { perceptual_hash: '' },
      { perceptual_hash: { $exists: false } },
    ],
  })
  let updated = 0
  await mapPool(images, BACKFILL_CONCURRENCY, async (row) => {
    if (row.hash && row.perceptual_hash) return
    let buffer: Buffer
    try {
      buffer = await fs.readFile(path.join(storageRoot, row.collection, row.value || row.filename))
    } catch {
      return
    }
    const fingerprints = await computeFingerprints(buffer)
    if (!fingerprints.hash) return
    const next = {
      hash: fingerprints.hash,
      perceptual_hash: fingerprints.perceptual_hash || row.perceptual_hash || '',
    }
    // SVG 等格式无法计算感知哈希时，避免每次启动重复写入相同值。
    if (next.hash === row.hash && next.perceptual_hash === (row.perceptual_hash || '')) return
    await ctx.database.set('chatluna_memes_images', { id: row.id }, next)
    updated++
  })
  if (updated > 0) {
    ctx.logger('chatluna-memes').debug(`backfillImagesFingerprints updated ${updated} rows`)
  }
}

export async function backfillStagedFingerprints(
  ctx: Context,
  storageRoot: string,
  computeFingerprints: FingerprintCalculator = (buffer) => getImageFingerprints(buffer, (msg) => ctx.logger('chatluna-memes').debug(msg)),
): Promise<void> {
  const stagingDir = path.join(storageRoot, '.staging')
  const stagedRows = await ctx.database.get('chatluna_memes_staged_images', {
    $or: [
      { hash: '' },
      { hash: { $exists: false } },
      { perceptual_hash: '' },
      { perceptual_hash: { $exists: false } },
    ],
  })
  let updated = 0
  await mapPool(stagedRows, BACKFILL_CONCURRENCY, async (row) => {
    if (row.hash && row.perceptual_hash) return
    let buffer: Buffer
    try {
      buffer = await fs.readFile(path.join(stagingDir, ensureSafeImageFilename(row.filename)))
    } catch {
      return
    }
    const fingerprints = await computeFingerprints(buffer)
    if (!fingerprints.hash) return
    const next = {
      hash: fingerprints.hash,
      perceptual_hash: fingerprints.perceptual_hash || row.perceptual_hash || '',
    }
    if (next.hash === row.hash && next.perceptual_hash === (row.perceptual_hash || '')) return
    await ctx.database.set('chatluna_memes_staged_images', { id: row.id }, next)
    updated++
  })
  if (updated > 0) {
    ctx.logger('chatluna-memes').debug(`backfillStagedFingerprints updated ${updated} rows`)
  }
}
