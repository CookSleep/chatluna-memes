import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  httpRequest: vi.fn(),
  httpsRequest: vi.fn(),
}))

vi.mock('node:dns/promises', () => ({
  lookup: mocks.lookup,
}))

vi.mock('node:http', () => ({
  default: { request: mocks.httpRequest },
  request: mocks.httpRequest,
}))

vi.mock('node:https', () => ({
  default: { request: mocks.httpsRequest },
  request: mocks.httpsRequest,
}))

import { downloadImage, isPrivateIP } from '../src/download'

interface MockResponseSpec {
  statusCode: number
  headers?: Record<string, string>
  chunks?: Buffer[]
  onRes?: (res: any) => void
}

function createMockRequest(spec: MockResponseSpec) {
  return (_options: any, onResponse: (res: any) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end() {
        const res = Object.assign(new EventEmitter(), {
          statusCode: spec.statusCode,
          headers: spec.headers ?? {},
          complete: false,
          destroyed: false,
          resume: vi.fn(),
          destroy: vi.fn(function (this: any) {
            this.destroyed = true
          }),
        })
        spec.onRes?.(res)
        queueMicrotask(() => {
          onResponse(res)
          if (spec.statusCode >= 200 && spec.statusCode < 300) {
            for (const chunk of spec.chunks ?? []) {
              if (res.destroyed) return
              res.emit('data', chunk)
            }
            if (!res.destroyed) {
              res.complete = true
              res.emit('end')
            }
          }
        })
      },
    })
    return req
  }
}

