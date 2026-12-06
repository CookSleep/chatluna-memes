import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { aborted } from 'node:util'
import { isBlockedAddress } from '@chatluna/search'
import type { Context } from 'cordis'
import type { Http } from '@cordisjs/plugin-http'
import {
  MAX_IMAGE_BYTES,
  IMAGE_DOWNLOAD_MAX_RETRIES,
  IMAGE_DOWNLOAD_TIMEOUT,
  IMAGE_DOWNLOAD_RETRY_DELAY,
} from './constants'
import { sleep } from './utils'

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

// 补齐 @chatluna/search 未覆盖的 IPv6 保留与过渡地址段（纵深防御）。
const EXTRA_BLOCKED_V6 = new BlockList()
for (const [network, prefix] of [
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['100::', 64],
  ['64:ff9b:1::', 48],
  ['fec0::', 10],
] as const) {
  EXTRA_BLOCKED_V6.addSubnet(network, prefix, 'ipv6')
}

function nonRetryable(message: string): Error & { noRetry: true } {
  return Object.assign(new Error(message), { noRetry: true as const })
}

function isBlockedIp(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  const family = isIP(ip)
  if (family === 0) return false
  if (isBlockedAddress(ip)) return true
  return family === 6 && EXTRA_BLOCKED_V6.check(ip, 'ipv6')
}

export function isPrivateIP(rawHostname: string): boolean {
  // URL.hostname 对 IPv6 保留方括号，统一去掉后再判断。
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return hostname === 'localhost' || hostname.endsWith('.localhost') || isBlockedIp(hostname)
}

function validateDownloadUrl(url: URL) {
  if (!['https:', 'http:'].includes(url.protocol)) {
    throw nonRetryable(`Protocol ${url.protocol} is not allowed`)
  }
  if (url.username || url.password) {
    throw nonRetryable('URL credentials are not allowed')
  }
  if (isPrivateIP(url.hostname)) {
    throw nonRetryable('Access to private IP addresses is not allowed')
  }
}

async function publicAddress(host: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (isIP(host) !== 0) {
    if (isBlockedIp(host)) throw nonRetryable('Access to private IP addresses is not allowed')
    return host
  }
  const resolution = lookup(host, { all: true, order: 'ipv4first' })
  // 防止超时竞态后未消费的 lookup rejection 冒泡。
  void resolution.catch(() => {})
  const addresses = await Promise.race([
    resolution,
    aborted(signal, resolution).then((): never => { throw signal.reason }),
  ])
  if (!addresses.length || addresses.some((entry) => isBlockedIp(entry.address))) {
    throw nonRetryable('Access to private IP addresses is not allowed')
  }
  return addresses[0]!.address
}

async function fetchImage(http: Http, initialUrl: URL, maxBytes: number) {
  const signal = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT)
  const proxy = http.resolveConfig({}).proxyAgent
  let url = initialUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const address = await publicAddress(host, signal)
    // 连接已核验的地址，同时保留域名供虚拟主机和证书校验使用。
    const target = new URL(url)
    target.hostname = isIP(address) === 6 ? '[' + address + ']' : address
    const servername = host.replace(/\.$/, '')
    const tls = !isIP(host) && servername ? { servername } : {}
    const dispatcher = proxy ? new http.undici.ProxyAgent({ uri: proxy, requestTls: tls })
      : new http.undici.Agent({ connect: tls })
    try {
      const response = await dispatcher.request({
        origin: target.origin, path: target.pathname + target.search, method: 'GET',
        headers: { host: url.host, accept: 'image/*' }, signal,
      })
      const location = response.headers['location']
      if (REDIRECT_STATUSES.has(response.statusCode) && typeof location === 'string') {
        if (hop === MAX_REDIRECTS) throw nonRetryable('图片链接重定向次数过多。')
        try {
          url = new URL(location, url)
        } catch {
          throw nonRetryable('无效的重定向地址。')
        }
        validateDownloadUrl(url)
        continue
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw Object.assign(new Error('获取图片失败，HTTP ' + response.statusCode), { status: response.statusCode })
      }
      const contentLength = Number(response.headers['content-length'])
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw nonRetryable(`Downloaded image size exceeds maximum limit of ${maxBytes} bytes`)
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > maxBytes) throw nonRetryable(`Downloaded image size exceeds maximum limit of ${maxBytes} bytes`)
        chunks.push(chunk)
      }
      if (!size) throw new Error('图片内容为空。')
      return Buffer.concat(chunks)
    } finally {
      await dispatcher.destroy()
    }
  }
  throw nonRetryable('图片链接重定向次数过多。')
}

export async function downloadImage(ctx: Context, url: string, maxBytes = MAX_IMAGE_BYTES): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const match = /^data:([^;]+);base64,(.*)$/.exec(url)
    if (!match) {
      throw new Error('Invalid data URL format')
    }
    if (match[2].length > 4 * Math.ceil(maxBytes / 3)) {
      throw new Error(`Data URL size exceeds maximum limit of ${maxBytes} bytes`)
    }
    const buffer = Buffer.from(match[2], 'base64')
    if (buffer.length > maxBytes) {
      throw new Error(`Data URL size exceeds maximum limit of ${maxBytes} bytes`)
    }
    return buffer
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    throw new Error('Invalid URL format')
  }

  validateDownloadUrl(parsedUrl)

  const http = ctx.get('http')
  if (!http) throw new Error('下载外部图片需要启用 HTTP 服务')
  let lastError: Error | null = null
  for (let i = 0; i < IMAGE_DOWNLOAD_MAX_RETRIES; i++) {
    try {
      return await fetchImage(http, parsedUrl, maxBytes)
    } catch (err) {
      lastError = err as Error
      // 4xx、SSRF 拦截、超大小限制与重定向超限都是确定性失败，重试无意义。
      const { status, noRetry } = err as { status?: number; noRetry?: boolean }
      if (noRetry || (status !== undefined && status >= 400 && status < 500)) break
      if (i < IMAGE_DOWNLOAD_MAX_RETRIES - 1) await sleep(IMAGE_DOWNLOAD_RETRY_DELAY)
    }
  }
  throw new Error(`Failed to download image: ${lastError?.message}`)
}
