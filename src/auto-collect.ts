import { Context, h } from 'koishi'
import { isAutoCollectSessionAllowed, type AutoCollectScope, type Settings } from './settings'
import {
  FREQUENCY_TRACKER_CLEANUP_RATIO,
  MAX_FREQUENCY_TRACKER_SIZE,
} from './constants'
import { downloadImage } from './download'
import { getExtFromMagicBytes } from './image-format'
import { hashImageBuffer } from './service'
import { getDailyKey } from './utils'

interface AutoCollectFrequencyRecord {
  timestamps: number[]
  staged: boolean
}

interface AutoCollectDailyLimitRecord {
  day: string
  count: number
}

/** 取出消息里的图片地址（供手动偷图命令使用）；不同适配器分别用 image 和 img 元素。 */
export function getMessageImages(elements: h[] = []): string[] {
  return h
    .select(elements, 'image')
    .concat(h.select(elements, 'img'))
    .map((img) => img.attrs.url || img.attrs.src)
    .filter(Boolean)
}

interface MessageElementLike {
  type?: string
  attrs?: Record<string, any>
  children?: MessageElementLike[]
}

function isStickerImageElement(el: MessageElementLike): boolean {
  const attrs = el.attrs || {}
  if (attrs.sticker === true || attrs.sticker === 'true') return true
  const subType = attrs.subType ?? attrs.sub_type ?? attrs['sub-type']
  if (subType === 1 || subType === '1') return true
  if (attrs.summary === '[动画表情]') return true
  if (attrs.emojiId || attrs.emoji_id) return true
  if (attrs.setName || attrs.set_name) return true
  return false
}

/**
 * 提取消息中可自动收集的图片地址，跳过内置表情（face）和引用转发内容。
 * scope 为 'stickers' 时仅提取表情包图片，为 'all' 时提取所有图片。
 */
export function getCollectableImages(elements: MessageElementLike[] = [], scope: AutoCollectScope = 'stickers'): string[] {
  const urls: string[] = []
  const visit = (nodes: MessageElementLike[], insideSticker = false) => {
    for (const el of nodes) {
      if (!el || typeof el !== 'object') continue
      if (el.type === 'face' || el.type === 'quote' || el.type === 'forward') continue
      if (el.type === 'sticker' || el.type === 'mface') {
        const directUrl = el.attrs?.url || el.attrs?.src
        if (directUrl) urls.push(directUrl)
        if (el.children?.length) visit(el.children, true)
        continue
      }
      if (el.type === 'img' || el.type === 'image') {
        if (scope === 'all' || insideSticker || isStickerImageElement(el)) {
          const url = el.attrs?.url || el.attrs?.src
          if (url) urls.push(url)
        }
        continue
      }
      if (el.children?.length) visit(el.children, insideSticker)
    }
  }
  visit(elements)
  return urls
}

export function getMessageStickerImages(elements: MessageElementLike[] = []): string[] {
  return getCollectableImages(elements, 'stickers')
}

function getSessionGroupId(session: any): string {
  return session.guildId || session.channelId || ''
}

function reserveDailyAutoCollectLimit(
  groupId: string, limit: number,
  autoCollectDailyLimits: Map<string, AutoCollectDailyLimitRecord>
): AutoCollectDailyLimitRecord | null {
  const day = getDailyKey()
  const current = autoCollectDailyLimits.get(groupId)
  if (!current || current.day !== day) {
    const next = { day, count: 1 }
    autoCollectDailyLimits.set(groupId, next)
    return next
  }
  if (current.count >= limit) return null
  current.count++
  return current
}

function isDailyAutoCollectLimitReached(
  groupId: string, limit: number,
  autoCollectDailyLimits: Map<string, AutoCollectDailyLimitRecord>
): boolean {
  const day = getDailyKey()
  const current = autoCollectDailyLimits.get(groupId)
  if (!current || current.day !== day) return false
  return current.count >= limit
}

function trackImageFrequency(
  hash: string, groupId: string, windowMs: number,
  autoCollectFrequencyTracker: Map<string, AutoCollectFrequencyRecord>
): { count: number; alreadyStaged: boolean } {
  const now = Date.now()
  const key = `${groupId}:${hash}`
  const record = autoCollectFrequencyTracker.get(key) || { timestamps: [], staged: false }
  record.timestamps = record.timestamps.filter((timestamp) => now - timestamp <= windowMs)
  record.timestamps.push(now)
  autoCollectFrequencyTracker.set(key, record)
  return { count: record.timestamps.length, alreadyStaged: record.staged }
}

function markImageFrequencyStaged(
  hash: string, groupId: string,
  autoCollectFrequencyTracker: Map<string, AutoCollectFrequencyRecord>,
  staged = true
) {
  const key = `${groupId}:${hash}`
  const record = autoCollectFrequencyTracker.get(key)
  if (record) record.staged = staged
}

