import { resolveBookingActivity } from './bookingActivity'

describe('booking activity compatibility', () => {
  it('identifies board_game independently of legacy karaoke note tags', () => {
    expect(resolveBookingActivity('board_game')).toBe('board-game')
    expect(resolveBookingActivity('BOARD_GAME', 'board-game', '[Nintendo Switch]')).toBe('board-game')
  })
  it('rejects mismatched board-game and karaoke/Nintendo activities', () => {
    expect(() => resolveBookingActivity('board_game', 'nintendo-switch')).toThrow()
    expect(() => resolveBookingActivity('board_game', 'music-box')).toThrow()
    expect(() => resolveBookingActivity('Small', 'board-game')).toThrow()
    expect(() => resolveBookingActivity('Dorm', 'board-game')).toThrow()
  })
  it('always treats Dorm as Nintendo', () => {
    expect(resolveBookingActivity('Dorm', 'music-box', '[Music Box]')).toBe('nintendo-switch')
  })
  it('preserves the combined singing and game selection', () => {
    expect(resolveBookingActivity('Small', 'music-box-and-nintendo-switch')).toBe('music-box-and-nintendo-switch')
  })
  it('uses explicit selections for new bookings', () => {
    expect(resolveBookingActivity('Small', 'nintendo-switch')).toBe('nintendo-switch')
    expect(resolveBookingActivity('Small', 'music-box')).toBe('music-box')
  })
  it('recognizes legacy note tags without guessing unknown records', () => {
    expect(resolveBookingActivity('Small', undefined, 'Booking by A | [Nintendo Switch]')).toBe('nintendo-switch')
    expect(resolveBookingActivity('Small', undefined, '[Music Box]')).toBe('music-box')
    expect(resolveBookingActivity('Small')).toBeUndefined()
  })
  it('rejects unsupported explicit activity values', () => {
    expect(() => resolveBookingActivity('Small', 'other')).toThrow()
  })
})
