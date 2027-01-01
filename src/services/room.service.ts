import { withGameCapacityLock } from './gameCapacityLock'
import { acquireBoardGate, BoardGate } from './boardGameGate'
import { boardPending, boardEvent } from './boardPending'
import { IAddRoomRequestBody } from '~/models/requests/Room.request'
import databaseService from './database.service'
import { IRoom, Room } from '~/models/schemas/Room.schema'
import { ObjectId } from 'mongodb'
import { validateRoomServices } from '~/utils/roomServices'
import { ROOM_MESSAGES } from '~/constants/messages'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { RoomStatus, RoomScheduleStatus } from '~/constants/enum'
import { ErrorWithStatus } from '~/models/Error'
import redis from './redis.service'
import { roomMusicEventEmitter } from './roomMusic.service'
import { EventEmitter } from 'events'
import { RoomSchedule } from '~/models/schemas/RoomSchdedule.schema'
import fnbOrderService from './fnbOrder.service'
import fnbSalesMovementService from './fnbSalesMovement.service'
import { normalizeFnbOrder } from '~/utils/fnbOrderLines'

export const roomEventEmitter = new EventEmitter()

export type ScheduleChangeAction = 'created' | 'updated' | 'cancelled' | 'finished'

// Add method to emit booking notifications
export const emitBookingNotification = (roomId: string, bookingData: any) => {
  roomEventEmitter.emit('new_booking', { roomId, booking: bookingData })
}

export function serializeScheduleForSocket(schedule: RoomSchedule) {
  return {
    _id: schedule._id!.toString(),
    roomId: schedule.roomId.toString(),
    startTime: schedule.startTime,
    endTime: schedule.endTime ?? null,
    status: schedule.status,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
    createdBy: schedule.createdBy,
    updatedBy: schedule.updatedBy,
    note: schedule.note,
    activityType: schedule.activityType,
    source: schedule.source,
    giftEnabled: schedule.giftEnabled,
    roomType: schedule.roomType,
    bookingCode: schedule.bookingCode,
    dateOfUse: schedule.dateOfUse,
    customerName: schedule.customerName,
    customerPhone: schedule.customerPhone,
    customerEmail: schedule.customerEmail
  }
}

export async function resolveRoomIndex(roomObjectId: ObjectId): Promise<string | undefined> {
  const room = await databaseService.rooms.findOne({ _id: roomObjectId })
  return room?.roomId != null ? String(room.roomId) : undefined
}

/**
 * Chặn gán/book phòng đang bảo trì (Room.status = maintenance).
 */
export async function assertRoomNotInMaintenance(roomId: ObjectId | string): Promise<void> {
  const roomObjectId = typeof roomId === 'string' ? new ObjectId(roomId) : roomId
  const room = await databaseService.rooms.findOne({ _id: roomObjectId })

  if (!room) {
    throw new ErrorWithStatus({
      message: 'Room not found',
      status: HTTP_STATUS_CODE.NOT_FOUND
    })
  }

  if (room.status === RoomStatus.Maintenance) {
    throw new ErrorWithStatus({
      message: `Phòng ${room.roomName} đang bảo trì, không thể đặt/gán lịch`,
      status: HTTP_STATUS_CODE.CONFLICT
    })
  }
}

export const emitScheduleChanged = (action: ScheduleChangeAction, schedule: RoomSchedule, roomIndex?: string) => {
  roomEventEmitter.emit('schedule_changed', {
    action,
    schedule: serializeScheduleForSocket(schedule),
    roomIndex
  })
}

class RoomServices {
  async addRoom(payload: IAddRoomRequestBody) {
    validateRoomServices(payload.services)
    // Kiểm tra roomId có trùng lặp không
    const existingRoom = await databaseService.rooms.findOne({ roomId: payload.roomId })
    if (existingRoom) {
      throw new ErrorWithStatus({
        message: `Room ID ${payload.roomId} đã tồn tại`,
        status: HTTP_STATUS_CODE.CONFLICT
      })
    }

    const result = await databaseService.rooms.insertOne({
      ...payload,
      createdAt: new Date(),
      updatedAt: new Date()
    })

    return new Room({
      ...payload,
      _id: result.insertedId,
      createdAt: new Date(),
      updatedAt: new Date()
    })
  }

