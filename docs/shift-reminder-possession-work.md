# Web Push possession integration — runtime disabled

Updated 2026-11-16. This is implementation evidence, not activation/security approval.
Affected repositories: `be-ezinn` and `/Users/quangdo/jozo-admin`. Existing unrelated dirty work was preserved. Read workspace and frontend AGENTS instructions; no backend AGENTS file was present.

## Analysis and implementation

The previous core encrypted a possession nonce but was not wired to HTTP. The frontend still used legacy PUT. Implemented authenticated challenge/confirmation handlers and replaced the frontend PUT flow. Kept production registration and sender fail-closed because independent Mongo, HTTP socket and real iOS/browser delivery evidence is unavailable.

- POST `/shift-reminders/me/push/challenge`: exact `{subscription, proof, requestId}`.
- POST `/shift-reminders/me/push/confirm`: exact `{endpoint, proof, requestId, nonce}`.
- Management access-token middleware verifies JWT type and current account role, then hashes the verified bearer into server-only response locals. Caller-supplied identity/session fields are rejected. Confirmation binds that session, owner, endpoint, proof, request and nonce in the existing atomic majority write.
- Both handlers are mounted, but the production router has a null protocol dependency and returns 503. Tests explicitly inject a protocol. `pushStatus` still returns configured=false; legacy PUT and scheduler push remain disabled. VAPID configuration alone cannot enable anything.
- Shared Mongo rolling-window quotas charge per user, hashed socket-peer IP and globally before challenge/confirm work. Challenge budgets: 5/30/300 per 60 seconds; confirmation: 30/120/3000. Database `$$NOW`, atomic counters and majority writes; errors and index failures fail closed. Forwarded headers cannot reset IP quotas. A reverse proxy shares the peer-IP budget; review sizing before activation.
- Pending records have a 24-hour cleanup TTL, removed atomically on confirmation. Challenge expiration remains 60 seconds and is enforced in the confirmation mutation independently of TTL timing. Quota index cleanup is one hour after the window ends. Index creation is lazy before the first enabled request; nothing was migrated in this session.
- Apple endpoints accept DNS-label-bounded `*.push.apple.com` per https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/ . Canonical HTTPS, credentials/port/fragment rejection, public-address filtering and DNS pinning remain enforced. Suffix lookalikes and malformed labels are tested.
- Frontend arms the exact active worker via a MessageChannel acknowledgement before sending HTTP. Worker stores a short-lived request/endpoint/scope/initiating-client binding; nonce is never persisted. Worker displays a generic verification notification before delivering the nonce to that one client. It never broadcasts proof, uses payload text as notification content, or follows payload URLs.
- Page verifies worker object, origin, endpoint, request, expiry, session token and account epoch before confirmation. Each opt-in retires older attempts across tabs. Subscription rotation is required for existing subscriptions; local gate opens only after confirmation and repeated lifecycle checks. Logout/cancellation clears local gate and pending binding; failed/late attempts use captured credentials and proof for scoped DELETE. Notification click on the verification notification only closes it.

## Modified files in this continuation

Backend:
- `src/routes/roomDeviceAuthorization.routes.ts`: verified session hash after management authorization.
- `src/routes/shiftReminder.routes.ts`: mount gated possession routes.
- `src/routes/shiftPush.routes.ts`, `.test.ts`, `shiftPush.socket.test.ts`: handlers, socket-free JWT/middleware tests, actual socket smoke test.
- `src/services/database.service.ts`: permit quota collection in reminder store.
- `src/services/shiftReminderPush.ts`, `.test.ts`: Apple wildcard and policy tests.
- `src/services/shiftReminderPossession.ts`, `.unit.test.ts`: pending cleanup TTL lifecycle.
- `src/services/shiftReminderPushQuota.ts`, `.test.ts`, `.mongo.test.ts`: shared quotas and focused validation.
- This handoff.

Frontend:
- `src/services/shift-push.ts`, `.test.ts`: challenge/confirmation and lifecycle handling.
- `public/shift-reminder-sw.js`: visible challenge, private client routing.
- `src/services/shift-push-worker.test.ts`: worker execution tests.
- `docs/shift-push.md`: continuation note.

## Commands and results

Inspection: `rg --files`, `find ... -name AGENTS.md` excluding dependencies/Git, `cat`, `rg`, both repositories' `git status --short`, `git diff --stat`, `git diff --check`. No full build/typecheck/lint, installation, env-file changes, commit, push or deployment.

Backend focused tests:
```
./node_modules/.bin/jest --runInBand --runTestsByPath src/services/shiftReminderPushQuota.test.ts src/routes/shiftPush.routes.test.ts src/services/shiftReminderPossession.unit.test.ts src/services/shiftReminderPush.test.ts src/jobs/shiftReminderScheduler.push.test.ts
```
21 tests across 5 suites. Includes real web-push encryption/decryption, authenticated route middleware without sockets, quota fail-closed behavior, DNS policy and disabled delivery. Scheduler logs `in-app failed` intentionally in its failure fixture.

