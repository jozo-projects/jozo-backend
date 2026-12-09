import { Readable } from 'stream'
import { uploadTvRelease, UploadProgress } from './tvReleaseUpload.service'
const transport = jest.fn()
jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3')
  return {
    ...actual,
    S3Client: class extends actual.S3Client {
      constructor(options: any) {
        super({ ...options, requestHandler: { handle: transport } })
      }
    }
  }
})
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
test('real AWS SDK signs/serializes and streams exact bytes through an isolated substituted HTTP handler (no R2 request)', async () => {
  const env = { ...process.env },
    originalFetch = global.fetch
  const bytes = Buffer.alloc(200000, 3),
    events: UploadProgress[] = []
  try {
    Object.assign(process.env, {
      JOZO_CONTROL_SIGNING_CERT_SHA256: 'a'.repeat(64),
      JOZO_TV_R2_ENDPOINT: 'https://123abc.r2.cloudflarestorage.com',
      JOZO_TV_R2_BUCKET: 'jozo-tv-releases',
      JOZO_TV_R2_ACCESS_KEY_ID: 'fixture',
      JOZO_TV_R2_SECRET_ACCESS_KEY: 'fixture',
      JOZO_TV_R2_PUBLIC_BASE_URL: 'https://tv-updates.jozo.com.vn',
      JOZO_TV_APKSIGNER: 'fixture-apksigner',
      JOZO_TV_AAPT: 'fixture-aapt'
    })
    transport.mockImplementation(async (request: any) => {
      expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /)
      expect(Number(request.headers['content-length'])).toBe(bytes.length)
      const chunks: Buffer[] = []
      for await (const chunk of request.body) chunks.push(chunk)
      expect(Buffer.concat(chunks)).toEqual(bytes)
      return { response: { statusCode: 200, headers: {}, body: Readable.from([]) } }
    })
    global.fetch = jest.fn(async () => new Response(bytes)) as any
    await uploadTvRelease(bytes, 'control', async (event) => {
      events.push(event)
    })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(events.filter((e) => e.stage === 'uploading').map((e) => e.progress)).toEqual([0, 32, 65, 98, 99, 100])
    expect(events.at(-1)).toMatchObject({ stage: 'verifying', progress: 100 })
  } finally {
    process.env = env
    global.fetch = originalFetch
  }
})
