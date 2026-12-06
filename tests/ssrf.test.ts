import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
}))

vi.mock('node:dns/promises', () => ({
  lookup: mocks.lookup,
}))

import { downloadImage, isPrivateIP } from '../src/download'

interface MockResponseSpec {
  statusCode: number
  headers?: Record<string, string>
  chunks?: Buffer[]
}

function createMockHttp(specs: MockResponseSpec[], proxyAgent?: string) {
  const requests: Array<{ dispatcherType: 'agent' | 'proxy'; dispatcherOptions: any; requestOptions: any }> = []
  const destroyed: number[] = []
  let callIndex = 0

  const makeDispatcher = (type: 'agent' | 'proxy') =>
    class {
      constructor(private options: any) {}
      async request(requestOptions: any) {
        requests.push({ dispatcherType: type, dispatcherOptions: this.options, requestOptions })
        const spec = specs[Math.min(callIndex++, specs.length - 1)]
        const chunks = spec.chunks ?? []
        return {
          statusCode: spec.statusCode,
          headers: spec.headers ?? {},
          body: (async function* () {
            for (const chunk of chunks) yield chunk
          })(),
        }
      }
      async destroy() {
        destroyed.push(1)
      }
    }

  const http = {
    resolveConfig: () => ({ proxyAgent }),
    undici: {
      Agent: makeDispatcher('agent'),
      ProxyAgent: makeDispatcher('proxy'),
    },
  }
  const ctx: any = { get: (name: string) => (name === 'http' ? http : undefined) }
  return { ctx, requests, destroyed }
}

beforeEach(() => {
  mocks.lookup.mockReset()
})

describe('isPrivateIP', () => {
  it('应该识别 IPv4 回环地址', () => {
    expect(isPrivateIP('127.0.0.1')).toBe(true)
    expect(isPrivateIP('127.1.2.3')).toBe(true)
  })

  it('应该识别 IPv4 私有地址段', () => {
    expect(isPrivateIP('10.0.0.1')).toBe(true)
    expect(isPrivateIP('10.255.255.255')).toBe(true)
    expect(isPrivateIP('172.16.0.1')).toBe(true)
    expect(isPrivateIP('172.31.255.255')).toBe(true)
    expect(isPrivateIP('192.168.1.1')).toBe(true)
    expect(isPrivateIP('192.168.255.255')).toBe(true)
  })

  it('应该识别链路本地地址', () => {
    expect(isPrivateIP('169.254.1.1')).toBe(true)
  })

  it('应该识别 localhost', () => {
    expect(isPrivateIP('localhost')).toBe(true)
    expect(isPrivateIP('api.localhost')).toBe(true)
  })

  it('应该识别 IPv6 私有与保留地址段', () => {
    expect(isPrivateIP('::1')).toBe(true)
    expect(isPrivateIP('::127.0.0.1')).toBe(true)
    expect(isPrivateIP('::ffff:0:8.8.8.8')).toBe(true)
    expect(isPrivateIP('100::1')).toBe(true)
    expect(isPrivateIP('64:ff9b:1::1')).toBe(true)
    expect(isPrivateIP('fe80::1')).toBe(true)
    expect(isPrivateIP('fe80::1%eth0')).toBe(true)
    expect(isPrivateIP('fec0::1')).toBe(true)
    expect(isPrivateIP('fc00::1')).toBe(true)
    expect(isPrivateIP('fd00::1')).toBe(true)
  })

  it('应该识别带方括号、未指定及 IPv4 映射的地址', () => {
    expect(isPrivateIP(new URL('http://[::1]/').hostname)).toBe(true)
    expect(isPrivateIP(new URL('http://[::ffff:127.0.0.1]/').hostname)).toBe(true)
    expect(isPrivateIP(new URL('http://[::ffff:c0a8:101]/').hostname)).toBe(true)
    expect(isPrivateIP(new URL('http://0.0.0.0/').hostname)).toBe(true)
    expect(isPrivateIP(new URL('http://127.1/').hostname)).toBe(true)
    expect(isPrivateIP(new URL('http://[fd12::1]/').hostname)).toBe(true)
    expect(isPrivateIP(new URL('http://[::ffff:8.8.8.8]/').hostname)).toBe(false)
    expect(isPrivateIP(new URL('http://[2001:4860::8888]/').hostname)).toBe(false)
  })

  it('应该允许公网地址', () => {
    expect(isPrivateIP('8.8.8.8')).toBe(false)
    expect(isPrivateIP('1.1.1.1')).toBe(false)
    expect(isPrivateIP('example.com')).toBe(false)
    expect(isPrivateIP('github.com')).toBe(false)
  })

  it('应该正确处理边界情况', () => {
    expect(isPrivateIP('172.15.255.255')).toBe(false) // 不在 172.16-31 范围
    expect(isPrivateIP('172.32.0.1')).toBe(false) // 不在 172.16-31 范围
    expect(isPrivateIP('11.0.0.1')).toBe(false) // 不在 10.0.0.0/8
    expect(isPrivateIP('192.167.1.1')).toBe(false) // 不在 192.168.0.0/16
  })
})

