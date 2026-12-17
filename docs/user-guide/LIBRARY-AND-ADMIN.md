# Library and administration

[Back to the user guide](../USER-GUIDE.md)

## Content library and storage

Use `/library` to search content, inspect metadata and AI scene analysis, and
open available HLS/DASH/MP4 playback references. The playback filter indicates
that references exist, not that the remote files are still available. A missing
thumbnail does not mean the media cannot play.

Private MP4 and WebM playback requires the source credential to remain
available in the same organization. If the credential is deleted, the library
keeps the metadata and removes the internal playback link. An independent
public link can still play. A record with no remaining playback links appears
under the metadata filter.

For Azure MP4 and WebM files, the library checks the saved storage account
before playback or editing. Older entries can recover an account from the
unchanged encoding plan when the output key, format, credential, container
and path all match. An older plan without an account name remains usable
only if a single credential addressed that container. If the job has been
deleted, an Azure entry needs an account name in its own snapshot.
When the account cannot be verified, the metadata remains available.
Restore the original credential binding or register a new encoding with
verified destinations.

Use `/storage` to browse supported storage credentials, buckets/containers, and
objects. A successful list does not establish write permission. Input and output
paths have different purposes; inspect each before starting work.

### Manage content records through the API

Operators can register a source with `POST /api/library`. Send `sourceId`,
`title`, and one of the source's analysis locales as `locale`. Send
`locale: "und"` when the source's `locales` list is empty. `description` and
`tags` are optional and default to an empty string and an empty array.
Include `contentId` and the current `expectedRevision` to make that source the
next revision of an existing unarchived entry. Resend the current `description`
and `tags` to carry them into the new revision. A successful request returns
`201 {"id":"<contentId>"}`.

To change a title, description, tags, or locale, send those fields with
`expectedRevision` to `PATCH /api/library/<contentId>`. Reload the content
before retrying if either write returns `409` for a changed revision.
[API authentication](../API-USAGE.md)

### Create highlight and portrait clips

Clip creation and editing require an operator-configured local LLM and fresh
worker verification that its dedicated runtime can use the selected GPU. A valid
configuration or installed model alone does not enable clips. Missing, expired or
unverified evidence disables new clip work in the UI, API and worker. There is no
automatic metadata-only or external Claude/GPT fallback. Original content, AISA
inspection and normal encoding remain available. Existing projects, tasks,
completed exports and media remain readable. Cancellation and recovery of an
already committed artifact remain available while new clip work is disabled.

The library home shows original contents. Open a content to find its **Clip drafts**:
one content can have multiple independent editing projects, including alternatives
with the same duration and format. Each draft row shows a small thumbnail,
its name, duration and format, and links directly to its editor. Generated content links back to its
original and editing project. **Create another clip** preserves existing drafts.
The catalog shows the number of exported clips. Open a content entry to play
clips directly from their cards or resize the panel on desktop. **Generation
history** opens earlier tasks and their results when available.

Open a content detail and choose **Edit clips**. The normal flow loads the output
and AISA for that encoding, reuses matching prepared material, and lets you choose
15, 30, 60 or a custom 1–180 seconds. **Create project** opens an edited timeline
with immediate canvas preview. Review and adjust the proposal, then choose
**Generate** to save its current version and start the MP4 export. Creating the
proposal does not queue a render or reserve a derived output.

Manual material and empty-project controls remain under additional tools. An Operator can prepare an
eligible encoded output as an editing material and select an output folder. The
worker saves the source identity, hash and timing information; wait for **Ready**
before creating a landscape or portrait project. Keep generated output outside
watch-folder inputs. FFmpeg and FFprobe must be available to the worker.

Automatic preparation also accepts supported clear VOD HLS outputs. It selects
the video and audio renditions, copies their segments into MP4, then applies the
same editing-material checks below. Supported paired CUE-OUT/CUE-IN annotations
do not alter the footage. Encrypted or live HLS and unsupported playlist features
are refused; a `.m3u8` extension alone does not establish compatibility.

