import { uploadTvRelease, UploadProgress } from './tvReleaseUpload.service'
const send = jest.fn()
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = send
    destroy() {}
  },
  PutObjectCommand: class {
    constructor(public input: any) {}
  }
}))
jest.mock('child_process', () => ({
  execFile: (_file: string, args: string[], _options: any, callback: any) =>
    callback(null, {
      stdout:
        args[0] === 'verify'
          ? `Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}\n`
          : "package: name='vn.jozo.control' versionCode='9' versionName='1'",
      stderr: ''
    })
}))
const env = { ...process.env },
  originalFetch = global.fetch
beforeEach(() => {
  Object.assign(process.env, {
    JOZO_CONTROL_SIGNING_CERT_SHA256: 'a'.repeat(64),
    JOZO_TV_R2_ENDPOINT: 'https://123abc.r2.cloudflarestorage.com',
    JOZO_TV_R2_BUCKET: 'jozo-tv-releases',
    JOZO_TV_R2_ACCESS_KEY_ID: 'test',
    JOZO_TV_R2_SECRET_ACCESS_KEY: 'test',
    JOZO_TV_R2_PUBLIC_BASE_URL: 'https://tv-updates.jozo.com.vn',
    JOZO_TV_APKSIGNER: 'fixture-apksigner',
    JOZO_TV_AAPT: 'fixture-aapt'
  })
  send.mockReset()
})
afterEach(() => {
  process.env = { ...env }
  global.fetch = originalFetch
})
test('counts actual stream consumption and verified download bytes, awaits callbacks; 100 only after send/checksum resolves (Android/R2 substituted)', async () => {
  const bytes = Buffer.alloc(160000, 7),
    events: UploadProgress[] = []
  let sent = false
  send.mockImplementation(async (command: any) => {
    expect(command.input.ContentLength).toBe(bytes.length)
    const chunks: Buffer[] = []
    for await (const chunk of command.input.Body) chunks.push(chunk)
    expect(Buffer.concat(chunks)).toEqual(bytes)
    expect(events.filter((e) => e.stage === 'uploading').every((e) => e.progress !== 100)).toBe(true)
    sent = true
    return {}
  })
  global.fetch = jest.fn(async () => new Response(bytes)) as any
  await uploadTvRelease(bytes, 'control', async (event) => {
    await Promise.resolve()
    if (event.stage === 'uploading' && event.progress === 100) expect(sent).toBe(true)
    events.push(event)
  })
  expect(events[0]).toMatchObject({ stage: 'validating', progress: null })
  expect(events.filter((e) => e.stage === 'uploading').length).toBeGreaterThan(2)
  for (const stage of ['uploading', 'verifying'])
    expect(events).toContainEqual(
      expect.objectContaining({ stage, progress: 100, uploadedBytes: bytes.length, totalBytes: bytes.length })
    )
})
test('missing approved cert yields specific configuration error before storage', async () => {
  delete process.env.JOZO_CONTROL_SIGNING_CERT_SHA256
  await expect(uploadTvRelease(Buffer.from('apk'), 'control')).rejects.toMatchObject({
    code: 'RELEASE_CONFIG_INVALID',
    status: 503
  })
  expect(send).not.toHaveBeenCalled()
})
test('callback failure cancels before storage, corrupt public bytes never finish verification', async () => {
  await expect(
    uploadTvRelease(Buffer.from('apk'), 'control', async () => {
      throw Error('lease lost')
    })
  ).rejects.toThrow('lease lost')
  expect(send).not.toHaveBeenCalled()
  send.mockImplementation(async (command: any) => {
    for await (const _ of command.input.Body) {
    }
  })
  global.fetch = jest.fn(async () => new Response('bad')) as any
  const events: UploadProgress[] = []
  await expect(
    uploadTvRelease(Buffer.from('apk'), 'control', async (e) => {
      events.push(e)
    })
  ).rejects.toMatchObject({ code: 'APK_VERIFY_FAILED' })
  expect(events.some((e) => e.stage === 'verifying' && e.progress === 100)).toBe(false)
})
