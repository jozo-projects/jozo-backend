import { Db, ObjectId } from 'mongodb'

type Item = { menuItemId: string; name: string; quantity: number }
type Claim = { token: ObjectId; items: Item[]; actor: string; createdAt: Date; state: 'active' | 'compensating' }

function group(items: Item[]) {
  if (!items.length) throw new Error('INVALID_REWARD')
  const grouped = new Map<string, number>()
  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) throw new Error('INVALID_REWARD')
    const itemId = new ObjectId(item.menuItemId).toHexString()
    const quantity = (grouped.get(itemId) ?? 0) + item.quantity
    if (!Number.isSafeInteger(quantity)) throw new Error('INVALID_REWARD')
    grouped.set(itemId, quantity)
  }
  return grouped
}

// Deterministic upsert alone is not enough: reject a conflicting existing document.
async function movement(db: Pick<Db, 'collection'>, id: ObjectId, claim: Claim, itemId: string, quantity: number, reversal = false) {
  const collection = db.collection<any>('fnb_sales_movements')
  const _id = `quiz:${claim.token.toHexString()}:${itemId}${reversal ? ':reverse' : ''}`
  const doc = { itemId: new ObjectId(itemId), delta: reversal ? -quantity : quantity, source: 'quiz', sourceId: id, createdBy: claim.actor, createdAt: claim.createdAt }
  try { await collection.updateOne({ _id }, { $setOnInsert: doc }, { upsert: true }) }
  catch (error) { if ((error as { code?: number }).code !== 11000) throw error }
  if (!(await collection.findOne({ _id, ...doc }))) throw new Error('MOVEMENT_CONFLICT')
}

// Experimental only: other stock, schedule and checkout writers do not yet coordinate.
export async function fulfillQuizStock(db: Pick<Db, 'collection'>, id: ObjectId, items: Item[], actor: string, afterItem?: () => Promise<void>) {
  const schedules = db.collection<any>('room_schedules')
  const menu = db.collection<any>('fnb_menu_item')
  const grouped = group(items)
  const attemptId = id.toHexString()
  await schedules.updateOne({ _id: id, status: 'in use', quizGift: null, quizStockClaim: null }, { $set: { quizStockClaim: { token: new ObjectId(), items, actor, createdAt: new Date(), state: 'active' } } })
  const schedule = await schedules.findOne({ _id: id })
  if (schedule?.quizGift?.attemptId === attemptId) {
    if (JSON.stringify(schedule.quizGift.items) !== JSON.stringify(items)) throw new Error('CLAIM_CONFLICT')
    return schedule.quizGift
  }
  const claim: Claim = schedule?.quizStockClaim
  if (!claim?.token || claim.state !== 'active' || JSON.stringify(claim.items) !== JSON.stringify(items)) throw new Error('CLAIM_CONFLICT')
  const marker = `quizStockMarkers.${claim.token.toHexString()}`
  for (const [itemId, quantity] of grouped) {
    const product = await menu.findOne({ _id: new ObjectId(itemId) })
    const mark = product?.quizStockMarkers?.[claim.token.toHexString()]
    if (mark === quantity) continue
    if (mark !== undefined) throw new Error('CLAIM_CONFLICT')
    if (!product || product.isActive === false || product.hasVariant === true || !(product.inventory?.quantity >= quantity)) throw new Error('INSUFFICIENT_STOCK')
  }
  for (const [itemId, quantity] of grouped) {
    const productId = new ObjectId(itemId)
    await menu.updateOne({ _id: productId, [marker]: { $exists: false }, isActive: { $ne: false }, hasVariant: { $ne: true }, 'inventory.quantity': { $gte: quantity } }, { $inc: { 'inventory.quantity': -quantity }, $set: { [marker]: quantity, 'inventory.lastUpdated': claim.createdAt, updatedAt: claim.createdAt } })
    const product = await menu.findOne({ _id: productId }, { projection: { [marker]: 1 } })
    const mark = product?.quizStockMarkers?.[claim.token.toHexString()]
    if (mark !== quantity) throw new Error(mark === undefined ? 'INSUFFICIENT_STOCK' : 'CLAIM_CONFLICT')
    await movement(db, id, claim, itemId, quantity)
    if (afterItem) await afterItem()
  }
  const gift = { attemptId, claimToken: claim.token, items: claim.items, confirmedBy: claim.actor, confirmedAt: claim.createdAt }
  await schedules.updateOne({ _id: id, quizGift: null, 'quizStockClaim.token': claim.token, 'quizStockClaim.state': 'active' }, { $set: { quizGift: gift }, $unset: { quizStockClaim: '' } })
  const completed = await schedules.findOne({ _id: id })
  if (!completed?.quizGift?.claimToken?.equals(claim.token)) throw new Error('CLAIM_CONFLICT')
  return completed.quizGift
}

// Explicit abort; retry this same operation after any error. Tombstones fence even
// already-running fulfill calls. Never delete them while a stale worker may run.
export async function compensateQuizStock(db: Pick<Db, 'collection'>, id: ObjectId, token: ObjectId) {
  const schedules = db.collection<any>('room_schedules')
  const menu = db.collection<any>('fnb_menu_item')
  const schedule = await schedules.findOne({ _id: id })
  const claim: Claim = schedule?.quizStockClaim
  if (!claim && !schedule?.quizGift && schedule?.quizStockLastCompensation?.equals(token)) return
  if (!claim?.token?.equals(token) || schedule.quizGift) throw new Error('CLAIM_CONFLICT')
  const transition = await schedules.updateOne({ _id: id, quizGift: null, 'quizStockClaim.token': claim.token, 'quizStockClaim.state': { $in: ['active', 'compensating'] } }, { $set: { 'quizStockClaim.state': 'compensating' } })
  if (!transition.matchedCount) throw new Error('CLAIM_CONFLICT')
  const marker = `quizStockMarkers.${claim.token.toHexString()}`
  for (const [itemId, quantity] of group(claim.items)) {
    const productId = new ObjectId(itemId)
    // A tombstone is installed even for a line not yet deducted, fencing stale workers.
    await menu.updateOne({ _id: productId, [marker]: quantity }, { $inc: { 'inventory.quantity': quantity }, $set: { [marker]: 'refunded', 'inventory.lastUpdated': new Date(), updatedAt: new Date() } })
    await menu.updateOne({ _id: productId, [marker]: { $exists: false } }, { $set: { [marker]: 'skipped' } })
    const product = await menu.findOne({ _id: productId }, { projection: { [marker]: 1 } })
    const mark = product?.quizStockMarkers?.[claim.token.toHexString()]
    if (mark === 'refunded') {
      await movement(db, id, claim, itemId, quantity)
      await movement(db, id, claim, itemId, quantity, true)
    } else if (mark !== 'skipped') throw new Error('COMPENSATION_BLOCKED')
  }
  await schedules.updateOne({ _id: id, quizGift: null, 'quizStockClaim.token': claim.token, 'quizStockClaim.state': 'compensating' }, { $set: { quizStockLastCompensation: claim.token }, $unset: { quizStockClaim: '' } })
}