Frontend focused tests (run from jozo-admin):
```
./node_modules/.bin/vitest run src/services/shift-push.test.ts src/services/shift-push-worker.test.ts src/hooks/useLogout.push.test.ts src/utils/http.push.test.ts src/components/modules/ShiftPushSettings.test.ts
```
30 tests across 5 files. Worker tests execute the actual JS in a VM with browser APIs mocked; these are not real browser/iOS tests.

Independent runtime attempts:
```
./node_modules/.bin/jest --runInBand --runTestsByPath src/services/shiftReminderPossession.test.ts
./node_modules/.bin/jest --runInBand --runTestsByPath src/services/shiftReminderPushQuota.mongo.test.ts
./node_modules/.bin/jest --runInBand --runTestsByPath src/routes/shiftPush.socket.test.ts
```
Possession Mongo suite: 6 tests blocked in setup. Shared quota Mongo suite: 1 test blocked in setup. Actual HTTP socket test exited 1 before an HTTP assertion. Exact error in each:
```
Error: listen EPERM: operation not permitted 0.0.0.0
code: 'EPERM',
errno: -1,
syscall: 'listen',
address: '0.0.0.0'
```
Mongo stack originates in `mongodb-memory-server-core/src/util/getport/index.ts:137:12`; HTTP stack originates in `supertest/lib/test.js:48:35`. No Mongo race assertion or socket HTTP assertion executed. Early test runs exposed a TypeScript request augmentation mismatch, stale cleanup assertion and asynchronous middleware test-harness completion bug; these were corrected before final focused runs.

## Independent verification outside the Codex sandbox

On the host, the Mongo and HTTP socket restrictions did not apply. The focused command covering possession Mongo, quota Mongo, possession unit, quota unit, authenticated routes, endpoint validation and scheduler push returned **7 suites / 28 tests passed**. The actual HTTP socket smoke, existing HTTP/Mongo integration and ownership-gap suites returned **3 suites / 3 tests passed**. The frontend focused command returned **5 files / 30 tests passed**. The logged `in-app failed` is the intentional scheduler failure fixture. These results supersede the sandbox EPERM observations above; they do not constitute an end-to-end authenticated HTTP-to-Mongo challenge test or real device/provider delivery. Runtime remains disabled.

## Continuation: isolated HTTP and dormant sender (2026-11-16)

- Added `src/routes/shiftPush.possession.http.test.ts`: actual HTTP socket, JWT middleware (user lookup mocked), production reminder-store allowlist, isolated Mongo and mocked push provider in one test. It checks nonce absent from HTTP response, session binding, eight concurrent confirmations with exactly one winner, and rejection of endpoint rebinding. This is not real encrypted provider/device delivery.
- Added a **not wired** `sendVerifiedShiftPush` helper and `src/services/shiftReminderVerifiedSender.test.ts`. Real isolated Mongo and mocked provider exercise protocol-1 verified-only selection, generic payload, failure isolation and revision-CAS removal on 404/410. Up to 20 records are selected; fairness, admission quotas, stale session revocation, cross-process races and delivery time bounds still need design/testing before using this helper. `sendShiftReminderPush` and the production router/status remain disabled; no automatic migration.
- Extended DNS public-address filtering for deprecated 192.88.99.0/24, with a focused RED then GREEN test. This is not a complete independent audit of all special-purpose address ranges or real DNS/redirect behavior.
- Focused fresh runs: prior four Mongo/HTTP suites 9/9; Admin worker/page mocks 30/30; new HTTP+sender+address suites 12/12. No full build/typecheck or real provider, browser or device test. Do not interpret mock acceptance as delivery.
- Activation is still unfinished: production factory has no protocol, status remains unconfigured, sender is not connected, and browser/iOS behavior is not verified. In particular, possession uses a hash of a bearer, not a server-side revocable session; review logout/expiry and queued push races, per-device cap and concurrent sends, and real worker behavior before connecting sender or removing the gate. The existing frontend has Web Locks and Cache Storage requirements and must be checked on actual supported iOS versions. Old backend instances may continue legacy behavior until replaced.

## Risks, migration and next steps before activation

Run the retained real Mongo suites and socket HTTP tests in a permitted environment, then full authenticated HTTP-to-Mongo challenge/race validation and real service-worker/iOS delivery tests. Independently review security before changing the explicit production gate or implementing/enabling verified-only reminder delivery. Mocked tests do not establish these properties.

Legacy subscriptions remain unverified and cannot be upgraded; browsers must obtain fresh subscriptions. Old pending records without cleanupAt need reviewed cleanup/migration. Roll out compatible disabled senders before any registration activation; older sender versions must not deliver to pending or legacy records. Require Mongo support for update pipelines/$$NOW and permission to create TTL indexes. No migration ran here.

Session hashes bind a particular access token; they are not a new server-side token-revocation registry. The existing authentication system and future delivery must be reviewed for logout/revocation/expiry semantics before sending reminders. Local lifecycle suppression is implemented, but no provider delivery, real multi-tab/browser behavior or iOS permission behavior was observed in this environment.

AgentDesk: search returned `Máy chủ không trả dữ liệu API. Chưa đồng bộ.` Creation returned `MCP tool call requires approval, but approval policy is never`. No tracking record was saved; no ticket was marked done. No commit/PR exists for this continuation.
