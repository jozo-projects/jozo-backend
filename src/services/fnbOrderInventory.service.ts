import { ClientSession, ObjectId } from 'mongodb'
import databaseService from './database.service'
import { ErrorWithStatus } from '~/models/Error'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'

/** Apply an order quantity delta against the current stock, never a previously read snapshot. */
export async function applyFnbOrderInventoryDelta(itemId: string, delta: number, isVariant: boolean, name: string, session?: ClientSession) {
  if (!delta) return
  const collection = isVariant ? databaseService.getCollection('fnb_menu_item') : databaseService.fnbMenu
  const result = await collection.updateOne(
    { _id: new ObjectId(itemId), ...(delta > 0 ? { 'inventory.quantity': { $gte: delta } } : {}) },
    { $inc: { 'inventory.quantity': -delta }, $set: { 'inventory.lastUpdated': new Date(), updatedAt: new Date() } },
    ...(session ? [{session}] : [])
  )
  if (!result.matchedCount) {
    throw new ErrorWithStatus({ message: `Not enough inventory for item ${name}`, status: HTTP_STATUS_CODE.BAD_REQUEST })
  }
}

type InventoryChange = { itemId: string; delta: number; item: any; isVariant: boolean }

/** Reserve before returns so a concurrent consumer cannot spend a return being undone. */
export async function applyFnbOrderInventoryBatch(changes: InventoryChange[], session?: ClientSession) {
  const applied: InventoryChange[] = []
  try {
    for (const change of [...changes].sort((a, b) => b.delta - a.delta)) {
      if (!change.item.inventory || !change.delta) continue
      await applyFnbOrderInventoryDelta(change.itemId, change.delta, change.isVariant, change.item.name, session)
      applied.push(change)
    }
  } catch (error) {
    if (session) throw error // transaction rollback owns compensation
    const failures: unknown[] = []
    for (const change of applied.reverse()) {
      try {
        await applyFnbOrderInventoryDelta(change.itemId, -change.delta, change.isVariant, change.item.name)
      } catch (rollbackError) { failures.push(rollbackError) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Inventory reservation and compensation failed')
    throw error
  }
}
