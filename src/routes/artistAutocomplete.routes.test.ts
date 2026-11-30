import express from 'express'
import request from 'supertest'
import roomMusicRouter from './roomMusic.routes'

jest.mock('~/services/database.service', () => ({ __esModule: true, default: { roomDeviceAuthorizationStore: {} } }))
jest.mock('~/middlewares/roomHttpAuthorization', () => ({
  createRoomHttpAuthorization: () => (req: any, res: any, next: any) =>
    req.get('x-test-deny') ? res.status(401).json({ error: 'UNAUTHORIZED' }) : next()
}))
jest.mock('~/controllers/roomMusic.controller', () => new Proxy({}, {
  get: (_target, name) => name === '__esModule' ? true : (_req: any, res: any) => res.json({ handler: String(name) })
}))
jest.mock('~/controllers/supportRequest.controller', () => new Proxy({}, {
  get: (_target, name) => name === '__esModule' ? true : (_req: any, res: any) => res.end()
}))
jest.mock('~/middlewares/auth.middleware', () => ({ protect: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('~/middlewares/rateLimiter.middleware', () => ({ updateLimiter: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('~/services/roomMusic.service', () => ({ roomMusicServices: {} }))
jest.mock('~/services/song.service', () => ({ songService: { searchSongs: jest.fn() } }))
jest.mock('~/services/youtubeSearch.service', () => ({ searchYoutube: jest.fn() }))
jest.mock('~/services/video.service', () => ({ getMediaUrls: jest.fn() }))
jest.mock('./musicCategory.routes', () => ({ __esModule: true, default: require('express').Router() }))
jest.mock('./eventDisplay.routes', () => ({ createEventDisplayRouter: () => require('express').Router() }))
jest.mock('./eventSongs.routes', () => ({ createEventSongsRouter: () => require('express').Router() }))
jest.mock('~/services/roomDeviceAuthorization.foundation', () => ({ RoomDeviceAuthorizationFoundation: class {} }))

const app = express().use('/room-music', roomMusicRouter)
const { songService } = require('~/services/song.service')
const { searchYoutube } = require('~/services/youtubeSearch.service')

describe('data-derived artist suggestions on the production music router', () => {
  beforeEach(() => {
    songService.searchSongs.mockResolvedValue([
      { title: 'Mỹ Tâm - Bài Hát (Official MV)', author: 'Music Channel' },
      { title: 'Một Bài Khác | Noo Phước Thịnh (Live)', author: 'Karaoke HD' },
      { title: 'Some Song', author: 'Music Channel' }
    ])
    searchYoutube.mockResolvedValue({ videos: [{ title: 'Bài Mới - Hà An (Official Video)', author: { name: 'Entertainment' } }] })
  })
  it.each([
    ['Mỹ t', ['Mỹ Tâm']],
    ['my ta', ['Mỹ Tâm']],
    ['noo phước t', ['Noo Phước Thịnh']],
    ['NOO PHUOC THI', ['Noo Phước Thịnh']],
    ['ha a', ['Hà An']],
    ['music', []],
    ['my thinh', []],
    ['unknown', []],
    ['', []],
    ['   ', []]
  ])('matches %j to inferred title credits', async (keyword, expected) => {
    const response = await request(app).get('/room-music/1/autocomplete/artists').query({ keyword })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ result: expected })
  })

  it('uses the room authorization parameter middleware', async () => {
    const response = await request(app).get('/room-music/1/autocomplete/artists').query({ keyword: 'my' }).set('x-test-deny', '1')
    expect(response.status).toBe(401)
  })

  it('deduplicates collaboration credits and does not invent names from the query', async () => {
    songService.searchSongs.mockResolvedValue([
      { title: 'Bản Nhạc - Hà An ft. Lê Bình (Official MV)', author: 'Other Channel' },
      { title: 'Hà An - Bài Khác (Live)', author: 'Another Channel' }
    ])
    searchYoutube.mockResolvedValue({ videos: [] })
    expect((await request(app).get('/room-music/1/autocomplete/artists').query({ keyword: 'ha a' })).body.result).toEqual(['Hà An'])
    expect((await request(app).get('/room-music/1/autocomplete/artists').query({ keyword: 'le bi' })).body.result).toEqual(['Lê Bình'])
    expect((await request(app).get('/room-music/1/autocomplete/artists').query({ keyword: 'ha binh' })).body.result).toEqual([])
  })

  it('keeps remote results if local search fails', async () => {
    songService.searchSongs.mockRejectedValue(new Error('local unavailable'))
    const response = await request(app).get('/room-music/1/autocomplete/artists').query({ keyword: 'ha a' })
    expect(response.body.result).toEqual(['Hà An'])
  })

  it('does not change existing autocomplete and generic video routing', async () => {
    expect((await request(app).get('/room-music/1/autocomplete/local')).body.handler).toBe('getLocalSongNames')
    expect((await request(app).get('/room-music/1/autocomplete')).body.handler).toBe('getSongName')
    expect((await request(app).get('/room-music/1/some-video')).body.handler).toBe('getVideoInfo')
  })
})
