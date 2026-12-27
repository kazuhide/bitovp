# Live mirror access

A Live delivery mirror on S3 can inherit each writer's ACL or require PRIVATE.
Review the direct and copied writes separately. A direct HLS destination on a
PRIVATE mirror must also specify PRIVATE. Changing credentials does not separate
overlapping S3 objects. Fix conflicting destinations before submitting the plan.

## Deployment and recovery

1. Fence Live creates and Live template writes on all unpatched web instances.
   Keep receipt inspection on a patched server. Deploy the new web and worker
   together. Start with `BITOVP_LIVE_MIRROR_WRITES=closed` in each web process.
2. Verify the effective policy on every entry point in an isolated environment.
   New Live channel POSTs, Live template POSTs and Live plan replacements via
   PATCH must return 503 for otherwise valid requests. Existing matching
   receipts must still resolve without a new queue item. Existing channels and
   metadata-only template edits are outside this policy.
3. Use `private-only` to permit plans that require no public S3 mirror
   acknowledgement. Use `confirm` (the default when unset) for normal operation.
   Unknown values close all new Live plan writes. Restart the web processes
   after changing these settings and refresh open tabs.
4. If any restored mirror is more public than intended, close writes immediately
   and set `BITOVP_LIVE_DRAFTS=paused` on the web servers. Reload from the
   original plan. Preserve browser storage and check any channels already
   submitted separately. Pre-upgrade servers do not enforce these settings.
   Keep the patched admission and inspection routes in service during rollback,
   or first verify a separate write fence. If it cannot be verified, defer rollback.

The wizard writes a separate organization-, user- and context-scoped v4 slot
with a seven-day lifetime and a 128,000-character limit. A restored legacy S3
row requires an access choice. Pending choices survive autosaves. Do not copy a
v4 record into an older slot. Within a browser session, count the User Timing
marks `bitovp.live.mirror.restore.{ready,review,invalid}` for restores involving
mirrors. Divide review plus invalid by all three counts to measure the share
requiring intervention. Group web log events `[live-mirror] confirmation rejected`
by action and reason (`missing`, `mismatch`, `principal`). These events contain
no destination or credential data.

## API clients

A public or unresolved S3 mirror write requires a fresh acknowledgement of the
final normalized plan, including template path expansion. The outer JSON object
contains `mode` set to `confirmPublicLiveMirrors`, `request` set to the original
body and `confirmation` from the shared `liveMirrorConfirmation` helper. The
server recomputes this SHA-256 digest from the authenticated organization and
actor, action, normalized plan and ordered effective writes. Actions include
`create` with source preset ID and revision when applicable, `save`, and
`replace` with preset ID and expected update timestamp. The acknowledgement
grants no authority. On 409 with `LIVE_MIRROR_CONFIRMATION_REQUIRED`, reload
and review the final destinations before confirming again.

After a lost create response, preserve the original `Idempotency-Key` and the
digest of the inner request. POST `{"mode":"inspectLiveCreation","requestDigest":"…"}`
to `/api/live-channels` using the same organization, verified actor and key.
The original receipt returns its channel ID even while writes are closed.
A missing or mismatched owner cannot retrieve it. Avoid issuing a new key while
the outcome is unknown.
