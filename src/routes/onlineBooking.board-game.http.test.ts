import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, Db, ObjectId } from 'mongodb'
import { execFileSync } from 'child_process'
import onlineBookingRouter from './onlineBooking.routes'
import { roomScheduleService } from '~/services/roomSchedule.service'
import { bookingService } from '~/services/booking.service'

let db: Db
jest.mock('~/services/database.service', () => ({ __esModule: true, default: {
  get rooms() { return db.collection('rooms') },
  get bookings() { return db.collection('bookings') },
  get roomSchedule() { return db.collection('room_schedules') },
  get bookingOwnerCredentials() { return db.collection('booking_owner_credentials') },
  get roomDeviceAuthorizationStore() { return db },
  getRevenueLedgerStore: () => ({})
} }))
jest.mock('~/services/room.service', () => ({ emitBookingNotification: jest.fn(), emitScheduleChanged: jest.fn(), resolveRoomIndex: jest.fn(async () => '2'), assertRoomNotInMaintenance: jest.fn(), roomEventEmitter: { emit: jest.fn() } }))
jest.mock('~/services/fnbOrder.service', () => ({ __esModule: true, default: { upsertFnbOrder: jest.fn() } }))
jest.mock('~/services/redis.service', () => ({ __esModule: true, default: { del: jest.fn() } }))
jest.mock('~/services/membership.service', () => ({ __esModule: true, default: {} }))
jest.mock('~/middlewares/rateLimiter.middleware', () => ({ bookingLimiter: () => (_q: any, _s: any, n: any) => n(), lookupLimiter: () => (_q: any, _s: any, n: any) => n(), updateLimiter: () => (_q: any, _s: any, n: any) => n() }))
jest.mock('./roomDeviceAuthorization.routes', () => ({ requireAdminAccessToken: (_q: any, _s: any, n: any) => n() }))

jest.setTimeout(30000)
let mongo: MongoMemoryServer, client: MongoClient
const app = express().use(express.json()).use('/bookings', onlineBookingRouter)
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ message: error.message }))
const boardId = new ObjectId(), karaokeId = new ObjectId()
const day = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10)
const payload = { customerName: 'Board tester', customerPhone: '0901234567', roomType: 'board_game', startTime: `${day} 12:00:00`, endTime: `${day} 13:00:00` }
const post = (extra = {}) => request(app).post('/bookings/online').send({ ...payload, ...extra })

beforeAll(async () => {
  let systemBinary: string | undefined
  try { systemBinary = execFileSync('which', ['mongod'], { encoding: 'utf8' }).trim() } catch { /* use memory-server download */ }
  mongo = await MongoMemoryServer.create(systemBinary ? { binary: { systemBinary } } : {})
  client = await MongoClient.connect(mongo.getUri())
  db = client.db('board_game_online_fixture')
})
beforeEach(async () => {
  await db.dropDatabase()
  await db.collection('rooms').insertMany([
    { _id: boardId, roomId: 2, roomName: 'Board room', roomType: 'board_game', status: 'available' },
    { _id: karaokeId, roomId: 1, roomName: 'Karaoke room', roomType: 'Large', status: 'available' }
  ])
  await db.collection('online_game_booking_config').insertOne({ _id: 'global' as any, enabled: false, capacity: 0 })
})
afterAll(async () => { await client?.close(); await mongo?.stop() })

