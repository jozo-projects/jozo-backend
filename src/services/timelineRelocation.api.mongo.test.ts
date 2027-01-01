import { MongoMemoryReplSet } from 'mongodb-memory-server'
import express from 'express'
import request from 'supertest'
import { MongoClient, ObjectId } from 'mongodb'
import { DatabaseService } from './database.service'
import { RoomScheduleStatus, RoomType } from '~/constants/enum'
import roomScheduleRouter from '~/routes/roomSchedule.routes'
import { modifyBooking } from '~/controllers/bookingLookup.controller'
import { roomScheduleService } from './roomSchedule.service'

let mockDb: DatabaseService
jest.mock('./database.service', () => {
  const actual = jest.requireActual('./database.service')
  return { ...actual, __esModule: true, default: new Proxy({}, { get: (_target, key) => { const value = Reflect.get(mockDb, key, mockDb); return typeof value === 'function' ? value.bind(mockDb) : value } }) }
})
jest.mock('./redis.service', () => ({ __esModule: true, default: { del: jest.fn() } }))
jest.mock('./fnbOrder.service', () => ({ __esModule: true, default: { upsertFnbOrder: jest.fn() } }))
jest.mock('./membership.service', () => ({ __esModule: true, default: {} }))
jest.mock('./birthdayBenefit.service', () => ({ __esModule: true, default: {} }))
jest.mock('./cloudinary.service', () => ({ deleteImageFromCloudinary: jest.fn(), uploadImageToCloudinary: jest.fn() }))
jest.mock('./room.service', () => ({ assertRoomNotInMaintenance: jest.fn(), emitScheduleChanged: jest.fn(), emitBookingNotification: jest.fn(), resolveRoomIndex: jest.fn(), roomEventEmitter: { emit: jest.fn() } }))
jest.mock('~/middlewares/auth.middleware', () => ({ protect: () => (_req: any, _res: any, next: any) => next() }))
const app = express().use(express.json()).use('/room-schedule', roomScheduleRouter)
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ message: error.message }))
let client: MongoClient
const dbName = `jozo_timeline_disposable_${new ObjectId().toHexString()}`
const a = new ObjectId(), b = new ObjectId(), s = new ObjectId(), t = new ObjectId()
const start = new Date('2099-01-01T10:00:00Z'), later = new Date('2099-01-01T12:00:00Z')
const move = (id: ObjectId, body: object) => request(app).post(`/room-schedule/${id}/relocate`).send(body)
const expected = { expectedRoomId: a.toHexString(), expectedStartTime: start.toISOString() }
const swap = { ...expected, targetId: t.toHexString(), targetExpectedRoomId: b.toHexString(), targetExpectedStartTime: later.toISOString() }

