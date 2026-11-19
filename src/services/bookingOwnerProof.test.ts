import { createBookingOwnerProof, verifyBookingOwnerProof } from './bookingOwnerProof'

test('owner proof is random, stored only as a digest, and bound to the booking', () => {
  const first = createBookingOwnerProof('booking-a')
  const second = createBookingOwnerProof('booking-a')
  expect(first.token).not.toBe(second.token)
  expect(first.digest).not.toContain(first.token)
  expect(verifyBookingOwnerProof('booking-a', first.token, first.digest)).toBe(true)
  expect(verifyBookingOwnerProof('booking-b', first.token, first.digest)).toBe(false)
  expect(verifyBookingOwnerProof('booking-a', second.token, first.digest)).toBe(false)
  expect(verifyBookingOwnerProof('booking-a', '1234', first.digest)).toBe(false)
  expect(verifyBookingOwnerProof('booking-a', first.token, 'bad')).toBe(false)
})
