import { acquireBoardGate } from './boardGameGate'
import { RoomScheduleStatus, RoomType } from '~/constants/enum'
import { ObjectId } from 'mongodb'
import type { FNBOrder } from '~/models/schemas/FNB.schema'
import { ErrorWithStatus } from '~/models/Error'
import database from './database.service'
import { applyFnbOrderInventoryBatch } from './fnbOrderInventory.service'

export interface BoardPending {
  _id: string
  scheduleId: ObjectId
  roomId: ObjectId
  code: string
  scope: string
  digest: string
  createdAt: Date
  status: 'reserving' | 'pending' | 'served' | 'cancelled'
  cancelledAt?: Date
  cancelledBy?: string
  servedAt?: Date
  servedBy?: string
  cart: FNBOrder
  roomName: string
  items: Array<{ itemId: string; name: string; quantity: number; price: number; note?: string }>
  itemDeltas: Array<{ itemId: string; delta: number }>
  totalAmount: number
}

// The durable notification is the pending order. Only the existing fnb_orders
// append, identified by this same _id, is billable.
export const boardPending = () => database.getCollection<BoardPending>('board_fnb_notifications')
export const hasBoardPending = async (id: ObjectId) =>
  Boolean(
    await boardPending().findOne({
      scheduleId: id,
      status: { $in: ['reserving', 'pending'] }
    })
  )

export function boardEvent(order: BoardPending) {
  const roomScheduleId = String(order.scheduleId)
  return {
    type: 'new_order' as const,
    roomId: order.code,
    notificationId: order._id,
    operationalEventId: order._id,
    message: 'Đơn hàng mới từ ' + order.roomName,
    timestamp: order.createdAt.getTime(),
    orderData: {
      boardRoomCode: order.code,
      roomId: order.code,
      notificationId: order._id,
      orderId: order._id,
      roomScheduleId,
      itemDeltas: order.itemDeltas,
      cart: order.cart,
      items: order.items,
      totalAmount: order.totalAmount,
      customerInfo: { roomName: order.roomName, roomScheduleId },
      createdAt: order.createdAt.toISOString()
    }
  }
}

export async function reserveBoardOrder(
  order: BoardPending,
  batch: Parameters<typeof applyFnbOrderInventoryBatch>[0],
  check: () => Promise<void>
) {
  const collection = boardPending()
  await database.withTransaction(async (session) => {
    await check()
    await collection.insertOne(order, { session })
    try {
      await applyFnbOrderInventoryBatch(batch, session)
    } catch (error) {
      // On standalone Mongo only a definite, compensated rejection may be retried.
      // Unknown writes remain reserving and block checkout until reconciled.
      if (!session && error instanceof ErrorWithStatus && error.status === 400)
        await collection.deleteOne({ _id: order._id, status: 'reserving' })
      throw error
    }
    try {
      await check()
    } catch (error) {
      if (!session) {
        await applyFnbOrderInventoryBatch(batch.map((change) => ({ ...change, delta: -change.delta })))
        await collection.deleteOne({ _id: order._id, status: 'reserving' })
      }
      throw error
    }
    const result = await collection.updateOne(
      { _id: order._id, status: 'reserving' },
      { $set: { status: 'pending' } },
      { session }
    )
    if (!result.matchedCount) throw new Error('BOARD_PENDING_WRITE_UNCERTAIN')
  })
}

// Only the unserved reservation can be reversed. A partial serve must finish its
// movement log instead of also returning the inventory.
export async function cancelBoardOrder(code: string, id: string, actor: string) {
  const filter = { _id: id, code }
  const found = await boardPending().findOne(filter)
  const conflict = () =>
    new ErrorWithStatus({ status: 409, message: 'Đơn đã được xử lý hoặc không còn thuộc bàn này.' })
  if (!found) throw conflict()
  const gate = await acquireBoardGate(String(found.scheduleId), 'cancel')
  try {
    const order = await boardPending().findOne(filter)
    if (order?.status === 'cancelled') return
    if (!order || order.status !== 'pending') throw conflict()
    const { scheduleId, roomId } = order
    if (
      !(await database.roomSchedule.findOne({
        _id: scheduleId,
        roomId,
        status: RoomScheduleStatus.InUse,
        roomType: RoomType.BoardGame
      })) ||
      !(await database.rooms.findOne({ _id: roomId, roomId: Number(code), roomType: RoomType.BoardGame })) ||
      (await database.bills.findOne({ scheduleId })) ||
      (await database.fnbOrder.findOne({ roomScheduleId: scheduleId, appliedOrderIds: id })) ||
      (await database.fnbSalesMovements.findOne({ orderRef: id }))
    )
      throw conflict()
    const returns = order.itemDeltas.map(({ itemId, delta }) => ({
      itemId,
      delta: -delta,
      isVariant: true,
      item: { name: itemId, inventory: true }
    }))
    await gate.write(() =>
      database.withTransaction(async (session) => {
        await applyFnbOrderInventoryBatch(returns, session)
        const result = await boardPending().updateOne(
          { ...filter, status: 'pending' },
          { $set: { status: 'cancelled', cancelledBy: actor, cancelledAt: new Date() } },
          { session }
        )
        if (!result.matchedCount) throw new Error('BOARD_CANCEL_UNCERTAIN')
      })
    )
  } finally {
    await gate()
  }
}
