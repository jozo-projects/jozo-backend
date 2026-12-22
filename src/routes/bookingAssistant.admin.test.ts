import express from 'express'
import request from 'supertest'
import router from './bookingAssistant.routes'
import databaseService from '~/services/database.service'
import { defaultAssistantConfig } from '~/services/bookingAssistant/adminConfig'

jest.mock('./roomDeviceAuthorization.routes', () => ({
  requireAdminAccessToken: (req: express.Request, res: express.Response, next: express.NextFunction) =>
    req.get('Authorization') === 'Bearer mock-admin' ? next() : res.sendStatus(401)
}))
jest.mock('~/services/database.service', () => ({ __esModule: true, default: { bookingAssistantStore: { collection: jest.fn() } } }))
jest.mock('~/services/onlineBooking.service', () => ({ onlineBookingService: {} }))
jest.mock('~/services/room.service', () => ({ emitScheduleChanged: jest.fn() }))

const config = { findOne: jest.fn(), updateOne: jest.fn() }
const stats = { find: jest.fn(), updateOne: jest.fn() }
const usage = { findOne: jest.fn(), createIndex: jest.fn(), findOneAndUpdate: jest.fn() }
const sessions = { createIndex: jest.fn(), findOne: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() }
const collection = databaseService.bookingAssistantStore.collection as jest.Mock
const app = express().use(express.json()).use('/booking-assistant', router)
const path = '/booking-assistant/admin'
const admin = ['Authorization', 'Bearer mock-admin'] as const
const oldFlag = process.env.BOOKING_ASSISTANT_ENABLED

beforeEach(() => {
  jest.clearAllMocks()
  collection.mockImplementation((name: string) => ({
    booking_assistant_config: config,
    booking_assistant_stats: stats,
    booking_assistant_usage: usage,
    booking_assistant_sessions: sessions
  })[name])
  config.findOne.mockResolvedValue(null)
  config.updateOne.mockResolvedValue({})
  stats.find.mockReturnValue({ toArray: async () => [] })
  usage.findOne.mockResolvedValue(null)
})
afterEach(() => {
  if (oldFlag === undefined) delete process.env.BOOKING_ASSISTANT_ENABLED
  else process.env.BOOKING_ASSISTANT_ENABLED = oldFlag
})

test('both admin endpoints require the admin guard before accessing storage', async () => {
  expect((await request(app).get(path)).status).toBe(401)
  expect((await request(app).put(path + '/config').send(defaultAssistantConfig)).status).toBe(401)
  expect(collection).not.toHaveBeenCalled()
})

test('admin GET exposes config and aggregate usage only', async () => {
  delete process.env.BOOKING_ASSISTANT_ENABLED
  usage.findOne.mockResolvedValue({ count: 123, ignoredField: 'not exposed' })
  const response = await request(app).get(path).set(...admin)
  expect(response.status).toBe(200)
  expect(response.body).toEqual({
    environmentEnabled: false, config: defaultAssistantConfig, stats: {
      todayMessages: 0, monthMessages: 0, todayBookings: 0, monthBookings: 0, monthAiCalls: 0,
      spentMicroUsd: 123, budgetMicroUsd: 600000, limitPerDay: 30
    }
  })
})

test('admin PUT validates inputs; persisted runtime switch and master switch fail closed', async () => {
  const endpoint = path + '/config'
  expect((await request(app).put(endpoint).set(...admin).send({ ...defaultAssistantConfig, apiKey: 'not allowed' })).status).toBe(400)
  expect(config.updateOne).not.toHaveBeenCalled()
  const disabled = { ...defaultAssistantConfig, enabled: false }
  expect((await request(app).put(endpoint).set(...admin).send(disabled)).body).toEqual({ config: disabled })
  expect(config.updateOne).toHaveBeenCalledWith({ _id: 'default' }, { $set: { config: disabled } }, { upsert: true })
  config.findOne.mockResolvedValue({ config: disabled })
  process.env.BOOKING_ASSISTANT_ENABLED = 'true'
  const publicMessage = () => request(app).post('/booking-assistant/messages').send({ messageId: 'test', text: 'Giờ mở cửa?' })
  expect((await publicMessage()).body.stage).toBe('unavailable')
  expect(collection).not.toHaveBeenCalledWith('booking_assistant_sessions')
  config.findOne.mockRejectedValueOnce(new Error('store unavailable'))
  expect((await publicMessage()).body.stage).toBe('unavailable')
  delete process.env.BOOKING_ASSISTANT_ENABLED
  config.findOne.mockClear().mockResolvedValue({ config: defaultAssistantConfig })
  expect((await publicMessage()).body.stage).toBe('unavailable')
  expect(config.findOne).not.toHaveBeenCalled()
})

test('approved public FAQ is answered verbatim without reserving an AI budget', async () => {
  process.env.BOOKING_ASSISTANT_ENABLED = 'true'
  config.findOne.mockResolvedValue({ config: { enabled: true, faqs: [{
    id: 'hours', question: 'Giờ mở cửa?', answer: 'Mở cửa từ 10h.', keywords: [], enabled: true
  }] } })
  const sessionId = 'a'.repeat(43)
  const existing = { _id: sessionId, day: '2000-01-01', count: 0, stage: 'asking', draft: {}, replies: [] }
  sessions.findOne.mockResolvedValue(existing)
  sessions.findOneAndUpdate.mockResolvedValue({ ...existing, busy: true })
  usage.findOneAndUpdate.mockResolvedValue({ count: 1 })
  const response = await request(app).post('/booking-assistant/messages').send({
    sessionId, messageId: 'faq', text: 'Giờ mở cửa?'
  })
  expect(response.body).toMatchObject({ stage: 'asking', message: 'Mở cửa từ 10h.', remainingToday: 29 })
  expect(usage.findOneAndUpdate).toHaveBeenCalledTimes(1)
  expect(usage.findOneAndUpdate.mock.calls[0][0]._id).toMatch(/^ip:/)
})
