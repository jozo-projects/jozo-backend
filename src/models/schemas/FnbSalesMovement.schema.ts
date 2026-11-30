import { ObjectId } from 'mongodb'

export type FnbSalesSource = 'karaoke' | 'coffee' | 'retail' | 'membership' | 'quiz'

export interface IFnbSalesMovement {
  _id?: ObjectId | string
  itemId: ObjectId
  delta: number
  source: FnbSalesSource
  sourceId: ObjectId
  orderRef?: string
  createdBy?: string
  createdAt: Date
}
