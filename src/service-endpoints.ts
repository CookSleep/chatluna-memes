import { randomUUID } from 'crypto'
import type { Context } from 'koishi'
import { SAFE_ROUTE_NAME_REGEXP, isReservedPath } from './storage'

export interface ApiEndpoint {
  id: string
  name: string
  group: string
  description: string
  url: string
  method: 'redirect'
  createdAt: Date
  updatedAt: Date
}

export interface ApiEndpointInput {
  name: string
  group?: string
  description?: string
  url: string
  method?: 'redirect'
}

interface ChatLunaMemesEndpointRow {
  id: string
  name: string
  group: string
  description: string
  url: string
  method: string
  url_construction: string
  model_name: string
  query_params: string
  proxy_settings: string
  created_at: Date
  updated_at: Date
}

function ensureEndpointName(name: string) {
  if (!name || !SAFE_ROUTE_NAME_REGEXP.test(name)) {
    throw new Error('外部图源名称无效，不能包含 /\\?%*:|"<>. 等特殊字符')
  }
  if (isReservedPath(name)) {
    throw new Error('外部图源名称不能使用系统保留路径')
  }
}

export function validateEndpointUrl(raw: string): string {
  const url = raw.trim()
  if (!url) throw new Error('请输入外部图源地址')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('外部图源地址格式无效，仅支持 http:// 或 https:// 链接')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('外部图源地址仅支持 http:// 或 https:// 协议')
  }
  return url
}

function mapEndpoint(row: ChatLunaMemesEndpointRow): ApiEndpoint {
  return {
    id: row.id,
    name: row.name,
    group: row.group || '默认分组',
    description: row.description || '',
    url: row.url,
    method: 'redirect',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getEndpoints(ctx: Context): Promise<ApiEndpoint[]> {
  const rows = await ctx.database.get('chatluna_memes_endpoints', {})
  return rows.map((row) => mapEndpoint(row)).sort((a, b) => a.name.localeCompare(b.name))
}

export async function getEndpointByName(ctx: Context, name: string): Promise<ApiEndpoint | null> {
  const rows = await ctx.database.get('chatluna_memes_endpoints', { name })
  if (!rows.length) return null
  return mapEndpoint(rows[0])
}

export async function addEndpointUnlocked(
  ctx: Context,
  input: ApiEndpointInput,
  collectionExists: (name: string) => Promise<boolean>,
): Promise<string> {
  ensureEndpointName(input.name)
  const url = validateEndpointUrl(input.url || '')
  if (await getEndpointByName(ctx, input.name)) {
    throw new Error(`已经有叫「${input.name}」的外部图源了`)
  }
  if (await collectionExists(input.name)) {
    throw new Error(`「${input.name}」已被表情包占用`)
  }

  const id = randomUUID()
  const now = new Date()
  await ctx.database.create('chatluna_memes_endpoints', {
    id,
    name: input.name,
    group: input.group || '默认分组',
    description: input.description || '',
    url,
    method: 'redirect',
    url_construction: 'normal',
    model_name: '',
    query_params: JSON.stringify([]),
    proxy_settings: JSON.stringify({}),
    created_at: now,
    updated_at: now,
  })
  return id
}

export async function updateEndpointUnlocked(
  ctx: Context,
  name: string,
  input: Partial<ApiEndpointInput>,
  collectionExists: (name: string) => Promise<boolean>,
): Promise<boolean> {
  const current = await getEndpointByName(ctx, name)
  if (!current) {
    return false
  }

  const payload: Partial<ChatLunaMemesEndpointRow> = {
    updated_at: new Date(),
  }

  if (input.name !== undefined && input.name !== name) {
    ensureEndpointName(input.name)
    if (await getEndpointByName(ctx, input.name)) throw new Error(`已经有叫「${input.name}」的外部图源了`)
    if (await collectionExists(input.name)) throw new Error(`「${input.name}」已被表情包占用`)
    payload.name = input.name
  }
  if (input.group !== undefined) payload.group = input.group || '默认分组'
  if (input.description !== undefined) payload.description = input.description || ''
  if (input.url !== undefined) payload.url = validateEndpointUrl(input.url)
  payload.method = 'redirect'
  payload.url_construction = 'normal'
  payload.model_name = ''
  payload.query_params = JSON.stringify([])
  payload.proxy_settings = JSON.stringify({})

  await ctx.database.set('chatluna_memes_endpoints', { name }, payload)
  return true
}

export async function deleteEndpointUnlocked(ctx: Context, name: string): Promise<boolean> {
  const before = await ctx.database.get('chatluna_memes_endpoints', { name })
  if (!before.length) {
    return false
  }
  await ctx.database.remove('chatluna_memes_endpoints', { name })
  return true
}

/** 给 ChatLuna 的随机图清单：表情包和外部图源合成一张列表，每项给出完整地址。 */
export function buildRouteInventory(
  collections: Array<{ name: string; description: string; hasContent: boolean }>,
  endpoints: ApiEndpoint[],
  routeBaseUrl: string,
): string {
  const routes = [
    ...collections.filter((info) => info.hasContent).map((info) => ({ name: info.name, description: info.description })),
    ...endpoints.map((endpoint) => ({ name: endpoint.name, description: endpoint.description })),
  ]
  return routes
    .map(({ name, description }) => `- ${description ? `${name}：${description}` : name}\n  ${routeBaseUrl}/${encodeURIComponent(name)}`)
    .join('\n')
}
