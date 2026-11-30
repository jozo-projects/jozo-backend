import { ObjectId } from 'mongodb'
import databaseService from '~/services/database.service'
import { roomMusicServices } from '~/services/roomMusic.service'
import { submitClientCart } from './roomScheduleFnb.controller'

afterEach(() => jest.restoreAllMocks())

test('submit rejects a room without an eligible session before order or stock work', async () => {
  jest.spyOn(databaseService, 'rooms', 'get').mockReturnValue({ findOne: jest.fn().mockResolvedValue({ _id: new ObjectId(), roomName: 'Box' }) } as never)
  jest.spyOn(roomMusicServices, 'findActiveBillSchedule').mockResolvedValue(null as never)
  const next = jest.fn()
  await submitClientCart({ params: { roomId: '1' }, body: { cart: { drinks: { [new ObjectId().toString()]: 1 }, snacks: {} } } } as never, {} as never, next)
  expect(next).toHaveBeenCalledTimes(1)
  expect(next.mock.calls[0][0]).toMatchObject({ status: 409, code: 'FNB_NO_IN_USE_SESSION' })
})
