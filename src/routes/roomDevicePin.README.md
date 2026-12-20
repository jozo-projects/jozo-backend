# Native room selection

`POST /room-device-authorization/permitted-rooms` accepts only JSON `{ "pin": "<digits>" }`, with no query parameters. A correct PIN returns `200 { "rooms": [{ "roomId": 2, "roomName": "Room 2" }] }`, sorted by numeric room ID, from the `rooms` collection. Only room identifiers and names are returned. This is a shared list of rooms whose `roomType` is Small, Medium or Large (case-insensitive); Dorm, board game and unknown types are excluded. This is not a per-device or per-room ACL. A PIN grants no device proof, approval, session, or authorization to control a room; the existing room-device authorization flow remains separate.

Administrators with an access token can call `GET /room-device-authorization/admin/room-selection-pin` to receive only `{ "configured": boolean }`, and `PUT` the same path with exactly `{ "pin": "<4 digits>" }` to set or replace it; success returns `{ "configured": true }`. PUT requires HTTPS under the same proxy rules below, except direct loopback HTTP in local development when the dev runner enables `ROOM_SELECTION_LOCAL_HTTP=1` (never in production). Restart nodemon after changing its configuration. The same exception allows room discovery from the Android emulator via `10.0.2.2` when its connection reaches the backend directly over loopback; production and non-loopback connections still require HTTPS. Staff and refresh tokens are rejected. Values are stored as independently salted bcrypt cost-12 hashes in the existing device authorization configuration collection, not returned or logged by these routes. Never put a PIN in the app, repository, URL, or proxy request-body logs. There is no environment fallback: configure the PIN through this API before discovery works, including when migrating from `ROOM_SELECTION_PIN`. Concurrent writes are last Mongo write wins; an in-flight discovery that already passed verification may still finish after a change. Database errors return 503 `PIN_UNAVAILABLE`; an uncertain write response requires checking state and setting a new known PIN rather than assuming the previous value.

HTTPS is mandatory. Direct TLS sockets are accepted. For TLS terminated by a reverse proxy, set `ROOM_SELECTION_HTTPS_PROXY` to the **exact** TCP peer address as seen by Node (for example an IPv4-mapped IPv6 address), and configure that proxy to overwrite, not append or forward, `X-Forwarded-Proto` with `https` only for authenticated TLS connections. Restrict backend network access so no untrusted client can connect from the trusted address or bypass the proxy; otherwise the forwarded header is forgeable. Do not set it to a shared/host loopback address if untrusted local processes can reach the backend. No global Express trust-proxy setting is changed. Requests failing transport verification return 403 `HTTPS_REQUIRED`.

Alternatively, an authenticated reverse proxy can set `ROOM_SELECTION_PROXY_SECRET` to a randomly generated 32-byte-or-longer secret (at least 32 characters). Nginx must overwrite `X-Jozo-Pin-Proxy` with the matching secret and overwrite `X-Forwarded-Proto` with its own `$scheme`; never forward either value from the client. Keep the secret out of source control, logs and responses, restrict access to Nginx configuration and backend environment, and secure the Nginx-to-backend network path against interception. A leaked secret permits spoofing HTTPS over the public backend port; rotate it in both places if exposed. This option does not change global proxy trust and does not replace transport encryption on an untrusted network. Configure and verify the proxy before enabling this option; do not use a guessable value.

The limiter requires a shared, available Redis and atomically counts all attempts (including successful and malformed ones) across instances: five requests per rolling-start fixed 15-minute window, then 429 `RATE_LIMITED` with `Retry-After` and `retryAfterSeconds`. This deliberately conservative **global** quota limits distributed PIN guessing, but one client can temporarily block everyone; deployments requiring higher availability need a stronger identity-aware design and edge abuse controls, not a larger unchecked PIN budget. Redis failure or invalid PIN configuration returns 503. No attempts are logged by this route. Invalid input returns 400 `INVALID_INPUT`; incorrect PIN returns 401 `INVALID_PIN`; Mongo failure returns 503 `ROOMS_UNAVAILABLE`. Every response sets `Cache-Control: no-store`. Redis quota reset/restart and multiple independently configured Redis servers weaken rate limiting; use a durable shared operational Redis and network/edge protections.

Existing room-list endpoints and optional global device authorization behavior are unchanged; this route does not make those endpoints private. Use the existing device request/status/approval flow and independently enforce room-bound device authorization for room operations.

## Before rollout: reset legacy 5–6 digit PINs

1. Treat any PIN of unknown length as legacy. Admin GET can return `configured: true` for a valid bcrypt hash without revealing the original length. Both discovery and control enrollment reject 5–6 digits before comparison.
2. **Before rolling out the four-digit requirement**, use an admin access token over HTTPS to `PUT /room-device-authorization/admin/room-selection-pin` with a fresh PIN as a string of exactly four ASCII digits. Do not truncate the old PIN or edit the hash directly. Coordinate the switch with staff because the replacement takes effect immediately.
3. Require `200 { "configured": true }` and verify the new PIN with a successful `POST /room-device-authorization/permitted-rooms` before proceeding. GET alone is not a compatibility check.