Supported preparation inputs are MP4/MOV with H.264 or 8bit HEVC, BT.709 SDR,
progressive constant 24/25/29.97/30fps, square pixels, no rotation and zero-based
timestamps, with optional mono/stereo AAC at 44.1/48kHz. Fully tagged compatible
30fps sources retain their bytes; other supported frame rates are prepared at
30fps with a saved frame map. Otherwise supported 8bit inputs whose three color
description fields are all unrecorded are normalized using a BT.709 limited
assumption. The source evidence records that assumption; it does not establish
the original color interpretation. Explicit HDR, contradictory color metadata
and full range remain unsupported. The video must declare its duration and frame count. Missing frames
or decode errors are refused instead of silently shortening the source. Source
limits are 4GiB and 60 minutes. VFR, HDR, rotation and unsupported formats require
preparation outside this editor.

The default proposal uses a portrait canvas and a local story-led edit: the model
relates subjects and events in AISA and recognized speech, then proposes a connected
structure within the desired length. Choose automatic, story-flow or thematic
editing. Naming subjects or key moments is optional.
Missing context remains uncertain; the proposal does not guarantee story
understanding or continuous recognition. Safe whole-frame presentation with a
background preserves subjects when the available evidence does not support a crop.
Measured tracking and local captions are used when supported by the source.

For a source with AISA and local story analysis available, choose **Plan a trailer**.
Enter a brief such as “Make a 30-second trailer. Avoid spoilers.” Review the
interpreted duration and disclosure setting before creating the project. Sources
with audio require a full-source transcript. Check the selected source ranges
and review what the finished edit reveals before export.

Advanced settings also offer metadata-based automatic highlights, scene continuity
and closest whole-shot duration. These are explicit selection alternatives, not a
fallback that bypasses the local LLM availability requirement. A folded creation
record shows the selected moments and their evidence; it remains a creation record
after manual edits. Requested length is a maximum: selection preserves source
order and does not repeat footage to fill missing time. Progress, cancellation and
same-request recovery are available while the proposal is prepared. It opens the
same project for review before MP4 encoding.

For an unprepared encoding output, **Create project** resolves its source and
destination automatically. The flow retains your analysis, duration and advanced settings
while the exact selected material is prepared. An unverified association pauses
for review and an explicit continue action. An uncertain preparation response
requires checking the material list; an uncertain generation response offers the
same request for recovery. Stopping the wait may leave accepted generation running;
open its task to inspect or cancel it.

With captions enabled, selection uses measured speech spans from surrounding
audio to avoid starting or ending inside known speech. Captions and tracking use
the refined selection. Missing evidence or uncertain source edges produce a
warning and metadata-based fallback. If no safe whole-shot window fits, a draft
can retain the proposal with a speech-review warning and the observed evidence.
It does not claim safe dialogue cuts. Existing automatic-export requests still
refuse known unsafe cuts. Review the timeline for dialogue and story completeness.

Automatic adoption requires a recorded source association. Captured input
identity, an editor's explicit time/geometry/content checks and authored demo
metadata have separate labels. A matching title or duration is insufficient.
Review an unverified source against its scene descriptions before confirming it.
The local Docker preview distinguishes authored samples from actual AISA/output
data. Fixture validation does not establish quality across all content.
See the [Japanese preview guide](../EDITING-PREVIEW.ja.md) for dialogue and model setup.

The local preview also supports the optional, pinned `large-v3-turbo-q5_0` ASR
model with `node scripts/editing-preview.mjs asr --model large-v3-turbo-q5_0`.
This command provisions the model and updates that preview's Web and worker.
Wait for active work to finish before switching models. Existing small weights
and projects remain available, and the new digest separates analysis caches.
Compare recognition quality, processing time and peak memory on your content;
model availability alone does not establish accuracy or operation within a
particular worker's memory limit. ASR runs on the worker, independently of the
configured local caption-translation GPU.

#### Legacy and manual range editor

The following range controls belong to existing legacy projects and projects
created with the manual tools. New automatic proposals open the composition
timeline described below, with an immediate preview.

Choose ranges by entering in/out seconds and pressing **Apply range**. Boundaries
snap down to30fps; changing a range resets its framing to fit. Reorder ranges,
mute individual ranges, or select fixed crop and adjust its horizontal/vertical
center. A project supports20 ranges,180 seconds and128 framing segments. Landscape and portrait use
separate projects. Undo/redo affects the local draft; **Save draft** persists it.
If another editor saved first, keep a copy before reloading the saved version.

