import express from 'express'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService, { DatabaseService } from './database.service'
import { onlineBookingService } from './onlineBooking.service'
import * as lock from './gameCapacityLock'
import * as capacity from './gameCapacity'
import * as roomService from './room.service'
import * as cloudinary from './cloudinary.service'
import fnbOrderService from './fnbOrder.service'
import { RoomScheduleStatus, RoomType } from '~/constants/enum'
import { createEventDisplayRouter } from '~/routes/eventDisplay.routes'
import { verifyBookingOwnerProof } from './bookingOwnerProof'

test('real production allowlist supports ordinary booking and private event bytes', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  const db = client.db('booking'), production = new DatabaseService(client, db), room = new ObjectId()
  try {
    expect(() => production.roomDeviceAuthorizationStore.collection('event_media')).toThrow('PROTECTED_COLLECTION')
    jest.spyOn(databaseService, 'roomDeviceAuthorizationStore', 'get').mockImplementation(() => production.roomDeviceAuthorizationStore)
    jest.spyOn(databaseService, 'roomSchedule', 'get').mockImplementation(() => production.roomSchedule)
    jest.spyOn(databaseService, 'eventMedia', 'get').mockImplementation(() => production.eventMedia)
    jest.spyOn(databaseService, 'bookingOwnerCredentials', 'get').mockImplementation(() => production.bookingOwnerCredentials)
    jest.spyOn(lock, 'withGameCapacityLock').mockImplementation(async (_db, fn) => fn())
    jest.spyOn(capacity, 'assertGameCapacity').mockResolvedValue()
    jest.spyOn(onlineBookingService as any, 'validateBookingRequest').mockImplementation(() => {})
    jest.spyOn(onlineBookingService as any, 'findAvailableRoomWithHardcode').mockResolvedValue({ room: { _id: room, roomName: 'test', roomId: 1 }, assignedRoomType: RoomType.Small, originalRequest: RoomType.Small, upgraded: false })
    jest.spyOn(fnbOrderService, 'upsertFnbOrder').mockResolvedValue({} as any)
    jest.spyOn(roomService, 'emitBookingNotification').mockImplementation(() => { throw new Error('socket failed') })
    jest.spyOn(roomService, 'emitScheduleChanged').mockImplementation(() => {})
    await db.collection('rooms').insertOne({ _id: room, roomId: 1 })
    const body = { customerName: 'Test', customerPhone: '0901234567', roomType: RoomType.Small, startTime: '2030-01-01T10:00:00Z', endTime: '2030-01-01T11:00:00Z' }
    const ordinary = await onlineBookingService.createOnlineBooking(body)
    expect(ordinary.success).toBe(true)
    const credential = await production.bookingOwnerCredentials.findOne({ _id: new ObjectId(ordinary.booking._id) })
    expect(verifyBookingOwnerProof(ordinary.booking._id, ordinary.bookingOwnerProof, credential?.digest)).toBe(true)
    jest.spyOn(cloudinary, 'uploadImageToCloudinary').mockResolvedValue({ url: 'https://example.com/legacy.jpg', publicId: 'legacy' } as any)
    const legacy = await onlineBookingService.createOnlineBooking({ ...body, photoConsent: true, photoFiles: [{ buffer: Buffer.alloc(1024 * 1024 + 1), mimetype: 'image/jpeg' } as Express.Multer.File] })
    const savedLegacy = await db.collection('room_schedules').findOne({ _id: new ObjectId(legacy.booking._id) })
    expect(savedLegacy?.photoDisplayState).toBe('hidden')
    expect(savedLegacy?.photos[0].url).toBe('https://example.com/legacy.jpg')
    const bytes = Buffer.from('89504e470d0a1a0a00000000', 'hex')
    const event = await onlineBookingService.createOnlineBooking({ ...body, eventEnabled: true, photoConsent: true, photoFiles: [{ buffer: bytes, mimetype: 'image/png', size: bytes.length } as Express.Multer.File] })
    expect(event.success).toBe(true)
    const id = new ObjectId(event.booking._id)
    const saved = await db.collection('room_schedules').findOne({ _id: id })
    expect(saved?.eventMedia.photoIds).toHaveLength(1)
    await db.collection('room_schedules').updateOne({ _id: id }, { $set: { status: RoomScheduleStatus.InUse, startTime: new Date(Date.now()-60000), endTime: new Date(Date.now()+60000) } })
    const app = express().use(createEventDisplayRouter(production.roomDeviceAuthorizationStore, async () => true, 'https://example.com', () => production.eventMedia))
    const image = await request(app).get(`/1/display-event/${id}/${saved?.eventMedia.photoIds[0]}`).set('X-Jozo-Device-Proof', 'ok')
    expect(image.status).toBe(200)
    expect(image.body).toEqual(bytes)
  } finally { jest.restoreAllMocks(); await client.close(); await server.stop() }
}, 30000)
