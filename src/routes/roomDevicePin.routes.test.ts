import express from 'express'
import request from 'supertest'
import { createRoomDeviceAuthorizationRouter } from './roomDeviceAuthorization.routes'
import redis from '~/services/redis.service'
import bcrypt from 'bcrypt'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: { status: 'ready', eval: jest.fn() } }))

const find = jest.fn()
const findOne = jest.fn()
const db = { collection: jest.fn(() => ({ find, findOne })) } as any
const app = express().use(express.json()).use('/room-device-authorization', createRoomDeviceAuthorizationRouter(db))
const endpoint = '/room-device-authorization/permitted-rooms'
const send = (pin: unknown) => request(app).post(endpoint).set('X-Forwarded-Proto', 'https').send({ pin })

beforeEach(() => {
  findOne.mockReset().mockResolvedValue({ roomSelectionPinHash: bcrypt.hashSync('123456', 12) })
  process.env.ROOM_SELECTION_HTTPS_PROXY = '::ffff:127.0.0.1'
  jest.mocked(redis.eval).mockReset().mockResolvedValue([1, 900] as never)
  find.mockReset().mockReturnValue({ sort: () => ({ toArray: async () => [{ roomId: 2, roomName: 'Room 2', private: 'hidden' }] }) })
})
afterAll(() => { delete process.env.ROOM_SELECTION_PIN; delete process.env.ROOM_SELECTION_HTTPS_PROXY })

it('returns only actual room identity after PIN verification', async () => {
  const response = await send('123456').expect(200)
  expect(response.body).toEqual({ rooms: [{ roomId: 2, roomName: 'Room 2' }] })
  expect(response.headers['cache-control']).toBe('no-store')
})
it('never queries or returns rooms for wrong or malformed PIN', async () => {
  await send('999999').expect(401, { error: 'INVALID_PIN' })
  await send(123456).expect(400, { error: 'INVALID_INPUT' })
  expect(find).not.toHaveBeenCalled()
})
it('fails closed for missing configuration, untrusted transport and limiter failures', async () => {
  findOne.mockResolvedValueOnce(null)
  await send('123456').expect(503)
  delete process.env.ROOM_SELECTION_HTTPS_PROXY
  await send('123456').expect(403)
  process.env.ROOM_SELECTION_HTTPS_PROXY = '::ffff:127.0.0.1'
  jest.mocked(redis.eval).mockRejectedValueOnce(new Error('down') as never)
  await send('123456').expect(503)
  expect(find).not.toHaveBeenCalled()
})
it('accepts a proxy-authenticated HTTPS request but rejects forged headers', async () => {
  delete process.env.ROOM_SELECTION_HTTPS_PROXY
  process.env.ROOM_SELECTION_PROXY_SECRET = 'test-only-0123456789abcdef0123456789abcdef'
  try {
    const call = (secret: string, proto = 'https') => request(app).post(endpoint)
      .set('X-Forwarded-Proto', proto).set('X-Jozo-Pin-Proxy', secret).send({ pin: '123456' })
    await call('incorrect').expect(403)
    await call(process.env.ROOM_SELECTION_PROXY_SECRET, 'http').expect(403)
    await call(process.env.ROOM_SELECTION_PROXY_SECRET).expect(200)
  } finally { delete process.env.ROOM_SELECTION_PROXY_SECRET }
})
it('blocks attempts once shared quota is exhausted', async () => {
  jest.mocked(redis.eval).mockResolvedValueOnce([6, 500] as never)
  const response = await send('123456').expect(429)
  expect(response.headers['retry-after']).toBe('500')
  expect(find).not.toHaveBeenCalled()
})