Scene analysis is optional. Search its scene descriptions or choose a scene to
propose ranges. Check that the analysis matches the material timeline and displayed
orientation before proposing shot framing. AISA centers are points; available
boxes help propose crop size. Continuous motion requires measurements from video
frames, and lost tracking uses FIT. Review the ranges and framing against the
source, then explicitly confirm them when saving a revision. Repeated suggestions
preserve manually chosen fit/crop and confirmed framing. Too many shot segments
are refused before changing the draft; set fewer ranges or frame them manually.

**Save confirmed revision**, then **Generate preview**. The output preview uses
the same recipe as **Export MP4**; the source viewer and crop guide help inspect
the selected segment. Master outputs are1920×1080 or1080×1920. A successful export
creates or updates one derived Library entry for that project/format, preserving
the original and existing content metadata. **Open derived content** links to the
active result. Generated-file links download the complete MP4; source and preview
players use bounded range reads. A late older export cannot replace a newer requested generation.
Cancellation may remain requested until the worker confirms its process stopped.
An unavailable or replaced object requires investigation or a new material version;
the editor does not silently switch to the new bytes.

**Watch export** shows the saved editing settings for that export. **Re-edit**
creates a separate draft from those settings and opens its editing timeline.

#### Composition timeline and immediate preview

New automatic proposals open this timeline directly. Save legacy edits before
opening **Open composition tools**. Composition projects
support up to 8 prepared sources, 4 video layers, 8 music tracks and 20 clips within
180 seconds at 30fps. Add a picture in picture, crop keyframes, opacity, crossfades,
music gain/fades, captions, titles and PNG images. Images must be non-animated
8bit RGB/RGBA/grayscale PNG, at most 8MiB and 2048×2048. The canvas presets include
portrait, landscape and square output.

Word highlighting uses measured timings. Changing caption text clears its word
times and displays the complete sentence. Caption-linked music ducking follows
caption edits and supports 64 captions; explicitly saved fixed ducking regions
remain fixed. The current draft previews immediately. **Generate** saves and pins
the visible draft before export; pending input or a save conflict stops the action.
If a newer remote draft appears, **Load saved draft** keeps the current local
document in Undo. Pending numeric input must be applied before switching tools.

Canvas previews and MP4 exports share caption rows, including basic Japanese
line-break rules for small kana, punctuation and brackets. Stored caption text,
timings and word offsets are unchanged. Extremely narrow text boxes retain the
width-first fallback when a complete character group cannot fit. Existing MP4
files remain unchanged; generate another export to apply the updated wrapping.

## Reusable settings

`/presets` collects saved templates, delivery presets, and samples. Loading or
editing a template opens the VOD/Live wizard; starting work is a separate action.
Review the current account, input, output, and complete plan before execution.
The application reports conflicting edits instead of overwriting a newer saved
revision. Keep your draft before reloading after a conflict.

Delivery presets describe output requirements, not provider credentials. See
[Delivery preset authoring](../DELIVERY-PRESET-AUTHORING.md) for imported files.

## Settings

| Screen | Purpose |
|---|---|
| `/settings` | Language, theme, and entry points to account and service settings |
| `/settings/bitmovin` | Bitmovin accounts and connection testing |
| `/settings/credentials` | Storage, DRM, Live ingest, and integration credentials |
| `/settings/player` | Preview player and optional browser Analytics keys |
| `/settings/features` | Optional application features |
| `/settings/infrastructure` | Cloud Connect, static IPs, regions, and prewarmed pools |
| `/settings/live` | Live defaults, heartbeat interval, alerts, and related resources |
| `/settings/vmaf` | Quality-worker profiles and cloud credentials |
| `/settings/watch-folders` | Automatically submit files under an input prefix using periodic checks or S3, GCS and Azure Blob events |
| `/settings/encoding-native` | Browse inputs, outputs, templates, watch folders, codecs, and filters in a saved Bitmovin Encoding account (ADMIN) |
| `/settings/webhooks` | Public receiver, automatic registrations, and receipt status |
| `/settings/notifications` | Outbound notifications, event filters, and delivery history |
| `/settings/tokens` | API tokens; secret shown only once at creation |
| `/settings/users` | Organization membership roles and active state |
| `/settings/organizations` | Organization settings, allowed IP ranges, and owner controls |
| `/settings/access-audit` | Non-administrator access decisions for the current organization |
| `/settings/branding` | Organization display name and icon |
| `/settings/api-coverage` | Encoding SDK operation census and source-confirmed calls |
| `/settings/reset` | Selectively delete application data |

