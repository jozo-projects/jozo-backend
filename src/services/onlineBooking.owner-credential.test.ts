import { ObjectId } from 'mongodb'
import { RoomType } from '~/constants/enum'
import databaseService from './database.service'
import { onlineBookingService } from './onlineBooking.service'
import { verifyBookingOwnerProof } from './bookingOwnerProof'
import * as lock from './gameCapacityLock'
import * as capacity from './gameCapacity'
import * as roomService from './room.service'
import fnbOrderService from './fnbOrder.service'

const request = { customerName: 'Test', customerPhone: '0901234567', roomType: RoomType.Small, startTime: '2030-01-01T10:00:00Z', endTime: '2030-01-01T11:00:00Z' }

function setup(insertCredential: jest.Mock) {
  const schedules: any[] = []
  const insertOne = jest.fn(async (schedule: any) => { schedules.push(schedule); return { acknowledged: true, insertedId: schedule._id } })
  const notifications = jest.spyOn(roomService, 'emitBookingNotification').mockImplementation(() => {})
  const changes = jest.spyOn(roomService, 'emitScheduleChanged').mockImplementation(() => {})
  jest.spyOn(databaseService, 'roomSchedule', 'get').mockReturnValue({ findOne: jest.fn().mockResolvedValue(null), insertOne } as never)
  jest.spyOn(databaseService, 'bookingOwnerCredentials', 'get').mockReturnValue({ insertOne: insertCredential, deleteOne: jest.fn() } as never)
  jest.spyOn(databaseService, 'roomDeviceAuthorizationStore', 'get').mockReturnValue({} as never)
  jest.spyOn(lock, 'withGameCapacityLock').mockImplementation(async (_db, work) => work())
  jest.spyOn(capacity, 'assertGameCapacity').mockResolvedValue()
  jest.spyOn(onlineBookingService as any, 'validateBookingRequest').mockImplementation(() => {})
  jest.spyOn(onlineBookingService as any, 'findAvailableRoomWithHardcode').mockResolvedValue({ room: { _id: new ObjectId(), roomName: 'test', roomId: 1 }, assignedRoomType: RoomType.Small, originalRequest: RoomType.Small, upgraded: false })
  jest.spyOn(fnbOrderService, 'upsertFnbOrder').mockResolvedValue({} as never)
  return { schedules, notifications, changes }
}

afterEach(() => jest.restoreAllMocks())

test('ordinary booking succeeds without a proof when credential insertion fails', async () => {
  const { schedules } = setup(jest.fn().mockRejectedValue(new Error('credential store unavailable')))
  const result = await onlineBookingService.createOnlineBooking(request)
  expect(result.success).toBe(true)
  expect(result).not.toHaveProperty('bookingOwnerProof')
  expect(schedules).toHaveLength(1)
  expect(result.booking._id).toBe(schedules[0]._id.toString())
})

test('ordinary booking does not return a proof for an unacknowledged credential write', async () => {
  setup(jest.fn().mockResolvedValue({ acknowledged: false }))
  const result = await onlineBookingService.createOnlineBooking(request)
  expect(result.success).toBe(true)
  expect(result).not.toHaveProperty('bookingOwnerProof')
})

test('acknowledged credential returns a valid proof only in the booking response', async () => {
  const insert = jest.fn().mockResolvedValue({ acknowledged: true })
  const { schedules, notifications, changes } = setup(insert)
  const result = await onlineBookingService.createOnlineBooking(request)
  const credential = insert.mock.calls[0][0]
  expect(verifyBookingOwnerProof(result.booking._id, result.bookingOwnerProof, credential.digest)).toBe(true)
  for (const value of [schedules, notifications.mock.calls, changes.mock.calls, result.booking, result.schedule]) {
    expect(JSON.stringify(value)).not.toContain(result.bookingOwnerProof)
    expect(JSON.stringify(value)).not.toContain(credential.digest)
  }
})

test('event-enabled booking fails before schedule insertion if credentials cannot be saved', async () => {
  const { schedules } = setup(jest.fn().mockRejectedValue(new Error('credential store unavailable')))
  await expect(onlineBookingService.createOnlineBooking({ ...request, eventEnabled: true })).rejects.toThrow('Owner credential unavailable')
  expect(schedules).toHaveLength(0)
})
