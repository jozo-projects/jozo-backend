import { ObjectId } from 'mongodb'
import { persistEventBooking } from './eventBooking'

test('a media write failure never inserts a booking', async () => {
  const schedules: any = { insertOne: jest.fn() }
  const media: any = { insertOne: jest.fn().mockRejectedValue(new Error('storage failed')), deleteOne: jest.fn() }
  await expect(persistEventBooking(schedules, media, { _id: new ObjectId() } as any, [{ id: 'p', data: Buffer.from('x'), contentType: 'image/png' }])).rejects.toThrow()
  expect(schedules.insertOne).not.toHaveBeenCalled()
})

test('a rejected booking write cleans up media, but a committed ambiguous write preserves it', async () => {
  const schedules: any = { insertOne: jest.fn().mockRejectedValue(new Error('write failed')), findOne: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({}) }
  const media: any = { insertOne: jest.fn(), deleteOne: jest.fn() }
  const schedule: any = { _id: new ObjectId() }
  const photos = [{ id: 'p', data: Buffer.from('x'), contentType: 'image/png' }]
  await expect(persistEventBooking(schedules, media, schedule, photos)).rejects.toThrow()
  expect(media.deleteOne).toHaveBeenCalledTimes(1)
  await expect(persistEventBooking(schedules, media, schedule, photos)).resolves.toEqual({ insertedId: schedule._id })
  expect(media.deleteOne).toHaveBeenCalledTimes(1)
})
