import express from 'express'
import request from 'supertest'
import { ObjectId } from 'mongodb'
import { createBookingOwnerProof } from '~/services/bookingOwnerProof'
import { createBookingEventRouter } from './bookingEvent.routes'
import { Jimp } from 'jimp'

test('owner can save a ready catalog song after booking; wrong proof is denied', async () => {
  const id = new ObjectId(), proof = createBookingOwnerProof(id.toString())
  const schedule: any = { _id: id, status: 'booked' }
  const deps = {
    owners: () => ({ findOne: async () => ({ digest: proof.digest }) }),
    schedules: () => ({ findOne: async () => schedule, updateOne: async (_: any, update: any) => { Object.assign(schedule, update.$set); return { matchedCount: 1 } } }),
    songs: () => ({ findOne: async () => ({ hls_url: 'https://example.com/master.m3u8' }) }),
    storage: () => ({ put: async () => {}, get: async () => Buffer.alloc(0) })
  }
  const app = express(); app.use(createBookingEventRouter(deps))
  const denied = await request(app).put(`/${id}/event`).set('X-Jozo-Booking-Proof', 'bad').field('musicVideoId', 'abc')
  expect(denied.status).toBe(401)
  const saved = await request(app).put(`/${id}/event`).set('X-Jozo-Booking-Proof', proof.token).field('musicVideoId', 'abc')
  expect(saved.status).toBe(200)
  expect(schedule.eventMedia.musicVideoId).toBe('abc')
})

test('multipart photo is decoded and written only to private object storage', async () => {
  const id = new ObjectId(), proof = createBookingOwnerProof(id.toString())
  const png = await new Jimp({ width: 2, height: 2, color: 0xff00ffff }).getBuffer('image/png')
  const put = jest.fn().mockResolvedValue(undefined)
  let saved: any
  const app = express(); app.use(createBookingEventRouter({
    owners: () => ({ findOne: async () => ({ digest: proof.digest }) }),
    schedules: () => ({ findOne: async () => ({ _id: id, status: 'booked' }), updateOne: async (_: any, u: any) => { saved = u.$set; return { matchedCount: 1 } } }),
    songs: () => ({}), storage: () => ({ put })
  }))
  const result = await request(app).put(`/${id}/event`).set('X-Jozo-Booking-Proof', proof.token).field('photoConsent', 'true').attach('photos', png, { filename: 'x.png', contentType: 'image/png' })
  expect(result.status).toBe(200)
  expect(put).toHaveBeenCalledTimes(1)
  expect(put.mock.calls[0][0]).toMatch(new RegExp(`^events/${id}/`))
  expect(saved.eventMedia.privatePhotos[0].key).toBe(put.mock.calls[0][0])
  expect(saved.eventMedia.privatePhotos[0].data).toBeUndefined()
})

test('uploaded PNG is re-encoded without embedded extra data', async () => {
  const id = new ObjectId(), proof = createBookingOwnerProof(id.toString())
  const png = await new Jimp({ width: 2, height: 2, color: 0xff00ffff }).getBuffer('image/png')
  const metadata = Buffer.from('Comment\0private-location-secret')
  const chunkData = Buffer.concat([Buffer.from('tEXt'), metadata])
  let crc = 0xffffffff
  for (const byte of chunkData) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4)
  length.writeUInt32BE(metadata.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  const withMetadata = Buffer.concat([png.subarray(0, 33), length, chunkData, checksum, png.subarray(33)])
  const put = jest.fn().mockResolvedValue(undefined)
  const app = express().use(createBookingEventRouter({
    owners: () => ({ findOne: async () => ({ digest: proof.digest }) }),
    schedules: () => ({ findOne: async () => ({ _id: id, status: 'booked' }), updateOne: async () => ({ matchedCount: 1 }) }),
    songs: () => ({}), storage: () => ({ put })
  }))
  const result = await request(app).put(`/${id}/event`).set('X-Jozo-Booking-Proof', proof.token).field('photoConsent', 'true').attach('photos', withMetadata, { filename: 'x.png', contentType: 'image/png' })
  expect(result.status).toBe(200)
  expect(put.mock.calls[0][1].includes(metadata)).toBe(false)
  expect((await Jimp.read(put.mock.calls[0][1])).width).toBe(2)
})

test('old booking without credential fails closed and never reads schedules', async () => {
  const id = new ObjectId(), lookup = jest.fn()
  const app = express(); app.use(createBookingEventRouter({
    owners: () => ({ findOne: async () => null }), schedules: () => ({ findOne: lookup }),
    songs: () => ({}), storage: () => ({ put: async () => {} })
  }))
  const result = await request(app).put(`/${id}/event`).set('X-Jozo-Booking-Proof', createBookingOwnerProof(id.toString()).token).field('musicVideoId', 'abc')
  expect(result.status).toBe(401)
  expect(lookup).not.toHaveBeenCalled()
})

test('a concurrent schedule change prevents event overwrite', async () => {
  const id = new ObjectId(), proof = createBookingOwnerProof(id.toString())
  const app = express(); app.use(createBookingEventRouter({
    owners: () => ({ findOne: async () => ({ digest: proof.digest }) }),
    schedules: () => ({ findOne: async () => ({ _id: id, status: 'booked', eventMediaVersion: 1 }), updateOne: async () => ({ matchedCount: 0 }) }),
    songs: () => ({ findOne: async () => ({ hls_url: 'https://example.com/stream.m3u8' }) }), storage: () => ({ put: async () => {} })
  }))
  const result = await request(app).put(`/${id}/event`).set('X-Jozo-Booking-Proof', proof.token).field('musicVideoId', 'abc')
  expect(result.status).toBe(409)
})
