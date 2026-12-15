# Publish an inspected HLS or DASH video ladder

This operator command accepts two to twelve aligned, single-track AVC files.
It creates a private, immutable-by-policy origin prefix for one VOD master.
It does not create a provider encoding, change a job's publication state,
enable the single-MP4 staging driver or change ordinary VOD submissions.
No audio, encryption, alternate timelines, live windows or user-supplied
manifests are supported by this command. Keep other packages on hold.

## Stage and inspect

Use a trusted directory outside the checkout. Produce all renditions from
the same zero-origin, constant-frame-rate source. For example, for 25 fps
video, repeat the following command with each desired height and filename.
Choose valid even dimensions for the source. The two-second GOP is fixed.

```sh
ffmpeg -i source.mp4 -map 0:v:0 -an -vf scale=-2:720 -c:v libx264 \
  -bf 0 -g 50 -sc_threshold 0 -movflags +dash+global_sidx+skip_trailer hd.mp4
```

Use an AVC1 file with one SPS and one PPS, both with ID zero in the
initialization record, and no in-band parameter changes or edit lists.
Both formats require the same self-contained ISO6 or later initialization
with empty sample tables, zero movie and track durations and a movie
extends box after the track. These checks preserve the original bytes
and enforce the [HLS fMP4 requirements](https://www.rfc-editor.org/rfc/rfc8216.html#section-3.3).
Each authorization reads reports and findings in one PostgreSQL snapshot.
The track must have an identity display matrix, matching sample and display
dimensions, and constant frame duration. Dimensions and frame count must
match the measured output report. Each fragment must have one movie fragment
header, numbered consecutively from one, and open with an independently
decodable IDR sample. The
validator checks the track ID, data offset, sample sizes and timing against
the index, and both the sample flags and the first AVC access unit. HLS
peak bandwidth uses contiguous windows of half to one and a half target
durations. A ladder with no qualifying window is rejected before upload.
Neither intake nor output reports may point into the reserved
`bitovp-file-qc-staging/` prefix.

Use the same private, versioned input objects for full File QC. First complete
an INTAKE report on the source. Submit one FULL OUTPUT check per exact local
rendition via the File QC jobs API. Set each referenceQcJobId to that INTAKE
report. When the intake includes audio, the rendition must explicitly require zero audio streams in its DeliverySpec artifact constraints. For example, use `{"id":"VIDEO_ONLY","path":"container.audioStreamCount","expect":{"eq":0},"requireMeasured":true,"severity":"ERROR","requirement":"Video only"}`. FFprobe and MediaInfo must agree on the video and audio inventory and confirm zero audio streams. A disabled missing-audio rule cannot establish that intent.

Choose the required policy before inspection and record its profile
digest for each output. Check the results in the console. The command requires
completed FFmpeg and MediaInfo evidence, matching timelines and measured
constraints, a passing verdict and no ERROR or FATAL finding. A structural
inspection, waiver or ETag alone is insufficient. Do not use private VOD
staging objects from a managed single-file publication attempt.

Put a request file next to the video files. Replace all example identifiers,
profile digests and storage details with the approved values.

```json
{
  "organizationId": "11111111-1111-4111-8111-111111111111",
  "referenceId": "22222222-2222-4222-8222-222222222222",
  "format": "HLS",
  "destination": {"provider": "gcs", "bucket": "private-origin", "expectedProjectNumber": "123456789012"},
  "renditions": [
    {"file":"hd.mp4","reportId":"33333333-3333-4333-8333-333333333333","profileDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    {"file":"sd.mp4","reportId":"44444444-4444-4444-8444-444444444444","profileDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
  ]
}
```

Choose HLS or DASH. The closed MP4 layout has ftyp, moov, global sidx and
adjacent moof/mdat pairs. Each track has the same timescale and segment
durations. Each fragment starts at an indexed access point and lasts at most
60 seconds. Keep each init and media object within 64 MiB and each track
within 10,000 fragments.

## Private origin

Use an isolated operator identity with the runtime DATABASE_URL for this tenant
and the provider SDK's default credentials. Keep credentials out of the request.
Allow create and read only in a dedicated origin. Prevent other writers, deletes
and expiration from changing a published prefix, including after verification.
Give the CDN read access only to completed packages. Never expose directory lists.

* For GCS, use the destination above with uniform bucket access and explicit
  public access prevention. Allow bucket metadata read, object creation and
  object read. Writes use the [zero-generation precondition](https://docs.cloud.google.com/storage/docs/request-preconditions).
* For S3, use `{"provider":"s3","bucket":"private-origin","region":"us-east-1","expectedBucketOwner":"123456789012"}`.
  Require versioning, enforced bucket ownership and all four public access
  blocks. Allow read access to those settings and policy status plus object
  creation and read. Writes use [conditional PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html).
* For Azure, use `{"provider":"azure","account":"myaccount","container":"private-origin"}`.
  Use a private container on the native public-cloud endpoint. Allow container
  properties read and block blob creation and read. Writes require the
  [absent-blob precondition](https://learn.microsoft.com/en-us/rest/api/storageservices/specifying-conditional-headers-for-blob-service-operations).

## Check and publish

Run from the repository root. The first command reads local bytes and tenant
reports only. It does not test cloud permissions. The second command uploads
the package, including a full provider readback per object. Budget for requests,
storage and egress. Use a new invocation to produce a second format.

```sh
pnpm --filter @bitovp/worker exec tsx scripts/publish-qc-package.ts --check /private/ladder/request.json
pnpm --filter @bitovp/worker exec tsx scripts/publish-qc-package.ts --publish /private/ladder/request.json
```

Each attempt uses a fresh bitovp-packages UUID. The publisher checks the full
source SHA-256 and byte count against each report, then rechecks each slice
while uploading. It rereads the reports and active organization before the
playlists and root manifest. A final check after the root readback withholds
the receipt if evidence was revoked during that write. Such an object can
remain in the private prefix. Keep it out of distribution and follow the
cleanup procedure below. No database transaction spans a storage request.
Record the returned key and receipts. Expose the root to the origin only after
a PUBLISHED result and an independent playback check.

An interrupted upload may leave private objects or even a root after a lost
response. Do not distribute an uncertain result. Reconcile the isolated prefix
using provider logs and the report digests. A retry starts a new prefix. The
command never deletes partial uploads. Apply the site's retention policy to
confirmed abandoned prefixes, separately from live content.
