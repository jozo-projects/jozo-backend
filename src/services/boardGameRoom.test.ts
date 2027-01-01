import { ObjectId } from 'mongodb'
import { RoomType } from '~/constants/enum'
import { addRoomValidator } from '~/middlewares/room.middleware'
import { addRoomTypeValidator } from '~/middlewares/roomType.middleware'
import { roomTypeFieldToEnum } from '~/utils/roomType'
import databaseService from './database.service'
import { onlineBookingService } from './onlineBooking.service'

jest.mock('./redis.service', () => ({ __esModule: true, default: {} }))
jest.mock('./room.service', () => ({ __esModule: true, default: {} }))
jest.mock('./bill.service', () => ({ __esModule: true, default: {} }))
jest.mock('./database.service', () => ({ __esModule: true, default: { rooms: { find: jest.fn() }, getRevenueLedgerStore: jest.fn(() => ({})) } }))

describe('board game rooms', () => {
  it('accepts the canonical staff room type and rejects an invalid type', () => {
    for (const [roomType, valid] of [['board_game', true], ['board-game', false]] as const) {
      const fields = new Map([['roomId', '1'], ['roomName', 'Board'], ['roomType', roomType], ['maxCapacity', '4']])
      const next = jest.fn()
      addRoomValidator({ body: fields } as never, {} as never, next)
      expect(next).toHaveBeenCalledTimes(1)
      expect(Boolean(next.mock.calls[0][0])).toBe(!valid)
    }
    expect(roomTypeFieldToEnum('BOARD_GAME')).toBe(RoomType.BoardGame)
    const next = jest.fn()
    addRoomTypeValidator({ body: new Map([['name', 'board_game'], ['capacity', '4']]), files: [{ mimetype: 'image/png', size: 100 }] } as never, {} as never, next)
    expect(next).toHaveBeenCalledWith()
  })

  it.each([RoomType.Small, RoomType.Medium, RoomType.Large])('never allocates board_game for karaoke %s, including upgrades', async (requested) => {
    const rooms = [1, 2, 6].map((roomId) => ({ _id: new ObjectId(), roomId, roomName: 'Board', roomType: 'board_game' }))
    jest.mocked(databaseService.rooms.find).mockReturnValue({ sort: () => ({ toArray: async () => rooms }) } as never)
    const result = await (onlineBookingService as any).findAvailableRoomWithHardcode(requested, new Date(), new Date())
    expect(result).toBeNull()
  })
})
