import { ObjectId } from 'mongodb'
import databaseService from './database.service'
import { roomScheduleService } from './roomSchedule.service'

test('staff photo deletion revokes event photo access and removes private bytes', async () => {
  const id = new ObjectId(), roomId = new ObjectId()
  const schedule: any = { _id: id, roomId, photos: [], eventMedia: { youtubeVideoId: null, photoIds: ['p'] } }
  const updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 })
  const deleteOne = jest.fn().mockResolvedValue({ deletedCount: 1 })
  jest.spyOn(databaseService, 'roomSchedule', 'get').mockReturnValue({ findOne: jest.fn().mockResolvedValue(schedule), updateOne } as any)
  jest.spyOn(databaseService, 'rooms', 'get').mockReturnValue({ findOne: jest.fn().mockResolvedValue({ roomId: 1 }) } as any)
  jest.spyOn(databaseService, 'eventMedia', 'get').mockReturnValue({ deleteOne } as any)
  try {
    await roomScheduleService.deleteSchedulePhotos(id.toString())
    expect(updateOne).toHaveBeenCalledWith({ _id: id }, expect.objectContaining({ $set: expect.objectContaining({ photoDisplayState: 'deleted', 'eventMedia.photoIds': [] }) }))
    expect(deleteOne).toHaveBeenCalledWith({ _id: id })
    expect(updateOne.mock.invocationCallOrder[0]).toBeLessThan(deleteOne.mock.invocationCallOrder[0])
  } finally { jest.restoreAllMocks() }
})