/** 清理过期时间戳；条目数仍超过上限时删除最老的一部分，防止内存无限增长。 */
function cleanupAutoCollectFrequency(
  windowMs: number,
  autoCollectFrequencyTracker: Map<string, AutoCollectFrequencyRecord>
) {
  const now = Date.now()
  for (const [key, record] of autoCollectFrequencyTracker.entries()) {
    record.timestamps = record.timestamps.filter((timestamp) => now - timestamp <= windowMs)
    if (!record.timestamps.length) {
      autoCollectFrequencyTracker.delete(key)
    }
  }

  if (autoCollectFrequencyTracker.size <= MAX_FREQUENCY_TRACKER_SIZE) return

  const removeCount = Math.max(
    1,
    Math.floor(autoCollectFrequencyTracker.size * FREQUENCY_TRACKER_CLEANUP_RATIO)
  )
  // 按最早时间戳排序，删掉最老的一批。
  const entries = [...autoCollectFrequencyTracker.entries()]
    .map(([key, record]) => {
      const earliest = record.timestamps.length
        ? Math.min(...record.timestamps)
        : 0
      return { key, earliest }
    })
    .sort((a, b) => a.earliest - b.earliest)

  for (let i = 0; i < removeCount && i < entries.length; i++) {
    autoCollectFrequencyTracker.delete(entries[i].key)
  }
}

export function applyAutoCollect(ctx: Context, config: Settings) {
  if (!config.autoCollect) return

  // 放在函数内，热重载时随插件一起销毁，不会累积。
  const autoCollectFrequencyTracker = new Map<string, AutoCollectFrequencyRecord>()
  const autoCollectDailyLimits = new Map<string, AutoCollectDailyLimitRecord>()

  const windowMinutes = config.emojiFrequencyWindowMinutes
  const windowMs = windowMinutes * 60 * 1000
  const threshold = config.emojiFrequencyThreshold
  const minBytes = config.minEmojiSize * 1024
  const maxBytes = config.maxEmojiSize * 1024 * 1024
  const dailyLimit = config.groupAutoCollectLimit
  const scope = config.autoCollectScope
  const filterMode = config.autoCollectFilterMode
  const sessionList = config.autoCollectSessionList

  ctx.on('message', async (session) => {
    if (session.isDirect) return
    if (!ctx.chatluna_memes) return

    const groupId = getSessionGroupId(session)
    if (!groupId) return
    if (!isAutoCollectSessionAllowed(session, filterMode, sessionList)) return

    if (isDailyAutoCollectLimitReached(groupId, dailyLimit, autoCollectDailyLimits)) return

    const imageUrls = getCollectableImages(session.elements, scope)
    if (!imageUrls.length) return

    const service = ctx.chatluna_memes
    await service.ready

    for (const url of imageUrls) {
      try {
        const buffer = await downloadImage(ctx, url, maxBytes)
        const ext = getExtFromMagicBytes(buffer)
        if (!ext) continue
        if (buffer.length < minBytes || buffer.length > maxBytes) continue

        const hash = hashImageBuffer(buffer)
        const frequency = trackImageFrequency(hash, groupId, windowMs, autoCollectFrequencyTracker)
        if (frequency.alreadyStaged || frequency.count < threshold) continue
        // 在任何 await 之前标记，避免并发消息重复计入每日上限。
        markImageFrequencyStaged(hash, groupId, autoCollectFrequencyTracker)

        // 没收进待审区（达到上限或出错）就撤销标记，图片再次出现时还能收集。
        let collected = false
        let reserved: AutoCollectDailyLimitRecord | null = null
        try {
          reserved = reserveDailyAutoCollectLimit(groupId, dailyLimit, autoCollectDailyLimits)
          if (!reserved) {
            ctx.logger('chatluna-memes').debug(`Auto collect daily limit reached for group ${groupId}`)
            continue
          }
          const reason = frequency.count > 1
            ? `${windowMinutes} 分钟内出现 ${frequency.count} 次`
            : (scope === 'all' ? '群聊自动收集图片' : '群聊自动收集表情包')
          await service.addStagedImageBuffer(
            buffer,
            `auto-${Date.now()}${ext}`,
            `auto:${groupId}`,
            reason
          )
          collected = true
        } catch (error) {
          if (reserved && autoCollectDailyLimits.get(groupId) === reserved && reserved.count > 0) {
            reserved.count--
          }
          const message = error instanceof Error ? error.message : String(error)
          if (message.startsWith('Duplicate image')) {
            collected = true
            continue
          }
          throw error
        } finally {
          if (!collected) markImageFrequencyStaged(hash, groupId, autoCollectFrequencyTracker, false)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger('chatluna-memes').warn(`Auto collect image failed: ${message}`)
      }
    }
  })

  ctx.setInterval(() => cleanupAutoCollectFrequency(windowMs, autoCollectFrequencyTracker), Math.max(60 * 1000, windowMs))
  const filterSummary = `${filterMode}(${sessionList.length})`
  ctx.logger('chatluna-memes').info(`Auto collect started: scope=${scope}, ${windowMinutes}m/${threshold} times, ${config.minEmojiSize}KB-${config.maxEmojiSize}MB, ${dailyLimit}/day/group, ${filterSummary}`)
}
