import { describe, expect, it } from 'vitest'
import {
  applySettingsPatch, DEFAULT_INJECT_PROMPT, DEFAULT_SETTINGS, diffFromDefaults,
  isAutoCollectSessionAllowed, isSettingEqual, isThumbnailBotAllowed, parseSessionEntries, resolveSettings,
} from '../src/settings'

describe('settings', () => {
  it('distinguishes collection-scoped search fallback from global search in default inject prompt', () => {
    expect(DEFAULT_INJECT_PROMPT).toContain('在具体表情包地址后加 ?q=关键词')
    expect(DEFAULT_INJECT_PROMPT).toContain('仅这种方式找不到匹配时会随机返回一张')
    expect(DEFAULT_INJECT_PROMPT).toContain('{base_url}{backend_path}?q=关键词')
    expect(DEFAULT_INJECT_PROMPT).toContain('仅命中时返回，找不到时不会随机返回')
  })

  it('uses expected defaults for auto-collect and thumbnail settings', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({
      thumbnailEnabled: false,
      thumbnailMaxSize: 160,
      thumbnailFilterMode: 'whitelist',
      thumbnailBotList: [],
      autoCollect: false,
      autoCollectScope: 'stickers',
      autoCollectFilterMode: 'blacklist',
      autoCollectSessionList: [],
      emojiFrequencyWindowMinutes: 10,
      emojiFrequencyThreshold: 1,
      minEmojiSize: 4,
      maxEmojiSize: 10,
      groupAutoCollectLimit: 50,
    })
  })

  it('falls back to defaults for invalid saved values', () => {
    const settings = resolveSettings({ autoCollect: 'yes', similarityThreshold: 2, annotatePrompt: '  ', selfUrl: 'ftp://x' })
    expect(settings.autoCollect).toBe(false)
    expect(settings.similarityThreshold).toBe(1)
    expect(settings.annotatePrompt).toBe(DEFAULT_SETTINGS.annotatePrompt)
    expect(settings.selfUrl).toBe('')
  })

  it('keeps customized prompts', () => {
    const saved = resolveSettings({ annotatePrompt: '自定义标注', injectVariablesPrompt: '自定义模板 {chatluna_memes_list}' })
    expect(saved.annotatePrompt).toBe('自定义标注')
    expect(saved.injectVariablesPrompt).toBe('自定义模板 {chatluna_memes_list}')
  })

  it('resets min size when it is not below max size', () => {
    expect(resolveSettings({ minEmojiSize: 1024, maxEmojiSize: 1 })).toMatchObject({ minEmojiSize: DEFAULT_SETTINGS.minEmojiSize, maxEmojiSize: 1 })
  })

  it('stores only values that differ from defaults', () => {
    expect(diffFromDefaults({ ...DEFAULT_SETTINGS, autoCollectSessionList: [], injectVariables: false })).toEqual({ injectVariables: false })
    expect(diffFromDefaults({ ...DEFAULT_SETTINGS, autoCollectScope: 'all', autoCollectFilterMode: 'whitelist', autoCollectSessionList: ['123456'] })).toEqual({
      autoCollectScope: 'all',
      autoCollectFilterMode: 'whitelist',
      autoCollectSessionList: ['123456'],
    })
  })

  it('compares scalar and array setting values accurately', () => {
    expect(isSettingEqual(['a', 'b'], ['a', 'b'])).toBe(true)
    expect(isSettingEqual(['a', 'b'], ['b', 'a'])).toBe(false)
    expect(isSettingEqual(['a'], ['a', 'b'])).toBe(false)
    expect(isSettingEqual('blacklist', 'blacklist')).toBe(true)
  })

  it('normalizes valid patches and isolates list references', () => {
    const current = { ...DEFAULT_SETTINGS, autoCollectSessionList: ['99999'], thumbnailBotList: ['qq'] }
    const result = applySettingsPatch(current, {
      selfUrl: 'https://bot.example.com/',
      backendPath: 'emoji',
      thumbnailEnabled: true,
      thumbnailMaxSize: 200,
      thumbnailFilterMode: 'blacklist',
      thumbnailBotList: [' qq ', 'OneBot： 123456', 'onebot:123456', '', 'qq'],
      autoCollect: true,
      autoCollectScope: 'all',
      autoCollectFilterMode: 'whitelist',
      autoCollectSessionList: [' 10001 ', 'onebot： 10002', '', '10001'],
    })
    expect(result).toMatchObject({
      ok: true,
      settings: {
        selfUrl: 'https://bot.example.com',
        backendPath: '/emoji',
        thumbnailEnabled: true,
        thumbnailMaxSize: 200,
        thumbnailFilterMode: 'blacklist',
        thumbnailBotList: ['qq', 'onebot:123456'],
        autoCollect: true,
        autoCollectScope: 'all',
        autoCollectFilterMode: 'whitelist',
        autoCollectSessionList: ['10001', 'onebot:10002'],
      },
    })
    if (result.ok) {
      result.settings.autoCollectSessionList.push('mutated')
      result.settings.thumbnailBotList.push('mutated')
      expect(current.autoCollectSessionList).toEqual(['99999'])
      expect(current.thumbnailBotList).toEqual(['qq'])
    }
  })

  it('parses session entries with full-width colons, spaces and mixed separators', () => {
    expect(parseSessionEntries('onebot： 10001, discord: 20002\n10001；telegram:-100123:456')).toEqual([
      'onebot:10001',
      'discord:20002',
      '10001',
      'telegram:-100123:456',
    ])
  })

  it('resolves scope, filter mode and session list safely', () => {
    const defaults = resolveSettings({ autoCollectScope: 'invalid', autoCollectFilterMode: 'invalid', autoCollectSessionList: '123' })
    expect(defaults.autoCollectScope).toBe('stickers')
    expect(defaults.autoCollectFilterMode).toBe('blacklist')
    expect(defaults.autoCollectSessionList).toEqual([])
    expect(defaults.autoCollectSessionList).not.toBe(DEFAULT_SETTINGS.autoCollectSessionList)

    const valid = resolveSettings({
      autoCollectScope: 'all',
      autoCollectFilterMode: 'whitelist',
      autoCollectSessionList: [' 123 ', 'onebot：456', 'onebot:', ':789', 'a b', 456, '123', ''],
    })
    expect(valid.autoCollectScope).toBe('all')
    expect(valid.autoCollectFilterMode).toBe('whitelist')
    expect(valid.autoCollectSessionList).toEqual(['123', 'onebot:456'])
  })

  it('resolves thumbnail settings safely', () => {
    const fallback = resolveSettings({
      thumbnailEnabled: 'yes',
      thumbnailMaxSize: 9999,
      thumbnailFilterMode: 'invalid',
      thumbnailBotList: 'qq',
    })
    expect(fallback.thumbnailEnabled).toBe(false)
    expect(fallback.thumbnailMaxSize).toBe(1024)
    expect(fallback.thumbnailFilterMode).toBe('whitelist')
    expect(fallback.thumbnailBotList).toEqual([])
    expect(fallback.thumbnailBotList).not.toBe(DEFAULT_SETTINGS.thumbnailBotList)

    const valid = resolveSettings({
      thumbnailEnabled: true,
      thumbnailMaxSize: 10,
      thumbnailFilterMode: 'blacklist',
      thumbnailBotList: [' qq ', 'QQ：123', 'qq:123', 'onebot:', ':456', 'a b', 789, 'qq'],
    })
    expect(valid.thumbnailEnabled).toBe(true)
    expect(valid.thumbnailMaxSize).toBe(32)
    expect(valid.thumbnailFilterMode).toBe('blacklist')
    expect(valid.thumbnailBotList).toEqual(['qq', 'qq:123'])
  })

  it.each([
    [{ unknown: 1 }, '未知的设置项'],
    [{ toString: 5 }, '未知的设置项'],
    [{ backendPath: '/a/..' }, '路由前缀'],
    [{ backendPath: '.' }, '路由前缀'],
    [{ thumbnailEnabled: 'true' }, '需要是开关'],
    [{ thumbnailMaxSize: 31 }, '需在 32 到 1024 之间'],
    [{ thumbnailMaxSize: 1025 }, '需在 32 到 1024 之间'],
    [{ thumbnailMaxSize: 160.5 }, '需要是整数'],
    [{ thumbnailFilterMode: 'allow' }, '名单模式'],
    [{ thumbnailBotList: 'qq' }, 'Bot 名单'],
    [{ thumbnailBotList: [123456] }, 'Bot 名单'],
    [{ thumbnailBotList: ['qq:'] }, '格式不正确'],
    [{ thumbnailBotList: [':123456'] }, '格式不正确'],
    [{ aiConcurrency: 0 }, '需在 1 到 10 之间'],
    [{ aiConcurrency: 1.5 }, '需要是整数'],
    [{ autoCollect: 'true' }, '需要是开关'],
    [{ autoCollectScope: 'photos' }, '收集范围'],
    [{ autoCollectFilterMode: 'allow' }, '名单模式'],
    [{ autoCollectSessionList: '123456' }, '会话名单'],
    [{ autoCollectSessionList: [123456] }, '会话名单'],
    [{ autoCollectSessionList: ['onebot:'] }, '格式不正确'],
    [{ autoCollectSessionList: [':123456'] }, '格式不正确'],
    [{ autoCollectSessionList: ['123 456'] }, '格式不正确'],
    [{ backendPath: '/a b' }, '路由前缀'],
    [{ selfUrl: 'bot.example.com' }, '对外地址'],
    [{ annotatePrompt: ' ' }, '不能为空'],
  ])('rejects invalid patch %o', (patch, message) => {
    const result = applySettingsPatch(DEFAULT_SETTINGS, patch)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain(message)
  })
})