describe('downloadImage', () => {
  it('data URL 在超过 maxBytes 时应在 base64 解码前直接拒绝', async () => {
    const maxBytes = 12
    const oversizedBase64 = 'A'.repeat(4 * Math.ceil(maxBytes / 3) + 4)
    const fromSpy = vi.spyOn(Buffer, 'from')
    try {
      await expect(downloadImage({} as any, `data:image/png;base64,${oversizedBase64}`, maxBytes))
        .rejects.toThrow(`Data URL size exceeds maximum limit of ${maxBytes} bytes`)
      expect(fromSpy).not.toHaveBeenCalled()
    } finally {
      fromSpy.mockRestore()
    }
  })

  it('data URL 解码后超过精确字节上限时也应拒绝，合法大小正常返回', async () => {
    const twoBytes = Buffer.from([1, 2]).toString('base64')
    await expect(downloadImage({} as any, `data:image/png;base64,${twoBytes}`, 1))
      .rejects.toThrow('Data URL size exceeds maximum limit of 1 bytes')

    const valid = await downloadImage({} as any, `data:image/png;base64,${twoBytes}`, 2)
    expect(valid).toEqual(Buffer.from([1, 2]))
  })

  it('拒绝解析到私网或混入私网 IP 的域名且不发起请求或重试', async () => {
    const { ctx, requests } = createMockHttp([])
    mocks.lookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])

    await expect(downloadImage(ctx, 'https://rebind.example/meme.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(mocks.lookup).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(0)
  })

  it('拒绝解析到 IPv6 私有或映射 IPv4 地址的域名', async () => {
    const { ctx, requests } = createMockHttp([])
    mocks.lookup.mockResolvedValue([{ address: '::ffff:10.0.0.5', family: 6 }])

    await expect(downloadImage(ctx, 'http://v6-internal.example/meme.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(mocks.lookup).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(0)
  })

  it('拒绝带凭据或非 http(s) 协议的 URL', async () => {
    const { ctx } = createMockHttp([])
    await expect(downloadImage(ctx, 'file:///etc/passwd', 1024))
      .rejects.toThrow('Protocol file: is not allowed')
    await expect(downloadImage(ctx, 'https://user:pass@example.com/a.png', 1024))
      .rejects.toThrow('URL credentials are not allowed')
    expect(mocks.lookup).not.toHaveBeenCalled()
  })

  it('直连已核验的公网 IP 并携带原始 Host 与 TLS servername，支持 proxyAgent', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    const direct = createMockHttp([{ statusCode: 200, chunks: [Buffer.from('png-bytes')] }])

    const buf = await downloadImage(direct.ctx, 'https://cdn.example.com/img.png?v=1', 1024)
    expect(buf).toEqual(Buffer.from('png-bytes'))
    expect(direct.requests).toHaveLength(1)
    expect(direct.requests[0].dispatcherType).toBe('agent')
    expect(direct.requests[0].dispatcherOptions).toEqual({ connect: { servername: 'cdn.example.com' } })
    expect(direct.requests[0].requestOptions.origin).toBe('https://93.184.216.34')
    expect(direct.requests[0].requestOptions.path).toBe('/img.png?v=1')
    expect(direct.requests[0].requestOptions.headers.host).toBe('cdn.example.com')

    const proxied = createMockHttp([{ statusCode: 200, chunks: [Buffer.from('proxy-bytes')] }], 'http://127.0.0.1:7890')
    const pBuf = await downloadImage(proxied.ctx, 'https://cdn.example.com/p.png', 1024)
    expect(pBuf).toEqual(Buffer.from('proxy-bytes'))
    expect(proxied.requests[0].dispatcherType).toBe('proxy')
    expect(proxied.requests[0].dispatcherOptions).toEqual({
      uri: 'http://127.0.0.1:7890',
      requestTls: { servername: 'cdn.example.com' },
    })
  })

  it('302 重定向到私网 IP 字面量、私网域名或非 http(s) 协议时在跳转前拦截', async () => {
    mocks.lookup.mockImplementation(async (host: string) => {
      if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }]
      if (host === 'internal.example') return [{ address: '192.168.1.10', family: 4 }]
      return []
    })

    const toPrivateLiteral = createMockHttp([{ statusCode: 302, headers: { location: 'http://127.0.0.1/secret.png' } }])
    await expect(downloadImage(toPrivateLiteral.ctx, 'http://public.example/a.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(toPrivateLiteral.requests).toHaveLength(1)

    const toPrivateHost = createMockHttp([{ statusCode: 302, headers: { location: 'http://internal.example/secret.png' } }])
    await expect(downloadImage(toPrivateHost.ctx, 'http://public.example/b.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(toPrivateHost.requests).toHaveLength(1)

    const toFile = createMockHttp([{ statusCode: 302, headers: { location: 'file:///etc/passwd' } }])
    await expect(downloadImage(toFile.ctx, 'http://public.example/c.png', 1024))
      .rejects.toThrow('Protocol file: is not allowed')
    expect(toFile.requests).toHaveLength(1)
  })

  it('允许合法公网重定向并限制最大重定向跳数且不重试', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    const okRedirect = createMockHttp([
      { statusCode: 302, headers: { location: '/final.png' } },
      { statusCode: 200, chunks: [Buffer.from('ok')] },
    ])
    expect(await downloadImage(okRedirect.ctx, 'http://public.example/start.png', 1024)).toEqual(Buffer.from('ok'))
    expect(okRedirect.requests).toHaveLength(2)

    const loopRedirect = createMockHttp([{ statusCode: 302, headers: { location: 'http://public.example/loop' } }])
    await expect(downloadImage(loopRedirect.ctx, 'http://public.example/loop', 1024))
      .rejects.toThrow('重定向次数过多')
    expect(loopRedirect.requests).toHaveLength(6)
  })

  it('响应体流式超出 maxBytes 或 Content-Length 超限时立即中止且不重试', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])

    const streamBig = createMockHttp([{ statusCode: 200, chunks: [Buffer.alloc(6, 1), Buffer.alloc(6, 2)] }])
    await expect(downloadImage(streamBig.ctx, 'http://public.example/big.png', 10))
      .rejects.toThrow('Downloaded image size exceeds maximum limit of 10 bytes')
    expect(streamBig.requests).toHaveLength(1)
    expect(streamBig.destroyed).toHaveLength(1)

    const headerBig = createMockHttp([{ statusCode: 200, headers: { 'content-length': '9999' }, chunks: [Buffer.alloc(4, 1)] }])
    await expect(downloadImage(headerBig.ctx, 'http://public.example/header-big.png', 10))
      .rejects.toThrow('Downloaded image size exceeds maximum limit of 10 bytes')
    expect(headerBig.requests).toHaveLength(1)
    expect(headerBig.destroyed).toHaveLength(1)
  })

  it('HTTPS 对 IPv6 字面量不设 servername，对末尾带点的域名去掉末尾点', async () => {
    const v6 = createMockHttp([{ statusCode: 200, chunks: [Buffer.from('v6-img')] }])
    expect(await downloadImage(v6.ctx, 'https://[2001:4860::8888]/img.png', 1024)).toEqual(Buffer.from('v6-img'))
    expect(v6.requests[0].requestOptions.origin).toBe('https://[2001:4860::8888]')
    expect(v6.requests[0].dispatcherOptions).toEqual({ connect: {} })

    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    const fqdn = createMockHttp([{ statusCode: 200, chunks: [Buffer.from('fqdn-img')] }])
    expect(await downloadImage(fqdn.ctx, 'https://cdn.example.com./img.png', 1024)).toEqual(Buffer.from('fqdn-img'))
    expect(fqdn.requests[0].dispatcherOptions).toEqual({ connect: { servername: 'cdn.example.com' } })
  })
})
