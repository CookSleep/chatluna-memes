import type { Context, Disposable } from 'cordis'
import { createElement } from 'react'
import * as uiClient from '@chatluna/ui-client/client'
import type {} from '../src/console-rpc'

// 右下角卷起的表情包贴纸图标，复用 v1 路径以避免宿主按名查找时拉取完整图标集。
export function ChatLunaMemesIcon({ className }: { className?: string }) {
  return createElement(
    'svg',
    {
      className,
      viewBox: '0 0 24 24',
      xmlns: 'http://www.w3.org/2000/svg',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    // 轮廓、卷边和嘴合成一条路径：未选中时图标半透明，分开画交叠处会发深。
    createElement('path', {
      d: 'M13 20.5H7.5a4 4 0 0 1-4-4v-9a4 4 0 0 1 4-4h9a4 4 0 0 1 4 4V13ZM20.5 13H17a4 4 0 0 0-4 4v3.5M8.5 13.5c1.6 1.6 4.4 1.6 6 0',
    }),
    // 眼睛用零长度线段加圆头画成实心圆点，避免填充和描边叠色。
    createElement('path', {
      d: 'M9 9.5h0M15 9.5h0',
      strokeWidth: 2.95,
    }),
  )
}

export default function apply(ctx: Context) {
  let current: string | undefined
  let remove: Disposable | undefined
  // 仅新版宿主导出 isIconSpec 并支持自定义图标组件；旧版不支持且不能具名导入，降级为内置精简图标 photo。
  const supportsCustomIcon = 'isIconSpec' in uiClient
    && typeof (uiClient as Record<string, unknown>)['isIconSpec'] === 'function'
  ctx.effect(() => uiClient.subscribeLive('memes.pagePath', undefined, ({ data, status }) => {
    if (status !== 'ready' || data === current) return
    remove?.()
    current = data
    if (!data) return
    remove = ctx.slots.route({
      path: data,
      title: '表情包',
      icon: (supportsCustomIcon ? ChatLunaMemesIcon : 'photo') as any,
      group: 'capabilities',
      groupOrder: 35,
      order: 50,
      page: async () => (await import('./page')).MemesPage,
    })
  }))
}
