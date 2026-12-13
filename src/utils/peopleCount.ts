import { ErrorWithStatus } from '~/models/Error'

/** Optional for legacy callers/records; never turn unknown into zero. Accept digit strings for multipart. */
export function parsePeopleCount(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const count = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
    throw new ErrorWithStatus({ status: 400, message: 'Số người phải là số nguyên dương' })
  }
  return count
}
