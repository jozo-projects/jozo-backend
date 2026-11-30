import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient } from 'mongodb'
import Redis from 'ioredis'
import { spawn, ChildProcess, execFileSync } from 'child_process'
import net from 'net'
import { createRoomDeviceAuthorizationRouter } from './roomDeviceAuthorization.routes'
import { setRoomSelectionPin } from '~/services/roomSelectionPin'

let isolatedRedis: Redis
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {
  get status() { return isolatedRedis?.status },
  eval: (...args: any[]) => (isolatedRedis.eval as any)(...args)
} }))

jest.setTimeout(90000)
let mongo: MongoMemoryServer, client: MongoClient, server: ChildProcess, app: express.Express
beforeAll(async () => {
  const socket = net.createServer()
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve))
  const port = (socket.address() as net.AddressInfo).port
  await new Promise<void>((resolve, reject) => socket.close((err) => err ? reject(err) : resolve()))
  server = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no'])
  isolatedRedis = new Redis(port, '127.0.0.1', { retryStrategy: (times) => times < 30 ? 50 : null })
  isolatedRedis.on('error', () => {})
  await new Promise<void>((resolve, reject) => { isolatedRedis.once('ready', resolve); isolatedRedis.once('end', () => reject(new Error('isolated Redis unavailable'))) })
  let systemBinary: string | undefined
  try { systemBinary = execFileSync('which', ['mongod'], { encoding: 'utf8' }).trim() } catch { /* use memory-server download */ }
  mongo = await MongoMemoryServer.create(systemBinary ? { binary: { systemBinary } } : {})
  client = await MongoClient.connect(mongo.getUri())
  const db = client.db('pin_route_fixture')
  await db.collection('rooms').insertMany([{ roomId: 8, roomName: 'Eight', roomType: 'Large', secret: 'do-not-return' }, { roomId: 2, roomName: 'Two', roomType: 'medium' }, { roomId: 10, roomName: 'Dorm 1', roomType: 'dorm' }, { roomId: 11, roomName: 'Board game', roomType: 'board_game' }, { roomId: 12, roomName: 'Unknown' }])
  await setRoomSelectionPin(db, '123456')
  process.env.ROOM_SELECTION_HTTPS_PROXY = '::ffff:127.0.0.1'
  app = express().use(express.json()).use('/room-device-authorization', createRoomDeviceAuthorizationRouter(db))
})
afterAll(async () => {
  delete process.env.ROOM_SELECTION_PIN; delete process.env.ROOM_SELECTION_HTTPS_PROXY
  await client?.close(); await mongo?.stop(); isolatedRedis?.disconnect(); server?.kill()
})
it('uses real Mongo room projection and shared Redis atomic quota on the mounted router', async () => {
  const call = (pin: string) => request(app).post('/room-device-authorization/permitted-rooms').set('X-Forwarded-Proto', 'https').send({ pin })
  const wrong = await call('654321').expect(401)
  expect(wrong.body).toEqual({ error: 'INVALID_PIN' })
  const good = await call('123456').expect(200)
  expect(good.body).toEqual({ rooms: [{ roomId: 2, roomName: 'Two' }, { roomId: 8, roomName: 'Eight' }] })
  const concurrent = await Promise.all(Array.from({ length: 6 }, () => call('654321')))
  expect(concurrent.filter((r) => r.status === 401)).toHaveLength(3)
  expect(concurrent.filter((r) => r.status === 429)).toHaveLength(3)
  expect((await call('123456')).status).toBe(429)
})