Viewing settings and changing them require different roles. Account/credential
changes require `ADMIN`; infrastructure actions can create billable resources.
Saved secrets cannot be revealed. Encoding API keys are different from public
Player/Analytics client keys.

## Organizations and access

Per-user authentication supports membership in multiple organizations. Check the
selected organization before making changes. The last active organization
administrator cannot be removed without a replacement.

Organization administrators can configure allowed IPv4/IPv6 ranges. Check the
displayed source IP and trusted-proxy configuration before restricting access.
An empty allowlist means no organization IP restriction.

Platform owners manage global identities and organizations. Read-only view-as
requires password reauthentication and lasts at most 15 minutes. It cannot save,
start, stop, or otherwise change data. Access audit records gate decisions, not
proof that a provider operation completed.

## Watch folders

`/settings/encoding-native` lets an administrator inspect Bitmovin-managed
watch folders, Encoding templates, inputs, outputs, codec settings, and filters
in a selected account. Select the resource type for storage and codec settings.
Open a list row for its ID and available details such as video resolution,
bitrate or audio sample rate.

Create a rule in `/settings/watch-folders` that links an input prefix to a
complete `FULL_PLAN` VOD preset with one input placeholder. Keep output outside
the watched input prefix to avoid processing generated output. A periodic scan
matches the exact prefix text. For example, `in` includes `in-out/`, while
`in/` excludes it. Event rules add the trailing slash for you.

Use one media object for every ingest track. Embedded captions from that
object are supported. Submit Dolby or HDR10+ streams, sidecars, image
watermarks, prepared timelines and other fixed sources as manual VOD jobs.
The rule checks the template at creation and the worker checks it again
before submission.

Use `{uuid}` in the output prefix if uploads can share a basename. All
destinations, including an explicit QC mirror folder, are relative to that
prefix. For example, `out/{uuid}` and a QC mirror folder of `measurements`
produce `out/<uuid>/measurements/qc/`. Avoid dot segments and encoded path
separators in output folders and filenames.

Within a rule, two different source keys cannot reserve the same output
directory or nested directories. For example, with `out/{basename}` the
first of `a/film.mp4` and `b/film.mov` reserves `out/film`. The second is
marked ERROR before it can enqueue a job. Check the first receipt, change
the template to a separate directory such as `exports/{uuid}`, then re-arm
the rejected upload. Existing receipts keep their original directories.
Use separate roots across rules, manual jobs and external writers.

Older receipts have no saved directory. The worker checks destinations,
filenames, segment patterns and the QC mirror in the original job plan.
If the worker cannot confirm that the uploads use separate directories,
inspect the original jobs and move new inputs to a rule with a dedicated
output root. Check the old storage paths before reopening a rule whose
history was cleared.

An Azure rule keeps the storage account name selected at creation. Credential
rotation can replace the key for that account. To watch a different account,
disable the previous rule and review which uploads a new rule would detect.
The worker records the account for every Azure output when it queues a job,
including delivery mirrors and jobs watching S3 or GCS. A queued job stops
before creating an Azure input or output if its bound account has changed.

Periodic checks are the default. The worker lists objects every 120 seconds
with the default settings and treats matching key, size, and modification time
in two observations as stable. Each pass lists at most 500 objects and continues
later. Backlogs and failures can delay submission beyond the interval.

The worker reads the source and records the upload and its job in the
database before sending the job to the queue. If the queue reply is lost,
open the linked job first. A queued or running job may already be processing
the upload. If the job reports an enqueue failure, check its status and use
the existing job’s retry action. A manual retry requires an enabled rule
and a free slot under its concurrency limit. A job awaiting QC still holds
its slot and object key until the gate releases it.

For polling rules, retries that can read the input and explicit re-arms
verify the current object size and modification time. Use a new key for
each upload. An overwrite with the same size and timestamp cannot be
distinguished by polling. A replacement seen at the same time or later
blocks recovery of the older upload, even while the replacement is still
waiting for stability checks.

