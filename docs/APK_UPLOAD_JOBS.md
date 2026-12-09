# APK upload jobs (TV / Control)

The existing release router mounts four admin-only routes beneath each release prefix (for Control, `/control-release`):

| Method | Relative path | Result |
| --- | --- | --- |
| POST | `/admin/upload-jobs` | JSON `{ "uploadId": "<UUID>" }`; 201 new / 200 replay; job directly, no envelope |
| POST | `/admin/upload-jobs/:uploadId/file` | multipart field `apk`, one file, <=200 MiB, no extra fields/query; 202 job after receiving bytes and durable claim; processing continues independently of HTTP |
| GET | `/admin/upload-jobs/current` | 200 most recent job (including terminal) or `null` |
| GET | `/admin/upload-jobs/:uploadId` | 200 job; 404 unknown UUID |

UUIDs normalize to lowercase. Create/file replay never launches the same job twice, even from distinct router instances. A different active job returns 409 `UPLOAD_BUSY`. HTTP errors use `{code,message}`; a processing failure is returned as a terminal job, not an HTTP polling error. Creation and reads require the existing admin access-token middleware; no device-proof or flag-off bypass.

## Public job

```ts
{
  uploadId: string,
  status: 'awaiting_file' | 'processing' | 'succeeded' | 'failed' | 'interrupted' | 'unknown',
  stage: 'receiving' | 'validating' | 'uploading' | 'verifying' | 'publishing' | 'completed' | 'failed',
  progress: number | null,
  uploadedBytes?: number,
  totalBytes?: number,
  message: string,
  code?: string,
  error?: { code: string, message: string },
  release?: { versionCode: number, versionName: string, apkUrl: string, sha256: string, sizeBytes: number },
  createdAt: string, // ISO date over JSON
  updatedAt: string
}
```

- Browser -> backend multipart transfer is measured by the browser, independently of this server job.
- Receiving/validating/publishing/completed/failed have `progress:null`, not fabricated percentages.
- Uploading counts APK bytes consumed by the R2 HTTP transport's request stream, NOT a claim that each byte was acknowledged remotely. Intermediate progress caps at 99; 100 occurs only after PutObject resolves successfully. Content-Length and precomputed SHA-256 remain supplied; automatic retry is disabled for the non-replayable stream. Send has a five-minute timeout.
- Verifying counts actual public-download body bytes. Intermediate progress caps at 99; 100 occurs only after size AND SHA-256 match. Redirects remain rejected; download has a two-minute timeout.
- Success is only after metadata publication, not merely a successful R2 upload. Percentages reset between uploading and verifying; do not treat these as a single overall percent.
- Known failures have actionable codes including `RELEASE_CONFIG_INVALID`, `APK_CERTIFICATE_MISMATCH`, `APK_SIGNATURE_VERIFICATION_FAILED`, `APK_METADATA_READ_FAILED`, `APK_PACKAGE_OR_VERSION_INVALID`, `APK_STORAGE_FAILED`, `APK_VERIFY_FAILED`, `VERSION_CONFLICT`. Error details/credentials are not exposed.

## Persistence and fencing

No new infrastructure or collection allowlist is required. Each target uses its existing `*_release_config` collection. `global.uploadJob` is authoritative for the latest operation; immutable older terminal jobs are archived at `_id:upload-job:<UUID>` BEFORE a new job can replace them. Reads/writes use primary majority read/write concern.

A single conditional write publishes current release + history entry with `uploadId` + successful job marker atomically. Lost commit acknowledgements are reconciled by reading this marker. Unconfirmed commit outcomes return `unknown` (`PUBLISH_OUTCOME_UNKNOWN`), not a retry instruction. File replay never retries an unknown job.

Awaiting-file and processing jobs have a 15-minute lease, extended by measured stage callbacks. Poll/create lazily marks expired jobs `interrupted`; process restart may therefore leave a job processing until its remaining lease expires, not immediately detect the restart. Every progress/commit write requires the same upload ID, processing status and unexpired lease. Interruption/replacement fences late publishers; it cannot cancel a remote object write already in flight. The singleton serialization also covers the backward-compatible synchronous `/admin/upload` endpoint (same success `{enabled:true,release}` and error `{message}` shape). TV and Control are isolated.

Uploaded objects can remain orphaned after rejection, interruption or verification/metadata failure. No automatic R2 deletion is attempted. Retain existing independently approved signing certificates, package identities and R2/public-origin restrictions. All backend instances must use the coordinated writer implementation before relying on cross-process exclusion; an older binary's legacy writer does not acquire this gate.

## Focused verification boundaries

Mounted route tests use disposable MongoMemoryServer plus the production restricted database adapter; publishers and most authentication are substituted. Existing auth regression exercises the actual admin middleware with synthetic JWT/user lookup. Progress tests substitute Android command output and R2/fetch; transport test uses the real AWS SDK signing/serialization with an isolated substituted HTTP handler. Existing TV fixture test exercises actual Android verification tools, with storage/download substituted. These are not production R2/device tests. The conditional Control real-APK test is skipped if its named local APK fixture is unavailable.