jest.setTimeout(90000)
let repl: MongoMemoryReplSet
beforeAll(async () => {
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  client = await MongoClient.connect(repl.getUri())
  mockDb = new DatabaseService(client, client.db(dbName))
})
beforeEach(async () => {
  await client.db(dbName).dropDatabase()
  await client.db(dbName).collection('online_game_booking_config').insertOne({ _id: 'global' as never, capacity: 10 })
  await mockDb.rooms.insertMany([{ _id: a, roomType: RoomType.Small, roomId: 1 }, { _id: b, roomType: RoomType.Small, roomId: 2 }] as never)
  await mockDb.roomSchedule.insertMany([
    { _id: s, roomId: a, status: RoomScheduleStatus.Booked, startTime: start, endTime: new Date('2099-01-01T11:00:00Z') },
    { _id: t, roomId: b, status: RoomScheduleStatus.Booked, startTime: later, endTime: new Date('2099-01-01T13:30:00Z') }
  ] as never)
})
afterAll(async () => { if (client) { await client.db(dbName).dropDatabase(); await client.close() } await repl?.stop() })
describe('relocation service on a disposable replica set', () => {
  it('moves to an empty room preserving start and end', async () => {
    await roomScheduleService.relocateTimeline(s.toHexString(), { ...expected, roomId: b.toHexString() })
    expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: b, startTime: start, endTime: new Date('2099-01-01T11:00:00Z') })
  })
  it('swaps rooms, preserving each interval', async () => {
    await roomScheduleService.relocateTimeline(s.toHexString(), swap)
    expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: b, startTime: start, endTime: new Date('2099-01-01T11:00:00Z') })
    expect(await mockDb.roomSchedule.findOne({ _id: t })).toMatchObject({ roomId: a, startTime: later, endTime: new Date('2099-01-01T13:30:00Z') })
  })
  it('rejects a stale source snapshot', async () => {
    await expect(roomScheduleService.relocateTimeline(s.toHexString(), { ...expected, expectedStartTime: later.toISOString(), roomId: b.toHexString() })).rejects.toMatchObject({ status: 409 })
    expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: a, startTime: start })
  })
  it('rejects a third-party collision without writing either swap participant', async () => {
    await mockDb.roomSchedule.insertOne({ _id: new ObjectId(), roomId: a, status: RoomScheduleStatus.Booked, startTime: later, endTime: new Date('2099-01-01T13:00:00Z') } as never)
    await expect(roomScheduleService.relocateTimeline(s.toHexString(), swap)).rejects.toMatchObject({ status: 409 })
    expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: a, startTime: start })
    expect(await mockDb.roomSchedule.findOne({ _id: t })).toMatchObject({ roomId: b, startTime: later })
  })
})
describe('relocation integration', () => {
it('swaps a late booked schedule without changing either interval', async () => {
  const lateStart = new Date('2020-01-01T10:00:00Z')
  const lateEnd = new Date('2020-01-01T11:00:00Z')
  await mockDb.roomSchedule.updateOne({ _id: s }, { $set: { startTime: lateStart, endTime: lateEnd } })
  const res = await move(s, { ...swap, expectedStartTime: lateStart.toISOString() })
  expect(res.status).toBe(200)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: b, startTime: lateStart, endTime: lateEnd })
  expect(await mockDb.roomSchedule.findOne({ _id: t })).toMatchObject({ roomId: a, startTime: later, endTime: new Date('2099-01-01T13:30:00Z') })
})
it('moves to an empty room without changing the interval despite supplied time', async () => {
  const res = await move(s, { ...expected, roomId: b.toHexString(), startTime: '2099-01-01T15:00:00Z' })
  expect(res.status).toBe(200)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: b, startTime: start, endTime: new Date('2099-01-01T11:00:00Z') })
})
it('accepts a room-only request', async () => {
  expect((await move(s, { ...expected, roomId: b.toHexString() })).status).toBe(200)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: b, startTime: start, endTime: new Date('2099-01-01T11:00:00Z') })
})
it('swaps unequal start times and durations', async () => {
  expect((await move(s, swap)).status).toBe(200)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: b, startTime: start, endTime: new Date('2099-01-01T11:00:00Z') })
  expect(await mockDb.roomSchedule.findOne({ _id: t })).toMatchObject({ roomId: a, startTime: later, endTime: new Date('2099-01-01T13:30:00Z') })
})
it('rejects overlap with third schedule without changing either', async () => {
  await mockDb.roomSchedule.insertOne({ _id: new ObjectId(), roomId: a, status: RoomScheduleStatus.Booked, startTime: later, endTime: new Date('2099-01-01T13:00:00Z') } as never)
  expect((await move(s, swap)).status).toBe(409)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: a, startTime: start })
  expect(await mockDb.roomSchedule.findOne({ _id: t })).toMatchObject({ roomId: b, startTime: later })
})
it('rolls back first swap write when Mongo rejects the second', async () => {
  await client.db(dbName).command({ collMod: mockDb.roomSchedule.collectionName, validator: { $nor: [{ _id: t, roomId: a }] }, validationLevel: 'strict', validationAction: 'error' })
  const response = await move(s, swap)
  expect(response.status).toBe(500)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: a, startTime: start })
  expect(await mockDb.roomSchedule.findOne({ _id: t })).toMatchObject({ roomId: b, startTime: later })
})
it('serializes two conflicting moves and rejects stale state', async () => {
  const body = { ...expected, roomId: b.toHexString(), startTime: '2099-01-01T15:00:00Z' }
  const responses = await Promise.all([move(s, body), move(s, body)])
  expect(responses.map(r => r.status).sort()).toEqual([200, 409])
})
it('moves customer booking and updates its linked booking time slot', async () => {
  const bookingId = new ObjectId()
  await mockDb.roomSchedule.updateOne({ _id: s }, { $set: { source: 'customer' } } as never)
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'confirmed', room_schedules: [s.toHexString()], booking_date: '2099-01-01', time_slots: ['17:00-18:00'], room_type: 'small' } as never)
  const res = await move(s, { ...expected, roomId: b.toHexString(), startTime: '2099-01-01T15:00:00Z' })
  expect(res.status).toBe(200)
  expect(await mockDb.bookings.findOne({ _id: bookingId })).toMatchObject({ time_slots: ['17:00-18:00'] })
})
it('swaps linked slots within one booking', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'confirmed', room_schedules: [s.toHexString(), t.toHexString()], booking_date: '2099-01-01', time_slots: ['17:00-18:00', '19:00-20:30'], room_type: 'small' } as never)
  expect((await move(s, swap)).status).toBe(200)
  expect((await mockDb.bookings.findOne({ _id: bookingId }))?.time_slots).toEqual(['17:00-18:00', '19:00-20:30'])
})
it('rolls back schedule when linked booking update fails', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'confirmed', room_schedules: [s.toHexString()], booking_date: '2099-01-01', time_slots: ['17:00-18:00'], room_type: 'small' } as never)
  await mockDb.rooms.updateOne({ _id: a }, { $set: { roomType: RoomType.BoardGame } })
  const before = await mockDb.roomSchedule.findOne({ _id: s })
  // A room-only swap leaves slots unchanged, so Mongo may skip validation on a no-op update.
  const bookings = mockDb.bookings
  const getter = jest.spyOn(mockDb, 'bookings', 'get').mockReturnValue(bookings)
  const write = jest.spyOn(bookings, 'updateOne').mockRejectedValueOnce(new Error('Uncertain linked booking write'))
  try {
    await move(s, swap).expect(500)
    expect(write).toHaveBeenCalledTimes(1)
  } finally {
    write.mockRestore()
    getter.mockRestore()
  }
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toEqual(before)
  expect(await client.db(dbName).collection('game_capacity_locks').countDocuments()).toBe(1)
  expect((await mockDb.bookings.findOne({ _id: bookingId }))?.time_slots).toEqual(['17:00-18:00'])
})
it('moves a standalone customer-origin schedule without a legacy booking record', async () => {
  await mockDb.roomSchedule.updateOne({ _id: s }, { $set: { source: 'customer' } } as never)
  expect((await move(s, { ...expected, roomId: b.toHexString(), startTime: '2099-01-01T15:00:00Z' })).status).toBe(200)
})
it('rejects ambiguous legacy slots and rolls back the schedule', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'confirmed', room_schedules: [s.toHexString()], booking_date: '2099-01-01', time_slots: ['17:00-18:00', '17:00-18:00'], room_type: 'small' } as never)
  expect((await move(s, { ...expected, roomId: b.toHexString(), startTime: '2099-01-01T15:00:00Z' })).status).toBe(409)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: a, startTime: start })
})
})
it('allows unchanged slots on a linked booking', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'pending', customer_phone: '0901234567', room_schedules: [s.toHexString()], booking_date: '2099-01-01', time_slots: ['17:00-18:00'], room_type: 'small' } as never)
  const res: any = {}; res.status = jest.fn().mockReturnValue(res); res.json = jest.fn()
  const next = jest.fn()
  await modifyBooking({ params: { bookingId: bookingId.toHexString() }, body: { phone: '0901234567', timeSlots: ['17:00-18:00'] } } as any, res, next)
  expect(next).not.toHaveBeenCalled()
  expect(res.status).toHaveBeenCalledWith(200)
})
it('allows edits to unlinked pending booking slots', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'pending', customer_phone: '0901234567', room_schedules: [], booking_date: '2099-01-01', time_slots: ['17:00-18:00'], room_type: 'small' } as never)
  const res: any = {}; res.status = jest.fn().mockReturnValue(res); res.json = jest.fn()
  const next = jest.fn()
  await modifyBooking({ params: { bookingId: bookingId.toHexString() }, body: { phone: '0901234567', timeSlots: ['22:00-23:00'] } } as any, res, next)
  expect(next).not.toHaveBeenCalled()
  expect((await mockDb.bookings.findOne({ _id: bookingId }))?.time_slots).toEqual(['22:00-23:00'])
})
it('preserves independent linked booking time-slot edits', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'pending', customer_phone: '0901234567', room_schedules: [s.toHexString()], booking_date: '2099-01-01', time_slots: ['17:00-18:00'], room_type: 'small' } as never)
  const res: any = {}; res.status = jest.fn().mockReturnValue(res); res.json = jest.fn()
  const next = jest.fn()
  await modifyBooking({ params: { bookingId: bookingId.toHexString() }, body: { phone: '0901234567', timeSlots: ['22:00-23:00'] } } as any, res, next)
  expect(next).not.toHaveBeenCalled()
  expect((await mockDb.bookings.findOne({ _id: bookingId }))?.time_slots).toEqual(['22:00-23:00'])
})
it('rejects a time-only edit colliding with another schedule', async () => {
  await mockDb.roomSchedule.updateOne({ _id: t }, { $set: { roomId: a } })
  await expect(roomScheduleService.updateSchedule(s.toHexString(), { startTime: '2099-01-01T12:15:00Z', endTime: '2099-01-01T13:15:00Z' } as never)).rejects.toMatchObject({ status: 409 })
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ startTime: start, endTime: new Date('2099-01-01T11:00:00Z') })
})
it('rejects an invalid relocation request', async () => {
  expect((await move(s, { ...expected, roomId: 'invalid' })).status).toBe(409)
  expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: a, startTime: start })
})
it('rejects conversion when a later booking slot overlaps without inserting earlier slots', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'pending', room_schedules: [], booking_date: '2099-01-01', time_slots: ['15:00-16:00', '17:00-18:00'], room_type: 'small', customer_name: 'Test', customer_phone: '0901234567' } as never)
  const response = await request(app).post(`/room-schedule/convert-booking/${bookingId}`)
  expect(response.status).toBe(409)
  expect(await mockDb.roomSchedule.countDocuments()).toBe(2)
  expect((await mockDb.bookings.findOne({ _id: bookingId }))?.status).toBe('pending')
})
it('rejects overlapping slots within one conversion without partial inserts', async () => {
  const bookingId = new ObjectId()
  await mockDb.bookings.insertOne({ _id: bookingId, status: 'pending', room_schedules: [], booking_date: '2099-01-01', time_slots: ['15:00-16:00', '15:30-16:30'], room_type: 'small' } as never)
  expect((await request(app).post(`/room-schedule/convert-booking/${bookingId}`)).status).toBe(409)
  expect(await mockDb.roomSchedule.countDocuments()).toBe(2)
})
it('serializes competing booking conversions for the same room and time', async () => {
  const ids = [new ObjectId(), new ObjectId()]
  await mockDb.bookings.insertMany(ids.map(_id => ({ _id, status: 'pending', room_schedules: [], booking_date: '2099-01-01', time_slots: ['15:00-16:00'], room_type: 'small' })) as never)
  const responses = await Promise.all(ids.map(id => request(app).post(`/room-schedule/convert-booking/${id}`)))
  expect(responses.map(r => r.status).sort()).toEqual([200, 409])
  expect(await mockDb.roomSchedule.countDocuments()).toBe(3)
})

