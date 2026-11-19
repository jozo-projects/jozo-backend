import { prepareEvent } from './eventBooking'

const file = (buffer: Buffer, mimetype = 'image/png') => ({ buffer, mimetype, size: buffer.length }) as Express.Multer.File
const png = Buffer.from('89504e470d0a1a0a00000000', 'hex')

test('validates event ID, consent, file count, size and actual image signatures before persistence', () => {
  expect(() => prepareEvent('short', true, [])).toThrow()
  expect(() => prepareEvent('abcdefghijk', false, [file(png)])).toThrow()
  expect(() => prepareEvent('abcdefghijk', true, Array(11).fill(file(png)))).toThrow()
  expect(() => prepareEvent('abcdefghijk', true, [file(Buffer.from('not an image'))])).toThrow()
  expect(() => prepareEvent('abcdefghijk', true, [file(Buffer.alloc(1024 * 1024 + 1))])).toThrow()
  expect(prepareEvent('abcdefghijk', true, [file(png)]).photos).toHaveLength(1)
})
