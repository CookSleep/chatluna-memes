import { h, type Fragment } from '@satorijs/core'
import type { Context } from 'cordis'
import { isThumbnailBotAllowed, type Settings } from './settings'

export interface ThumbnailRewriteOptions {
  baseUrls: string[]
  backendPath: string
  maxSize: number
}

interface MessageElementLike {
  type?: string
  attrs?: Record<string, any>
  children?: MessageElementLike[]
}

interface OutboundSendPayload {
  session?: {
    platform?: string
    selfId?: string
    bot?: { platform?: string; selfId?: string }
  }
  route?: { target?: { platform?: string } }
  content: Fragment
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost'])
const MARKDOWN_IMAGE_PATTERN = /!\[([^\]]*)\]\(([^)\s]+)([^)]*)\)/g

function isSameOrigin(a: URL, b: URL): boolean {
  if (a.origin === b.origin) return true
  if (a.protocol !== b.protocol || a.port !== b.port) return false
  return LOOPBACK_HOSTS.has(a.hostname.toLowerCase()) && LOOPBACK_HOSTS.has(b.hostname.toLowerCase())
}

function matchesRoutePrefix(pathname: string, prefix: string): boolean {
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false
  return !pathname.startsWith(`${prefix}/api/admin/`)
}

function parseBaseUrls(baseUrls: string[]): URL[] {
  const result: URL[] = []
  for (const raw of baseUrls) {
    const clean = raw.trim()
    if (!clean) continue
    try {
      result.push(new URL(clean))
    } catch {}
  }
  return result
}

/** 仅对指向本插件路由且未显式指定 size 的图片 URL 附加 size 参数。 */
export function rewriteThumbnailUrl(rawUrl: string, options: ThumbnailRewriteOptions): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return rawUrl

  const backendPath = options.backendPath.replace(/\/+$/, '')
  if (!backendPath) return rawUrl

  const parsedBases = parseBaseUrls(options.baseUrls)

  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    let parsed: URL
    try {
      parsed = new URL(trimmed, 'http://local.invalid')
    } catch {
      return rawUrl
    }
    const prefixes = [backendPath]
    for (const base of parsedBases) {
      const basePrefix = base.pathname.replace(/\/+$/, '')
      if (basePrefix) prefixes.push(`${basePrefix}${backendPath}`)
    }
    if (!prefixes.some((prefix) => matchesRoutePrefix(parsed.pathname, prefix))) return rawUrl
    if (parsed.searchParams.has('size')) return rawUrl
    parsed.searchParams.set('size', String(options.maxSize))
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return rawUrl
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return rawUrl

  const matchedBase = parsedBases.some((base) => {
    if (!isSameOrigin(base, parsed)) return false
    const prefix = `${base.pathname.replace(/\/+$/, '')}${backendPath}`
    return matchesRoutePrefix(parsed.pathname, prefix)
  })
  if (!matchedBase) return rawUrl
  if (parsed.searchParams.has('size')) return rawUrl

  parsed.searchParams.set('size', String(options.maxSize))
  return parsed.toString()
}

function rewriteMarkdownImages(text: string, options: ThumbnailRewriteOptions): string {
  return text.replace(MARKDOWN_IMAGE_PATTERN, (match, alt: string, rawTarget: string, tail: string) => {
    const wrapped = rawTarget.startsWith('<') && rawTarget.endsWith('>')
    const url = wrapped ? rawTarget.slice(1, -1) : rawTarget
    const nextUrl = rewriteThumbnailUrl(url, options)
    if (nextUrl === url) return match
    return `![${alt}](${wrapped ? `<${nextUrl}>` : nextUrl}${tail})`
  })
}

function cloneElement<T extends MessageElementLike>(
  el: T,
  attrs?: Record<string, any>,
  children?: MessageElementLike[],
): T {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(el)), el)
  if (attrs !== undefined) copy.attrs = attrs
  if (children !== undefined) copy.children = children
  return copy
}

function rewriteElement<T extends MessageElementLike>(
  el: T,
  options: ThumbnailRewriteOptions,
  inMarkdown: boolean,
): { element: T; changed: boolean } {
  if (!el || typeof el !== 'object') return { element: el, changed: false }

  let nextAttrs: Record<string, any> | undefined
  if ((el.type === 'img' || el.type === 'image') && el.attrs) {
    for (const attr of ['src', 'url'] as const) {
      const value = el.attrs[attr]
      if (typeof value !== 'string' || !value) continue
      const next = rewriteThumbnailUrl(value, options)
      if (next !== value) {
        if (!nextAttrs) nextAttrs = { ...el.attrs }
        nextAttrs[attr] = next
      }
    }
  } else if ((el.type === 'markdown' || (inMarkdown && el.type === 'text')) && typeof el.attrs?.content === 'string') {
    const next = rewriteMarkdownImages(el.attrs.content, options)
    if (next !== el.attrs.content) nextAttrs = { ...el.attrs, content: next }
  }

  let nextChildren: MessageElementLike[] | undefined
  if (Array.isArray(el.children) && el.children.length) {
    const childResult = rewriteElements(el.children, options, inMarkdown || el.type === 'markdown')
    if (childResult.changed) nextChildren = childResult.elements
  }

  if (!nextAttrs && !nextChildren) return { element: el, changed: false }
  return { element: cloneElement(el, nextAttrs, nextChildren), changed: true }
}

function rewriteElements<T extends MessageElementLike>(
  elements: T[],
  options: ThumbnailRewriteOptions,
  inMarkdown: boolean,
): { elements: T[]; changed: boolean } {
  let changed = false
  const next = elements.map((el) => {
    const result = rewriteElement(el, options, inMarkdown)
    if (result.changed) changed = true
    return result.element
  })
  return changed ? { elements: next, changed: true } : { elements, changed: false }
}

/** 递归改写消息元素树中的 img / image 及 markdown 内图片链接；不原地修改入参，仅在发生变化时拷贝对应节点。 */
export function rewriteElementsForThumbnail<T extends MessageElementLike>(
  elements: T[],
  options: ThumbnailRewriteOptions,
): { elements: T[]; changed: boolean } {
  return rewriteElements(elements, options, false)
}

export function applyThumbnailOutbound(ctx: Context, config: Settings) {
  if (!config.thumbnailEnabled) return
  // 使用 prepend 在 render/media 提前拉图前改写图片链接，确保命中的 Bot 拿到缩略图。
  ;(ctx as any).on('chat/before-send', (payload: OutboundSendPayload, next: () => Promise<OutboundSendPayload>) => {
    const bot = {
      platform: payload.session?.bot?.platform ?? payload.session?.platform ?? payload.route?.target?.platform,
      selfId: payload.session?.bot?.selfId ?? payload.session?.selfId,
    }
    if (isThumbnailBotAllowed(bot, config.thumbnailFilterMode, config.thumbnailBotList)) {
      const baseUrls = [
        config.selfUrl,
        ctx.get('chatluna_webui')?.config.selfUrl,
        ctx.get('server')?.config.baseUrl,
        ctx.get('server')?.baseUrl,
      ].filter((url): url is string => typeof url === 'string' && !!url)
      const { elements, changed } = rewriteElementsForThumbnail(h.normalize(payload.content), {
        baseUrls,
        backendPath: config.backendPath,
        maxSize: config.thumbnailMaxSize,
      })
      if (changed) payload.content = elements
    }
    return next()
  }, { prepend: true })
}