describe('auto-collect session filter', () => {
  it('defaults to blacklist behavior with case-insensitive platform prefix', () => {
    expect(isAutoCollectSessionAllowed({ platform: 'onebot', guildId: '10001' }, 'blacklist', [])).toBe(true)
    expect(isAutoCollectSessionAllowed({ platform: 'onebot', guildId: '10001' }, 'blacklist', ['10001'])).toBe(false)
    expect(isAutoCollectSessionAllowed({ platform: 'onebot', guildId: '10001' }, 'blacklist', ['OneBot:10001'])).toBe(false)
    expect(isAutoCollectSessionAllowed({ platform: 'discord', guildId: '10001' }, 'blacklist', ['onebot:10001'])).toBe(true)
  })

  it('matches guildId, channelId, platform-prefixed and colon-containing IDs in whitelist mode', () => {
    expect(isAutoCollectSessionAllowed({ platform: 'onebot', guildId: '10001' }, 'whitelist', [])).toBe(false)
    expect(isAutoCollectSessionAllowed({ platform: 'onebot', guildId: '10001' }, 'whitelist', ['10001'])).toBe(true)
    expect(isAutoCollectSessionAllowed({ platform: 'discord', guildId: 'g1', channelId: 'c2' }, 'whitelist', ['c2'])).toBe(true)
    expect(isAutoCollectSessionAllowed({ platform: 'discord', guildId: 'g1', channelId: 'c2' }, 'whitelist', ['discord:c2'])).toBe(true)
    expect(isAutoCollectSessionAllowed({ platform: 'discord', guildId: 'g1', channelId: 'c2' }, 'whitelist', ['Discord:g1'])).toBe(true)
    expect(isAutoCollectSessionAllowed({ platform: 'discord', guildId: 'g1', channelId: 'c2' }, 'whitelist', ['onebot:g1'])).toBe(false)
    expect(isAutoCollectSessionAllowed({ platform: 'telegram', channelId: '-100123:456' }, 'whitelist', ['-100123:456'])).toBe(true)
    expect(isAutoCollectSessionAllowed({ platform: 'telegram', channelId: '-100123:456' }, 'whitelist', ['telegram:-100123:456'])).toBe(true)
    expect(isAutoCollectSessionAllowed({ platform: 'onebot' }, 'blacklist', [])).toBe(false)
  })
})

