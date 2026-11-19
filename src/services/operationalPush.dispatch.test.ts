import { dispatchOperationalPush, isOperationalShiftActive } from './operationalPush'

test('approved overnight snapshot contains the next Vietnam morning but not its end boundary', () => {
  const shift: any = { status: 'approved', date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift3', salarySnapshot: { hourlyShiftMap: { '22': 'shift3', '23': 'shift3', '0': 'shift3', '1': 'shift3' } } }
  expect(isOperationalShiftActive(shift, new Date('2026-11-19T18:00:00Z'))).toBe(true)
  expect(isOperationalShiftActive(shift, new Date('2026-11-19T19:00:00Z'))).toBe(false)
})

test('in-progress requires approval and cancelled never qualifies', () => {
  const shift: any = { date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift1', status: 'in-progress' }
  const now = new Date('2026-11-19T03:00:00Z')
  expect(isOperationalShiftActive(shift, now)).toBe(false)
  expect(isOperationalShiftActive({ ...shift, approvedAt: new Date() }, now)).toBe(true)
  expect(isOperationalShiftActive({ ...shift, status: 'cancelled', approvedAt: new Date() }, now)).toBe(false)
})

test('atomic event claim deduplicates recipients and repeated events', async () => {
  const admin = 'aaaaaaaaaaaaaaaaaaaaaaaa', staff = 'bbbbbbbbbbbbbbbbbbbbbbbb'
  const shift = { userId: staff, status: 'approved', date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift1' }
  const ids = new Set<string>()
  const rows = (docs: any[]) => ({ find: () => ({ limit: () => ({ toArray: async () => docs }) }) })
  const db: any = { collection: (name: string) => name === 'operational_push_claims' ? { insertOne: async (doc: any) => { if (ids.has(doc._id)) throw { code: 11000 }; ids.add(doc._id) } } : name === 'users' ? { find: (query: any) => rows(query.role === 'admin' ? [{ _id: admin }] : [{ _id: staff }]).find() } : rows([shift, shift]) }
  const send: any = jest.fn().mockResolvedValue('accepted')
  const sender: any = { sendNotification: jest.fn() }, config: any = {}
  const event = { id: 'support:1', at: new Date('2026-11-19T03:00:00Z') }
  await Promise.all([dispatchOperationalPush(db, event, send, sender, config), dispatchOperationalPush(db, event, send, sender, config)])
  expect(send.mock.calls.map((x: any[]) => x[1]).sort()).toEqual([admin, staff])
})

test('custom overnight override includes start and excludes end', () => {
  const shift: any = { status: 'approved', date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift1', customStartTime: '23:30', customEndTime: '01:00' }
  expect(isOperationalShiftActive(shift, new Date('2026-11-19T16:30:00Z'))).toBe(true)
  expect(isOperationalShiftActive(shift, new Date('2026-11-19T18:00:00Z'))).toBe(false)
})

test('admin fallback survives schedule lookup failure and a failed recipient does not prevent others', async () => {
  const admins = ['aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb']
  const db: any = { collection: (name: string) => name === 'operational_push_claims' ? { insertOne: async () => ({}) } : { find: () => ({ limit: () => ({ toArray: async () => { if (name === 'employee_schedules') throw new Error('unavailable'); return admins.map(_id => ({ _id })) } }) }) } }
  const send: any = jest.fn().mockRejectedValueOnce(new Error('sender failed')).mockResolvedValue('accepted')
  const log = jest.spyOn(console, 'error').mockImplementation(() => {})
  await dispatchOperationalPush(db, { id: 'support:fallback', at: new Date() }, send, {} as any, {} as any)
  expect(send.mock.calls.map((x: any[]) => x[1])).toEqual(admins)
  log.mockRestore()
})

test('role lookup failure excludes scheduled candidates while still notifying admins', async () => {
  const admin = 'aaaaaaaaaaaaaaaaaaaaaaaa', staff = 'bbbbbbbbbbbbbbbbbbbbbbbb'
  const shift = { userId: staff, status: 'approved', date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift1' }
  const db: any = { collection: (name: string) => name === 'operational_push_claims' ? { insertOne: async () => ({}) } : {
    find: (query: any) => ({ limit: () => ({ toArray: async () => {
      if (name === 'employee_schedules') return [shift]
      if (query.role === 'admin') return [{ _id: admin }]
      throw new Error('role lookup unavailable')
    } }) })
  } }
  const send: any = jest.fn().mockResolvedValue('accepted')
  const log = jest.spyOn(console, 'error').mockImplementation(() => {})
  try {
    await dispatchOperationalPush(db, { id: 'support:role-fallback', at: new Date('2026-11-19T03:00:00Z') }, send, {} as any, {} as any)
    expect(send.mock.calls.map((call: any[]) => call[1])).toEqual([admin])
    expect(log).toHaveBeenCalledWith('Operational push staff role lookup failed; notifying admins', expect.any(Error))
  } finally { log.mockRestore() }
})