Disable the rule to stop new submissions. You can delete the rule or clear
its history once linked jobs have left `QUEUED`, `RUNNING` and `AWAITING_QC`
and all their VOD measurements have finished. This includes a new measurement
on a finished encoding. Retain the rule and history if you intend to retry a
failed job, approve delivery after failed QC or measure the original input again.

Keep the original file and its Watch Folder history available through any
full-reference VMAF measurement, including retries and new VMAF Lab reports.
bitovp checks the current object before accepting the measurement, even
between polling passes. If the original upload cannot be verified or the
storage driver cannot pin the reference for download, the report cannot
start. **Deliver anyway** and Banding-only measurements use the existing
outputs and do not need to read the input.

If the console closes during a retry or a QC override, check the existing
job first. If a worker stopped before starting the job, recovery waits for
its lease to expire and checks whether the delivery is missing or has ended.
The job can return to `ERROR` or `QC_FAILED` for review. Use **Retry** or
authorize delivery again only after confirming that state.

Re-arming the upload requests another encode and can incur a second charge.
Only the latest job for that upload can resume. This also applies to overriding
a failed QC gate or retrying its automatic VMAF measurement. Wait until any
other upload at the same key has finished. If the rule or its history was
deleted, check for a replacement job and verify the input and output paths
before creating a new job. The original watch job can no longer resume.

### S3 events with AWS Lambda

