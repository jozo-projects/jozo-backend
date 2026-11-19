import { validEndpoint, validProof, publicAddress, getPushConfig } from './shiftReminderPush'

test('requires canonical 32-byte proof', () => {
  expect(validProof(Buffer.alloc(32, 1).toString('base64url'))).toBe(true)
  for (const value of ['', 'a'.repeat(42), 'a'.repeat(44), 'a'.repeat(43), null]) expect(validProof(value)).toBe(false)
})
test('restricts endpoints to HTTPS push providers without credentials, ports or fragments', () => {
  expect(validEndpoint('https://fcm.googleapis.com/fcm/send/token')).toBe(true)
  for (const value of ['http://fcm.googleapis.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x', 'https://user@fcm.googleapis.com/x', 'https://fcm.googleapis.com:444/x', 'https://fcm.googleapis.com/x#fragment', 'https://fcm.googleapis.com/' + 'x'.repeat(2048)]) expect(validEndpoint(value)).toBe(false)
})
test('rejects private, loopback and reserved DNS answers', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1']) expect(publicAddress(ip)).toBe(false)
  expect(publicAddress('8.8.8.8')).toBe(true)
})
test('rejects deprecated 6to4 relay addresses in DNS responses', () => {
  expect(publicAddress('192.88.99.1')).toBe(false)
  expect(publicAddress('192.88.99.255')).toBe(false)
  expect(publicAddress('192.88.98.1')).toBe(true)
})
test('missing VAPID configuration is disabled', () => expect(getPushConfig({})).toBeNull())

import { createECDH, randomBytes } from 'crypto'
import { sendShiftReminderPush, validSubscription, bindPush } from './shiftReminderPush'

test('validates subscription keys and bounds', () => {
  const ec = createECDH('prime256v1'); ec.generateKeys()
  const s = { endpoint: 'https://web.push.apple.com/token', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
  expect(validSubscription(s)).toBe(true)
  expect(validSubscription({ ...s, keys: { ...s.keys, p256dh: Buffer.alloc(65).toString('base64url') } })).toBe(false)
  expect(validSubscription({ ...s, keys: { ...s.keys, auth: 'x'.repeat(10000) } })).toBe(false)
})

test('binding is disabled without touching the store', async () => {
  const collection = jest.fn()
  const proof = randomBytes(32).toString('base64url')
  const subscription = { endpoint: 'https://web.push.apple.com/token', keys: { p256dh: '', auth: '' } }
  await expect(bindPush({ collection } as any, 'owner', subscription, proof)).rejects.toThrow('PUSH_NOT_READY')
  expect(collection).not.toHaveBeenCalled()
})

test('delivery is disabled even with configured transport', async () => {
  const collection = jest.fn()
  const sender = { sendNotification: jest.fn() }
  const config = { subject: 'mailto:test@example.com', publicKey: 'public', privateKey: 'private' }
  await sendShiftReminderPush({ collection } as any, 'owner', 'title', 'body', {}, sender, config)
  expect(sender.sendNotification).not.toHaveBeenCalled()
  expect(collection).not.toHaveBeenCalled()
})

import dns from 'dns'
import { pushAgent } from './shiftReminderPush'

test('HTTPS connection lookup rejects mixed public/private DNS answers and pins a checked public address', () => {
  const resolve = jest.spyOn(dns, 'lookup')
  try {
    resolve.mockImplementation(((_host: any, _options: any, callback: any) => callback(null, [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }])) as any)
    const callback = jest.fn()
    ;(pushAgent.options.lookup as any)('fcm.googleapis.com', {}, callback)
    expect(callback).toHaveBeenCalledWith(expect.any(Error))
    resolve.mockImplementation(((_host: any, _options: any, callback: any) => callback(null, [{ address: '8.8.8.8', family: 4 }])) as any)
    callback.mockClear()
    ;(pushAgent.options.lookup as any)('fcm.googleapis.com', {}, callback)
    expect(callback).toHaveBeenCalledWith(null, '8.8.8.8', 4)
  } finally { resolve.mockRestore() }
})

test('WebKit Apple wildcard is DNS-label bounded and canonical', () => {
  for (const host of ['web.push.apple.com', 'a1.push.apple.com', 'a.b.push.apple.com']) expect(validEndpoint(`https://${host}/token`)).toBe(true)
  for (const host of ['push.apple.com', 'evilpush.apple.com', 'web.push.apple.com.evil.test', '-bad.push.apple.com', 'a..push.apple.com', 'web.push.apple.com.']) expect(validEndpoint(`https://${host}/token`)).toBe(false)
})
