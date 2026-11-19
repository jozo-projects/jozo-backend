import { ObjectId } from 'mongodb'
import { NotificationType } from '~/constants/enum'
import databaseService from './database.service'
import notificationService, { notificationEventEmitter } from './notification.service'

test('a realtime listener failure after insertion does not report a persistence failure', async () => {
  const insertOne = jest.fn(async (doc: any) => ({ insertedId: doc._id ?? new ObjectId() }))
  const store = jest.spyOn(databaseService, 'notifications', 'get').mockReturnValue({ insertOne } as any)
  const listener = jest.fn(() => { throw new Error('socket unavailable') })
  notificationEventEmitter.on('notification_created', listener)
  try {
    const userId = new ObjectId()
    const result = await notificationService.createNotification(userId, 'title', 'body', NotificationType.MANUAL_NOTIFICATION)
    expect(result.userId).toEqual(userId)
    expect(insertOne).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(1)
  } finally {
    notificationEventEmitter.off('notification_created', listener)
    store.mockRestore()
  }
})