An AWS S3 rule can receive completed object uploads through Lambda. The worker
submits the saved VOD plan within the rule's concurrency limit. [Bitmovin's S3 and Lambda ingest example](https://bitmovin.com/blog/aws-lambda-bitmovin-video-encoder/) · [Amazon S3 event types](https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-how-to-event-types-and-destinations.html)

Give each upload a new key and keep the input available at that key through
encoding and reference measurements. Before submission, bitovp uses `HeadObject` to compare the
current object's ETag, size and version ID with the upload notice. Bitmovin
receives the key as `inputPath` and reads the object at that key when it fetches
the input. An optional bucket policy can require `If-None-Match: *` on object
creation by compatible upload clients. You can also restrict deletes and set
lifecycle retention on the input prefix to cover the time it takes to encode
the object. [Bitmovin S3 input setup](https://developer.bitmovin.com/encoding/docs/creating-an-s3-encoding-input-or-output-with-the-bitmovin-api) · [Bitmovin stream input request](../../apps/worker/src/orchestrator/ops/media.ts#L521) · [Amazon S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html)

Each rule records one automatic candidate per exact S3 key. It deduplicates
later notices for that key, including overwrite notices. If the current
object fails the identity check, the worker skips the candidate. Upload the
replacement to a new key to trigger another encoding. Use **Re-encode** to
request another attempt for an upload that still matches its recorded identity.

1. In **Settings → Watch folders**, choose **S3 events (Lambda)** when creating a
   rule with an AWS S3 access-key connection. Choose the source bucket and
   prefix, extensions and saved VOD plan. Keep outputs in another bucket or
   outside the watched prefix. To move an existing polling workflow, disable
   its polling rule before attaching the S3 notification to the new rule.
2. Open the new rule and generate its event token. Copy the webhook path and
   token. The token is displayed once. Combine the path with the HTTPS origin
   reachable from Lambda, for example
   `https://bitovp.example/api/webhooks/watch-folders/{organizationId}/{ruleId}`.
3. Create a Lambda function with the Node.js 24 runtime in the bucket's AWS
   Region. Upload the zip below and set the handler to `index.handler`. Set the
   function timeout to 30 seconds. The forwarder allows up to 5 seconds for
   each HTTP request. Its execution role needs Lambda logging permissions.
   bitovp uses the selected S3 credential to inspect the object with
   `HeadObject`, which requires `s3:GetObject`. [AWS Lambda runtimes](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html) · [Lambda timeout settings](https://docs.aws.amazon.com/lambda/latest/dg/configuration-timeout.html) · [Amazon S3 HeadObject permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html)
4. Set `BITOVP_WEBHOOK_URL` to the HTTPS webhook URL and `BITOVP_WATCH_TOKEN`
   to the rule's token in the function environment. If Cloudflare Access
   protects the host, allow a service token for the webhook path with a
   **Service Auth** policy. Set `CF_ACCESS_CLIENT_ID` and
   `CF_ACCESS_CLIENT_SECRET` together. The forwarder uses Cloudflare's two
   service-token headers and the bitovp token in `Authorization`. [Cloudflare Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
5. Add the S3 trigger for the source bucket and select **All object create
   events**. Set the same input prefix filter as the rule, for example
   `incoming/`. Configure the Lambda asynchronous failure destination or
   dead-letter queue so failed deliveries can be replayed. [S3 triggers for Lambda](https://docs.aws.amazon.com/lambda/latest/dg/with-s3.html) · [Lambda asynchronous retries](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html)

Create the deployment zip from the repository root.

```sh
zip -j bitovp-s3-watch-folder.zip tools/s3-watch-folder/index.mjs
```

Upload a new sample file under the watched prefix to check that a job appears
under the rule. Use a test encoding account for this check because matching
uploads can start billable jobs. The notification applies to uploads after
the S3 trigger is attached. Use a new upload to check the full flow because
the S3 configuration test event has no object to encode.

The forwarder expects an HTTP 202 receipt from bitovp. HTTP errors and timeouts
fail the Lambda invocation so AWS can retry. A disabled rule returns 409 and holds
pending objects until it is enabled again. After enabling the rule or restoring
connectivity, invoke the function with the original S3 event to replay a failed
notification. For an on-failure destination, extract the invocation record's
`requestPayload`. For a dead-letter queue, use the original event from the
message body. [S3 delivery and ordering](https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventNotifications.html) · [Lambda failed invocation records](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html)

Generating a new token revokes the previous token immediately. Resetting
watch-folder detection history also revokes the token. Update the Lambda
environment before resuming deliveries. Keep failed payloads from before a
history reset separate, since replay can start a new encoding after its
deduplication record has been removed.

### GCS Pub/Sub and Azure Event Grid

Create an event rule with a matching storage credential and a single-input
`FULL_PLAN` preset. Open **Events & objects** and generate a token. Copy
[the shared forwarder](../../tools/s3-watch-folder/index.mjs) into a private
Node.js function package as `forward.mjs`. Set `BITOVP_WEBHOOK_URL` to the
public HTTPS origin plus the displayed webhook path. Store `BITOVP_WATCH_TOKEN`
as a function secret. Configure both Cloudflare Access variables described
above when required. Only the selected cloud event service should invoke
the function. The source string check supplements the provider's authorization.

#### Google Cloud Storage

Select **GCS events (Pub/Sub)** with a service-account credential and a
`GCS_SERVICE_ACCOUNT` input. Grant read access for inspecting the object.
HMAC connections use scheduled scans because they lack the native generation
check. Create a dedicated topic with publish access restricted to the Cloud
Storage service agent. Enable [Cloud Storage notifications](https://docs.cloud.google.com/storage/docs/pubsub-notifications)
for `OBJECT_FINALIZE` with `JSON_API_V1` payloads under the watched prefix.

Set `BITOVP_WATCH_SOURCE` to the exact CloudEvent source
`//pubsub.googleapis.com/projects/PROJECT_ID/topics/TOPIC_ID`. Register a
[Pub/Sub CloudEvent function](https://docs.cloud.google.com/functions/docs/samples/functions-cloudevent-pubsub)
with `@google-cloud/functions-framework`, using this ES module entry point.
Select `watchUpload` and the topic as the trigger. Enable retry on failures.

```js
import functions from "@google-cloud/functions-framework";
import { gcsPubsub } from "./forward.mjs";
functions.cloudEvent("watchUpload", gcsPubsub);
```

#### Azure Blob Storage

Select **Azure Blob events (Event Grid)** with the storage account credential
and an `AZURE` input. Grant read access to the source container. Subscribe
to [BlobCreated](https://learn.microsoft.com/en-us/azure/event-grid/event-schema-blob-storage)
in the **Event Grid schema** using the Azure Function endpoint type.
Set the Event Grid filter `subjectBeginsWith=/blobServices/default/containers/CONTAINER/blobs/PREFIX`.
The adapter accepts completed block blobs created with `PutBlob` or
`PutBlockList` on `blob.core.windows.net`. Use scans for other upload methods.

Set `BITOVP_WATCH_SOURCE` to the exact event topic, including path casing,
`/subscriptions/SUBSCRIPTION_ID/resourceGroups/GROUP/providers/Microsoft.Storage/storageAccounts/ACCOUNT`.
Use an [Event Grid trigger](https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-event-grid-trigger)
in a Node.js v4 function app with this ES module entry point.

```js
import { app } from "@azure/functions";
import { azureEventGrid } from "./forward.mjs";
app.eventGrid("watchUpload", { handler: azureEventGrid });
```

#### Delivery and recovery

The receiver accepts one cloud event per request up to 256 KiB. Its HTTP
202 receipt confirms storage or filtering, including duplicate suppression.
Before submission, retry or re-encoding, bitovp checks the size and the GCS
generation or Azure account and ETag. If the Azure event includes a Blob
version ID, the current Blob must also match that version.
The encoder later reads the key. Keep each upload under a unique key and
unchanged through encoding and reference measurements. A changed object is skipped. Use a new
key for its replacement. Keep outputs outside the watched location and
disable overlapping polling rules before enabling notifications.

Configure provider failure handling and retain failed messages for replay.
Pausing a rule returns HTTP 409 on new notifications. Resume the rule and
replay undelivered events through the same private trigger. A reset revokes
the token and removes upload history. Replaying earlier notifications after
a reset may start additional billable jobs. Check the first real upload in
an isolated test account before connecting production input.

## Webhooks and coverage

Webhook registration is automatic per encoding and is removed when work ends.
Live and VOD register completion, error and transfer error notifications.
VOD also registers encoding progress and individual manifest outcomes. Live
registers input changes, manifest readiness and eligible heartbeat samples.
In **Settings → Webhooks**, compare the provider snapshot with signed receipts
and check the receiver counts when a notification appears late.
The comparison excludes heartbeat samples. Check those on the Live run. A withheld error body protects receiver secrets; it does not mean
registration succeeded. Manual provider hooks lack the application's signature
and are not a substitute for managed registrations.

The API coverage screen lists SDK operations and source references. Workflow
evidence shows the reviewed app route or Worker entry point and the SDK transport test. Expand a
recorded Bitmovin trial to see its date, tested bitovp revision and SDK,
and observed result. Filter by API family, workflow scope, review state, or
recorded trial and download all matching rows as CSV.
The current body-model inventory lists top-level SDK properties by operation,
with direct property-key evidence where available. Search it to inspect a
particular field. Shared response properties can appear; nested fields,
variables, and helper-generated arguments are not expanded. Neither a model
property nor a direct key proves GUI availability or successful transmission.
Historical parameter survey values are separately dated and are not current
coverage percentages. The settings footer identifies the web build, not the
worker or Bitmovin encoder version.

## Reset data

An organization administrator selects categories and dependencies in
`/settings/reset`, reviews counts, and types `RESET`. This permanently deletes
selected application data. Global users, memberships, organizations, and setup
identity remain. Cloud output files and `.env` are not deleted.

Resolve any blockers shown in the preview before resetting data. An active
Watch Folder job, its pending QC decision or a VOD measurement can still need
the original upload record. Keep automatic QC reports needed for delivery or
retry. For other jobs that allow cleanup during reset, selected rows can
disappear before remote cleanup finishes. Keep the worker and required
credentials available and investigate cleanup failures. Clearing watch
history disables affected watch rules to avoid accidental resubmission.
Deleting library entries does not automatically recreate them from retained jobs.

Storage connections used as either the input or output of an editing material
cannot be removed while those references remain. Generated editing files are
excluded from watch-folder input, including when a rule uses another connection
to the same storage or is created later. Submit them manually if they need a new
encoding. Failed output adoption or Library registration waits before retrying
so other queued work can proceed.

When clearing verification history, the worker preserves encoders still referenced by a retained job or live channel. It checks the provider organizations that saved credentials previously selected. If an older credential has unknown scope history, a matching encoder ID stays with the retained job or channel.

This release protects editing materials, projects, revisions, runs, artifacts and
derivations from Reset. If the selected categories depend on them, the preview
shows the protected count and execution is blocked before any deletion. A complete
editing-graph deletion workflow is not available yet.
