import { MongoClient } from 'mongodb'
import { DatabaseService } from '~/services/database.service'

test('production booking assistant store exposes its four collections but not user data', () => {
  const client = new MongoClient('mongodb://127.0.0.1:27017')
  const store = new DatabaseService(client, client.db('booking_assistant_test')).bookingAssistantStore
  for (const suffix of ['sessions', 'usage', 'config', 'stats']) {
    const name = 'booking_assistant_' + suffix
    expect(store.collection(name).collectionName).toBe(name)
  }
  expect(() => store.collection('users')).toThrow('PROTECTED_COLLECTION')
})
