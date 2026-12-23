// Isolated search regressions: no live Redis, database, room or remote search.
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/services/database.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/services/bill.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/services/room.service', () => ({ roomEventEmitter: new (require('events').EventEmitter)() }))
jest.mock('~/services/cache.service', () => ({ CacheService: class {} }))
jest.mock('~/services/search.service', () => ({ SearchService: class {} }))
jest.mock('~/services/songHistory.service', () => ({ historyService: {} }))
jest.mock('~/services/song.service', () => ({ songService: {} }))
jest.mock('~/utils/logger', () => ({ Logger: class {} }))
jest.mock('youtube-dl-exec', () => jest.fn())

import { roomMusicServices } from './roomMusic.service'

const service = roomMusicServices as any
let store: Map<string, string>
let logError: jest.Mock
beforeEach(() => {
  store = new Map()
  logError = jest.fn()
  service.cacheService = {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    setex: jest.fn(async (key: string, _ttl: number, value: string) => store.set(key, value))
  }
  service.logger = { error: logError }
  service.searchService = { normalizeKeyword: (s: string) => s, search: jest.fn().mockResolvedValue([]) }
})

it('does not record undefined keywords from empty search results', async () => {
  await expect(service.getSongName('missing')).resolves.toEqual([])
  expect(store.has('trending_music_searches')).toBe(false)
  expect(logError).not.toHaveBeenCalled()
})

it('repairs malformed and legacy entries while incrementing a valid keyword', async () => {
  store.set('trending_music_searches', JSON.stringify([{}, null, 'Legacy', { keyword: 'Song', count: 2 }, { keyword: 4, count: 2 }, { keyword: ' ', count: 1 }]))
  service.searchService.search.mockResolvedValue(['song'])
  await expect(service.getSongName('query')).resolves.toEqual(['song'])
  expect(logError).not.toHaveBeenCalled()
  expect(JSON.parse(store.get('trending_music_searches')!)).toEqual([{ keyword: 'Song', count: 3 }, { keyword: 'Legacy', count: 1 }])
})

it.each(['null', '{}', 'broken json'])('recovers a malformed trending payload: %s', async payload => {
  store.set('trending_music_searches', payload)
  service.searchService.search.mockResolvedValue(['Song'])
  await service.getSongName('query')
  expect(JSON.parse(store.get('trending_music_searches')!)).toEqual([{ keyword: 'Song', count: 1 }])
  expect(logError).not.toHaveBeenCalled()
})

it('returns strings, not stored counter objects, for short queries', async () => {
  store.set('trending_music_searches', JSON.stringify([{ keyword: 'Song', count: 3 }, {}, 'Legacy']))
  await expect(service.getSongName('s')).resolves.toEqual(['Song', 'Legacy'])
})

it('keeps karaoke trends separate and bounded to fifteen entries', async () => {
  store.set('trending_karaoke_searches', JSON.stringify(Array.from({ length: 15 }, (_, i) => ({ keyword: `Song ${i}`, count: 20 - i }))))
  service.searchService.search.mockResolvedValue(['New Song'])
  await service.getSongName('query', true)
  const entries = JSON.parse(store.get('trending_karaoke_searches')!)
  expect(entries).toHaveLength(15)
  expect(entries[0]).toEqual({ keyword: 'Song 0', count: 20 })
  expect(store.has('trending_music_searches')).toBe(false)
})

it('does not cache transient empty suggestions and retries on the next request', async () => {
  service.searchService.search.mockResolvedValueOnce([]).mockResolvedValueOnce(['Recovered Song'])
  expect(await service.getSongName('query')).toEqual([])
  expect(store.has('search_results_v2_query_normal')).toBe(false)
  expect(await service.getSongName('query')).toEqual(['Recovered Song'])
  expect(JSON.parse(store.get('search_results_v2_query_normal')!)).toEqual(['Recovered Song'])
})

it('ignores empty cached suggestions from the old version', async () => {
  store.set('search_results_v2_query_normal', '[]')
  service.searchService.search.mockResolvedValue(['Recovered Song'])
  expect(await service.getSongName('query')).toEqual(['Recovered Song'])
  expect(service.searchService.search).toHaveBeenCalledTimes(1)
})