  async getRooms() {
    // Lấy danh sách phòng
    const rooms = await databaseService.rooms.find().toArray()

    // Lấy bảng giá hiện tại
    const currentPrice = await databaseService.price.findOne({
      effective_date: { $lte: new Date() },
      $or: [{ end_date: null }, { end_date: { $gte: new Date() } }]
    })

    // Kết hợp thông tin phòng với giá
    const roomsWithPrices = rooms.map((room) => {
      const roomPrices = currentPrice?.time_slots.map((slot) => ({
        timeSlot: `${slot.start}-${slot.end}`,
        price: slot.prices.find((p) => p.room_type === room.roomType)?.price || 0
      }))

      return {
        ...room,
        prices: roomPrices || []
      }
    })

    return roomsWithPrices
  }

  async getRoom(id: string) {
    const result = await databaseService.rooms.findOne({ _id: new ObjectId(id) })
    if (!result) {
      throw new ErrorWithStatus({
        message: ROOM_MESSAGES.ROOM_NOT_FOUND,
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }
    return result
  }

  async getRoomByRoomId(roomId: number) {
    const result = await databaseService.rooms.findOne({ roomId })
    if (!result) {
      throw new ErrorWithStatus({
        message: ROOM_MESSAGES.ROOM_NOT_FOUND,
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }
    return result
  }

  async updateRoom(id: string, payload: Partial<IRoom>) {
    validateRoomServices(payload.services)
    // Remove _id from payload to prevent immutable field modification
    const { _id, ...updateData } = payload

    // Nếu có roomId trong payload, kiểm tra trùng lặp
    if (updateData.roomId !== undefined) {
      const existingRoom = await databaseService.rooms.findOne({
        roomId: updateData.roomId,
        _id: { $ne: new ObjectId(id) } // Loại trừ phòng hiện tại
      })
      if (existingRoom) {
        throw new ErrorWithStatus({
          message: `Room ID ${updateData.roomId} đã tồn tại`,
          status: HTTP_STATUS_CODE.CONFLICT
        })
      }
    }

    const update = () => databaseService.rooms.updateOne(
      { _id: new ObjectId(id) },
      { $set: { ...updateData, updatedAt: new Date() } }
    )
    if (updateData.roomId === undefined && updateData.roomType === undefined) return update()
    return this.guardBoardRoom(id, updateData, update)
  }

  private async guardBoardRoom<T>(id: string, patch: Partial<IRoom> | null, write: () => Promise<T>) {
    const room = await this.getRoom(id)
    const unchanged = patch && (patch.roomId === undefined || patch.roomId === room.roomId) &&
      (patch.roomType === undefined || patch.roomType === room.roomType)
    if (unchanged || (room.roomType !== 'board_game' && patch?.roomType !== 'board_game')) return write()
    // Schedule creation, check-in and relocation already serialize on this lock.
    return withGameCapacityLock(databaseService.roomDeviceAuthorizationStore, async () => {
      const roomId = new ObjectId(id)
      if (await databaseService.roomSchedule.findOne({roomId,status:RoomScheduleStatus.InUse}) ||
          await boardPending().findOne({roomId,status:{$in:['pending','reserving']}})) {
        throw new ErrorWithStatus({ status:409, message:'Hãy kết thúc phiên và xử lý đơn trước khi đổi mã, loại hoặc xóa bàn.' })
      }
      return write()
    })
  }

  async deleteRoom(id: string) {
    return this.guardBoardRoom(id,null,()=>databaseService.rooms.deleteOne({ _id: new ObjectId(id) }))
  }

  async solveRequest(roomId: string) {
    // delete notification in redis
    const notificationKey = `room_${roomId}_notification`
    await redis.del(notificationKey)
    return true
  }

  async listPendingOrderNotifications(boardOnly = false): Promise<
    Array<{ type: 'new_order'; roomId: string; message: string; timestamp: number; orderData: any }>
  > {
    const keys = boardOnly ? [] : await redis.keys('room_*_new_order_*')
    const out: Array<{ type: 'new_order'; roomId: string; message: string; timestamp: number; orderData: any }> = []

    for (const key of keys) {
      const raw = await redis.get(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as { message?: string; timestamp?: number; orderData?: any }
        if (parsed.orderData?.servedAt) continue
        const match = key.match(/^room_(.+)_new_order_/)
        const roomId = String(parsed.orderData?.roomId || match?.[1] || '')
        if (!roomId) continue
        out.push({
          type: 'new_order',
          roomId,
          message: parsed.message || `Đơn hàng mới từ phòng ${roomId}`,
          timestamp: Number(parsed.timestamp) || Date.now(),
          orderData: parsed.orderData
        })
      } catch {
        continue
      }
    }

    const board = await boardPending().find({status:'pending'}).toArray()
    out.push(...board.map(boardEvent))
    return out.sort((a, b) => a.timestamp - b.timestamp)
  }

  private async findOrderNotificationKey(roomId: string, orderId: string): Promise<string | null> {
    const directKey = `room_${roomId}_new_order_${orderId}`
    if (await redis.exists(directKey)) {
      return directKey
    }

    const pattern = `room_${roomId}_new_order_*`
    const keys = await redis.keys(pattern)
    for (const key of keys) {
      const raw = await redis.get(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as {
          notificationId?: string
          orderData?: { orderId?: string; notificationId?: string; servedAt?: string }
        }
        if (
          parsed.orderData?.orderId === orderId ||
          parsed.notificationId === orderId ||
          parsed.orderData?.notificationId === orderId
        ) {
          return key
        }
      } catch {
        continue
      }
    }

    return null
  }

  async solveOrder(
    roomId: string,
    orderId: string,
    actorId: string
  ): Promise<{ servedBy: string; servedAt: Date; itemCount: number }> {
    let notificationRoomId = roomId
    if (ObjectId.isValid(roomId)) {
      const room = await databaseService.rooms.findOne({ _id: new ObjectId(roomId) })
      if (room?.roomId != null) {
        notificationRoomId = String(room.roomId)
      }
    }

    if (/^bg-[a-f0-9]{64}$/.test(orderId)) {
      const filter = { _id: orderId, code: notificationRoomId }
      const pending = await boardPending().findOne(filter)
      if (!pending) throw new ErrorWithStatus({ status: 404, message: 'Order not found' })
      const release = await acquireBoardGate(String(pending.scheduleId), 'serve')
      try {
        const current = await boardPending().findOne(filter)
        if (current?.status === 'served' && current.servedAt)
          return { servedBy: current.servedBy ?? actorId, servedAt: current.servedAt, itemCount: 0 }
        if (current?.status !== 'pending' || (await databaseService.bills.findOne({ scheduleId: pending.scheduleId })))
          throw new ErrorWithStatus({ status: 409, message: 'Order is no longer pending' })
        return await this.applyOrder(actorId, roomId, notificationRoomId, orderId, boardEvent(current), current.roomId, release)
      } finally {
        await release()
      }
    }
    const notificationKey = await this.findOrderNotificationKey(notificationRoomId, orderId)
    const raw = notificationKey && (await redis.get(notificationKey))
    if (!notificationKey || !raw) {
      throw new ErrorWithStatus({
        message: 'Order notification not found or already served',
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }
    return this.applyOrder(actorId, roomId, notificationRoomId, notificationKey, JSON.parse(raw))
  }

  private async applyOrder(
    actorId: string,
    roomId: string,
    notificationRoomId: string,
    notificationKey: string,
    notification: {
      notificationId?: string
      orderData?: {
        orderId?: string
        roomScheduleId?: string
        itemDeltas?: Array<{ itemId: string; delta: number }>
        items?: Array<{ itemId: string; quantity: number }>
        cart?: any
        servedAt?: string
        customerInfo?: { roomScheduleId?: string }
      }
    },
    boardRoom?: ObjectId, gate?: BoardGate
  ) {
    if (notification.orderData?.servedAt) {
      return {
        servedBy: actorId,
        servedAt: new Date(notification.orderData.servedAt),
        itemCount: 0
      }
    }

    if (!notification.orderData?.cart) {
      throw new ErrorWithStatus({
        message: 'Order payload is missing cart data. The order was not marked as served or added to the bill.',
        status: HTTP_STATUS_CODE.CONFLICT
      })
    }

    const deltas =
      notification.orderData?.itemDeltas ??
      (notification.orderData?.items ?? []).map((item) => ({
        itemId: item.itemId,
        delta: item.quantity
      }))

    const servedAt = new Date()
    const roomScheduleId =
      notification.orderData?.roomScheduleId || notification.orderData?.customerInfo?.roomScheduleId
    if (!roomScheduleId) {
      throw new ErrorWithStatus({
        message: 'Order room schedule not found',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    if (!ObjectId.isValid(roomScheduleId)) {
      throw new ErrorWithStatus({ message: 'Invalid order room schedule', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }
    const room = await databaseService.rooms.findOne(
      ObjectId.isValid(roomId) ? { _id: new ObjectId(roomId) } : { roomId: Number(notificationRoomId) }
    )
    const schedule = await databaseService.roomSchedule.findOne({ _id: new ObjectId(roomScheduleId) })
    if (
      !room ||
      !schedule ||
      schedule.roomId.toString() !== room._id!.toString() ||
      (boardRoom &&
        (!boardRoom.equals(room._id) ||
          room.roomType !== 'board_game' ||
          schedule.roomType !== 'board_game' ||
          schedule.status !== 'in use')) ||
      schedule.status === 'finished' ||
      schedule.status === 'cancelled' ||
      (schedule.status !== 'in use' && schedule.endTime != null && schedule.endTime.getTime() <= Date.now())
    ) {
      throw new ErrorWithStatus({
        message: 'Order schedule no longer belongs to this room or has already ended',
        status: HTTP_STATUS_CODE.CONFLICT
      })
    }

    // Use the persisted notification identity, never the caller's potentially different alias.
    const write = <T>(work: () => Promise<T>) => gate ? gate.write(work) : work()
    const orderRef = notification.orderData?.orderId || notification.notificationId || notificationKey
    if (notification.orderData?.cart) {
      const cart = normalizeFnbOrder(notification.orderData.cart)
      const saved = await write(() => fnbOrderService.upsertFnbOrder(roomScheduleId, cart, actorId, 'add', orderRef))
      if (!saved) {
        throw new ErrorWithStatus({ message: 'Order was not persisted', status: HTTP_STATUS_CODE.CONFLICT })
      }
      if (deltas.length > 0) {
        await write(() => fnbSalesMovementService.logDeltas(deltas, 'karaoke', roomScheduleId, actorId, orderRef))
      }
    }

    if (boardRoom) {
      const done = await write(() => boardPending().updateOne(
        { _id: notificationKey, status: 'pending' },
        { $set: { status: 'served', servedAt, servedBy: actorId } }
      ))
      if (!done.matchedCount) throw new ErrorWithStatus({ status: 409, message: 'Order status changed' })
    } else await redis.del(notificationKey)

    roomMusicEventEmitter.emit('admin_notification', {
      type: 'order_served',
      roomId: notificationRoomId,
      notificationId: notification.notificationId,
      orderId: notification.orderData?.orderId,
      servedBy: actorId,
      servedAt: servedAt.toISOString()
    })

    return {
      servedBy: actorId,
      servedAt,
      itemCount: deltas.length
    }
  }

  async turnOffVideos() {
    // Clean up all rooms
    for (let i = 1; i <= 8; i++) {
      const roomId = `${i}`
      // Clean up Redis data
      await Promise.all([
        redis.del(`room_${roomId}_queue`),
        redis.del(`room_${roomId}_now_playing`),
        redis.del(`room_${roomId}_playback`),
        redis.del(`room_${roomId}_current_time`),
        redis.set(`room_${roomId}_off_status`, 'true')
      ])

      // Emit events for socket service to handle
      roomEventEmitter.emit('queue_updated', { roomId, queue: [] })
      roomEventEmitter.emit('videos_turned_off', { roomId })
      roomEventEmitter.emit('now_playing', { roomId, nowPlaying: null })
      roomEventEmitter.emit('playback_status', { roomId, playbackStatus: 'stopped' })
      roomEventEmitter.emit('current_time', { roomId, currentTime: 0 })
      roomEventEmitter.emit('off_status', { roomId, offStatus: 'false' })

      // set status in redis
      await redis.set(`room_${roomId}_off_status`, 'false')
    }

    return true
  }
  async getRoomStatus(roomId: string) {
    const roomStatus = await redis.get(`room_${roomId}_off_status`)
    return roomStatus
  }

  async setRoomStatus(roomId: string, status: string) {
    await redis.set(`room_${roomId}_off_status`, status)
  }
}

export const roomServices = new RoomServices()