it.each([undefined, 'board-game'])('books board_game with activity %s despite disabled Nintendo and zero machine capacity', async (activityType) => {
  const response = await post(activityType ? { activityType } : {}).expect(201)
  expect(response.body.booking).toMatchObject({ originalRequest: 'board_game', assignedRoomType: 'board_game', upgraded: false, activityType: 'board-game' })
  const saved = await db.collection('room_schedules').findOne({ _id: new ObjectId(response.body.schedule._id) })
  expect(saved).toMatchObject({ roomId: boardId, roomType: 'board_game', originalRoomType: 'board_game', actualRoomType: 'board_game', activityType: 'board-game', upgraded: false, status: 'booked' })
  expect(saved?.startTime.toISOString()).toBe(`${day}T05:00:00.000Z`)
  const lookup = await request(app).get('/bookings/lookup').query({ phone: payload.customerPhone }).expect(200)
  expect(lookup.body.data[0]).toMatchObject({ roomType: 'board_game', activityType: 'board-game' })
})
it.each(['manual', 'automatic', 'legacy'])('copies people count through %s conversion', async (mode) => {
  const booking = { _id: new ObjectId(), status: 'pending', room_type: 'board_game', booking_date: day, time_slots: ['12:00-13:00'], customer_name: 'Test', customer_phone: '0901234567', peopleCount: 6 }
  await db.collection('bookings').insertOne(booking)
  const ids = mode === 'manual' ? await roomScheduleService.createSchedulesFromBooking(booking._id.toString()) : mode === 'automatic' ? await roomScheduleService.autoCreateSchedulesFromNewBooking(booking) : await bookingService.convertClientBookingToRoomSchedule({ ...booking, _id: booking._id.toString() } as never)
  expect(await db.collection('room_schedules').findOne({ _id: new ObjectId(ids[0]) })).toMatchObject({ peopleCount: 6 })
})
it('persists and edits people count on staff sessions, leaving legacy unknown', async () => {
  const id = await roomScheduleService.createSchedule({ roomId: boardId.toString(), status: 'booked', startTime: `${day}T05:00:00Z`, endTime: `${day}T06:00:00Z`, peopleCount: 3 } as never)
  expect(await db.collection('room_schedules').findOne({ _id: new ObjectId(id) })).toMatchObject({ peopleCount: 3 })
  await roomScheduleService.updateSchedule(id.toString(), { peopleCount: 5 } as never)
  expect(await db.collection('room_schedules').findOne({ _id: new ObjectId(id) })).toMatchObject({ peopleCount: 5 })
  await expect(roomScheduleService.updateSchedule(id.toString(), { peopleCount: 0 } as never)).rejects.toThrow()
})
it('persists people count through the online route and lookup', async () => {
  const response = await post({ peopleCount: 4 }).expect(201)
  expect(await db.collection('room_schedules').findOne({ _id: new ObjectId(response.body.schedule._id) })).toMatchObject({ peopleCount: 4 })
  const lookup = await request(app).get('/bookings/lookup').query({ phone: payload.customerPhone }).expect(200)
  expect(lookup.body.data[0].peopleCount).toBe(4)
})
it.each([0, -1, 1.5, null, true, 'abc'])('rejects invalid people count %s before persistence', async (peopleCount) => {
  await post({ peopleCount }).expect(400)
  expect(await db.collection('room_schedules').countDocuments()).toBe(0)
})
it('preserves the instant of offset and UTC board-game timestamps', async () => {
  const response = await post({ startTime: `${day}T12:00:00+07:00`, endTime: `${day}T06:00:00Z` }).expect(201)
  expect(response.body.schedule.startTime).toBe(`${day}T05:00:00.000Z`)
  expect(response.body.schedule.endTime).toBe(`${day}T06:00:00.000Z`)
})
it('returns actual board-game availability and then unavailability after booking', async () => {
  const check = () => request(app).get('/bookings/availability-check').query({ roomType: payload.roomType, startTime: payload.startTime, endTime: payload.endTime })
  expect((await check().expect(200)).body).toMatchObject({ success: true, available: true, roomType: 'board_game', upgraded: false })
  await post().expect(201)
  expect((await check().expect(200)).body.available).toBe(false)
})
it('accepts multipart board-game activity through the production router', async () => {
  let call = request(app).post('/bookings/online')
  for (const [key, value] of Object.entries({ ...payload, activityType: 'board-game' })) call = call.field(key, value)
  await call.expect(201)
})
it.each(['manual', 'automatic'] as const)('converts a %s pending board_game booking without using karaoke or machines', async (mode) => {
  const booking = { _id: new ObjectId(), status: 'pending', room_type: 'board_game', booking_date: day, time_slots: ['12:00-13:00'], customer_name: 'Test', customer_phone: '0901234567' }
  await db.collection('bookings').insertOne(booking)
  const ids = mode === 'manual'
    ? await roomScheduleService.createSchedulesFromBooking(booking._id.toString())
    : await roomScheduleService.autoCreateSchedulesFromNewBooking(booking)
  expect(ids).toHaveLength(1)
  expect(await db.collection('room_schedules').findOne({ _id: ids[0] })).toMatchObject({ roomId: boardId, roomType: 'board_game', activityType: 'board-game' })
})
it('converts board_game in the legacy booking converter', async () => {
  await db.collection('rooms').deleteMany({})
  await db.collection('rooms').insertMany([
    { roomId: 7, roomName: 'Not a board room', roomType: 'board_game_extra' },
    { _id: boardId, roomId: 2, roomName: 'Board room', roomType: 'board_game' }
  ])
  const ids = await bookingService.convertClientBookingToRoomSchedule({ room_type: 'board_game', booking_date: day, time_slots: ['12:00-13:00'], customer_name: 'Test', customer_phone: '0901234567' } as never)
  expect(ids).toHaveLength(1)
  expect(await db.collection('room_schedules').findOne({ _id: new ObjectId(ids[0]) })).toMatchObject({ roomId: boardId, roomType: 'board_game', activityType: 'board-game' })
})
it('never uses a similarly named physical room when converting board_game without matching rooms', async () => {
  await db.collection('rooms').deleteMany({})
  await db.collection('rooms').insertOne({ roomId: 7, roomName: 'Other', roomType: 'board_game_extra' })
  await expect(bookingService.convertClientBookingToRoomSchedule({ room_type: 'board_game', booking_date: day, time_slots: ['12:00-13:00'], customer_name: 'Test', customer_phone: '0901234567' } as never)).rejects.toThrow()
  expect(await db.collection('room_schedules').countDocuments()).toBe(0)
})
it('rejects a Nintendo selection on a board_game room before inserting', async () => {
  await post({ activityType: 'nintendo-switch' }).expect(400)
  expect(await db.collection('room_schedules').countDocuments()).toBe(0)
})
it('never upgrades board_game into an available karaoke room', async () => {
  await db.collection('rooms').deleteOne({ _id: boardId })
  await post().expect(409)
  expect(await db.collection('room_schedules').countDocuments()).toBe(0)
})
it('excludes maintenance board rooms', async () => {
  await db.collection('rooms').updateOne({ _id: boardId }, { $set: { status: 'maintenance' } })
  await post().expect(409)
})
it('serializes competing board-game bookings and persists only one overlapping schedule', async () => {
  const responses = await Promise.all([post(), post()])
  expect(responses.map(r => r.status).sort()).toEqual([201, 409])
  expect(await db.collection('room_schedules').countDocuments()).toBe(1)
})
it('allows adjacent bookings but rejects overlap with an open-ended staff session', async () => {
  const first = await post().expect(201)
  await post({ startTime: `${day} 13:00:00`, endTime: `${day} 14:00:00` }).expect(201)
  await db.collection('room_schedules').deleteMany({})
  await db.collection('room_schedules').insertOne({ roomId: boardId, status: 'in use', startTime: new Date(first.body.schedule.startTime), endTime: null })
  await post().expect(409)
})
it('ignores cancelled and finished schedules and never allocates a board room to karaoke', async () => {
  await db.collection('room_schedules').insertMany(['cancelled', 'finished'].map(status => ({ roomId: boardId, status, startTime: new Date(`${day}T00:00:00Z`), endTime: null })))
  await post().expect(201)
  // Existing karaoke parser interprets a Z input as Vietnam wall time; preserve its contract.
  const karaoke = await post({ roomType: 'Small', activityType: 'music-box', startTime: `${day}T12:00:00Z`, endTime: `${day}T13:00:00Z` }).expect(201)
  expect(karaoke.body.schedule.roomId).toBe(karaokeId.toString())
})
