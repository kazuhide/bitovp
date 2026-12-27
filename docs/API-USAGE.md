# API usage (machine clients) — the external contract

The following workflows describe machine access alongside the GUI. The API is
not versioned; review changes before upgrading automation.
Replace the example host and angle-bracketed IDs with your own values before
running a command.

## Dashboard usage

`GET /api/dashboard/usage`, OPERATOR automatic/manual imports and label reads: [contract](user-guide/QUALITY-AND-MONITORING.md).

## Authentication

Mint a token in **Settings → API tokens** (or headless:
`pnpm --filter @bitovp/web auth:create-token -- --name ci-runner`). The
secret is shown **once** and stored only as a hash.

```bash
curl -H "Authorization: Bearer bo_…" https://ovp.example.com/api/encoding-jobs
```

Facts a machine client must know (each is deliberate, most are pinned by
tests):

- **Tokens gate `/api/*` only.** Pages are session-only; a token never opens
  the UI.
- **The token path never falls back to sessions.** A bad token is a
  `401 {"error":"Invalid API token (<reason>)"}` even if a valid session
  cookie rides the same request — mixed fallbacks hide misconfigured clients.
- **Invalid auth configuration fails closed for tokens too.** After token
  identity verification, a failed auth-config parse returns **503** with
  `AUTH_NOT_CONFIGURED` before authorization, including self-revocation.
  Mode spellings are lowercase (`AUTH_MODE=users`, not `USERS`); blank/unset
  defaults to `password` and requires valid password configuration. A token is
  not a recovery path for broken configuration: fix the environment first.
  Token revocation and membership changes are checked fresh on each request.
- **TLS only.** Nothing in the gate refuses plain http; sending a bearer
  secret over http is on the caller. Terminate TLS in front of this app.
- **Set `ALLOWED_ORIGIN_HOSTS`.** Unknown hosts are denied. Resolved public ingress
  can deliver webhooks without being statically listed; a DNS-named hostname not
  explicitly allowed reaches only receivers and `/api/health`, including tunnel
  names. UI/API requests return403: `This host serves only the webhook receiver`.
- **Bitmovin's inbound path is not yours.** `/api/webhooks/bitmovin/<scope>/<token>`
  verifies HMAC over the raw body; unknown token404, bad signature401, no persistence.
  Bearer auth cannot replace this. The old scope-less receiver is gone.
  Registration is automatic per encoding. `GET /api/webhook-registrations` is VIEWER;
  OPERATOR `POST /api/webhook-registrations/reconcile` retries waiting registrations.
  `/api/webhook-registration` lists/deletes account-level hooks, not manual creation.
  Unknown notes show `details withheld`; registrar audit bodies/errors are summarized
  while preserving HTTP status/error presence. Other actors are unchanged.
