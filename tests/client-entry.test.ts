import { afterEach, describe, expect, it, vi } from 'vitest'

type LiveCallback = (state: { data?: string, status: string }) => void

async function runClientEntry(extraExports: Record<string, unknown> = {}) {
  let liveCallback: LiveCallback | undefined
  const subscribeLive = vi.fn((_key: string, _params: unknown, cb: LiveCallback) => {
    liveCallback = cb
    return () => {}
  })

  vi.resetModules()
  vi.doMock('@chatluna/ui-client/client', () => ({ subscribeLive, ...extraExports }))
  const { default: apply } = await import('../client/index')

  const route = vi.fn(() => () => {})
  const ctx = {
    effect: (fn: () => unknown) => fn(),
    slots: { route },
  }

  apply(ctx as any)
  liveCallback?.({ data: '/memes', status: 'ready' })
  return { route, subscribeLive }
}

describe('WebUI 客户端入口图标注册', () => {
  afterEach(() => {
    vi.doUnmock('@chatluna/ui-client/client')
    vi.restoreAllMocks()
  })

  it('新版宿主导出 isIconSpec 时注册自定义贴纸 SVG 组件', async () => {
    const { route } = await runClientEntry({ isIconSpec: () => true })

    expect(route).toHaveBeenCalledTimes(1)
    const options = route.mock.calls[0][0]
    expect(options.path).toBe('/memes')
    expect(typeof options.icon).toBe('function')

    const element = options.icon({ className: 'size-4' })
    expect(element.type).toBe('svg')
    expect(element.props).toMatchObject({
      className: 'size-4',
      viewBox: '0 0 24 24',
      xmlns: 'http://www.w3.org/2000/svg',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    })

    const children = element.props.children
    expect(children).toHaveLength(2)
    expect(children[0].type).toBe('path')
    expect(children[0].props).toEqual({
      d: 'M13 20.5H7.5a4 4 0 0 1-4-4v-9a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4V13ZM20.5 13H17a4 4 0 0 0-4 4v3.5M8.5 13.5c1.6 1.6 4.4 1.6 6 0',
    })
    expect(children[1].type).toBe('path')
    expect(children[1].props).toEqual({
      d: 'M9 9.5h0M15 9.5h0',
      strokeWidth: 2.95,
    })
  })

  it('旧版宿主未导出 isIconSpec 时降级为内置 photo 图标', async () => {
    const { route } = await runClientEntry()

    expect(route).toHaveBeenCalledTimes(1)
    expect(route.mock.calls[0][0]).toMatchObject({
      path: '/memes',
      icon: 'photo',
    })
  })
})
