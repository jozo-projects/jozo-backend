import { createHash, randomBytes, timingSafeEqual } from 'crypto'

// Domain separation and booking binding prevent use of one booking's proof for another.
function digestProof(bookingId: string, token: string): Buffer {
  return createHash('sha256').update('jozo-booking-owner-v1\0').update(bookingId).update('\0').update(token).digest()
}

export function createBookingOwnerProof(bookingId: string): { token: string; digest: string } {
  const token = randomBytes(32).toString('base64url')
  return { token, digest: digestProof(bookingId, token).toString('hex') }
}

export function verifyBookingOwnerProof(bookingId: string, token: unknown, digest: unknown): boolean {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return false
  return timingSafeEqual(digestProof(bookingId, token), Buffer.from(digest, 'hex'))
}
