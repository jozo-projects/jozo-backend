import express from 'express'
import request from 'supertest'
import { searchRemoteSongs } from './roomMusic.controller'
import { searchYoutube } from '~/services/youtubeSearch.service'
import redis from '~/services/redis.service'

jest.mock('~/services/youtubeSearch.service', () => ({ searchYoutube: jest.fn() }))
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: { get: jest.fn(), exists: jest.fn(), setex: jest.fn(), del: jest.fn() } }))
jest.mock('~/services/roomMusic.service', () => ({ roomMusicServices: {} }))
jest.mock('~/services/roomSchedule.service', () => ({ roomScheduleService: {} }))
jest.mock('~/services/song.service', () => ({ songService: { getSavedSongsByVideoIds: jest.fn().mockResolvedValue({}), computeMatchScore: jest.fn().mockReturnValue({ recall: 1, match_score: 100 }) } }))
jest.mock('~/services/songPruneJob.service', () => ({ songPruneJobService: {} }))
jest.mock('~/services/server.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/utils/common', () => ({ fetchVideoInfo: jest.fn() }))

const search = searchYoutube as jest.Mock
const cache = redis as unknown as Record<'get' | 'exists' | 'setex' | 'del', jest.Mock>
const app = express().get('/search', searchRemoteSongs).use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ message: error.message }))

const key = 'remote_search:test song:30'
const lock = 'remote_search_lock:test song:30'
const video = { videoId: 'abcdef12345', title: 'Test Song', seconds: 180, url: 'https://example.invalid', thumbnail: '', author: { name: 'Test Artist' }, views: 5 }

beforeEach(() => {
  jest.clearAllMocks()
  cache.get.mockResolvedValue(null)
  cache.exists.mockResolvedValue(0)
  cache.setex.mockResolvedValue('OK')
  cache.del.mockResolvedValue(1)
})

it('returns 503 with no negative-cache write when both providers are unavailable', async () => {
  search.mockResolvedValue({ videos: [], unavailable: true })
  const result = await request(app).get('/search').query({ q: 'test song' })
  expect(result.status).toBe(503)
  expect(cache.setex).not.toHaveBeenCalledWith(key, expect.anything(), expect.anything())
  expect(cache.del).toHaveBeenCalledWith(lock)
})

it('does not cache a genuine empty result either', async () => {
  search.mockResolvedValue({ videos: [] })
  const result = await request(app).get('/search').query({ q: 'test song' })
  expect(result.status).toBe(200)
  expect(result.body.result.songs).toEqual([])
  expect(cache.setex).not.toHaveBeenCalledWith(key, expect.anything(), expect.anything())
  expect(cache.del).toHaveBeenCalledWith(lock)
})

it('ignores the old empty cached list, queries again, and caches only recovered songs', async () => {
  cache.get.mockImplementation(async (k: string) => k === key ? JSON.stringify({ songs: [] }) : null)
  search.mockResolvedValue({ videos: [video] })
  const result = await request(app).get('/search').query({ q: 'test song' })
  expect(result.status).toBe(200)
  expect(search).toHaveBeenCalledTimes(1)
  expect(result.body.result.songs).toHaveLength(1)
  expect(result.body.result.cached).toBe(false)
  expect(cache.setex).toHaveBeenCalledWith(key, 300, expect.stringContaining('abcdef12345'))
})
