export type BookingActivity = 'nintendo-switch' | 'music-box' | 'music-box-and-nintendo-switch' | 'board-game'

// Missing historical data stays unknown; a room capability is not a booking selection.
export function resolveBookingActivity(roomType: string, activity?: unknown, note?: string): BookingActivity | undefined {
  if (roomType.trim().toLowerCase() === 'board_game') {
    if (activity !== undefined && activity !== null && activity !== '' && activity !== 'board-game') throw new Error('Invalid board-game activity')
    return 'board-game'
  }
  if (activity !== undefined && activity !== null && activity !== '' && activity !== 'nintendo-switch' && activity !== 'music-box' && activity !== 'music-box-and-nintendo-switch') {
    throw new Error('Invalid booking activity')
  }
  if (roomType.toLowerCase() === 'dorm') return 'nintendo-switch'
  if (activity === 'nintendo-switch' || activity === 'music-box' || activity === 'music-box-and-nintendo-switch') return activity
  if (/\[Nintendo Switch\]/i.test(note || '')) return 'nintendo-switch'
  if (/\[Music Box\]/i.test(note || '')) return 'music-box'
  return undefined
}