describe('thumbnail bot filter', () => {
  it('supports platform:selfId, selfId and platform entries with case-insensitive platform', () => {
    expect(isThumbnailBotAllowed({ platform: 'qq', selfId: '123456' }, 'whitelist', [])).toBe(false)
    expect(isThumbnailBotAllowed({ platform: 'qq', selfId: '123456' }, 'blacklist', [])).toBe(true)
    expect(isThumbnailBotAllowed({ platform: 'QQ', selfId: '123456' }, 'whitelist', ['qq:123456'])).toBe(true)
    expect(isThumbnailBotAllowed({ platform: 'qq', selfId: '123456' }, 'whitelist', ['QQ:123456'])).toBe(true)
    expect(isThumbnailBotAllowed({ platform: 'onebot', selfId: '123456' }, 'whitelist', ['qq:123456'])).toBe(false)
    expect(isThumbnailBotAllowed({ platform: 'onebot', selfId: '123456' }, 'whitelist', ['123456'])).toBe(true)
    expect(isThumbnailBotAllowed({ platform: 'onebot', selfId: '999999' }, 'whitelist', ['OneBot'])).toBe(true)
    expect(isThumbnailBotAllowed({ platform: 'onebot' }, 'whitelist', ['onebot'])).toBe(true)
    expect(isThumbnailBotAllowed({ platform: 'onebot' }, 'whitelist', ['onebot:123'])).toBe(false)
    expect(isThumbnailBotAllowed({ platform: 'telegram', selfId: 'bot:1' }, 'whitelist', ['bot:1'])).toBe(true)
    expect(isThumbnailBotAllowed({ platform: 'telegram', selfId: 'bot:1' }, 'whitelist', ['telegram:bot:1'])).toBe(true)
  })

  it('handles blacklist exclusions and rejects empty bot identity', () => {
    expect(isThumbnailBotAllowed({ platform: 'qq', selfId: '123456' }, 'blacklist', ['qq'])).toBe(false)
    expect(isThumbnailBotAllowed({ platform: 'qq', selfId: '123456' }, 'blacklist', ['123456'])).toBe(false)
    expect(isThumbnailBotAllowed({ platform: 'qq', selfId: '123456' }, 'blacklist', ['qq:123456'])).toBe(false)
    expect(isThumbnailBotAllowed({ platform: 'discord', selfId: '123456' }, 'blacklist', ['qq:123456'])).toBe(true)
    expect(isThumbnailBotAllowed({}, 'blacklist', [])).toBe(false)
    expect(isThumbnailBotAllowed({ platform: ' ', selfId: '' }, 'blacklist', [])).toBe(false)
    expect(isThumbnailBotAllowed({}, 'whitelist', ['qq'])).toBe(false)
  })
})
