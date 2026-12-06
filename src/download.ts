import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import type { Context } from 'koishi'
import {
  MAX_IMAGE_BYTES,
  IMAGE_DOWNLOAD_MAX_RETRIES,
  IMAGE_DOWNLOAD_TIMEOUT,
  IMAGE_DOWNLOAD_RETRY_DELAY,
} from './constants'
import { sleep } from './utils'

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const BLOCKED = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['100::', 64],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv6')
}

function nonRetryable(message: string): Error & { noRetry: true } {
  return Object.assign(new Error(message), { noRetry: true as const })
}

function isBlockedAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  const family = isIP(ip)
  if (family === 4) return BLOCKED.check(ip, 'ipv4')
  if (family === 6) return BLOCKED.check(ip, 'ipv6')
  return false
}

export function isPrivateIP(rawHostname: string): boolean {
  // URL.hostname 对 IPv6 保留方括号，统一去掉后再判断。
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return hostname === 'localhost' || hostname.endsWith('.localhost') || isBlockedAddress(hostname)
}

async function publicAddress(host: string, signal: AbortSignal): Promise<{ address: string; family: 4 | 6 }> {
  signal.throwIfAborted()
  const literalFamily = isIP(host)
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedAddress(host)) throw nonRetryable('Access to private IP addresses is not allowed')
    return { address: host, family: literalFamily }
  }

  const resolution = lookup(host, { all: true })
  // 防止超时竞态后未消费的 lookup rejection 冒泡。
  void resolution.catch(() => {})
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  let addresses: Awaited<typeof resolution>
  try {
    addresses = await Promise.race([resolution, abortPromise])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }

  if (!addresses.length || addresses.some((entry) => isBlockedAddress(entry.address))) {
    throw nonRetryable('Access to private IP addresses is not allowed')
  }

  const chosen = addresses.find((entry) => entry.family === 4) ?? addresses[0]
  return { address: chosen.address, family: chosen.family as 4 | 6 }
}

function requestOnce(
  url: URL,
  resolved: { address: string; family: 4 | 6 },
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ redirectTo?: string; buffer?: Buffer }> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:'
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const servername = host.replace(/\.$/, '')
    const requester = isHttps ? https.request : http.request
    // 直连已核验的 IP，同时保留原始 Host 与 TLS servername，防止 DNS Rebinding。
    const options: https.RequestOptions = {
      protocol: url.protocol,
      hostname: resolved.address,
      family: resolved.family,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      agent: false,
      headers: {
        host: url.host,
        accept: 'image/*',
      },
      signal,
      ...(isHttps && !isIP(host) && servername ? { servername } : {}),
    }

    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }

    const req = requester(options, (res) => {
      // 最先绑定 error 监听，避免提前 destroy 或底层中断触发未捕获异常。
      res.on('error', (err) => finish(() => reject(err)))

      const status = res.statusCode ?? 0
      const location = res.headers.location
      if (REDIRECT_STATUSES.has(status) && typeof location === 'string') {
        finish(() => resolve({ redirectTo: location }))
        res.destroy()
        return
      }
      if (status < 200 || status >= 300) {
        finish(() => reject(Object.assign(new Error(`HTTP ${status}`), { status })))
        res.destroy()
        return
      }

      const contentLength = Number(res.headers['content-length'])
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        finish(() => reject(nonRetryable(`Downloaded image size exceeds maximum limit of ${maxBytes} bytes`)))
        res.destroy()
        return
      }

      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        size += buf.length
        if (size > maxBytes) {
          finish(() => reject(nonRetryable(`Downloaded image size exceeds maximum limit of ${maxBytes} bytes`)))
          res.destroy()
          return
        }
        chunks.push(buf)
      })
      res.on('end', () => {
        if (!size) {
          finish(() => reject(new Error('Downloaded image is empty')))
          return
        }
        finish(() => resolve({ buffer: Buffer.concat(chunks) }))
      })
      res.on('close', () => {
        if (!res.complete) finish(() => reject(new Error('Response closed prematurely')))
      })
    })

    req.on('error', (err) => finish(() => reject(err)))
    req.end()
  })
}

async function fetchImage(source: string, maxBytes: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT)
  let url = new URL(source)

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw nonRetryable(`Protocol ${url.protocol} is not allowed`)
    }
    if (url.username || url.password) {
      throw nonRetryable('URL credentials are not allowed')
    }
    if (isPrivateIP(url.hostname)) {
      throw nonRetryable('Access to private IP addresses is not allowed')
    }

    const host = url.hostname.replace(/^\[|\]$/g, '')
    const resolved = await publicAddress(host, signal)
    const { redirectTo, buffer } = await requestOnce(url, resolved, maxBytes, signal)

    if (redirectTo !== undefined) {
      if (hop === MAX_REDIRECTS) throw nonRetryable('Too many redirects')
      try {
        url = new URL(redirectTo, url)
      } catch {
        throw nonRetryable('Invalid redirect URL')
      }
      continue
    }

    return buffer!
  }

  throw nonRetryable('Too many redirects')
}

export async function downloadImage(_ctx: Context, url: string, maxBytes = MAX_IMAGE_BYTES): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const match = /^data:([^;]+);base64,(.*)$/.exec(url)
    if (!match) {
      throw new Error('Invalid data URL format')
    }
    // 先按 base64 编码长度估算上限，避免超大载荷在解码阶段触发 OOM。
    if (match[2].length > 4 * Math.ceil(maxBytes / 3)) {
      throw new Error(`Data URL size exceeds maximum limit of ${maxBytes} bytes`)
    }
    const buffer = Buffer.from(match[2], 'base64')
    if (buffer.length > maxBytes) {
      throw new Error(`Data URL size exceeds maximum limit of ${maxBytes} bytes`)
    }
    return buffer
  }

  // 防 SSRF：只允许 http(s)，并拒绝凭据和直接指向内网的地址。
  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    throw new Error('Invalid URL format')
  }

  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error(`Protocol ${parsedUrl.protocol} is not allowed`)
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('URL credentials are not allowed')
  }
  if (isPrivateIP(parsedUrl.hostname)) {
    throw new Error('Access to private IP addresses is not allowed')
  }

  let lastError: Error | null = null
  for (let i = 0; i < IMAGE_DOWNLOAD_MAX_RETRIES; i++) {
    try {
      return await fetchImage(url, maxBytes)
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
