import express from 'express'
import request from 'supertest'
import onlineBookingRouter from './onlineBooking.routes'
import { onlineBookingService } from '~/services/onlineBooking.service'
import { createEventDisplayRouter } from './eventDisplay.routes'

jest.mock('~/services/onlineBooking.service', () => ({ onlineBookingService: { createOnlineBooking: jest.fn().mockResolvedValue({ success: true }) } }))
jest.mock('~/middlewares/rateLimiter.middleware', () => ({ bookingLimiter: () => (_q: any, _s: any, n: any) => n(), lookupLimiter: () => (_q: any, _s: any, n: any) => n(), updateLimiter: () => (_q: any, _s: any, n: any) => n() }))
jest.mock('./roomDeviceAuthorization.routes', () => ({ requireAdminAccessToken: (_q: any, _s: any, n: any) => n() }))

const fields = (r: any) => r.field('customerName', 'Name').field('customerPhone', '0123456789').field('roomType', 'small').field('startTime', 'x').field('endTime', 'y').field('photoConsent', 'true')
test('legacy multipart accepts a single photo over 1 MiB without opting into event', async () => {
  const app = express().use('/bookings', onlineBookingRouter)
  const result = await fields(request(app).post('/bookings/online')).attach('photos', Buffer.alloc(1024 * 1024 + 1), 'photo.jpg')
  expect(result.status).toBe(201)
  expect(onlineBookingService.createOnlineBooking).toHaveBeenCalledWith(expect.objectContaining({ eventEnabled: false, photoFiles: expect.arrayContaining([expect.objectContaining({ size: 1024 * 1024 + 1 })]) }))
})
test('hidden schedule photos are not exposed as event photos', async () => {
  const schedule = { _id: 'schedule', photoDisplayState: 'hidden', eventMedia: { youtubeVideoId: null, photoIds: ['p'] } }
  const db: any = { collection: (name: string) => ({ findOne: async () => name === 'rooms' ? { _id: 'room' } : name === 'room_schedules' ? schedule : { photos: [{ id: 'p', contentType: 'image/png', data: Buffer.from('x') }] } }) }
  const app = express().use(createEventDisplayRouter(db, async () => true, 'https://example.com'))
  const snapshot = await request(app).get('/1/display-event').set('X-Jozo-Device-Proof', 'ok')
  expect(snapshot.body.event.photos).toEqual([])
  expect((await request(app).get('/1/display-event/schedule/p').set('X-Jozo-Device-Proof', 'ok')).status).toBe(404)
})
