import { EventEmitter } from 'events'
import { registerOperationalPush } from './operationalPush'
import * as push from './shiftReminderPush'
import * as identity from './vapidIdentity'

jest.mock('~/services/roomMusic.service', () => ({ roomMusicEventEmitter: new (require('events').EventEmitter)() }))
import { roomMusicEventEmitter } from '~/services/roomMusic.service'
import { createSupportRequestRecord } from './supportRequest.service'

const flush = () => new Promise(resolve => setTimeout(resolve, 20))

test('persisted support creation dispatches once, status updates and failed inserts do not', async () => {
  const admin = 'aaaaaaaaaaaaaaaaaaaaaaaa'
  const rows = (docs: any[]) => ({ find: () => ({ limit: () => ({ toArray: async () => docs }) }) })
  const ids = new Set<string>()
  const db: any = { collection: (name: string) => name === 'operational_push_claims' ? { insertOne: async (doc: any) => { if (ids.has(doc._id)) throw { code: 11000 }; ids.add(doc._id) } } : name === 'users' ? rows([{ _id: admin }]) : rows([]) }
  jest.spyOn(push, 'transport').mockReturnValue({ sendNotification: jest.fn() } as any)
  jest.spyOn(identity, 'readPushIdentity').mockResolvedValue({} as any)
  const send = jest.spyOn(push, 'sendVerifiedShiftPush').mockResolvedValue('accepted')
  registerOperationalPush(roomMusicEventEmitter, db)
  registerOperationalPush(roomMusicEventEmitter, db)
  const collection: any = { insertOne: jest.fn().mockResolvedValue({}) }
  const request = await createSupportRequestRecord('101', { collection, now: () => new Date('2026-11-19T03:00:00Z') })
  await flush()
  expect(send).toHaveBeenCalledTimes(1)
  roomMusicEventEmitter.emit('admin_notification', { type: 'support_request_created', ...request })
  roomMusicEventEmitter.emit('admin_notification', { type: 'support_request_acknowledged', ...request })
  collection.insertOne.mockRejectedValue(new Error('database failed'))
  await expect(createSupportRequestRecord('101', { collection })).rejects.toThrow('database failed')
  await flush()
  expect(send).toHaveBeenCalledTimes(1)
  jest.restoreAllMocks()
})

test('room order event is delivered without interpreting it as a new order', async () => {
  const emitter = new EventEmitter(), admin = 'aaaaaaaaaaaaaaaaaaaaaaaa'
  const rows = (docs: any[]) => ({ find: () => ({ limit: () => ({ toArray: async () => docs }) }) })
  const db: any = { collection: (name: string) => name === 'operational_push_claims' ? { insertOne: async () => ({}) } : name === 'users' ? rows([{ _id: admin }]) : rows([]) }
  jest.spyOn(push, 'transport').mockReturnValue({ sendNotification: jest.fn() } as any)
  jest.spyOn(identity, 'readPushIdentity').mockResolvedValue({} as any)
  const send = jest.spyOn(push, 'sendVerifiedShiftPush').mockResolvedValue('accepted')
  registerOperationalPush(emitter, db)
  emitter.emit('admin_notification', { type: 'new_order', operationalEventId: 'evt-1', timestamp: Date.now() })
  await flush()
  expect(send).toHaveBeenCalledWith(db, admin, expect.anything(), expect.anything(), 'operation-notification-v1')
  jest.restoreAllMocks()
})
