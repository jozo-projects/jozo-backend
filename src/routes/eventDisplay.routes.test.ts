import express from 'express'
import request from 'supertest'
import { createEventDisplayRouter } from './eventDisplay.routes'

test('snapshot and bytes require room-bound proof even when ordinary authorization is disabled', async () => {
  const room = { _id: 'room-db' }
  const schedule = { _id: 'schedule', eventMedia: { youtubeVideoId: 'abcdefghijk', photoIds: ['photo'] } }
  const db: any = { collection: (name: string) => ({ findOne: async () => name === 'rooms' ? room : name === 'room_schedules' ? schedule : { photos: [{ id: 'photo', contentType: 'image/png', data: Buffer.from('abc') }] } }) }
  const app = express().use('/room-music', createEventDisplayRouter(db, async (id, proof) => id === 'room-db' && proof === 'good', 'https://api.example/api'))
  expect((await request(app).get('/room-music/1/display-event')).status).toBe(401)
  const snapshot = await request(app).get('/room-music/1/display-event').set('X-Jozo-Device-Proof', 'good')
  expect(snapshot.body.event.photos[0].url).toBe('https://api.example/api/room-music/1/display-event/schedule/photo')
  expect(snapshot.body.event.youtubeVideoId).toBe('abcdefghijk')
  expect((await request(app).get('/room-music/1/display-event/schedule/photo').set('X-Jozo-Device-Proof', 'bad')).status).toBe(401)
  const image = await request(app).get('/room-music/1/display-event/schedule/photo').set('X-Jozo-Device-Proof', 'good')
  expect(image.status).toBe(200)
  expect(image.headers['cache-control']).toContain('no-store')
  expect(image.body.toString()).toBe('abc')
})
