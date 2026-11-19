import express from 'express'
import request from 'supertest'
import { onlineBookingService } from '~/services/onlineBooking.service'
import onlineBookingRouter from './onlineBooking.routes'

jest.mock('~/services/onlineBooking.service', () => ({ onlineBookingService: { createOnlineBooking: jest.fn().mockResolvedValue({ success: true }) } }))
jest.mock('~/middlewares/rateLimiter.middleware', () => ({ bookingLimiter: () => (_q: any, _s: any, n: any) => n(), lookupLimiter: () => (_q: any, _s: any, n: any) => n(), updateLimiter: () => (_q: any, _s: any, n: any) => n() }))
jest.mock('./roomDeviceAuthorization.routes', () => ({ requireAdminAccessToken: (_q: any, _s: any, n: any) => n() }))

test('multipart delivers up to ten photos and the event video ID to booking service', async () => {
  const app = express().use('/bookings', onlineBookingRouter)
  let req = request(app).post('/bookings/online').field('customerName', 'Name').field('customerPhone', '0123456789').field('roomType', 'small').field('startTime', 'x').field('endTime', 'y').field('eventEnabled', 'true').field('photoConsent', 'true').field('eventYoutubeVideoId', 'abcdefghijk')
  for (let i = 0; i < 10; i++) req = req.attach('photos', Buffer.from('photo'), { filename: `${i}.png`, contentType: 'image/png' })
  expect((await req).status).toBe(201)
  expect(onlineBookingService.createOnlineBooking).toHaveBeenCalledWith(expect.objectContaining({ eventYoutubeVideoId: 'abcdefghijk', photoFiles: expect.arrayContaining([expect.objectContaining({ mimetype: 'image/png' })]) }))
  let tooMany = request(app).post('/bookings/online')
  for (let i = 0; i < 11; i++) tooMany = tooMany.attach('photos', Buffer.from('x'), 'x.png')
  expect((await tooMany).status).toBe(400)
  expect(onlineBookingService.createOnlineBooking).toHaveBeenCalledTimes(1)
})