- **Watch folder deliveries** use a separate token per rule. See the
  [S3 Lambda example](./user-guide/LIBRARY-AND-ADMIN.md#s3-events-with-aws-lambda)
  and [GCS and Azure forwarder instructions](./user-guide/LIBRARY-AND-ADMIN.md#gcs-pubsub-and-azure-event-grid).
- **Managed S3 watch folders** use the same OPERATOR or ADMIN permissions as
  watch settings. Create with `POST /api/watch-rules` and `triggerMode: "AWS_S3_EVENT"`.
  When the managed route service is configured, the server sets
  `awsManagedEventRouting` on new S3 rules and keeps event tokens on the server.
  Existing manual rules retain their delivery contract. An optional
  `outputLocationPresetId` selects a registered OUTPUT location. The saved
  bucket, credential and prefix survive removal of that shortcut.
  `PATCH /api/watch-rules/{id}` accepts `presetId`, `extensions`,
  `outputPrefixTemplate`, `outputLocationPresetId` (null restores template
  destinations) and `enabled`. A cycle returns 422. A failed transition before
  activation returns 503. Check `lastSyncError`, `syncVersion` and
  `syncedVersion` for publication after a successful write.
- **Managed delivery and approval** require the original S3 eventTime in UTC
  with millisecond precision. A paused upload returns 202 with zero accepted.
  An eligible upload from an earlier configuration returns 409
  `WATCH_CONFIG_REVISION_CHANGED`. Use an OPERATOR or ADMIN session or API
  token to GET `/api/watch-rules/{id}/revisions?eventTime=<ISO-UTC>`
  or `/api/watch-rules/{id}/revisions?from=<revision>&to=<revision>`.
  Review both snapshots before authorizing the current billable configuration.
  GET `/api/watch-rules/{id}?held=1` lists up to 100 outstanding holds.
  Pass `nextHeldCursor` as `after` with `held=1` to read the next page.
  POST `{"expectedAcceptedRevision":1,"approvedConfigRevision":2}` to
  `/api/watch-rules/{id}/objects/{objectId}/approve-revision` for an existing
  hold. Approval returns 422 when the current rule excludes the file extension.
  For a queued delivery POST those fields and `record` (one original
  S3 record) to `/api/watch-rules/{id}/replay-event`. Verify HTTP 202 and the
  receipt for every affected record before deleting the queue message.
  A conflicting revision requires a
  fresh review. Ordinary re-arm cannot bypass a hold.
- **SQS replay** requires explicit approval of the whole message. The CLI
  checks the organization and `syncVersion` returned with the revision snapshots.
  `GET /api/watch-rules/discard-access` is an ADMIN-only, read-only check of
  the actor, organization, platform ownership and configured Forwarder ARN.
  AWS permissions control SQS deletion. Follow the
  [review and discard procedure](AWS-CPU-EVAL-DEPLOYMENT.ja.md#既存-s3-バケットの接続と保留通知)
  to record an unwanted message before removing it.
- **After a detection history reset**, `PATCH /api/watch-rules/{id}` with
  `{"enabled":true}` returns 409 even for a previously paused rule. Reload the
  rule and review the input prefix or pending events against existing jobs.
  Previously processed inputs can start billable encodings again. Only after
  explicit approval, send `{"enabled":true,"acknowledgeRedetection":true}`.
  Never add that acknowledgement to an automatic retry. For manual event rules,
  issue a fresh token and update the forwarder before resuming deliveries.
  Managed S3 rules rotate the token automatically on reactivation.
- A database outage during verification is a
  `503 {"error":"Token verification is unavailable (database)"}` — your
  credential is fine; retry.
- **Pagination is the EXCEPTION.** Exactly ten collection routes use cursor
  pagination — `access-events`, `audit-logs`, `encoding-jobs`, `feeder-sessions` (name-only `liveChannel: {name}`), `file-qc/jobs`, `live-channels`,
  `live-channels/[id]/runs/[runId]/heartbeats` (the per-run heartbeat log, ≤ 500
  rows a page, `from`/`to`/`cursor`), `live-channels/[id]/runs/[runId]/heartbeat-receipts` (Push, default100/max200), `vmaf-jobs`, `webhook-events` (heartbeat pushes are left out unless `includeHeartbeats=1`) — and they are the ones that
  return an envelope with `nextCursor`. Other collections return a bare array
  (`presets`, `api-tokens`, `watch-rules`, `alert-rules`,
  `storage-presets`, `live-channels/<id>/schedules`) or an ad-hoc object
  (`users` → `{users}`, `live-channels/<id>/runs` → `{runs}`,
  `live-channels/<id>/alerts` → `{open, history}`). These are examples, not
  exhaustive sets. Clip projects separately use offset pagination:
  `GET /api/library/edits?contentId=<uuid>&offset=0` returns
  `{items,offset,total}`, at most25 per page. Stop when `offset + items.length >= total`.
  Non-paginated collections have neither `items` nor `nextCursor`,
  and some are unbounded. **Read each route before looping**: neither pagination
  nor arrays are universal.
- **On the ten that do paginate by cursor, continue until `nextCursor`
  is absent or null** (C6). A short page may still have a next page.
  For `access-events` and `audit-logs`, pass `nextCursor` unchanged as a
  URL-encoded `cursor`. Each position records the timestamp, row ID and
  organization and remains usable after retention removes the boundary row.
  A legacy UUID cursor still works while its row is visible. Restart at the
  first page on HTTP 404 for an expired or foreign cursor.
  For the heartbeat log, pass `nextCursor` unchanged as a URL-encoded `cursor`
  with the same time window. The cursor records the poll time and ID so a
  retention pass can remove the previous row without interrupting pagination.
  For a legacy UUID whose row is no longer available, HTTP 409 means restart
  at the first page. Both the log and export read the rows still retained
  when each page is fetched.
- **400 is a SHAPE failure; 422 is a SEMANTIC one.** This is the intended
  distinction for new routes: malformed bodies carry zod issues; valid but
  impossible requests carry a reason and sometimes `issues`.
  Older routes differ. Live create returns 400 for plan validation and unknown
  templates. An unknown account returns 400 for ordinary Live plans and 409
  for a plan that refers to a reserved stream key. Startup probes return 422
  for an unknown account.
  Read the actual status; unchanged invalid bodies are not transient retries.
  Per-Title encoding import also returns 422 when its resource limit is exceeded.
  Encoding submission returns 422 with `FILE_QC_UNAVAILABLE` when it requires File QC execution and the capability is unavailable.
  A retry of a saved File QC plan returns 409 with the same code.
  Live-to-VOD reports supported manifest families; incompatible slate input has
  `details.code = "SLATE_INCOMPATIBLE"` and attribute differences before creation.
  Picked sources may enter normalization instead; see Workflow2.
- **Rate limiting is per token**: bulk ops 5–30/min, storage inspections 20/min,
  playback-cors 30/min, and the OPERATOR-only GET /api/encoding-jobs/<id>/output-access 10/min. Sessions instead share per-IP/install-wide buckets.
- Token ROLE is enforced in every `AUTH_MODE`, including `none`. Default:
  OPERATOR; VIEWER reads only. ADMIN is required for `/api/audit-logs`,
  `/api/api-tokens`, `/api/users`, `/api/admin/reset`, writes under
  `/api/credentials`, `/api/bitmovin-accounts`, `/api/infrastructure/prewarmed-pools`,
  `/api/live/standby-pools`, settings (including `/api/settings/startup-probes/run`),
  `/api/live-channels/[id]/runs/[runId]/heartbeats/export`,
  `/api/encoding-native`, `GET /api/file-qc/jobs/[id]/shadow`, writes under `/api/file-qc/profiles`,
  and `POST /api/per-title-simulator/encodings/import`.
  Refusal: `403 {"error":"This action requires the ADMIN role","minRole":"ADMIN"}`.
  OPERATOR is also required for credential-bearing reads at
  `/api/live/stream-keys/<id>`, `/api/credentials/<id>/storage/buckets`,
  and run diagnostic reads documented below.
- Tokens cannot mint tokens (`403` on `POST /api/api-tokens`), and
  **only an ADMIN token can revoke SOMEONE ELSE'S — in every mode**. The
  inventory `GET /api/api-tokens` is ADMIN too. **But a token may always revoke ITSELF**:
  `DELETE /api/api-tokens/<id>` with its OWN token id works for any
  role, in any mode, without ADMIN (`SELF_REVOCATION_EXCEPTION` in
  `apps/web/src/lib/auth/roles.ts`). Revocation is checked on the next request.

- `/api/settings/clip-editing` — GET/POST (ADMIN): GET reports local clip configuration without connectivity checks. POST `{}` requests a bounded metadata-only diagnosis through the editing service and returns independent configuration/service/model states. It does not load models or run inference. Responses are `no-store` and omit connection secrets.
- `/api/vod/input-favorites` — GET/POST (OPERATOR, no view-as): organization-scoped fixed input references, capped at 64. POST `{credentialId,bucket,objectKey,label,kind}` (`VIDEO`, `AUDIO`, or PNG/JPEG `IMAGE`) saves a reference without fetching media. Duplicate storage references reuse the existing item. GET reports current credential availability, not verified object existence. `DELETE /api/vod/input-favorites/<id>` removes only that reference; it never deletes storage objects or project snapshots. Corrupt saved data returns `409` instead of an empty list. Responses are private and `no-store`; signed URLs and credentials are not stored.
- `/api/settings/api-coverage` — GET (VIEWER): bundled current source census,
  installed/surveyed SDK and mismatch flag, current top-level SDK body-model
  properties with conservative direct property-key evidence, plus a separately
  dated historical parameter snapshot. The operation ledger gives the app route
  and SDK transport test for audited scenarios. Provider execution and request
  field evidence have separate statuses. No provider or database calls.

- `/api/per-title-simulator/encodings/import` — POST (organization ADMIN, no view-as):
  read the original Per-Title settings of an Encoding ID. Send either
  `{encodingId, bitmovinAccountId}` for an account in the current organization,
  or `{encodingId, apiKey, tenantOrgId?}` for temporary credentials; the two forms
  cannot be mixed. IDs must be UUIDs. The temporary key is not saved.
  Returns `{configurations:[{codec,goal,reference}],issues:[{codec?,code,fields?}]}`.
  Each codec has separate encoding-level and source-template Stream settings.
  Generated result streams, audio, storage bindings and credentials are excluded.
  Output-count intent is unspecified. Missing overall bitrate limits or unsupported
  settings are reported without silently discarding them. Omitted spacing parameters
  remain absent in the reference; the UI identifies the simulator's starting values
  before loading them. Only provider GETs run,
  with a shared 20-second deadline and bounded pagination. Responses are
  private/no-store. In the simulator, imported settings are for comparison and
  analysis only: Apply to draft is disabled, and the original job is unchanged.
  Adjusted values can be saved as a requirements file. Importing never creates
  or starts an encoding.

- `/api/admin/reset` (organization ADMIN session, no tokens): GET `?categories=<comma list>` previews selected counts. POST `{confirm:"RESET",categories:[...]}` force-deletes selected organization data and returns `deletedCounts`. Empty/duplicate/unknown/incomplete dependencies fail validation. Global users, memberships, organizations and setup identity are excluded; reset does not reopen setup. Active work and unresolved cleanup do not block selected deletion; organization-owned encrypted receipts retain cleanup ownership. Library editing records are protected: dependent category selection returns409 `RESET_LIBRARY_EDITING_REFERENCES` before deletion. The preview reports their count; this release does not delete an editing graph through Reset.
- `/api/admin/reset/reconcile`: POST ADMIN, audited, no tokens. Stamps terminal,
  never-started or absent pointers. Absence: status/entity404+1001, authenticated
  list, account unchanged since row/parent creation, locked account/pointer CAS.
  Generic404/auth/network failures or active work block. No lifecycle/stop/delete.
  Returns `{confirmed[],running[] (+providerStatus),unverified[] (+message)}`.
- `/api/settings/live-heartbeat` (C37): GET `{effective, source: gui|env|default,
  stored, envDefault, bounds}`; audited ADMIN PUT `{intervalS:0|1..3600,
  idleMinutes:1..10080, mode?:PER_ENCODING|AUTO|LEGACY_ACCOUNT}` / DELETE resets defaults.
  Mode aliases normalize to PER_ENCODING; idleMinutes is compatibility-only.
  New runs freeze interval; 0 retires hooks. Unsupported versions Poll.
  The registered callback requires [public ingress](OPERATIONS.md#public-ingress).
- Channel detail `heartbeatReception`: verified exact-run `latest`/`previous`
  samples deduplicated by provider time, receipt/sample clocks and frozen cadence.
  Safe `registration`: mode/requested/resolved version/status. `timeline`: newest50
  receipts with coverage/truncation. Null latest=no usable sample; Poll unchanged. [Usage](user-guide/LIVE.md).
- `GET /api/live-channels/<id>/runs/<runId>/heartbeat-receipts`: OPERATOR;
  exact channel→run→encoding, signed Bitmovin HB only. `{run,rows,nextCursor?}`;
  each receipt has `id,receivedAt,sampledAt,value` (allowed numeric/enum/time
  fields only; no URL/signature/free text). Retries remain distinct. Newest first,
  `limit=1..200` (default100), URL-encoded `cursor=receivedAt|id` from prior page;
  strict descending keyset, including same-time ties. Invalid input400, foreign
  run404, read failure5xx (not empty success). No provider call or mutation.

### Live run metrics

`GET /api/live-channels/<id>/runs/<runId>/metrics` requires OPERATOR access or higher and permission to view that broadcast. Use the run UUID from the channel’s history. The display number does not identify the run.

| Query parameter | Value |
| --- | --- |
| `from`, `to` | ISO 8601 timestamps in UTC ending in `Z`. Each bound accepts up to three fractional second digits. A finer precision returns 400. The interval must be positive and at most 60 minutes. |
| `metrics` | Comma-separated selection of one to eight distinct keys. Input bitrate in Mbps (`bit`), frame rate (`fps`), keyframe interval in ms (`key`), corrupt packet increase (`corrupt`), mean segment processing time in ms (`seg`), time since HLS update in seconds (`hls`), rebuffering ratio (`rebuf`), peak concurrent viewers (`views`). |
| `streamId` | Optional video stream ID from `streamIds`. Use the returned ID when multiple video inputs are present. |

Supply each parameter once. The server rejects unknown parameters and resolves the organization and encoding from the authenticated request and its run. Clients can echo the `x-bitovp-metrics-scope` response header on subsequent requests to detect a change of identity or access. This value grants no permission.

Use `HEAD /api/live-channels/<id>/runs/<runId>/metrics` with no query parameters to recheck the same permissions and broadcast without retrieving metrics. Send the previous `x-bitovp-metrics-scope` header to detect an access change. A successful check returns 200 with the current scope header, the broadcast status in `x-bitovp-run-status` and the current display start in `x-bitovp-run-window-start`. Only a recorded end time appears in `x-bitovp-run-ended-at`. A closed run also returns its display boundary in `x-bitovp-run-window-end`. HEAD returns no body and rejects query parameters with 400.

GET reports the display start in `windowStart`, the recorded end in `endedAt` and the fixed chart boundary in `windowEnd`. All timestamps use UTC ISO 8601. For every status, the display start uses `runningSince` or the run creation time when absent. Recovery can change this start while earlier data from the same run remains queryable.

For a legacy STOPPED or ERROR run without a recorded end, `endedAt` stays null and `windowEnd` uses the latest of the valid Poll and Push heartbeat clocks and the last valid observation. The Poll clock includes the stored heartbeat’s `at` field and the timestamps of recorded Polls on the health timeline. A migration-generated `lastHeartbeatAt` alone provides no evidence of a sample. The server rounds fractional milliseconds up so the final sample remains visible. If no heartbeat or observation is available, the boundary is the run start. A resumed run clears the fixed boundary.

The private GET response includes the effective time bounds, run status, stream IDs and a `series` array. Check each series’ `state` and `truncated` flag. A point with a null `value` is missing. A numeric zero is an observation. Playback uses [the configured audience gateway](../deploy/observability/README.md#enable-playback-in-live-run-details) and covers only complete UTC minutes, from `at` inclusive to `until` exclusive. Multiply the mean rebuffering ratio by 100 once for display as a percentage.

An invalid query or stream ID returns 400. Insufficient access or a scope mismatch returns 403. A run outside the channel returns 404. If one source fails, the response can still include usable series alongside an `error` state. If all requested series fail, the route returns 503.

## Encoding API coverage

The JSON response contains `postParameterCoverage`, with the POST definition
scope, writable field counts, and GUI-confirmed field counts by API family and
in total. Counts use the bundled official request inventory and field audit for
the installed SDK. An SDK version mismatch returns `null` for this summary.

Request `GET /api/settings/api-coverage?format=csv` for every matching
operation. Optional filters are `family`, `source`, `reachability`, `scope`
and `q`. Add `provider=recorded` for operations with saved Bitmovin trial
results. The export includes workflow and source references, the trial date,
the tested bitovp revision and SDK, and the observed outcome. Encoder
selections and observed versions appear when the test recorded them.

To record a workflow, trace its app route or Worker entry point to the SDK call and
use the installed SDK with a transport fixture that checks the method, target
and applicable inputs. Register the operation identity and evidence anchors
in `implementation-audit.json`. `pnpm test:api-coverage` checks the canonical
operation and POST request inventories and rejects duplicate or stale proof anchors. Save
redacted historical trial results in `provider-runs.json`. Match each result
against the SDK method, HTTP method, and path and record the tested revision
and SDK. The API returns these results in `providerEvidence` by SDK method.

### Provider account operations

In Settings → Encoding, **Operations** manages the provider resources for the
selected account. The corresponding API is `GET /api/encoding-native/operations`
for operation receipts or `POST /api/encoding-native/operations` for an
action. Use the account's current resource scope, pass an `Idempotency-Key`
and use the same key to retrieve the receipt for a retried request. Starting a
template or watch folder requires explicit confirmation. Template creation
supports the 720p H.264/AAC MP4 form. **Manifests** lists the selected
account's DASH, HLS and Smooth manifests via
`GET /api/encoding-native/manifests`.

### Supplementary VOD resources

Use **Additional outputs** in the VOD wizard for BIF thumbnails, SCC conversion,
and WebVTT sidecars. These settings are stored in the `supplements` array in
Plan JSON. Each entry has a unique `key` and `kind`. The array also supports
provider PSNR. For example, `{ "key": "provider-psnr", "kind": "PSNR",
"renditionKey": "video-720" }` enables Bitmovin stream PSNR for that rendition
when the worker prepares the encoding. The Provider resources panel on the
resulting VOD job shows the provider measurement. bitovp QC Lab measurement
uses its existing configuration.

- `SCC_CONVERSION` converts an SCC file to WebVTT. Set `inputKey`, `inputPath`,
  `filename` and `destination`. Optional `webVttSettings` control positioning,
  color, and blinking.
- `SIDECAR` and `WEBVTT_SIDECAR` copy a WebVTT file from an existing input to
  the selected destination. Set `inputKey`, `inputPath` and `destination`.
  `errorMode` controls whether the encoding continues if the copy fails.
  `WEBVTT_SIDECAR` can divide the file into fragments with
  `segmentation.segmentLength` in seconds. Give each segmented sidecar its own
  folder because its fragment names are generated by the encoder.
- `SCTE35_TRIGGER` takes one complete Base64-encoded `splice_info_section`
  including its CRC in `base64EncodedMetadata`. Register it before the VOD
  encoding starts. Use `encodingKey` to target a specific encoding in a
  multi-encoding plan. See [Live ad breaks](#live-ad-breaks-and-esam-media-points)
  for live signals.
- `BIF` uses `renditionKey`, `filename`, `destination`, positive thumbnail
  `distance` in seconds and `width` or `height`. With both dimensions set,
  `aspectMode` chooses whether to pad, crop, or stretch.
- `BURN_IN_ASSA` uses `renditionKey`, `inputKey`, `inputPath` and
  `characterEncoding`. DVB subtitle burn-in is available on Zixi Live H.264
  renditions through the Live plan's `dvbBurnIns` list. VOD Broadcast TS can
  carry embedded DVB subtitles as a separate track.
- `CEA_SCC` and `CEA_SRT` use `renditionKey`, `inputKey` and `inputPath`.
  SCC accepts `smpteTimecodeFlavor`. SRT needs `characterEncoding` and
  `ccChannel` (`CC1` or `CC3`).

Save Plan JSON to keep these settings.

For a finished VOD job, `DELETE /api/encoding-jobs/<id>/resources` accepts the
recorded stream's `step`, `attempt` and `confirmResourceId` with
`filters: { mode: "one", filterId }` or
`filters: { mode: "all", filterIds }`. Bulk removal requires the complete
current set of recorded attachments. The operation detaches stream filters.
Use the same body with `POST` to check a pending removal.

To delete the attachment collection in one provider request, send
`filters: { mode: "collection", filterIds, operationId }` with the same
recorded stream identity. Generate a UUID for each new confirmation. The
complete provider set must match the confirmed IDs, and each attachment must
be recorded by this job. Bitmovin clears the attachments it finds at dispatch,
including changes made outside the app after the check. Use
`filters: { mode: "collection" }` with `POST` to reconcile a pending removal.
If the provider response was lost, a later empty or changed list leaves the
removal pending while the stream exists. A recorded provider acknowledgement
or verified absence of the exact stream can settle the original operation.

### Live DNS mappings

`DELETE /api/live/dns-mappings` removes the confirmed mappings for one
Live encoding by ID. A 207 response reports IDs that still need verification. Use the per-encoding GET to retrieve that set. In the delete
request, send `bitmovinAccountId`, `encodingId` and `confirmMappingIds`.
Settings → Live → DNS mappings offers the same operation after confirmation.

For one bitovp-managed Live run, add `mode: "collection"` and
`confirmEncodingId` matching `encodingId` to remove the entire ingest DNS
collection in one provider request. bitovp checks the run, its original
account and the complete confirmed list. Any mappings added outside bitovp
after the check are also subject to deletion. If the provider outcome is
ambiguous, new DNS writes for this encoding return 409. Reads and Live Stop
remain available.

### DASH CMAF Content Protection

In Settings → Encoding resources → Operations, an administrator can add or
remove an association on a draft DASH manifest in the selected Bitmovin
account. To add one, select **Create CMAF DASH Content Protection** and enter the
target manifest, period, adaptation set and representation IDs. Enter the source
path and source Content Protection ID. bitovp reads the source protection from
Bitmovin and checks that both native CMAF representations refer to the same
encoding and muxing. The source supplies the DRM ID. SDK 1.292.0 does not expose
a native CMAF muxing DRM registration method.

To remove one, select **Delete CMAF DASH Content Protection**. Confirm the
target path and child ID from an accepted bitovp creation receipt for that
account. bitovp verifies the exact child and checks its absence after deletion.
The encoding's DRM configuration and media are unchanged.

The app API uses `POST /api/encoding-native/operations` with action
`create-cmaf-content-protection` or `delete-cmaf-content-protection`. Use the
original `Idempotency-Key` to check the receipt after a connection loss.
Account scope changes and removal require the outstanding CMAF operation to
settle first.
Contract tests cover both operations. Successful execution requires an
account with an existing native CMAF protection association.

## Public request body limits

`POST /api/auth/login` accepts up to **4 KiB**, `POST /api/auth/setup` up to
**8 KiB**, and `POST /api/webhooks/bitmovin/<scope>/<token>` up to
**1,000,000 bytes**. The S3 watch folder receiver accepts up to **256 KiB**.
These are received UTF-8 byte limits, including streamed
bodies; non-ASCII characters can occupy several bytes. An oversized request
returns **413**. Reduce the payload before retrying. Webhook signatures cover
the exact received bytes, including whitespace and newlines: do not reformat
or re-serialize JSON before signing it.

The standard ingress can return 413 before authentication, configuration or
webhook-token checks. A route response already sent before a size violation
keeps its status. Within the webhook handler, unknown tokens are still rejected
before reading the body.
These three paths also receive the same ingress limits through
`/_next/data/<build-id>/...json` aliases, including stale or unknown build IDs.
Indexed aliases for these paths receive the size check even when the framework
would otherwise reject their dynamic or interception-route syntax.

## Organization and identity

`AUTH_MODE=users` requests are bound to a verified organization. Tokens cannot
switch organization; effective role is the lower of token cap and membership.
Password/none compatibility is Main-only. Foreign IDs are inaccessible; a token
or caller-supplied organization header cannot change ownership. Read-only view-as
rejects writes, including queue operations. [Full contract](user-guide/LIBRARY-AND-ADMIN.md#organizations-and-access).

- Human sessions: `GET /api/account/organizations`; `POST /api/account/organization`
  `{organizationId}` preserves the original session deadline and rechecks membership/IP.
  `x-bitovp-expected-org` mismatch returns409 for stale tabs.
- `GET /api/organizations` returns permitted organization metadata. Organization ADMIN
  `PATCH /api/organizations/[id]` manages its IP policy. Owner-only organization creation
  and `PATCH /api/platform/organizations/<id>`/membership management require a human
  platform-owner session; an ADMIN token is insufficient.
- Owner-only `POST /api/account/impersonation` `{organizationId,targetUserId,currentPassword}`
  starts read-only view-as for at most15min; DELETE exits without extending login expiry.
- ADMIN `GET /api/access-events?limit=50` returns `{events,nextCursor}` for the current
  organization. The limit is 1 to 100 and the last page returns a null cursor. These are
  non-admin access-gate decisions, not downstream provider/completion statuses.
  Query/body/secrets and background GETs are excluded.
- ADMIN `GET /api/operation-analytics` returns `{weeks,isCollecting}` for the current
  organization, with eight UTC weeks starting Monday. The current week is
  partial. The report stays available when collection is paused. The first-frame
  share divides the number of first-frame results by starts excluding pending
  attempts. Duration percentiles use first-frame results.
- The browser sends a bounded `POST /api/operation-attempts` after an OPERATOR
  starts MoQ preview, with `x-bitovp-expected-org` set to the document's
  organization. Collection is off by default. An administrator can set
  `operationAnalytics: true` via `PATCH /api/settings/features` for that
  organization. The JSON fields are `operation: "LIVE_MOQ_PLAYBACK"`,
  `attemptId`, `channelId`, `runId`, and `stage`. Accepted stage values are
  `STARTED`, `FIRST_FRAME`, `FAILED`, and `CANCELED`. A terminal event
  requires integer `elapsedMs` between 0 and 600,000. New starts must match the
  current running MoQ run and its stored output binding. The browser measures
  `FIRST_FRAME` at the first observed video presentation or the first readable
  nonblank Canvas mirror sample. The server accepts outcomes for up to 11
  minutes from the accepted start. The first terminal event wins. A lost
  browser result, including during shutdown or external session invalidation,
  remains unconfirmed after the result window. Operation submissions never
  update session cookies. While collection
  is enabled, accepted events and identical replays of retained attempts return
  204, including a start replay after its run is deleted. The worker removes
  records older than 90 days hourly. The organization's `auditHistory` reset
  category also deletes these records. Allowed background submissions are
  excluded from access history. The access gate still records denials.

## Retry a creation safely

For `POST /api/encoding-jobs` and `POST /api/live-channels`, send an
`Idempotency-Key` header to identify one intended creation. Generate the key once
and reuse it with the same body after a timeout or lost response. Use a new key
for a deliberately new job or channel, even when its settings are identical.
Keys accept 1–200 letters, digits, periods, underscores, colons, or hyphens.
Requests without this header retain the existing behavior: each accepted request
creates new work.

Use a bitovp bearer token for programmatic creation. The web console also binds
each creation request to the signed-in operator. Reload a console tab opened
before an upgrade if it asks you to refresh before retrying a creation.

In the examples below, set `CREATE_KEY` to a key generated once for that intended
creation. Preserve it for retries; replace it before creating new work.

- A successful new creation returns `201`. A repeated request with the same key
  and content returns `200`, the same resource ID, and `replayed: true`.
- Reusing a key with different content returns `409`, with
  `details.code: "CREATE_REQUEST_CONFLICT"`.
- If the original job or channel has been deleted, the key returns `410`, with
  `details.code: "CREATE_REQUEST_GONE"`. It never creates a replacement.
- Keys are separate for each organization and creation endpoint. Creation
  receipts survive job/channel deletion and administrative reset.
- Do not combine this header with the verification-only `verificationKey`,
  `requestSha256`, or `verificationDispatch` fields; that returns `400`.

### When a VOD queue acknowledgement is missing

An ordinary VOD creation or a single re-run can return HTTP `202` with
`{"id":"<jobId>","enqueueConfirmed":false}`. The re-run also returns
`sourceId`. The database committed the new job, but the queue reply was
lost or could not be reconciled. A worker may already have claimed the job.
No execution status is implied. For `POST /api/encoding-jobs/bulk-re-run`,
check each entry of the `201` response's `created` array. Use `newId`
for entries carrying `enqueueConfirmed: false`.

Save the returned ID and read `GET /api/encoding-jobs/<jobId>`. Check the
worker and queue if the job stays `QUEUED`. If the ID no longer resolves,
reconcile with the operator before creating another job. Repeating a re-run
can create another chargeable encoding. Managed [Work Orders](VOD-WORK-ORDER.md#queue-and-resume-a-batch)
use separate receipts and stop when queue delivery is uncertain.

A replay returns the resource's current state and does not queue it again.
If it reports an enqueue error, use its normal retry or start action. A process
interruption between saving a job and queueing it can leave VOD work `QUEUED`
without a queue entry; replay does not repair that dispatch. Check worker and
queue state before starting over. Receiving the same ID confirms creation, not
successful encoding or delivery. Keep the key and exact submitted body in your
automation's private records; do not post credentials or plans containing secrets
publicly.

## Workflow 1 — VOD submission

AISA `automaticAdPlacement.schedule`: nonempty `{position,maxDeviation,duration?}` rows in seconds, finite ≥0. Zero is preserved; see [contract](user-guide/VOD.md#quality-checks-and-scene-analysis).

`GET /api/library/sources/<id>/media?key=<output-key>`: VIEWER MP4, exact object; private/no-store, Range≤4MiB. Large un-ranged416, canceled408, missing404 (`MEDIA_FILE_NOT_FOUND`), changed409, storage502; upstream401/403→`MEDIA_STORAGE_ACCESS_DENIED` (Library/VMAF). No locators/secrets.
Library: VIEWER read/OPERATOR write; FINISHED auto-capture. `GET/POST /api/encoding-jobs/<id>/analysis`: `{enabled,captureSuppressed,source}` / idempotent `202 {sourceId}`. `GET /api/library/sources/<id>`: snapshot/analyses, no locators; detail `providerAnalysis?:{data,source:PROVIDER|NORMALIZED}`: ≤8MiB JSON, read-time redaction, labeled normalized fallback; search unchanged. `POST /retry`: ERROR→202, else409; no reanalysis. Non-AISA:`und`.

Library search/options: [HTTP contract](user-guide/LIBRARY-AND-ADMIN.md#content-library-and-storage).
Label paging/exact/cache: [contract](user-guide/QUALITY-AND-MONITORING.md).

Library: [catalogue/scene endpoints, query limits and DTOs](user-guide/LIBRARY-AND-ADMIN.md#content-library-and-storage). Reads VIEWER, writes OPERATOR.

### Library clip editing

Reads require VIEWER; writes (including suggestions) require OPERATOR. UUIDs and
strict JSON bodies are validated; mutation bodies are limited to512KiB. Source
storage locations remain private; clients choose a server-listed `fileKey`.

| Route | Contract |
|---|---|
| `GET /api/library/sources/<id>/editing-eligibility` | `{sourceId,files:[{key,label}],mediaVersions,analyses}` |
| `POST /api/library/sources/<id>/media-versions` | `{fileKey,output:{credentialId,bucket,prefix}}` →202 media version; pins the selected object's identity |
| `GET /api/library/media-versions/<id>` | Preparation state, safe error, time map, dimensions and authenticated media URL |
| `POST /api/library/edits` | `{contentId,mediaVersionId,title,variant:LANDSCAPE|PORTRAIT,analysisRevisionId?}` →201 project; requires READY material |
| `POST /api/library/edits` | `{title,fromExport:{projectId,exportId,expectedOrganizationId,requestKey}}` →201 new editing draft from the selected successful export. Replaying the same request opens the draft. A changed source, export, or title with the same key returns409 `REQUEST_KEY_REUSED`. |
| `GET /api/library/edits?contentId=<id>&offset=0` | `{items,offset,total}`, page size25 |
| `GET /api/library/edits/<id>` | Draft, `draftRevision`, current immutable revision, `currentRevisionMatchesDraft`, pinned analysis and recent runs |
| `GET /api/library/edits/<id>?exportId=<uuid>` | The selected successful export and its immutable editing settings when available |
| `PUT /api/library/edits/<id>/draft` | `{expectedRevision,document}` →200 project; stale revision409 `EDIT_CONFLICT` |
| `POST /api/library/edits/<id>/revisions` | `{expectedRevision,confirmSuggestions:boolean}` →201 project; unconfirmed AISA framing cannot render |
| `POST /api/library/edits/<id>/suggestions` | `{query,sceneIds?,targetDurationFrames?}` → candidates; leaves the draft unchanged |
| `POST /api/library/edits/<id>/renders` | `{revisionId,kind:PREVIEW|EXPORT,requestKey:<uuid>}` →202 run; replay the same key/body after an uncertain response; a changed body with the same key returns409 |
| `GET /api/library/renders/<id>` | State and artifact URL; active exports also expose `artifact.derivedContentId` |
| `POST /api/library/renders/<id>/cancel` | →202; queued work cancels immediately, running work remains cancellation-requested until its process stops |

### Bitmovin VOD clip editing

v1.4.1 pauses these provider operations, including for deployments with
`BITOVP_AISA_VOD_CLIPPING=true`. Before lifting the hold, verify that the
target Bitmovin environment accepts an analysis start, produces the analysis
and render source, and exports an MP4 that can be retrieved and played.

The following applies when the provider API is enabled.

Administrators can save `{method:"BITMOVIN",expectedVersion}` in
`PATCH /api/settings/clip-editing`. For eligible content, operators choose a
destination from `GET /api/library/<id>/clip-analyses/destinations` with the
document's `expectedOrganizationId`. The list uses the source encoding's
Bitmovin account.

To prepare analysis, send `{settingsVersion,contentRevision,destination:{id,kind,credentialId,prefix}}`
to `POST /api/library/<id>/clip-analyses`. That analysis and its clip jobs use
the same verified destination. An existing destination saved with a compatible
legacy Bitmovin setting can still serve as the default. The history endpoint
accepts `analysisId` to keep a selected analysis active while refreshing.
A mode-only Bitmovin setting uses Local during a rollback to v1.4.0. Settings
changes made during the rollback take precedence after the next upgrade.

### Composition and production tasks

`document.schemaVersion:2` adds up to 8 pinned media sources, 4 video layers,
8 audio tracks, 128 animated crop points, 32 text/PNG overlays, 300 caption cues
and 2,000 timed words. Output remains 30fps and at most 180 seconds,
with 20 video clips. Presets produce editable fields. V1 documents and render
hashes retain their original contract. Additional source/image references are
retained for historical revisions even after removal from the draft.

Optional `presentation:{version:"portrait-layout-v1",videoFit?:AUTO|FILL|FIT,
captionPlacement:OVERLAY|BANDS,fallbackFraming?:"AISA_STATIC_V1",
centerCropConfirmed?:boolean}` controls the main video and caption area.
FILL retains a portrait crop; FIT shows the whole source. AUTO retains measured
or manual crops and puts the whole source over a blurred background elsewhere.
BANDS reserves the top/bottom 18% independently of caption presence. Custom
layouts, picture-in-picture and upper video tracks retain their own geometry.
Missing fields do not migrate existing documents or alter their render hashes.

With `fallbackFraming:"AISA_STATIC_V1"`, new drafts may have an optional
`clips[].fallbackCrop:{x,y,w,h}`. This fixed, normalized crop applies only to
untracked FIT intervals in the main FILL video. It leaves raw framing intervals
and measured crop keyframes intact; it does not constitute a measured track.
Candidate selection changes this rectangle through the normal draft/revision
flow. Generating requires review of unconfirmed framing.

`audioTracks[].ducking.source:"CAPTIONS"` derives gain intervals from the current
caption cues at compile time, with at most 64 captions. Store `intervals:[]` for
that mode. Omitting `source` preserves explicit fixed `intervals` (up to 64),
including existing saved documents. Compilation does not mutate the input JSON;
the browser and FFmpeg consume the same compiled automation.

| Route | Contract |
|---|---|
| `GET /api/library/editing-media` | Up to100 READY tenant media versions with safe URLs and composition facts |
| `GET /api/library/analysis-associations?mediaVersionId=<id>&analysisRevisionId=<id>` | Fixed media, normalized scene analysis and association kind |
| `POST /api/library/analysis-associations` | Same tuple, UUID `requestKey`, `confirmation:{time:true,geometry:true,content:true}`; records server-owned `EDITOR_ATTESTED` evidence |
| `POST /api/library/media-tasks` | `{kind:TRANSCRIBE|TRACK|GENERATE,mediaVersionId,analysisRevisionId?,requestKey,parameters}` →202 `{taskId,state,cached}` |
| `GET /api/library/media-tasks?mediaVersionId=<id>&offset=0` | `{tasks,hasMore}`,25 rows per page |
| `GET /api/library/media-tasks/<id>` | State, phase, progress, bounded result and safe error |
| `POST /api/library/media-tasks/<id>/cancel` | Cancels pending work or requests running cancellation |
| `POST /api/library/media-tasks/<id>/retry` | `{requestKey:<uuid>}` creates a new child task; terminal history is preserved |
| `POST /api/library/edits/<id>/images` | `{pngBase64}`;8-bit nonanimated RGB/RGBA/grayscale PNG ≤8MiB and2048²; strips ancillary metadata, stores pinned identity |
| `GET/HEAD /api/library/image-assets/<id>/media` | Bound organization assertion, authenticated immutable PNG bytes |
| `GET /api/library/editing-font` | Managed Japanese font shared with the renderer; private cache |

GENERATE parameters are `{contentId,targetDurationFrames,renderMode?:DRAFT|EXPORT,
draftPolicyVersion?:"duration-review-v2",presentation?,policy:AUTO|COHESION|DURATION|LOCAL_STORY,
storyMode?:AUTO|FLOW|THEME,storySceneId?:<uuid>,
query?,templateId?,variants:1|2|3,captions:OFF|AUTO,tracking:boolean,language:auto|ja|en,
transcriptionTaskId?,trackingTaskId?}`.
Defaults and exact bounds are in the core `mediaTaskCreateSchema`. The historical
default remains COHESION. AUTO requires explicit DRAFT and is the new-project UI
default when the local semantic service is not configured: bounded English/Japanese metadata cues rank events and preserve whole-shot
context without a required query. This is a deterministic metadata heuristic,
not learned scene understanding. Only COHESION accepts a nonempty query; DURATION
prioritizes length. Every selected shot remains in source order. AUTO stores
versioned `semanticEvidence` as immutable creation provenance; it is rebuilt after
speech refinement and does not describe subsequent manual edits. Missing useful
cues falls back to cohesion; exhausted optional ranking falls back to a validated
window. Prepared AUTO uses `aisa-prepared-content-highlight-v4` with the existing
v3 frame clock and immutable normalization receipt. Missing or unreliable
ASR/tracking produces explicit warnings
and FIT/segment-only evidence, never invented word times or motion. An explicit
DRAFT intent creates editable projects and immutable revisions without render
runs or derivative reservations. Only explicit editor generation encodes them.
An EXPORT task atomically queues projects and EXPORT runs; inspect the render
state before claiming an MP4 is ready. `presentation` and the draft duration
policy require explicit DRAFT intent. Generation presentation omits
`centerCropConfirmed`, includes the framing policy in request/cache/result
identity, and cannot preconfirm a proposal.

LOCAL_STORY requires explicit DRAFT and a configured authenticated local semantic
Gateway; otherwise intake returns `LOCAL_STORY_ENGINE_UNAVAILABLE`. Configured
new-project forms default to this policy with `storyMode:AUTO`; FLOW follows the
observed narrative and THEME groups related observations. Only LOCAL_STORY accepts
storyMode. The server pins a distinct LOCAL_OLLAMA model/runtime/schema/config
identity in the task envelope. It does not reactivate the withdrawn STORY/Codex
provider. There is no client-supplied model, endpoint, schema or shell command.

By default, LOCAL_STORY prepares a full-source transcript when available,
including when captions are OFF, and analyzes all eligible shots in
coverage-preserving chunks. Set `storySceneId` to a scene UUID from the selected
`analysisRevisionId` to limit transcription and shot selection to that scene.
The analysis revision must have a verified association with the READY media
version. This option applies to a LOCAL_STORY DRAFT without `trailer` or
`storyWorkflowVersion`.

At intake, the UUID must identify exactly one scene within the media time map,
with at least one frame on that map. Every shot must stay within the scene bounds.
Excluded scene types are `ADS`, `LOGO_IDENT`, `OPENING_CREDITS`, `END_CREDITS`,
`BREAK_BUMPER`, `PROMOTION_OTHER_TITLE`, and `PREVIEW_THIS_TITLE`. A scene that
fails these intake checks returns HTTP 422 `LOCAL_STORY_SCENE_SCOPE_INVALID`.

After HTTP 202, poll `GET /api/library/media-tasks/<id>` for the task state and
error. The Worker checks the scene against the prepared frame clock during
generation. If that clock leaves no usable frames, the task fails with
`LOCAL_STORY_SCENE_SCOPE_INVALID`. If the media has an audio track and the scene
transcript is unavailable, the task fails with
`LOCAL_STORY_SCENE_TRANSCRIPT_REQUIRED`.

Immutable transcript/ledger/blueprint receipts bind source, clock, analysis and
model identities. The planner uses real shot or observed utterance spans, retains
source order and required beats, and rejects an infeasible duration rather than
inventing cuts. Local story evidence is separate from AUTO heuristic provenance.
These DRAFT tasks create no render runs; export remains a separate editor action.
Existing tracking and preserve-source framing are reused; this policy does not
add visual object recognition or establish semantic accuracy. An externally
supplied transcriptionTaskId is rejected for LOCAL_STORY.

New caption-enabled non-LOCAL_STORY GENERATE tasks pin the speech-selection policy version in
their server-owned envelope. They transcribe a bounded context around the anchor,
refine whole-shot selection against observed speech spans, and then derive captions
and tracking from that final selection. The immutable result records the context,
boundary decisions, model identity and transcript fingerprint. Known unsafe ends
are rejected; missing ASR or unknown physical source edges are explicitly labeled
fallbacks. Internal context limits are not treated as source edges. An unsupported
unfinished legacy policy fails with `SPEECH_SELECTION_POLICY_CHANGED`; completed
history and same-key receipts remain readable. `NO_SPEECH_SAFE_WINDOW` asks for a
different desired length rather than silently cutting known speech.

AUTO DRAFT proposals share one 200,000-expansion budget across initial ranking
and speech refinement. If additional speech search reaches that limit, the
validated initial timeline is retained with observed speech evidence and
`SPEECH_SEARCH_LIMIT_REVIEW_REQUIRED`; it is not described as speech-safe.
The worker does not reset the budget or start an export. Other policy failures
remain unchanged.

The prepare-and-generate UI composes the existing preparation and task endpoints;
it does not add preparation idempotency or cancellation to the API. It polls only
the returned material ID, pauses for unverified associations, and uses the same
GENERATE key/body to recover an uncertain task response.

Completed TRANSCRIBE/TRACK prerequisites must match the immutable source, analysis,
time map, language, model, algorithm and tracking frame clock, and must cover the
selected window. Invalid, unverified or incomplete prerequisites are refused.
New tracking uses `cfr30-frame-clock-v1`; unfinished legacy tracking tasks fail
before cache adoption, while completed legacy history remains readable. Distinct
GENERATE request keys always create fresh projects rather than returning mutable
projects from an earlier request. Same-key idempotent replay is preserved.

Future trusted input capture is disabled unless both
`BITOVP_CAPTURE_INPUT_BASE_URL` (HTTPS origin) and
`BITOVP_CAPTURE_INPUT_SECRET` (at least32characters) are configured.
`GET/HEAD /api/encoding-input-captures/<id>/content` authenticates its own
receipt-bound expiring Basic HMAC capability; it does not accept UI cookies
as capability proof. The provider input uses a pinned object version or
generation. Only single-input, zero-start, transform-free ingest is admitted.
Authoritative account/encoding/locale-bound analysis retrieval plus verified
normalization receipts can produce `CAPTURED_INPUT`. Legacy snapshots never
acquire that provenance retroactively. Capture credentials are not logged.

`GET /api/library/media-versions/<id>/media` and
`GET /api/library/artifacts/<id>/media` use the saved object identity and size,
private/no-store responses and bounded Range reads. Native media URLs carry
`expectedOrganizationId`; a different active organization is refused. Library
playback and re-editing of derived sources use the artifact's saved identity too.

`GET /api/library/artifacts/<id>/download` streams the complete MP4 as an
attachment, using bounded reads of the same saved object version. Use the
artifact's organization-bound `downloadUrl` for files larger than4MiB. If the
object changes or a transfer becomes incomplete, the download fails; it does not
concatenate bytes from a new version. Preview range limits stay unchanged.

Preparation supports MP4/MOV H.264 or 8bit HEVC, yuv420p, BT.709 SDR,
progressive fixed 24/25/29.97/30fps, square pixels, no rotation and zero-based
video/audio timestamps; optional audio is mono/stereo AAC at 44.1/48kHz.
The video stream must declare its duration
and integer frame count; fragmented MP4 with unknown frame count is unsupported.
Decoded frames must match those declarations, and decoding errors or truncated
media are refused before READY. Supported frame rates are mapped to 30fps;
fully tagged compatible 30fps bytes are preserved. Otherwise supported 8bit
inputs with all three color description fields unrecorded use the explicit
`BT709_8BIT_LIMITED_ASSUMED` source profile and always take the `NORMALIZE` path.
This records an editing default, not proof of the original color interpretation;
`IDENTITY_COPY` is invalid for that profile. Explicit HDR, contradictory color
metadata, full range, VFR and other unsupported inputs are rejected.
Source download is limited to 4GiB and 60 minutes. Edits contain at
most 20 clips and 180 seconds; V1 retains its 128 framing-segment limit.
Preview and master use the same immutable recipe. Master canvases include
1920×1080, 1080×1920, 1080×1080 and 1080×1350 MP4. Only successful EXPORT runs publish to a stable derived Library
entry; previews do not. Original content and analysis are preserved. AISA center
points support per-shot proposals with explicit timeline/orientation review;
continuous tracking uses additional frame measurements through production tasks.
Manual framing changes set `manualOverride:true` so repeated suggestions preserve
an explicitly chosen fit as well as crop. Save and confirmation responses describe
the document committed by that CAS; a later editor's save is never substituted.
Both input and output storage credentials remain protected by tenant-scoped
references while an editing material uses them. Pending artifact adoption and
Library registration retry after a30-second wait, without occupying the next
eligible render's turn. The pending artifact identity survives those retries.

The `bitovp-editing` path segment, including case variants, is reserved for managed
editing output. Watch-folder scans and submission retries exclude that namespace
independently of credential aliases and rule creation time. Re-encoding such an
output requires an explicit manual submission.

### Submit an encoding job

Send `{"plan": <EncodingPlan>}`; a bare plan returns 400.
[Native HEVCv2 contract](user-guide/VOD.md#advanced-video-audio-and-subtitles): account-gated MCTF/perceptual controls, strict fields/ranges; ordinary H265 rejects them. Unset/OFF/zero remain distinct.
Per-Title numeric template bitrate returns `PLAN_PER_TITLE_BITRATE`; use null and `perTitleSettings` bounds.
For presets or `packages/core/src/plan/__fixtures__/*.plan.json`, replace
`<INSERT …>` / `{YOUR …}` placeholders and `credentialId`s first.

```bash
# submit
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -H "Idempotency-Key: $CREATE_KEY" \
  --data "{\"plan\": $(cat plan.json)}" https://ovp.example.com/api/encoding-jobs
# → 201 { "id": "<jobId>", ..., "issues": [...] }   (`issues` carries
#   non-fatal warnings; 400 lists validation issues — the same
#                              validator the wizard runs, C1–C37 rails included)

# poll
curl -H "Authorization: Bearer $TOKEN" "https://ovp.example.com/api/encoding-jobs/<jobId>"
# → { "status": "QUEUED|RUNNING|FINISHED|ERROR|CANCELED", "doneSteps": …, "stepLog": […] }
```

Terminal: `FINISHED`, `ERROR`, `CANCELED`. Poll ≥5s (UI default), not enforced.
STOP intent: Retry409; [re-run/rollout](user-guide/VOD.md#copy-retry-and-cancel).

## Workflow 2 — live channel lifecycle

Queued/provisioning `cancel-start`: [durable generation-bound contract](user-guide/LIVE.md#stop-and-broadcast-again).

For a managed AISA channel with `canRetryAisaFinalization: true`, the authorized
operator can POST `{"action":"retry-finalization","runId":"<runId>","encodingId":"<encodingId>"}`
to `/api/live-channels/<channelId>/actions`. Use the current run and its encoder
from the channel detail. A changed binding or ineligible recovery returns 409.

`GET /api/live/orphan-inventory?bitmovinAccountId=<uuid>`: VIEWER/manual/read-only,
`no-store`; returns account ID, ISO `checkedAt`, counts: `running` (non-terminal),
`unexplained` (untracked), `contradicted` (terminal-channel mismatch), `inFlight`
(CREATED/PROVISIONING). Needs-review=unexplained+contradicted, not orphan/ownership
proof (may be other tools). No STOP/enqueue/polling. Account-scoped; ≤10×100 LIVE
records/1,000 channels. UUID400/account404; failed/malformed/unstable/incomplete
or over-limit502: **no counts**, not0.

DASH delay/update: plan/log ms → SDK request/audit seconds (once).
By default, new encodings and re-airs use Live HD when the configured input, renditions and outputs meet the HD limits. All other configurations use Custom Live. Previous `AUTO`, `HD` and `CUSTOM` values keep this automatic assessment. Only `plan.start.encodingOption: "CHANNEL"` selects the [24/7 channel start](https://developer.bitmovin.com/encoding/reference/livepostencodingencodingslive247channelstartbyencodingid). Check entitlement, charges and both organization limits before starting. The worker and cURL export follow the recorded route, including on retry.

For a running channel, POST `{"action":"reset-timeshift","cutoffDateTime":"2026-12-15T12:34:56Z"}` to `/api/live-channels/<id>/actions` to remove segments starting at or before that UTC instant. Choose at most one of `cutoffDateTime`, `offsetInSeconds` and `residualPeriodInSeconds`. Omitting all three resets to the live edge. Omit `manifestIds` for all manifests. A UTC cut and the independent `resetMediaSequence: true` flag require Encoder 2.295.0 or later. The flag restarts HLS numbering at zero and may stall existing players. Use it only before playback begins.

```bash
# CREATION PROVISIONS IMMEDIATELY and bills, even with a schedule.
# CREATED is the initial state, NOT a register-now/start-later mode.
# The {"plan": …} wrapper is required; a bare wizard plan returns 400.
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -H "Idempotency-Key: $CREATE_KEY" \
  --data '{"plan": <LiveChannelPlan>}' https://ovp.example.com/api/live-channels
# → { "id": "<channelId>", "status": "CREATED" }

# Queued start/stop. Start accepts CREATED/ERROR/STOPPED → PROVISIONING;
# not needed after a normal create, but recovers an ERROR enqueue failure.
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  --data '{"action":"start"}' "https://ovp.example.com/api/live-channels/<id>/actions"
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  --data '{"action":"stop"}' "https://ovp.example.com/api/live-channels/<id>/actions"

# status (includes streamKey/encoderIp once RUNNING)
curl -H "Authorization: Bearer $TOKEN" "https://ovp.example.com/api/live-channels/<id>"
```

Stop also stops attached feeders. `DELETE /api/live-channels/<id>` removes a stopped channel.

`POST /api/feeder-sessions` accepts optional `playbackMode: "LOOP" | "ONCE"`
(omitted = `LOOP`). `ONCE` is an immediate, single-pass input and requires an
`Idempotency-Key`. The list and detail APIs expose `playbackMode`,
`playbackDispatchedAt` and `playbackReceipt`. See the
[single-pass contract](feeder-single-pass.md) for the request, retry responses,
source validation, EOF evidence and encoder shutdown.

The paid verification runner uses the operator-only
`/api/live-channels/verification/v1` protocol for creation, recording and
stops. A GET with `verificationId` and `requestId` reads an existing receipt
without submitting work. For LOOP inputs check the dispatch state before
considering the request delivered. On `FEEDER_ENQUEUE_UNCONFIRMED`, check
the existing feeder and avoid creating another session. The feeder list accepts `snapshot=1` together with
`liveChannelId` and `queue=1` to return a generation and total across cursor
pages. See [Live execution and recovery](VERIFY-ENVIRONMENT.md#live-execution-and-recovery).

The status body's `playbackLinks[]` carries one entry per manifest with `url`
(or `null` plus a coded `reason`) and `via`. For an Akamai MSL output the URL
is derived from the `AKAMAI_MSL` credential's optional `config.edgeBaseUrl`
(`POST/PATCH /api/credentials`, ADMIN: an https event root with no query,
userinfo or trailing slash, on a public host, ≤ 512 chars) plus
`/<manifestName>`, reported as `via: "credential-edge"`; without it the reason
is `MSL_EDGE_URL_NOT_CONFIGURED` with the `credentialId` to configure. The
link is the viewer's edge, not proof that the encoder is publishing.

```bash
# slate content on a RUNNING channel (C36). READY means REGISTERED, not
# playable: a clip whose frame rate / audio sample rate differ from the live
# ingest registers READY and the insertion fails at air time. So the clip is PREFLIGHTED against the ingest first, from the
# storage inspection the worker runs on it.
#
# 1. preflight — 202 {status:"PENDING", inspectionId} while the inspection runs
#    Poll with the returned inspectionId at the top level, alongside
#    bitmovinAccountId and source (or input). Keep this ID on registration.
#    A 200 response carries {status:"DONE", verdict, differences, probe, ...}
#    once it lands. verdict ∈ OK | INCOMPATIBLE | UNVERIFIED; UNVERIFIED carries
#    `standDown` (NO_INGEST_REFERENCE, NO_PROBE, NO_CREDENTIAL, INPUT_UNRESOLVED,
#    INSPECTION_FAILED) and a `note`. Nothing is created at Bitmovin.
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  --data '{"bitmovinAccountId":"<accountId>","source":{"credentialId":"<credId>","bucket":"in","key":"slates/brb.mp4"}}' \
  "https://ovp.example.com/api/live-channels/<id>/insertable-content/preflight"
#    Poll only the original inspection while pending, including after
#    QUEUE_ACK_UNCONFIRMED. Wait for DONE and check the verdict and code.
#    To retry a terminal delivery failure or inspect a new version at the
#    same location, send that location's inspectionId and reselect=true to
#    preflight. Use the new ID it returns. A code blocks registration.
#    For a different source or input path, start preflight without the old
#    inspectionId or reselect. If the new location has its own history,
#    use the inspectionId returned for that location.
# 2. register — `content.source` (the server mints the Bitmovin input from the
#    vaulted credential) OR the raw `content.inputs:[{inputId,inputPath}]`,
#    exactly one of the two. A leading "/" on the path is stripped and echoed
#    back in `preflight.inputPath`. 409 details.code SLATE_UNINSPECTED while the
#    inspection runs. A DONE preflight carries `preparation`: a still or
#    an ingest-matching MPEG-TS registers inline (201 + `preflight`: verdict,
#    standDown, `summary`, stamped on the content's `description` unless you
#    supplied one); anything else answers 202 {normalization, preflight} — the
#    worker converts the file to an ingest-matching MPEG-TS in the channel's
#    S3 output (`preflight.conversionDestination`, else next to the source)
#    and registers that; poll
#    GET …/insertable-content/normalizations (status; `insertableContentId`
#    once READY; caller `description` dropped). An unreadable or unprobed
#    file, or a raw `inputs` mismatch (an MKV blocks), is 422
#    SLATE_INCOMPATIBLE.
curl -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  --data '{"bitmovinAccountId":"<accountId>","inspectionId":"<inspectionId>","content":{"name":"brb","source":{"credentialId":"<credId>","bucket":"in","key":"slates/brb.mp4"}}}' \
  "https://ovp.example.com/api/live-channels/<id>/insertable-content"
```

### Recover a lost Live creation response

If the original request used an `Idempotency-Key`, send the same header in
the same organization to `POST /api/live-channels` with only this body.
The lookup neither creates a channel nor starts provisioning.

```json
{"mode":"inspectLiveCreation","requestDigest":"<64 lowercase hexadecimal digits>"}
```

Compute `requestDigest` as the SHA-256 of the UTF-8 bytes of the accepted
creation body, including the `plan` wrapper and any schedule or template
fields. Use [`canonicalCreateRequestJson`](../apps/web/src/lib/creation-submission-contract.ts)
to sort object keys recursively, keep arrays in order and omit formatting
whitespace.

A match returns 200 with `{"id":"<channelId>"}` and `Cache-Control: no-store`,
even if the stream key is now assigned. A 404 with `CREATE_REQUEST_NOT_FOUND`
means no receipt is visible yet. The original request may still be running.
Check again before changing reservations or submitting a new request.
A 409 with `CREATE_REQUEST_CONFLICT` indicates a different request digest.
A 410 with `CREATE_REQUEST_GONE` means the original channel was deleted.

### Live ad breaks and ESAM media points

For a running channel, use an OPERATOR or ADMIN session. Replace the placeholders with IDs from the broadcast you reviewed. Send the current run UUID as `expectedRunId` to reject a change of broadcast. Older clients can omit this field.

To request an immediate 15-second break on one output, POST to `/api/live-channels/<id>/actions`.

```json
{
  "action": "scte35",
  "requestId": "<new-uuid-for-this-break>",
  "expectedRunId": "<run-uuid>",
  "cueDuration": 15,
  "manifestIds": ["<current-hls-manifest-id>"]
}
```

Use a positive duration in seconds. Supply distinct manifest IDs from the current provider encoding. **Omitting `manifestIds` requests all manifests.** An empty array is invalid. Keep the same request ID, duration and targets when checking a lost acknowledgement. The order of targets does not matter. If the provider outcome is unknown, reconcile it before sending another cue. A queue acknowledgement does not establish delivery.

To send an external signal, enable ESAM media point insertion in the start settings first. POST the following body to `/api/live-channels/<id>/esam-media-point`.

```json
{
  "bitmovinAccountId": "<account-uuid>",
  "expectedRunId": "<run-uuid>",
  "mediaPoint": {
    "matchTime": "<future-UTC-timestamp>",
    "signals": [{ "offset": "PT2S", "binary": "<standard-base64-signal>" }]
  }
}
```

The web form converts local time to UTC. For direct API calls, use a UTC ISO 8601 timestamp or omit `matchTime` for the earliest possible match. Each signal takes up to 4,096 Base64 characters. Its optional ISO 8601 duration is relative to the match. Here the signal is two seconds later. This is a direct request with no cue request ID. Avoid automatic retries after a lost response. Check the provider result, audit log and actual output first. Use the [test source](../tools/scte35/README.md) for embedded events and separate downstream verification.

### Reserved keys for static RTMPS inputs

Use `GET /api/live/stream-keys?bitmovinAccountId=<uuid>&type=RESERVED&status=UNASSIGNED`
to list candidates. A VIEWER can read this list. It omits the ingest secret.
An OPERATOR can send either of these complete JSON bodies to
`POST /api/live/stream-keys`. Both responses contain metadata only and use
`Cache-Control: no-store`.

| Request body | Success |
|---|---|
| `{"mode":"reserveForLive","bitmovinAccountId":"<uuid>","name":"primary"}` | 201 with a new reservation ID |
| `{"mode":"inspectForLive","bitmovinAccountId":"<uuid>","streamKeyId":"<uuid>"}` | 200 with the current assignment, including the encoding and ingest point IDs when available |

Use one mode per request. Unknown modes and mixed request shapes return 400.
If listing keys or inspecting a key returns 429, wait until the time or delay
in `Retry-After` has elapsed before checking again.
If a reservation response is lost, check the list before requesting another
key. A second reservation can create a second key. The original POST form
with a `streamKey` object and the individual OPERATOR GET at
`/api/live/stream-keys/<id>?bitmovinAccountId=<uuid>` can return the
secret in `value`. Keep those responses out of logs.

For `plan.liveInput.kind = "REDUNDANT_RTMP"`, send
`{"type":"ASSIGN","streamKeyId":"<uuid>"}` in each reserved point's
`staticIngestPoints[].streamKeyConfiguration`. Use a distinct ID for each
point. To have the provider issue a temporary key for a point, use
`{"type":"GENERATE"}`. Send the reservation ID only in the input configuration.
A placeholder such as `autoprimary` in `plan.start.streamKey` is unsuitable
for publishing.

Creation and start check the selected account and all reservations together.
Read `details.code` on refusal.

| HTTP | Code | Recovery |
|---|---|---|
| 422 | `LIVE_STREAM_KEY_DUPLICATE` | Choose a different key for each point. |
| 409 | `LIVE_STREAM_KEY_IN_USE` | Wait for the prior broadcast to stop and the provider to confirm release, or select another key. |
| 409 | `LIVE_STREAM_KEY_RESELECT` | Refresh the account and key list, then select the reservation again. |
| 503 | `LIVE_STREAM_KEY_CHECK_PENDING` | Recheck availability before retrying. Reuse the original creation request and idempotency key if the outcome is uncertain. |

A reservation can change after acceptance. The worker checks again before
creating the input and sending a new START. Inspect the current run if either
check fails. Reuse a reservation once the previous broadcast has stopped
and the provider reports `UNASSIGNED`. If cancellation interrupted input
creation, the channel can be `STOPPED` while the input request is still
unconfirmed. Resolve that request before reusing the reservation.

## Workflow 3 — VMAF results and exports

```bash
# list VMAF jobs (filter by encoding job)
curl -H "Authorization: Bearer $TOKEN" \
  "https://ovp.example.com/api/vmaf-jobs?encodingJobId=<jobId>"

# per-job results + pooled metrics
curl -H "Authorization: Bearer $TOKEN" "https://ovp.example.com/api/vmaf-jobs/<vmafJobId>"

# export (CSV/JSON)
curl -H "Authorization: Bearer $TOKEN" \
  "https://ovp.example.com/api/vmaf-jobs/<vmafJobId>/export?format=csv" -o vmaf.csv
```

Exports include all stored frames; `result=<resultId>` selects one rendition.
JSON retains its two-space formatting. The first CSV columns are
`rendition,frameNum,vmaf,psnr`. Unmeasured PSNR is empty. With row evidence
the export appends `referenceWidth,referenceHeight,referenceFps,frameCenterSeconds`
after any metric-specific columns. JSON adds the rendition's `reference` and
each VMAF frame's `frameCenterSeconds`. Unknown values stay empty or null.
Times are relative to the measured presentation, including for the aligned
Live clip. They do not identify a wall-clock broadcast time. Parse CSV by
column name. Check that the download completed and discard partial files on
error. The detail endpoint returns at most 1,500 chart points per result with
bucket minima and the first worst frame preserved. `frameCount` reports the
full count of scored samples for VOD.

### Live VMAF

For pseudo-live channels, `POST /api/live-channels/<id>/capture-vmaf`
accepts a JSON body such as `{"windowSeconds":120}` (10–600 seconds).
Wait for one confirmed looping file feed on the current airing. A single
play, multiple possible publishers, a change of attempt or insufficient
source evidence can prevent admission. Resolve a conflict before making a
new request. If the queue acknowledgement is uncertain, keep the returned
job ID and query its status. Each capture uses its original run, push
attempt and source version, even after another broadcast starts. The
capture window ends at admission. Media written later cannot substitute
for expired segments. An attempt must have verifiable source and ingest
evidence, and its output destination must still match the airing.
The worker requires a versioned or conditional read of each selected
object. For an admitted capture, `capture-attempt-clock-unknown` means
the media timestamps could not be mapped to the confirmed feed interval.
The worker withholds the mean and preserves diagnostic readings. Check
HLS program dates or the dynamic DASH availability and Period clocks.

For a LIVE job, read `liveResults` in both list and detail responses.
The legacy summary arrays only carry comparable rows. In the detail
response, `frames`, `frameCount`, the distribution and the worst frame
refer to samples accepted for aggregation. The chart may downsample
those samples. Use the export for exact frame-level analysis.

- Check `jobStatus` at the top level of a Live JSON export or in the last
  column of its CSV. Only a `FINISHED` capture can publish a pooled score.
  For other states, `job-not-finished` keeps candidate readings in diagnostics.
  Only compare finished rows with `scoring.status=comparable` (CSV `status`).
- A single extreme picture can obscure an otherwise clear match. When
  both halves and the full segment independently confirm the same phase
  without that picture, `isolated-frame-alignment` marks a reference estimate.
  The zero-based `live.segments[].isolatedFrame` is omitted only from alignment.
  Its actual score still counts if sampled and inside the verified interval.
  When one half has weak luma evidence, both halves must still select the
  same offset. The full segment must pass the usual confidence threshold
  separately for luma and motion, excluding both transitions touching the
  isolated picture. Each half normally needs a strong motion match.
  If the first or last picture is isolated, its half can also qualify when
  luma and motion each uniquely select the same offset and at least one
  signal rules out each alternative at the usual threshold. The opposite
  half still needs a strong motion match on its own.
  When both fits run, their offsets are checked per segment before
  calculating window confidence and drift. When the fits disagree on a
  segment's offset, `signature-conflict` excludes that segment from scoring
  and keeps the row out of comparisons. A verified neighbouring segment
  can still contribute, including when only motion distinguishes it.
  The enriched fit uses only differences between pictures within the same
  segment. The first picture remains eligible for scoring. This prevents a
  missing initial difference from determining the offset. An enriched-only
  match at an isolated edge extreme must also hold without the transition
  touching that picture. If a conflict disappears when that transition
  is removed, the retained position still needs independent support.
  Neither fit may confidently indicate a different position without the
  disputed picture.
  The minimum sample count still uses the full
  segment length. `live.signatureMode` is `enriched` when the fallback
  supplies a match. Confirmed retries retain their `isolatedFrame` marker.
- `live.captureSelection.timing.decodedFrames` counts decoded output pictures
  before conversion to the scoring frame rate. `capture-frame-rate-conversion`
  means a dropped or repeated frame is possible, even if totals agree.
  The row is reference-only. The normal sampling counts below use the
  scoring grid after conversion.
- Missing or unreadable stored readings affect only that rendition.
  In detail and JSON exports, `diagnosticFrameCount` is null for such rows.
  In CSV, a row with no frame number or scores carries the issue
  `missing-frame-data` or `invalid-frame-data`. No partial series is published.
- `scoring.status` is `comparable` for verified samples, `reference` for
  estimates with limitations, `unavailable` when no score can be reported
  or `unknown` for historical decisions without sufficient evidence.
  Check the model, cadence and sampling stride before comparing scores.
  An unavailable mean has no numeric value. A measured zero is still zero.
- `scoring.total` counts output positions. `scored` counts actual samples,
  `included` counts those pooled, `sampledOut` counts intentional gaps
  and `missing` counts unexpected gaps. When sample positions cannot be
  verified, the two gap counts are null. A missing frame number remains
  null in diagnostics and blank in CSV. `commonSeconds` describes the confirmed overlap
  in the captured media timelines, independent of the requested interval.
  A frame number is local to its rendition. On a verified grid, add
  `presentationShiftSec` (zero if omitted) to `ptsStartSec` and
  `frameNum / fps` to locate the frame start on the presentation timeline.
  Subtract `commonStartSec` to measure time from the shared interval.
- JSON exports retain accepted samples in `frames` and all stored samples
  in `diagnosticFrames` with an inclusion decision and reason. In CSV,
  group rows by `resultId`, since labels may repeat. Filter each group on
  `included=true` to recompute its pooled statistics. Excluded
  samples have empty `vmaf` and `psnr` cells. Inspect `diagnosticVmaf`
  and `diagnosticPsnr` for the original readings. Missing historical
  decisions stay unknown. Look for `reference-hole`, `unaligned`,
  `outside-window` or `unknown-position` when investigating omissions.

For example, if the scores are 96, 0 and 94 and the middle frame cannot
be aligned, two samples contribute to a mean of 95 and a minimum of 94.
The diagnostic export preserves all three readings and the reason for
excluding the zero.

### VOD execution and measured previews

`qc.vmaf` enables automatic measurement. List rows expose `localRetryAvailable`. OPERATOR `POST /api/vmaf-jobs/<id>/retry` (no body) retries eligible ERROR/local/VOD reports:201 `{id,encodingJobId,status}`; active/ineligible409. Existing outputs and scoring settings are reused; encoding is not restarted.

For measured video previews, request detail with `x-bitovp-vmaf: 2`.
To compare reports, send the same `x-bitovp-compare-jobs` header on each
detail request with up to six comma-separated report UUIDs including the
current report. Each result carries `comparison.reference`, a nullable
`comparison.clock` and `comparison.pairs` keyed by result ID. Only synchronize
when both responses allow `sync` for the selected pair. Compare means directly
only when both also allow `rank`. Missing evidence disables these operations.
Independent playback can still be available without a frame clock.

Use the returned `preview.url` verbatim, including organization binding and
`metric=vmaf2`. Unversioned VMAF links are retired. Existing CAMBI links use
`metric=banding`. The authenticated preview route accepts only measured
objects and checks the version on each read. Single ranges are capped at
4 MiB (206). Invalid ranges return 416. Changed objects, missing provenance
and unretained Live captures cannot be played.

### File QC for stored media

`GET /api/file-qc/jobs` lists reports in your organization. Use `cursor`, `limit`
(default 30, maximum 100), `direction`, `status`, `verdict`, or `encodingJobId`.
`GET /api/file-qc/jobs/<id>` returns the findings, saved profile, and measurements.

An ADMIN can use `GET /api/file-qc/jobs/<id>/shadow` to verify the parallel
scan. View-as sessions are denied. A missing job or a job in another
organization returns 404. The response is private and uncached. The scan
has no effect on the verdict, reviews, delivery gates or exported reports.

- `persisted: false` and `status: "NOT_PERSISTED"` mean that a full job has
  no stored scan at the time of the read. This can occur just after the job
  finishes, on older jobs, or if the separate save failed. A fast structural
  inspection returns `persisted: false`, `NOT_APPLICABLE` and the reason
  `FAST_STRUCTURAL`.
- A stored scan returns `persisted: true`. Check `status` before using its
  observations. Only `COMPLETE` can confirm a scan with zero events.
  `TRUNCATED_AT_CAP`, `INVALID_OR_INCOMPLETE`, `NOT_APPLICABLE` and
  `NOT_SUPPORTED_BUILD` indicate limited or unavailable evidence.
- Schema version 1 includes `detectorVersions`, `receipts`, `reconciliation`,
  `byteStats` and `payloads`. Each payload identifies a detector and input
  stream. Read the event array from `eventsJson`, or base64-decode and gunzip
  `eventsGzip` to get UTF-8 JSON. The stored evidence budget is 2 MiB per job.
  If verification fails, the endpoint withholds the evidence and returns
  `INVALID_OR_INCOMPLETE` with `reason: "EVIDENCE_MISMATCH"`.

For a finished full report, use `GET /api/file-qc/jobs/<id>?series=audio&track=0`
to retrieve one audio track separately. `track` is a zero-based ordinal into
`signalSummary.audio` and defaults to 0. `streamIndex` identifies the input stream.
Each metric retains its own `atMs` timestamps. Loudness is in hundredths of LUFS
and stereo correlation in thousandths. A null value or an empty array indicates
no measurement. The response marks `partial` for an incomplete scan, truncated
evidence, gaps between samples or unavailable expected data. Each metric contains at most 14,400
observations. Requests for an unavailable track or a restricted staging report
return 404. Omit `findingCursor` when requesting audio.

Use `GET /api/file-qc/jobs/<output-id>?series=reference` to compare a finished
full output with its linked intake. The response includes `referenceQcJobId`,
the measured intake `tracks` with their `ordinal` and `stream`, and `audio` in
the format above. For multiple tracks, `audio` is null until you add
`&track=<intake-ordinal>`. A single measured track is selected automatically.
Only the linked, finished full intake in the same organization is eligible.
An inaccessible report or unavailable measurement returns 404.

An OPERATOR can submit `{\"credentialId\":\"<id>\",\"bucket\":\"input\",\"objectKey\":\"master.mov\"}`
to `POST /api/file-qc/jobs`. The default direction is `INTAKE`.
For `OUTPUT`, supply `referenceQcJobId` to compare with an intake report and
`presetId` to evaluate its DeliverySpec v2 artifact constraints. Supply a
`requestKey` UUID when submitting work that may need to be retried.

Use `GET /api/file-qc/jobs/<id>/report` for a finished job with
`format=json`, `pdf`, `notice-ja`, or `notice-en`. An OPERATOR can cancel a job
through `POST /api/file-qc/jobs/<id>/cancel` and review findings with
`PATCH /api/file-qc/jobs/<id>/findings/<findingId>`. A waiver requires a reason.
An OPERATOR signed in to the browser can request
`GET /api/file-qc/jobs/<id>/findings/<findingId>/preview?expectedOrganizationId=<org-id>`
for an eligible timed finding. For the full program use
`GET /api/file-qc/jobs/<id>/preview?expectedOrganizationId=<org-id>`.
For a specific audio track include `&audioStream=<stream-index>` on the initial
request and all subsequent media requests. The selected stream must agree with
an audio finding. A comparison never guesses between ambiguous input tracks.
Send `X-QC-Review: 1` on the initial request. Follow HTTP 202 with the same
request after the indicated `Retry-After` delay. A successful response includes
a short-lived `grant` and the playback `range` in seconds. Append `&grant=<grant>`
for media GET or HEAD. Request a single byte range at a time.

A versioned AVC MP4 on S3 or Generic S3 can play directly. For eligible MOV,
MXF or MP4 sources up to 4 GiB, the private proxy checks the measured SHA-256
before FFmpeg runs. One video stream and zero container and video start
times are required. The review copy grants no delivery or publication rights.
For a selected original audio channel, add
`&series=audition&audioStream=<stream>&channel=<zero-based-channel>&atMs=<ms>`
to the full-program URL and send `X-QC-Audition: 1`. The response is a
bounded mono PCM WAV centered on the requested time, clipped at the edges.

For a finished full output, append `&compare=<referenceQcJobId>` to the initial
request to include its linked, finished full intake in the same organization.
Both files must support playback and cover the entire output finding. The
response includes `inputGrant`, `outputGrant`, `range` and `frameGrid`. The range
adds up to five seconds on either side with the review header, otherwise up to two seconds, within both durations. Keep both query
parameters and append `&side=input&grant=<inputGrant>` or
`&side=output&grant=<outputGrant>` for media GET or HEAD requests. Each grant
binds the session, review target, both reports, measured sources and chosen side.

Use `POST /api/file-qc/jobs/<id>/findings/<findingId>/assessment` with
`{"organizationId":"<active-org-id>"}` as an OPERATOR to read prior decisions
for a black, freeze or silence finding. The last 20 matching decisions use
the same source bytes, location, profile, direction, rule, stream and interval.
The configured local model receives only selected measurements and rule names.
A missing response returns null advice. Neither history nor advice changes any
review, gate or verdict. A waiver, false positive or explicit confirmation of
intent for an eligible intake warning must include a reason to release the gate.

When both measured timelines start at zero and share a constant cadence
covering the range, `frameGrid` gives the frame period in seconds as `num / den`
and the smaller observed frame count as `count`. Supported rates are 1–240 fps.
Otherwise `frameGrid` is null and review uses elapsed time. Matching timestamps
do not establish content alignment after edits.

`GET /api/file-qc/profiles` lists built-in profiles and organization profiles.
An ADMIN can add an organization profile with `POST` and edit it with
`PATCH /api/file-qc/profiles/<id>`. Include `expectedRevision` when editing.

#### Require input QC before a VOD encode

This is optional. An OPERATOR acting as themselves can check the latest full
intake report with `POST /api/file-qc/encoding-input`. This read-only check
starts neither a scan nor an encode. Send the exact object key without a
leading slash. Keep the original spelling and case.

```json
{
  "credentialId": "00000000-0000-4000-8000-00000000000a",
  "kind": "GENERIC_S3",
  "bucket": "incoming",
  "objectKey": "episode-04/master.mov"
}
```

Choose `S3` for AWS S3 or `GENERIC_S3` for a Generic S3 connection. The file
must have a version ID and ETag, be at most 4 GiB, and contain one video
stream. All selected video and audio streams must come from that file. Use
a single encoding without auxiliary files, audio passthrough or
timeline preparation. Enable QC and configure the same encoder-accessible
HTTPS `BITOVP_CAPTURE_INPUT_BASE_URL` and `BITOVP_CAPTURE_INPUT_SECRET`
(at least 32 characters) on web and worker.

- On `PASSED`, copy the entire returned `selection` object
  (`reportId` and `targetDigest`) into `plan.intakeQc` when you explicitly
  submit `POST /api/encoding-jobs`. Omission keeps ordinary submission behavior.
- For `INCOMPLETE`, wait. For `REVIEW_REQUIRED`, review every active warning
  and record a reason for a waiver or false positive. A review cannot clear
  an active error or fatal finding.
- For a missing, failed, incomplete-evidence or outdated report, resolve the
  cause and run a full intake check. A structural inspection cannot qualify.
  A newer full check supersedes older results, including while it is running.
  For a changed file or profile, obtain a fresh selection. For unavailable
  access or a gateway issue, restore the connection and retry.

The service rechecks the selection on submission and before starting the
encoder. A changed or unqualified selection blocks submission with HTTP 422
and `details.code` of `INTAKE_QC_REQUIRED`. The worker requires a version-pinned
HTTPS input for each stream and stops on a mismatch. The check does not
authorize delivery. Dedicated staged publication applies its own input and
output checks separately. Other submission paths without an intake validator
reject plans that require this check.

#### Translate a timed transcript for local review

An OPERATOR acting as themselves can send a short transcript batch to
`POST /api/file-qc/jobs/{id}/speech-translation` for a finished full report
in their organization. This explicit action uses the existing local
`BITOVP_AISA_TRANSLATION_BASE_URL` (loopback, path `/v1`) and
`BITOVP_AISA_TRANSLATION_MODEL`. It never accepts a client-supplied model
or endpoint. Do not include audio, images or storage credentials.

```json
{"targetLanguage":"ja","segments":[{"number":1,"text":"Good morning."}]}
```

Send 1–16 consecutive segment numbers per request and at most 1,600 text
characters in total (500 per segment). The endpoint accepts up to 16 KiB
and limits requests to 60 per minute per actor and organization. The
response contains `model` and ordered `translations` with `number` and
`translation`. A missing or incomplete model response returns HTTP 503.
For a cold model, send `Accept: application/vnd.bitovp.qc-translation+json`
as the only accepted media type. After authorization, validation and rate
limiting, the server starts a private JSON response and sends only JSON
whitespace while waiting. The inference budget is 660 seconds per batch.
HTTP 200 means the wait was accepted. Use a translation only when the
complete document contains `status: "COMPLETE"`, the expected model and
all the numbered translations in order. Treat `status: "UNAVAILABLE"`,
an interrupted response or an invalid document as a failed batch.
Canceling the response aborts the upstream request. Requests without
this header retain the ordinary JSON response and 90-second budget.

The browser keeps the original timings and requires the full translation
before using it for review. Machine translation does not approve a report.

#### Download a checked MP4

Use `POST /api/file-qc/jobs/{id}/delivery` with a personal OPERATOR or
ADMIN session in the active organization. The path identifies the manual
output report. The server resolves the storage targets. The first request
supplies only the expected evidence from the report.

```json
{
  "action": "DOWNLOAD",
  "organizationId": "aa000000-0000-4000-8000-000000000001",
  "inputId": "bb000000-0000-4000-8000-000000000002",
  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "size": 12345678
}
```

This operation requires current, independently measured and explicitly
linked full signal reports for two versioned S3 or Generic S3 objects.
Use a zero-offset timeline and an AVC MP4 with AAC audio. Resolve warnings
and keep the applicable profile and delivery preset current. Reports
created for private staging or remediation validation do not qualify.
If `compareKnownIntakeFindings` was requested with `FULL_SIGNAL_REVIEW`, the
intake approvals captured before the output scan must still match the saved
snapshot. Changed, missing or late approvals block delivery. On finalization
a stale approval behind a match ends the output run with
`FILE_QC_INTAKE_APPROVAL_CHANGED`. Review the input again before a new run.
Re-encoded transitions require matching sound during the blackout. Every overlapping
400 ms window is compared at 100 ms steps, including the edges. Missing evidence
or a measured difference over 2 whole LU prevents automatic transfer. This
conservative bound accounts for rounding when limiting changes to 3 LU. Silence
needs local luminance and motion measurements for every affected frame.
If the bounded 32 KiB of local evidence cannot cover a complete interval,
that interval cannot inherit the input review. For a decision based on measured
signals, the download and publication checks require version 2 of the scene
signature on both reports.
A new `CINEMATIC_MATCH` represents a verified transition measured on both
files and carries no operator approval. `MATCHED` identifies an explicitly
approved scene. New and extended intervals keep their independent assessment.

Read the complete binary response. Keep the `X-QC-Receipt` header.
Verify both the byte count and SHA-256 before committing the local file.
Repeat the POST with the same fields, set `action` to `CONFIRM` and
include the header value as `receipt`. Save only if the response returns
`authorized: true` with the same receipt. A receipt identifies the
checked pair and operator. It cannot replace authorization. The audit
records permissions to read and save. It does not certify receipt by a third party.

Requests are limited to 2 KiB and 24 per operator per organization per
minute. The output is limited to 4 GiB. HTTP 409 requires review of the
linked reports. HTTP 412 requires a fresh version check. Discard the
partial transfer on any error or if confirmation is absent.

#### File QC remediation

For a finished File QC report, an OPERATOR can submit a correction to
`POST /api/file-qc/jobs/<id>/remediations`. For example,
`{"recipe":{"kind":"LOUDNESS_2PASS_NORMALIZE","audioStreamIndex":1,"targetLufs":-24}}`
normalizes one measured track. Include a `requestId` UUID to reuse the request
after an ambiguous response. The source credential must support a native S3
create-only upload. The correction uses a separate key in the source bucket.

`GET /api/file-qc/jobs/<id>/remediations` returns up to 50 recent corrections.
The response includes `outputQcJobId` after the version-bound output joins the
QC queue. `FINISHED` means the exact corrected output passed verification.
An OPERATOR can request cancellation with
`POST /api/file-qc/jobs/<id>/remediations/<remediationId>/cancel`.

## Workflow 4 — presets as job templates

```bash
# sample presets (name + opCount; plan bodies fetched per preset)
curl -H "Authorization: Bearer $TOKEN" "https://ovp.example.com/api/sample-presets/<name>"
# → an EncodingPlan with placeholder tokens — substitute and submit via Workflow 1

# your saved presets
curl -H "Authorization: Bearer $TOKEN" https://ovp.example.com/api/presets
curl -H "Authorization: Bearer $TOKEN" "https://ovp.example.com/api/presets/<id>"   # body included
```

### Bitmovin Encoding resource inventory

`GET /api/encoding-native` (ADMIN) reads resources in the saved
`bitmovinAccountId` (UUID) from the current organization. Set `kind=templates`,
`kind=watch-folders`, `kind=inputs`, `kind=outputs`, `kind=video-codecs`,
`kind=audio-codecs`, `kind=subtitle-codecs`, or `kind=filters`. Inputs, outputs,
and codecs require `protocol`, the Bitmovin API type slug, such as `s3-role-based`,
`h264`, `aac`, or `webvtt`. Filters accept a slug such as `scale`, and
omitting `protocol` reads across filter types. The Settings inventory shows
the available types. Collection queries accept `offset` (default 0) and
`limit` (1–100, default 25). Templates also accept `type=VOD` or `type=LIVE`.
The collection returns `{kind,offset,totalCount,items}`. To read a single
resource, pass its UUID as `id` instead of pagination and type filters. The
detail response is `{kind,item}`. Responses include `protocol` when supplied.

Items contain the ID and available name, timestamps, template type or watch
status. Watch-folder details can include the input ID and output count.
Input and output metadata includes the cloud region when present.
Video codec metadata includes available `bitrateBps`, `width`, `height` and
`frameRate`. Audio codec metadata includes available `bitrateBps` and
`sampleRateHz`. Filter records expose the resource ID, name and timestamps.
Responses are private and `no-store`. Template download URLs, connection credentials,
storage paths, and provider diagnostics are kept server-side. Missing accounts and details
return 404. Invalid or failed upstream responses return 502.

## App name and icon

`GET /api/settings/branding` (VIEWER): `{displayName,iconDataUrl}`, default bitovp/null for absent/invalid rows; DB failure500. `PATCH` (ADMIN) merges supplied fields, rejects unknown keys; send defaults to reset. Name: trimmed1–64 Unicode characters, no controls/bidi overrides. Icon: null or canonical static PNG/JPEG/WebP data URL, ≤256KiB, ≤1024px/axis; no URL/SVG. Body≤352000 bytes (413); invalid400. Tenant-scoped/no-store; view-as GET only. Audit: name/icon presence/byte count, no image data.

## Stability promise, spelled out

Additive-only on: `POST/GET /api/encoding-jobs[/id]`,
`POST/GET/DELETE /api/live-channels[/id]` + `/actions`,
`GET /api/vmaf-jobs[/id]` + `/export`, `GET /api/presets[/id]`,
`GET /api/sample-presets/<name>`, `POST/GET /api/api-tokens` +
`DELETE /api/api-tokens/<id>`. Fields may be added; existing fields keep
their meaning; removals or renames are breaking changes.

### VMAF compute selection

`qc.execution` and manual `POST /api/vmaf-jobs` use the same execution object:

- `{"backend":"LOCAL","localMode":"CPU"}` forces CPU decoding and scoring.
- `{"backend":"LOCAL","localMode":"AUTO"}` selects an eligible local GPU,
  otherwise the same-model CPU path. Reports include the actual method and
  selection reason. Delivery gates retain CPU scoring.
- `{"backend":"LOCAL"}` retains the historical worker-environment policy.
- LOCAL execution may additionally set `deadlineAt` to an ISO 8601 timestamp
  with an explicit timezone. The absolute deadline includes queue and resource
  waiting; it is not extended by retry. An expired retry returns 409. Omit the
  field to retain the existing behavior. A worker must be serving the queue to
  record expiry; no completion-time guarantee is implied.
- `{"backend":"CLOUD","profileId":"<id>","budgetUsd":5}` selects a configured
  cloud profile; `localMode` is not accepted for cloud execution.

No binary path or GPU index is accepted from these requests. Remeasure retains
the requested local mode and selects a new backend snapshot for the new report.
See [local GPU setup and limits](user-guide/GPU-QUALITY.md#choose-local-processing).

`POST /api/vmaf-jobs/<id>/cancel` accepts local and cloud VOD measurements,
including historical local jobs without an execution object. It conditionally
changes PENDING/RUNNING to ERROR and preserves measured results. The response
is `{id,cancelRequested,stopped:false}`: `cancelRequested` is true only when
this request recorded cancellation, and false for an already-terminal job or
a completion that won the race. Acceptance does not confirm process exit or
cloud resource cleanup. LIVE uses its existing lifecycle controls. The Worker
honors cancellation after observing it and prevents completion from overwriting
the recorded error.

Manual `POST /api/vmaf-jobs` additionally accepts
`referencePreparation:"LOSSLESS_DISPLAY_SCALE_REMUX"` with explicit
`execution:{"backend":"LOCAL","localMode":"AUTO"}`. It is unavailable for
cloud, CPU, Banding-only, automatic QC, delivery gates, or `measurementMethod`.
The worker requires an eligible native GPU and a supported display-scale-only
source; it fails rather than falling back to CPU. Only a temporary reference is
remuxed: coded pixels, packets and timing must be verified unchanged. Comparison
uses the **coded raster**, with display scaling explicitly ignored; this does
not validate the displayed presentation. Original storage objects stay unchanged.
Valid per-result evidence appears as `results[].referencePreparation` in detail
and `renditions[].referencePreparation` in JSON exports: source/prepared SHA-256,
original fixed-point display matrix, geometry, stream identity, full packet/frame
counts and hashes, and verified timing flags. Private paths are never returned;
missing or invalid evidence is omitted. CSV columns remain unchanged.

Create/re-run/watch
validation: invalid400, unavailable503. `qc.measurementMethod:"FRAME_INDEX_BT709_10BIT"`:
Cloud generation6. [Eligibility and cancellation](user-guide/QUALITY-AND-MONITORING.md#local-and-cloud-execution).
ADMIN `/api/settings/vmaf-profiles`, `/api/settings/vmaf-credentials`: [CRUD](user-guide/QUALITY-AND-MONITORING.md#local-and-cloud-execution).

- Live RTMP update: OPERATOR `POST /api/live-channels/[id]/actions`; [run-bound request](user-guide/LIVE.md#send-input-and-confirm-delivery).
- Operators can update a channel's external playback URLs with `PATCH /api/live-channels/[id]`. Send `originPlayback` and the `previousOriginPlayback` from the last read (use `{}` for an empty selection). Each accepts optional `hls` and `dash` URLs. A concurrent change returns HTTP 409. [Origin playback](user-guide/LIVE.md#preview-an-external-cmaf-origin).
- Live diagnostics: `GET /api/live-channels/[id]/runs/[runId]/diagnostics` (OPERATOR): `kind=hd-start`, `kind=task` (status and bounded message metadata), and `kind=summary` (the original run/account's requested `data.encoderVersion`/`data.cloudRegion` and concrete `data.selectedEncoderVersion`/`data.selectedCloudRegion`, omitted when unavailable). `kind=ladder` reports encoded streams for the exact run, with provider codec, height, and bitrate where recorded. `data: null` means the statistics are unavailable. An empty array means the provider explicitly reported no encoded streams. Playback remains a separate observation. Task message counts are unknown (`totalMessageCount: null`) for missing or empty SDK-mapped lists; positive counts are preserved. Protocol mentions do not establish negotiated ALPN; free-form messages are withheld by default. Explicit ADMIN-only `kind=task&download=task` returns an attachment with at most 100 messages and 16,384 characters of text per message; provider text may contain sensitive input details and is never saved in audits. `GET /api/live-channels/[id]/runs/[runId]/final-heartbeat` (ADMIN). [Parameters and persistence](user-guide/LIVE.md#heartbeat-and-status-history).
- Experimental MoQ Live: create an encrypted `MOQ` credential with `secret:{relayUrl,authToken?,authTokenType?,playbackUrl?}` and an empty config. `playbackUrl` is a separate HTTPS subscribe URL. Live plan outputs use `{key,kind:"MOQ",credentialId,trackNamespace:[...],draftVersion:"DRAFT_16"|"DRAFT_18",name?}`. Use the normal `POST /api/live-channels` path; creation immediately provisions a billable Live. [Restrictions and import](user-guide/LIVE.md#experimental-moq-delivery).
- MoQ preview readiness: OPERATOR `GET /api/live-channels/moq-readiness` takes either `credentialId`, `draftVersion` and `namespaceComponents` from a draft output or `channelId` for a saved channel. The local configuration check returns `status` (`ready`, `publisher-only`, `needs-configuration`, or `binding-unverified`) and a list of issue codes. The binding for a previously attempted output on a resumed run is checked during playback. Responses are private/no-store and exclude URL, token and license values. Relay reachability and actual playback are evaluated during the broadcast.
- MoQ preview: OPERATOR `GET /api/live-channels/[id]/runs/[runId]/moq-playback` returns the original run's verified single-namespace subscriber descriptor and public Player key, private/no-store. It rejects credentials changed after output creation and never derives a browser URL from publisher credentials. Owner view-as cannot read subscriber capabilities, received-video archives, or raw task downloads. OPERATOR `GET /api/player-assets/moq` serves only an operator-configured local MoQ Player build after size/hash validation. [Player setup](user-guide/LIVE.md#experimental-moq-delivery).
- MoQ history (OPERATOR): `GET .../runs/[runId]/moq-observations` returns saved browser sessions and safe persisted heartbeat metrics. `PUT .../moq-observations/[sessionId]` accepts bounded timestamped observations for the owned active run (up to five sessions; post-stop flush is limited to existing sessions). IDs use canonical lowercase UUIDs. `PUT .../[sessionId]/archive` accepts at most 16MiB of WebM for a registered session; validated video lasts at most 90 seconds and is remuxed for seeking. The optional `x-bitovp-moq-capture-started-at` header carries the browser capture timestamp in UTC with milliseconds. A supplied timestamp is saved as the archive's `captureStartedAt`. `GET` on that archive supports byte ranges. `GET .../runs/[runId]/moq-analytics?impressionId=<uuid>` reads back exact-run Analytics custom latency data, requiring the saved impression and unchanged license digest. Responses are private/no-store; observation data contains no publisher/subscriber URL, token or license key.

Plans accept [CMAF muxings](user-guide/VOD.md#advanced-video-audio-and-subtitles).