describe('POST relocate with zero Nintendo capacity', () => {
  beforeEach(async () => {
    await client.db(dbName).collection('online_game_booking_config').updateOne({}, { $set: { capacity: 0 } })
  })

  it.each(['physical', 'original', 'snapshot'])('keeps Board Game from the %s source across a move', async mode => {
    if (mode === 'physical') await mockDb.rooms.updateOne({ _id: a }, { $set: { roomType: RoomType.BoardGame } })
    if (mode === 'original') await mockDb.roomSchedule.updateOne({ _id: s }, { $set: { originalRoomType: RoomType.BoardGame } })
    if (mode === 'snapshot') await mockDb.roomSchedule.updateOne({ _id: s }, { $set: { roomType: RoomType.BoardGame, activityType: 'music-box' } })
    await move(s, { ...expected, roomId: b.toHexString() }).expect(200)
    expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({
      roomId: b, actualRoomType: RoomType.Small, roomType: RoomType.BoardGame, activityType: 'board-game'
    })
    expect(await client.db(dbName).collection('game_capacity_locks').countDocuments()).toBe(0)
  })

  it('resolves both swap participants before checking capacity and preserves an existing karaoke snapshot', async () => {
    await mockDb.rooms.updateOne({ _id: b }, { $set: { roomType: RoomType.BoardGame } })
    await mockDb.roomSchedule.updateOne({ _id: s }, { $set: { roomType: RoomType.Large, activityType: 'music-box' } })
    await move(s, swap).expect(200)
    expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: b, roomType: RoomType.Large, activityType: 'music-box' })
    expect(await mockDb.roomSchedule.findOne({ _id: t })).toMatchObject({ roomId: a, roomType: RoomType.BoardGame, activityType: 'board-game' })
  })

  it('cannot bypass Nintendo capacity by moving to a physical Board Game room', async () => {
    await mockDb.rooms.updateOne({ _id: b }, { $set: { roomType: RoomType.BoardGame } })
    await mockDb.roomSchedule.updateOne({ _id: s }, { $set: { activityType: 'nintendo-switch' } })
    await move(s, { ...expected, roomId: b.toHexString() }).expect(409)
    expect(await mockDb.roomSchedule.findOne({ _id: s })).toMatchObject({ roomId: a, activityType: 'nintendo-switch' })
  })
})