beforeEach(() => {
  mocks.lookup.mockReset()
  mocks.httpRequest.mockReset()
  mocks.httpsRequest.mockReset()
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
  const ctx: any = {}

  it('data URL 在超过 maxBytes 时应在 base64 解码前直接拒绝', async () => {
    const maxBytes = 12
    const oversizedBase64 = 'A'.repeat(4 * Math.ceil(maxBytes / 3) + 4)
    const fromSpy = vi.spyOn(Buffer, 'from')
    try {
      await expect(downloadImage(ctx, `data:image/png;base64,${oversizedBase64}`, maxBytes))
        .rejects.toThrow(`Data URL size exceeds maximum limit of ${maxBytes} bytes`)
      expect(fromSpy).not.toHaveBeenCalled()
    } finally {
      fromSpy.mockRestore()
    }
  })

  it('data URL 解码后超过精确字节上限时也应拒绝，合法大小正常返回', async () => {
    // 2 字节数据的 base64 长度为 4，等于 maxBytes=1 的粗估上限，但解码后超出 1 字节。
    const twoBytes = Buffer.from([1, 2]).toString('base64')
    await expect(downloadImage(ctx, `data:image/png;base64,${twoBytes}`, 1))
      .rejects.toThrow('Data URL size exceeds maximum limit of 1 bytes')

    const valid = await downloadImage(ctx, `data:image/png;base64,${twoBytes}`, 2)
    expect(valid).toEqual(Buffer.from([1, 2]))
  })

  it('拒绝解析到私网或混入私网 IP 的域名且不发起请求或重试', async () => {
    mocks.lookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])

    await expect(downloadImage(ctx, 'https://rebind.example/meme.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(mocks.lookup).toHaveBeenCalledTimes(1)
    expect(mocks.httpsRequest).not.toHaveBeenCalled()
  })

  it('拒绝解析到 IPv6 私有或映射 IPv4 地址的域名', async () => {
    mocks.lookup.mockResolvedValue([{ address: '::ffff:10.0.0.5', family: 6 }])

    await expect(downloadImage(ctx, 'http://v6-internal.example/meme.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(mocks.lookup).toHaveBeenCalledTimes(1)
    expect(mocks.httpRequest).not.toHaveBeenCalled()
  })

  it('拒绝带凭据或非 http(s) 协议的 URL', async () => {
    await expect(downloadImage(ctx, 'file:///etc/passwd', 1024))
      .rejects.toThrow('Protocol file: is not allowed')
    await expect(downloadImage(ctx, 'https://user:pass@example.com/a.png', 1024))
      .rejects.toThrow('URL credentials are not allowed')
    expect(mocks.lookup).not.toHaveBeenCalled()
  })

  it('直连已核验的公网 IP 并携带原始 Host 与 TLS servername', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    mocks.httpsRequest.mockImplementationOnce(createMockRequest({
      statusCode: 200,
      chunks: [Buffer.from('png-bytes')],
    }))

    const buf = await downloadImage(ctx, 'https://cdn.example.com/img.png?v=1', 1024)
    expect(buf).toEqual(Buffer.from('png-bytes'))
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(1)
    const reqOptions = mocks.httpsRequest.mock.calls[0][0]
    expect(reqOptions.hostname).toBe('93.184.216.34')
    expect(reqOptions.family).toBe(4)
    expect(reqOptions.servername).toBe('cdn.example.com')
    expect(reqOptions.headers.host).toBe('cdn.example.com')
    expect(reqOptions.path).toBe('/img.png?v=1')
  })

  it('302 重定向到私网 IP 字面量或私网域名时在跳转前拦截', async () => {
    mocks.lookup.mockImplementation(async (host: string) => {
      if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }]
      if (host === 'internal.example') return [{ address: '192.168.1.10', family: 4 }]
      return []
    })

    // 跳转到私网字面量
    mocks.httpRequest.mockImplementationOnce(createMockRequest({
      statusCode: 302,
      headers: { location: 'http://127.0.0.1/secret.png' },
    }))
    await expect(downloadImage(ctx, 'http://public.example/a.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1)

    // 跳转到解析为私网 IP 的域名
    mocks.httpRequest.mockClear()
    mocks.httpRequest.mockImplementationOnce(createMockRequest({
      statusCode: 302,
      headers: { location: 'http://internal.example/secret.png' },
    }))
    await expect(downloadImage(ctx, 'http://public.example/b.png', 1024))
      .rejects.toThrow('Access to private IP addresses is not allowed')
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1)

    // 跳转到非 http(s) 协议
    mocks.httpRequest.mockClear()
    mocks.httpRequest.mockImplementationOnce(createMockRequest({
      statusCode: 302,
      headers: { location: 'file:///etc/passwd' },
    }))
    await expect(downloadImage(ctx, 'http://public.example/c.png', 1024))
      .rejects.toThrow('Protocol file: is not allowed')
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1)
  })

  it('允许合法公网重定向并限制最大重定向跳数', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    mocks.httpRequest
      .mockImplementationOnce(createMockRequest({
        statusCode: 302,
        headers: { location: '/final.png' },
      }))
      .mockImplementationOnce(createMockRequest({
        statusCode: 200,
        chunks: [Buffer.from('ok')],
      }))

    const buf = await downloadImage(ctx, 'http://public.example/start.png', 1024)
    expect(buf).toEqual(Buffer.from('ok'))
    expect(mocks.httpRequest).toHaveBeenCalledTimes(2)

    // 超过 5 跳重定向应失败且不重试
    mocks.httpRequest.mockReset()
    mocks.httpRequest.mockImplementation(createMockRequest({
      statusCode: 302,
      headers: { location: 'http://public.example/loop' },
    }))
    await expect(downloadImage(ctx, 'http://public.example/loop', 1024))
      .rejects.toThrow('Too many redirects')
    expect(mocks.httpRequest).toHaveBeenCalledTimes(6)
  })

  it('响应体流式超出 maxBytes 时立即中止且不重试', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    mocks.httpRequest.mockImplementationOnce(createMockRequest({
      statusCode: 200,
      chunks: [Buffer.alloc(6, 1), Buffer.alloc(6, 2)],
    }))

    await expect(downloadImage(ctx, 'http://public.example/big.png', 10))
      .rejects.toThrow('Downloaded image size exceeds maximum limit of 10 bytes')
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1)
  })

  it('Content-Length 超限时提前销毁连接并拒绝且不重试', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    let capturedRes: any
    mocks.httpRequest.mockImplementationOnce(createMockRequest({
      statusCode: 200,
      headers: { 'content-length': '9999' },
      chunks: [Buffer.alloc(4, 1)],
      onRes: (res) => { capturedRes = res },
    }))

    await expect(downloadImage(ctx, 'http://public.example/header-big.png', 10))
      .rejects.toThrow('Downloaded image size exceeds maximum limit of 10 bytes')
    expect(capturedRes.destroy).toHaveBeenCalledTimes(1)
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1)
  })

  it('3xx 与非 2xx 响应应立即销毁连接而非仅 resume', async () => {
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    let redirectRes: any
    let notFoundRes: any

    mocks.httpRequest
      .mockImplementationOnce(createMockRequest({
        statusCode: 302,
        headers: { location: '/missing.png' },
        onRes: (res) => { redirectRes = res },
      }))
      .mockImplementationOnce(createMockRequest({
        statusCode: 404,
        onRes: (res) => { notFoundRes = res },
      }))

    await expect(downloadImage(ctx, 'http://public.example/start.png', 1024))
      .rejects.toThrow('HTTP 404')
    expect(redirectRes.destroy).toHaveBeenCalledTimes(1)
    expect(redirectRes.resume).not.toHaveBeenCalled()
    expect(notFoundRes.destroy).toHaveBeenCalledTimes(1)
    expect(notFoundRes.resume).not.toHaveBeenCalled()
    expect(mocks.httpRequest).toHaveBeenCalledTimes(2)
  })

  it('HTTPS 对 IPv6 字面量不设 servername，对末尾带点的域名去掉末尾点', async () => {
    mocks.httpsRequest.mockImplementationOnce(createMockRequest({
      statusCode: 200,
      chunks: [Buffer.from('v6-img')],
    }))
    const v6Buf = await downloadImage(ctx, 'https://[2001:4860::8888]/img.png', 1024)
    expect(v6Buf).toEqual(Buffer.from('v6-img'))
    const v6Options = mocks.httpsRequest.mock.calls[0][0]
    expect(v6Options.hostname).toBe('2001:4860::8888')
    expect(v6Options.family).toBe(6)
    expect(v6Options.servername).toBeUndefined()

    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    mocks.httpsRequest.mockImplementationOnce(createMockRequest({
      statusCode: 200,
      chunks: [Buffer.from('fqdn-img')],
    }))
    const fqdnBuf = await downloadImage(ctx, 'https://cdn.example.com./img.png', 1024)
    expect(fqdnBuf).toEqual(Buffer.from('fqdn-img'))
    const fqdnOptions = mocks.httpsRequest.mock.calls[1][0]
    expect(fqdnOptions.servername).toBe('cdn.example.com')
  })
})