## PIN before new control enrollment

Discovery and control enrollment share the PIN hash, **not the Redis quota**. Discovery uses `room_selection_pin_attempts:v1` (5 globally per 15 minutes). Control enrollment has independent counters (5 per TCP peer IP and 20 globally per 15 minutes). Exhausting either route's PIN quota does not consume or block the other route's allowance.

`POST /room-device-authorization/requests` with `clientType: "control"` now requires `pin: string` containing 4 ASCII digits, checked server-side against that same configured bcrypt hash. The rest of the contract remains `{ roomId: number, clientType: "control", proof: string, deviceName?: string, location?: EnrollmentLocation }`. Every enrollment POST requires the PIN, including same-proof retries after a lost response. No PIN is persisted, echoed or added to an approval record. `clientType: "video"` remains PIN-free. `/status` and reconnect using an already stored approved ID/proof do not require a PIN, PIN-configuration lookup, or enrollment quota.

Enrollment uses the existing direct-TLS and trusted/authenticated proxy rules above. **Only enrollment** additionally permits direct loopback HTTP in non-production without an env opt-in, with Host localhost, 127.0.0.1, [::1], or Android emulator 10.0.2.2 (optional port); forwarded headers and the proxy-secret header disallow this local exception. Admin PIN changes and discovery retain their existing explicit opt-in rules. No environment file changes are needed for direct local enrollment.

The separate Redis namespace `room_control_enrollment_pin:v1:*` atomically counts all transport-accepted control attempts (success, missing/malformed PIN, invalid proof or location, and retries). Fixed windows start at each key's first attempt and last 900 seconds: **5 per TCP peer IP and 20 globally**. The TCP peer is used rather than attacker-controlled forwarding headers; clients behind a reverse proxy/NAT share its IP budget. Every attempt increments both counters, even if already over one ceiling. Repeated attempts never extend the window. This intentionally conservative weak-PIN defense permits shared denial of enrollment; existing approved devices/status/video are unaffected. A shared available Redis is required; resetting it weakens guessing protection. The two-key Lua script targets the current standalone Redis topology, not Redis Cluster cross-slot execution.

Control enrollment errors include `{ code, error: code, message }` with Vietnamese messages:

| HTTP | code | Meaning |
| --- | --- | --- |
| 400 | `PIN_REQUIRED` | Missing/empty PIN |
| 400 | `INVALID_INPUT` | PIN is not a string of 4 digits |
| 401 | `INVALID_PIN` | Incorrect PIN or configuration replaced during verification |
| 403 | `HTTPS_REQUIRED` | Unverified transport |
| 429 | `RATE_LIMITED` | Enrollment IP or global quota exhausted; `Retry-After` header and `retryAfterSeconds` body |
| 503 | `PIN_UNAVAILABLE` | Missing/malformed/unreadable configured hash |
| 503 | `LIMITER_UNAVAILABLE` | Redis not ready, command failed, or invalid quota result |

Transport/quota checks precede PIN validation and database enrollment writes. Existing proof, room, device-name and process-local request/status flood errors remain unchanged. Success still returns only `{ id, createdAt, expiresAt }`, with unchanged five-minute request expiry and approval/CAS/replacement/revoke semantics.

### Optional first-enrollment location

`location` may be omitted (including for legacy clients), but if supplied must be an object with **exactly** `{ latitude, longitude, accuracy, capturedAt }`:

- Finite numeric latitude in `[-90, 90]`, longitude in `[-180, 180]`.
- Finite numeric accuracy in meters in `[0, 100000]`.
- `capturedAt`: valid calendar date and ISO 8601 timestamp with seconds, timezone (`Z` or offset), and optional 1–9 fractional-second digits (comparison uses JavaScript millisecond precision). Capture time must be no older than **10 minutes** and no more than **60 seconds in the future**, evaluated at enrollment.
- Null, missing members, coercible strings, invalid dates, extra members and stale/future timestamps are rejected with `400 { code: "INVALID_LOCATION", error: "INVALID_LOCATION", message: "Vị trí không hợp lệ hoặc đã quá cũ. Vui lòng lấy lại vị trí và thử lại." }` before insertion. PIN verification still applies first for control requests.

Location is untrusted device-supplied descriptive metadata, not verified presence, authorization or a geofence. The first enrolled value (including absence) is immutable across same-proof retries and copied to the active slot on approval. Admin pending, existing recently-rejected-video, and active projections expose optional `location`; public request/status responses never expose it. Existing deviceName behavior is preserved. No location backfill occurs on legacy identities.
