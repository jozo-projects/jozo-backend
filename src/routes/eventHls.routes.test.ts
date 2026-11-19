import express from 'express'
import request from 'supertest'
import { createEventDisplayRouter } from './eventDisplay.routes'

test('authorized snapshot resolves ready HLS from catalog by musicVideoId, not event URL', async () => {
  const findSong = jest.fn(async () => ({ video_id: 'abcdefghijk', media_status: 'ready', hls_url: 'https://media.example/master.m3u8' }))
  const db: any = { collection: (name: string) => ({ findOne: name === 'rooms' ? async () => ({ _id: 'room' }) : name === 'room_schedules' ? async () => ({ _id: 'schedule', eventMedia: { youtubeVideoId: 'abcdefghijk', musicVideoId: 'abcdefghijk', hlsUrl: 'https://evil.example/x', photoIds: [] } }) : findSong }) }
  const app = express().use('/room-music', createEventDisplayRouter(db, async (_id, proof) => proof === 'good', 'https://api.example'))
  expect((await request(app).get('/room-music/1/display-event')).status).toBe(401)
  const response = await request(app).get('/room-music/1/display-event').set('X-Jozo-Device-Proof', 'good')
  expect(response.body.event).toMatchObject({ youtubeVideoId: 'abcdefghijk', hlsUrl: 'https://media.example/master.m3u8' })
  expect(findSong).toHaveBeenCalledWith(expect.objectContaining({ video_id: 'abcdefghijk', media_status: 'ready' }), expect.anything())
})

test.each(['http://media.example/x', 'https://user:pass@media.example/x', '', null])('snapshot omits unsafe catalog URL %s', async (hls_url) => {
  const db: any = { collection: (name: string) => ({ findOne: async () => name === 'rooms' ? { _id: 'room' } : name === 'room_schedules' ? { _id: 'schedule', eventMedia: { youtubeVideoId: null, musicVideoId: 'id', photoIds: [] } } : { hls_url } }) }
  const app = express().use('/room-music', createEventDisplayRouter(db, async () => true, 'https://api.example'))
  const response = await request(app).get('/room-music/1/display-event').set('X-Jozo-Device-Proof', 'good')
  expect(response.status).toBe(200)
  expect(response.body.event).toEqual({ youtubeVideoId: null, photos: [] })
})
