export function parseJsonStringArray(value: unknown): string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

export function toTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 去掉空项和超长项，忽略大小写去重，最多保留 maxItems 项。 */
export function normalizeMetadataList(
  value: string[],
  maxItems: number,
  maxLength: number
): string[] {
  const result: string[] = []
  const seen = new Set<string>()

  for (const item of value) {
    const normalized = typeof item === 'string' ? item.trim().replace(/\s+/g, ' ') : ''
    if (!normalized || normalized.length > maxLength) continue

    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(normalized)

    if (result.length >= maxItems) break
  }

  return result
}

export function getDailyKey(timestamp = Date.now()): string {
  return new Date(timestamp).toISOString().slice(0, 10)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 有限并发池，按顺序领取任务执行。 */
export async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>) {
  if (!items.length) return
  let i = 0
  const workers = Array(Math.min(concurrency, items.length)).fill(null).map(async () => {
    while (i < items.length) {
      const item = items[i++]
      await fn(item)
    }
  })
  const results = await Promise.allSettled(workers)
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failure) throw failure.reason
}
