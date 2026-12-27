# bitovp user guide

## 1. Installation and first run

Start here to install bitovp, create the first administrator, and connect Bitmovin and storage. Once those connections are ready, you can create your first VOD job or Live channel in the browser.

If an administrator has already installed bitovp, obtain the application URL and sign-in method and continue at [Signing in](#signing-in). You do not need to install another copy. The public demo uses sample data and does not require these connections.

### Installation and first sign-in

The following steps describe a new Docker installation on macOS or Linux. For an existing installation, read [Upgrades, backups, and shutdown](https://kazuhide.github.io/bitovp/guide/appendix/#upgrades-backups-and-shutdown) before changing its database.

Install Docker Engine or Docker Desktop and Docker Compose 2.30.0 or later. Initial setup also uses Node.js 24 LTS with current security patches and the pnpm version pinned in `package.json`. If you need pnpm, install [Corepack](https://github.com/nodejs/corepack#manual-installs) if your Node.js distribution does not include it, then run `corepack enable pnpm`. Git is needed if you clone the source instead of downloading a release. The default ports are 3100 for Web, 5432 for PostgreSQL, and 6379 for Redis.

Compose 2.30.0 or later is required because `env_file.format: raw` preserves the `$` characters in password hashes. The Web container's default memory limit is 1 GiB. If an older `.env` still contains `WEB_MEMORY_LIMIT=512m`, changing the default does not update that value. Change it to `1g` if needed.

#### Getting the app

Download and extract a source archive from [Releases](https://github.com/kazuhide/bitovp/releases). Open a terminal in that directory and start at `pnpm install` below. Alternatively, use the first two commands to clone the repository.

```sh
git clone https://github.com/kazuhide/bitovp.git
cd bitovp
pnpm install --frozen-lockfile
pnpm --filter @bitovp/db build
cp .env.example .env
chmod 600 .env
```

#### Encryption keys and authentication

Generate separate values for the encryption key and session secret with the following commands.

```sh
openssl rand -base64 32
openssl rand -base64 48
```

Set the first value as `MASTER_KEY` and the second as `AUTH_SESSION_SECRET` in `.env`. Do not save these values in a public repository. Losing `MASTER_KEY` prevents decryption of saved credentials.

The following example is for access only from your own computer. Replace `<generated-session-secret>` with the value you generated.

```dotenv
AUTH_MODE=users
AUTH_SESSION_SECRET=<generated-session-secret>
PUBLIC_BASE_URL=http://localhost:3100
AUTH_ALLOW_INSECURE_HTTP=true
INGRESS_MODE=none
COMPOSE_PROFILES=
```

In raw format, quotes and comments after a value remain part of the string. Do not quote values or add comments at the end of the same line.

#### Preparing the database

For a new installation, run the following in order.

```sh
pnpm --filter @bitovp/db db:runtime:init
docker compose pull postgres redis
docker compose up -d postgres redis
pnpm --filter @bitovp/db db:runtime:prepare
```

Administrative connection information is saved in `.env.migrate`, and the restricted runtime URL in `.env`. Keep both private with file permissions of 0600. Do not run Web or Worker with a PostgreSQL superuser or a role that bypasses row-level access control.

#### Startup and first sign-in

```sh
GIT_COMMIT=$(node scripts/source-revision.mjs) &&
export GIT_COMMIT &&
docker compose config --quiet &&
docker compose build --pull --no-cache migrate worker web &&
docker compose up -d --no-build
```

The revision command works in both Git checkouts and official source archives. If revision lookup, configuration validation, the build, or migration fails, fix the cause before continuing.

The build compiles FFmpeg for the Worker image from pinned sources. This part took about 3 minutes on a 10-core machine and 8 to 12 minutes on a 4-core one.

```sh
curl --connect-timeout 2 --max-time 5 -fsS \
  http://127.0.0.1:3100/api/health
docker compose ps
docker compose ps --all migrate
```

Check for HTTP 200 from the health endpoint, successful migration completion, healthy PostgreSQL and Redis services, and running Web and Worker services. The health check alone does not verify Bitmovin or storage connections, encoding, or playback.

1. Open `http://localhost:3100/setup` in a browser.
2. After opening the page, use the following command to retrieve the one-time setup code.
3. Enter the code, email address, display name, and a password of at least 12 characters.
4. Confirm that the dashboard opens and the role is ADMIN.

```sh
docker compose logs web | grep setup-code
```

Run the log command from the installation directory, using the same Compose project, Compose files, and environment file that started Web. If you used `-p`, `-f`, or `--env-file` at startup, use the same options for `logs`. A different project shows different containers' logs.

The code is printed only when it is created and is valid for 60 minutes. A refresh or container restart does not reprint an active code. If it is missing, first check the project and earlier Web logs; after expiration, visit `/setup` again to issue a new one. Do not reinitialize the database or replace encryption keys to retrieve a setup code.

The first account becomes the platform owner and administrator of the Main organization. Setup does not reopen after users exist or after a data reset.

### Signing in

Open the installed application and sign in using the method specified by your administrator. With individual user authentication, the first administrator is created at `/setup`; subsequent sign-ins use `/login`. There is no shared initial password for all users. Use `/change-password` to change your own password when needed.

If you belong to more than one organization, select the one you intend to use. When an operation is unavailable, check the selected organization and your role in it, as well as whether you are signed in.

### Registering a Bitmovin account

ADMIN users register and edit accounts and test their connections.

1. Open "Settings" → "Bitmovin accounts" (`/settings/bitmovin`).
2. Enter an account name and Encoding API key. If the account requires a Bitmovin organization ID, enter it too.
3. Save the account and test the connection. This makes a real request to Bitmovin.
4. Check that the account is available in the VOD and Live creation screens.

Set the account's **Default cloud region** and **Encoder version** as needed. Choose STABLE, BETA, or a pinned version. Selecting the account in a VOD or Live wizard applies these defaults; you can then change them for that job. Restoring a draft or loading an existing plan preserves its saved settings.

A successful connection test does not establish that every region, codec, or feature is available. Supported configurations depend on the account's entitlements and the encoder's capabilities.

### Input and output credentials

ADMIN users register storage and other connection credentials under "Settings" → "Credentials" (`/settings/credentials`). Select the destination type first, then enter the endpoint and authentication settings appropriate to it. An S3-compatible service does not necessarily use the same configuration as AWS S3.

Secrets are encrypted at rest and cannot be displayed again after saving. Distinguish connection metadata, such as names and endpoints, from fields for secrets. Chapters 15 and 16 explain credential updates and key management.

| Purpose | What to check |
|---|---|
| Input | Permission to read the bucket or container and the object. Listing permission is also required when using the browser. |
| Output | Permission to write to the specified bucket or container and path. |
| Playback and quality measurement | The browser or measurement environment that will read the manifests and media must be able to retrieve them. |

OPERATOR users and above can use "Storage" to browse supported destinations and files. A successful listing does not establish that a file can be read or that outputs can be written. The credential types you can register also differ from those supported by the storage browser.

Use a dedicated output path that distinguishes each run. An object storage prefix is the beginning of an object path, such as `encodings/example/`. If outputs are written into a watched input folder, the generated files may be detected as new inputs.

#### AWS S3

Use an existing bucket and a small input video already stored in it. The app selects stored objects; it does not create an S3 bucket or upload a local file from this screen.

1. In "Credentials", add **AWS S3**. Enter a name, the bucket's AWS region, the access key ID, and the secret access key. This storage region is separate from the encoding region.
2. Save the credential. Use the same credential for input and output only if its permissions cover both; otherwise register them separately.
3. Open "Storage" (`/storage`), choose the credential and bucket, and locate the input object. If bucket enumeration is not allowed, type the bucket name directly.
4. Choose an output bucket and a prefix such as `encodings/first-run/`. A prefix is part of an object name, so an empty folder does not need to be created first. Keep the output separate from the input.
5. In the VOD or Live wizard, select the saved credential, bucket, and input object or output prefix. You can save a frequently used output location as an `OUTPUT` preset in Storage.

Use key-based AWS S3 credentials for the storage browser. For VOD encoding with an IAM role, select the role-based credential and enter the bucket and path manually. [Set up role-based VOD input and output](VOD.md#aws-s3-with-an-iam-role)

### Preview playback

Configure VOD and Live previews under "Settings" → "Player & Analytics". Standard HLS playback uses hls.js and DASH playback uses Shaka Player. By default, neither sends data to Bitmovin Analytics.

If you select Bitmovin Player, configure its public browser license key. Analytics also uses a browser client key. Do not enter an Encoding API key or storage secret in these fields.

The browser must be able to access both manifests and media. If it cannot retrieve them, check public access, authentication, and CORS. CORS is the permission that allows a browser to retrieve files from another origin.

### Before your first run

For your first run, a short source of about 10 seconds and a dedicated output path make it easier to check input, encoding, output, and playback in order. Start with one video and one audio stream, then choose the delivery formats you need. Continue with [VOD encoding](https://kazuhide.github.io/bitovp/guide/vod-encoding/) or [Live encoding](https://kazuhide.github.io/bitovp/guide/live-encoding/). After the run, check that the expected video and audio play correctly, as well as checking the final status.

## 2. About bitovp

bitovp is a graphical application for the Bitmovin Encoding API. In your browser, you can configure and run VOD encoding, which converts stored video into files for delivery, and Live encoding, which receives and encodes incoming media for live delivery. You can specify detailed codec parameters, delivery formats, and output destinations, then inspect the processing history and delivery status.

The project aims to support all features of the Bitmovin Encoding API. Some features are not yet supported. Even when a setting appears in the interface, its availability can depend on your account and encoder version. Chapter 15 explains the API coverage screen.

Quality evaluation, pseudo-live streaming from stored video, and the content library help you prepare encodings and review their results. You do not need to configure all of these tools to perform basic VOD or Live operations.

### Scope of this guide

This guide describes bitovp as of October 2026. It covers VOD and Live configuration and operation, quality measurement, shared settings, and installation procedures for administrators. It assumes that the interface language is English. Status codes and API parameter names use the same English identifiers as the interface.

The screenshots show the English interface of the public demo. Jobs, delivery states, usage figures, and quality scores are illustrative samples, not results from real cloud encodings or measurements. Use the figure links to open the complete screenshots at their original size.

Paths such as `/vod/new` refer to screens in the installed application. For example, if the application is running at `http://localhost:3100`, the VOD creation screen is `http://localhost:3100/vod/new`. The GitHub Pages demo uses a different URL.

### Interactive demo

The [English interactive demo](https://kazuhide.github.io/bitovp/#/demo) requires no registration. You can browse the dashboard, VOD jobs, Live channels, and quality reports, configure VOD and Live plans, and create simulated jobs.

- In [New VOD job](https://kazuhide.github.io/bitovp/#/demo/vod/new), choose **Edit on timeline** in **Sources** and add the sample file from the demo storage browser. Use the clip edges to trim and drag the clips to change their order.
- Open a feed from [Pseudo-live](https://kazuhide.github.io/bitovp/#/demo/live/feeders) and choose **Diagnostics** to see a sample log.
- Open [Content library](https://kazuhide.github.io/bitovp/#/demo/library) to see example AISA results and edit a sample clip timeline.

The demo uses browser-local sample data. Media playback, encoding input preparation, scheduled execution, runtime caps, and quality computation require the installed application. Keep credentials and signed media URLs in your installed workspace.

Jobs you create in the demo are stored in the current browser tab. "Reset demo" removes added jobs and demo drafts while keeping display preferences such as language and theme. The language links open the same demo screen in another language.

### What you need for real encoding

Install the application in your own environment. Administrators performing the installation should follow Chapter 1. If the application is already installed, obtain its URL and sign-in method from your administrator.

Real encoding requires an eligible Bitmovin account, credentials to read the input, and permission to write to the output destination. Running VOD jobs, creating Live channels, and starting cloud compute resources may incur charges from the services you use. Live provisioning begins when you create a channel.

## 3. Layout and basic operations

### Navigation

Use the menu on the left to open the main screens. The menus and controls you see depend on the current organization, your permissions, and enabled features.

| Menu | Main purpose |
|---|---|
| Dashboard | VOD and Live usage for a Bitmovin account |
| VOD Jobs | File encoding, processing status, and output |
| Live Channels | Live configuration, delivery monitoring, and run history |
| Pseudo-Live Feeds | Sending stored video and managing feeder sessions |
| VMAF Lab | Quality measurements, reports, and comparisons |
| Content Library | Content, metadata, and scene analysis results |
| Storage | Browsing and inspecting files on supported storage |
| Templates | Saved settings, delivery presets, and samples |
| Settings | Language, theme, accounts, operational settings, and administration |

Open a row in a list to view its details. Job IDs and status codes help distinguish jobs with the same name and match records to their Bitmovin counterparts. Do not paste credentials or private input names into public support requests.

### Organizations and permissions

With individual user authentication, the application separates data and permissions by organization. Before creating or changing anything, check the selected organization. An organization in the application is separate from an organization in your Bitmovin account.

| Role | Basic scope |
|---|---|
| VIEWER | View jobs, channels, the library, reports, and similar information |
| OPERATOR | VIEWER access, plus encoding creation and operation, storage browsing, and operations on templates and watch folders |
| ADMIN | OPERATOR access, plus management of credentials, feature enablement, organization members, API tokens, and data resets |

Not every settings screen is restricted to ADMIN. Permission to open a screen can also differ from permission to change its settings. Chapters 15 and 16 explain the differences between operations. The platform owner has additional permissions, including user management across organizations.

Shared-password authentication does not provide separate roles for individual users. Changes are also disabled in view-as mode, regardless of the original user's permissions.

### Language, theme, and field help

Choose the display language and theme in "Settings". The same place sets which flow a new VOD job opens in (Chapter 4). Display preferences are stored in your browser. Open the help button beside a field to read about its meaning, units, and conditions of use. Some advanced fields show API parameter names so that you can match them to the Bitmovin API.

"Additional API settings" groups less common controls by rate control, frame structure/parallelism, prediction/analysis and colour/pixels. Search by API parameter name to find a field. H.264 includes deblocking, B-frame strategy, partitions and CEA-608/708 caption passthrough. H.265 adds motion/transform search, quantization, grain/noise controls, lookahead and parallelism. VP9 includes client buffers (milliseconds), row multithreading, frame parallelism, tiles and quality controls. These are tuning controls: changing them can affect encode time, quality and decoder compatibility. Leave them unset unless needed.

AV1 and VP9 also expose output pixel format and aspect ratios. Supply both numerator and denominator for the sample aspect ratio (pixel shape), or the display aspect ratio (the displayed picture shape). The two kinds cannot be combined. Caption passthrough requires matching input/output frame rates, except for per-field deinterlacing that doubles the frame rate.

A blank field often means "not specified". It does not necessarily mean disabled or zero. Some fields behave differently when left unspecified and when explicitly set to `0`, `false`, or `null`, so read the help before entering a value.

### Configuring, saving, and running

Opening a wizard, loading a template, or copying an existing job's settings does not start an encoding. Creating or running the plan from the review screen registers new work. Some operations outside encoding, such as starting infrastructure, also create external resources.

While configuring a plan, use its preview to check the input and output destinations, renditions, and resources to be created. A rendition is one output with its own resolution, bitrate, or other characteristics. After changing a plan, check the updated output paths and warnings rather than relying on an earlier review.

The browser keeps drafts for 7 days, separately by user, organization, and creation context. VOD drafts retain supported filter settings, including image object paths and audio channel gains. VOD DRM and text-overlay content are excluded. Live drafts can retain DRM settings and credential references. For both, review omitted secrets, URLs, and imported plan settings before running a restored draft.

### Reading status

`RUNNING` means processing is in progress, and `FINISHED` means the encoding process has finished. Check input reception, output updates, and browser playback separately. For stop operations, also distinguish acceptance of the request from confirmation that external resources have stopped. Chapters 8 and 17 describe the checks in detail.

## 4. VOD encoding

### Creating a VOD job

VOD converts stored video or audio into files for delivery. One encoding operation is called a "job". Starting an encoding incurs Bitmovin processing charges and writes files to the specified output destination. Prepare a dedicated output path for the job, separate from the input file.

1. Open "VOD Jobs" in the navigation and choose to create a new job.
2. Start with a new configuration, a preset, a saved template, or plan JSON.
3. Work through the following 8 steps.
4. In "Review", check errors, warnings, and the output destination, then select "Start encoding".
5. Check progress on the detail screen for the newly created job.

| Step | Main settings and checks |
|---|---|
| Basics | Name, Bitmovin account, cloud region, and encoder version |
| Sources | Input files; video, audio, and subtitle tracks; optional trimming and concatenation |
| Ladder | Output video, audio, and subtitles, with their codec and quality settings |
| Output | Credentials, bucket or container, output path, access settings, and delivery mirrors |
| Packaging | Containers, segments, DRM, thumbnails, and sprites |
| Encoding | Encoding mode, Per-Title, quality measurement, AI Scene Analysis, and related settings |
| Manifests | HLS and DASH structure, audio groups, and generation timing |
| Review | Plan validation results, resources to be created, filenames, and paths |

![Sample VOD configuration screen](../../apps/site/public/screenshots/en/vod-settings.png)

Figure 4-1. VOD ladder and detailed codec settings in the demo. The screen uses sample settings; it does not show execution results or measured values.

### Streaming packages and file export

At the top of the new-job screen, "What to create" selects what the job is for. The choice is stored in your browser and applies the next time you create a job. You can also change it under "New VOD job flow" in "Settings". Switching between the two flows carries over the job name, account, region, encoder version and input files. Each flow keeps its own output settings and draft. If prompted to restore an earlier draft, respond before switching so your current edits can be saved.

| Purpose | What it creates | Steps |
|---|---|---|
| Package for streaming | A rendition ladder with an HLS or DASH manifest, for playback in a player | The 8 steps in the table above |
| Export files | MP4 or similar files with the audio inside, for editing or hand-off. No manifests are created | 6 steps: Basics, Sources, Format, Destination, Encoding, and Review |

"Export files" starts with one MP4 that holds H.264 1080p video at 8 Mbps and AAC audio at 192 kbps.

For a private S3 bucket, clear "ACL PUBLIC_READ (request public read access)". New streaming packages start with this box checked in "Output". For "Export files", leave it unchecked in "Destination".

With the box unchecked on a new job, bitovp automatically requests `PRIVATE` for outputs that inherit this setting. You can do this without editing the plan JSON. Individual ACL overrides take precedence. Role-based S3 outputs default to private access. The checkbox is hidden for destinations without object ACLs, such as Azure.

In "Format", set the container, file name, codec, encoding mode, height, and bitrate of each file, and its audio. Leave the height blank to keep the source height. Use "Add file" when you also need files at other resolutions or in other formats; the new file starts as a smaller copy of the last one.

The container is MP4, MPEG-TS (`.ts`), QuickTime (`.mov`), or WebM (`.webm`). Each offers every codec it can hold:

| Container | Video codec | Audio codec |
|---|---|---|
| MP4 | H264, H265, AV1 | AAC, OPUS, DOLBY_ATMOS, DDPLUS, DD |
| MPEG-TS | H264, H265 | AAC, DDPLUS, DD |
| QuickTime | H264, H265 | AAC, DD |
| WebM | VP9, AV1 | OPUS |

HEVCv2 is offered beside H265 to an account that may use it. Use HEVCv2 for every file and set each height and bitrate. For Encoder 3.0.0, select **Basics → HEVCv2 → Encoder default** to use the built-in version. To reproduce an earlier experiment, select **BCF override** and specify its saved version. A file changed from H.265 to HEVCv2 keeps the H.265 settings HEVCv2 also has and drops the others, such as a CRF. A file changed from HEVCv2 to another codec, or turned into H.265 because another account was selected, drops the settings only HEVCv2 has. When you change the container, the file keeps a codec that the new container holds and that Bitmovin lists for it. Otherwise it moves to the first codec of the new container: a file changed from MP4 to WebM becomes VP9 with Opus, and changed back it becomes H.264 with AAC. Files in more than one video codec, such as an MP4 in H.264 beside a WebM in VP9, need the same "Encoding mode" on every file, and one other than "(default)", because a job runs in one mode. The fields report it, and the job cannot start until the modes match.

Each file has its own audio. With "Include audio" selected, set the audio codec, channel layout, bitrate, sample rate, and, when the job has more than one source, the audio source. AAC also has a cutoff frequency, and Dolby Atmos has loudness control. Without "Include audio", the file is written with no audio track. Files with the same audio settings share one audio track, which is encoded once. Dolby Atmos is encoded from a Dolby Atmos stream: add one in "Sources" and select it as the file's audio source. No other codec can read that stream, so a track changed from Dolby Atmos to another codec goes back to the input's own audio. A Dolby Vision stream can be read by H.264, H.265 or AV1 video only. When a file reads a stream it cannot be made from, the "Video source" or "Audio source" field reports it, and the job cannot start until another source is chosen.

The screen notes four cases in which the job starts but may be refused by Bitmovin, so check the first file. QuickTime and WebM have not been verified on a real encode. No Bitmovin document that was read for this lists OPUS in MP4, although each container's format defines the codec; the same holds for Dolby Vision in MPEG-TS and QuickTime, which Bitmovin names for MP4. Bitmovin's release notes say that a WebM file with AV1 video takes no other stream, so write such a file without audio, or use MP4, to be sure. Bitmovin's rules name only AAC and Dolby Atmos audio beside Dolby Vision video in one file, so another audio codec in such a file is noted as well.

AV1 with Dolby Vision can be written as fMP4 only, which no file of this screen is. The "Codec" field reports it, and the job cannot start until another dynamic range is chosen in the AV1 options.

A file name follows the job name until you type one. In a name you type, `?` and `#` are replaced with `-`: a file named with either cannot be fetched by its plain URL. Files are written directly into the folder chosen in "Destination"; no subfolder is added for the job. Two files in one job cannot have the same name: the "File name" fields report it, and the job cannot start until the names differ. In this view you also cannot make two files with the same height and codec and with bitrates that are equal once rounded to kbps: the "Bitrate (bps)" fields report it, and one of the three has to differ on either file. A copy of a file made in "Ladder" under "Show all settings" is kept as a file of its own. A file that already exists in the folder under the same name may be replaced. Check the paths listed in "Review" before you start.

"Encoding" holds the same settings as on the 8-step screen: the encoding mode, labels and infrastructure, AI Scene Analysis, quality control (where quality measurement is enabled), and Kantar audio watermarking. Three settings are left out, because each acts on something this screen does not have. The Per-Title configuration applies to renditions set to Per-Title in "Ladder". The choice of what a QC gate does when it fails is whether to hold manifest generation, so a gate set here holds nothing back: a failed rule is recorded on the job and sends the "QC gate failed" notification, and the files are written either way. The renditions a gate rule applies to are chosen by key, and this screen shows no keys, so a rule set here applies to every file. The AI Scene Analysis result, the copies measured for quality, and the Kantar report are written to a folder named after the job, inside the destination folder. "Destination path" of AI Scene Analysis, "Folder for the measured copies", and "Report path" of Kantar start with that folder and follow the job name until you type another one. The copies go to `qc/` inside their folder. A copy is named after the video settings of its file (`v1080.mp4`, for example) and not after the job, so keep a folder for each job when several jobs write to one destination folder. "Review" lists what these settings write with the files: the AI Scene Analysis result, the folder of the copies measured for quality, and the folder of the Kantar report. When the job has additional destinations, the files and the measured copies are written to them as well. The AI Scene Analysis result and the Kantar report are written only to the destination they were set for and not to the additional ones, which "Review" notes. With "VMAF only (do not write the files)" selected, the job writes only the measured copies, and "Format" and "Review" say so. The option reads "QC only (do not write the files)" when banding is measured. Kantar audio watermarking is skipped for such a job, because nothing with audio is written; its settings are kept for when the option is turned off.

"Sources" has the input sequence editor ("Edit on timeline") in the 6-step screen as well. The files are then written from the edited sequence. While a sequence is on, it decides whether the files have audio: with audio switched off in the sequence, or with no clip on its audio track, every file is written without audio, and "Include audio" in "Format" reports it. The video and audio sources selected for a file are not used, because every file is made from the sequence. Using a saved image as an output logo adds a filter, which is a setting of "Ladder": the screen switches to the 8 steps, where the logo is shown and can be removed.

For independent V1/A1 edits, choose writable S3-compatible or GCS HMAC output storage. Pin the encoder version to `3.0.0` in Basics. For supported H.264/AAC settings, select **Prepare cloud concatenation** in Sources. This preserves each track’s original cuts and creates one shared MP4 with black video and silent audio only if there are gaps. Bitmovin joins the tracks when you start encoding from Review. Prepare again after changing the edit or destination.

If cloud concatenation is unavailable, select **Prepare encoding input** in Sources. The worker creates one re-encoded MP4 from 8-bit BT.709 SDR material, up to one hour and 4 GiB. Prepare it again after changing the edit or destination. [Timeline controls and limits (Japanese)](../vod-input-timeline.md)

To use DRM, subtitles, filters, thumbnails, Per-Title, the multi-encoding partition of "Sources", or similar settings, select "Show all settings" to switch to the 8-step screen. What you have entered is kept. "Back to simple view" is available while no setting outside the 6-step screen is in use; otherwise the screen names the steps that hold such settings. While one is in use, "Review" does not list the files, because the job may write other outputs as well: "Plan preview" beside it shows every output.

Jobs started from a preset, a saved template, or a copied job open the 8-step screen with the loaded settings. Drafts are stored separately for each purpose.

### Basic settings and input files

Choose a name that identifies the job. New configurations start with region `AUTO`, which lets Bitmovin select a region. Select a specific region when required, and check any saved account or copied settings. New VOD jobs start with Encoder `2.294.0` (Beta). Saved account defaults, drafts and imported version choices are retained. The `STABLE` and `BETA` aliases follow Bitmovin releases; pin an explicit version when reproducing a run or using a version-specific feature.

In "Sources", specify the input file's credentials, bucket, and path. For supported destinations, use "Browse storage…" to select from a list. Enter paths directly for destinations that do not support browsing. For HTTPS inputs, provide a URL from which the source can be retrieved.

If a file contains multiple video or audio tracks, check the stream type, selection mode, and position. If video and audio are in separate files, register each file and assign it as the source for the appropriate output rendition. Adding a file and using that file in an output are separate operations.

### Ladder and output destinations

A ladder is a set of outputs with different resolutions or bitrates. Each output is called a "rendition". Add the video, audio, and subtitle renditions you need. You can duplicate existing rows and adjust them.

| Field | What to check when entering a value |
|---|---|
| Bitrate | The unit is bps. For example, 2 Mbps is `2000000` bps. |
| Width and height | The unit is pixels. Check each row's "Advanced" section for width and other detailed settings. |
| Frame rate | The unit is fps. Distinguish matching the input from setting a fixed value. |
| Audio sample rate | The unit is Hz. Check it together with the channel layout. |
| Output path | Use a dedicated path that does not overlap the input or previous jobs. |

Specify the bucket, container, and output path appropriate to the credential type. For playback through a CDN, check the storage policy, delivery URL, access controls and CORS. See [Private S3 writes and CloudFront playback](VOD.md#private-s3-writes-and-cloudfront-playback).

Loading a plan preserves the ACL on each output, including any omissions. If the plan omits the shared ACL, choose "Use PRIVATE" when offered to set it for outputs that inherit it. Switching to another credential with public read unchecked also sets the default to `PRIVATE` if the destination supports ACLs.

The output path may update to follow the job name. Once you edit a path manually, changing the name may no longer update it in the same way, so check the final path in "Review". If you use additional delivery destinations, avoid duplicate writes to the same destination and path.

### Presets, plan JSON, and drafts

Presets and templates are starting points. After loading one, adapt the account, input, output, DRM, quality measurement, and other settings to your actual use. If placeholders remain, review the displayed list and replace them. Loading or copying settings does not create a new job.

If plan JSON includes settings that the form cannot represent, keep it in JSON editing mode to preserve the original content. Avoid forcing it into the form and losing settings; check the validation results instead.

When copying a job with a protected source, supply its replacement path before restoring a draft. If you replace an HDR10+ picture, also choose its matching JSON sidecar. Check the restored settings and output destinations in Review. Use shared templates for settings that other operators need.

**Launch** in Templates submits with the settings and operator selected at the time. If the response is lost, use the offered retry with the same settings to check or resume that creation.

## 5. Advanced VOD settings

### Input clips, concatenation, and source assignments

Use "Add input clip" to encode only part of an input. Trimming methods include time, timecode, and H.264 picture timing. Each method has different semantics, so do not confuse seconds with timecodes.

| Setting | Purpose and checks |
|---|---|
| Time-based trimming | Specify the start offset and duration in seconds. |
| Timecode-based trimming | Specify start and end timecodes. |
| Picture timing | Trim using H.264 timing information. |
| Concatenation | Arrange input streams in order and configure padding before and after them and aspect handling. |
| Keyframes | Request keyframes at specified times in seconds. |
| Multiple encodings | Assign outputs to different encodings or regions. |

1. Register the original input files and streams.
2. Create the clip or concatenation stream.
3. In "Ladder", select that stream as the source for the rendition that will use it.
4. If you use multiple encodings, also check the encoding assigned to each rendition.

Check the concatenation order, the units for padding before and after each source, and the correspondence between video and audio. Dolby Vision and Dolby Atmos inputs require their metadata or dedicated streams in addition to the video or audio media itself.

**HDR10+ for VOD HEVC:** In Sources, select the HDR10 video file and choose **Add HDR10+ video**. Enter the matching **HDR10+ metadata JSON path** on the video's same input storage and bucket. The JSON belongs in that field, not as a second video input. In Ladder, select the new HDR10+ stream as the source of an H.265 rendition. The application's input timeline cannot currently be combined with this source; use the video directly. HDR10+ is not a Live input option or a dynamic-range dropdown value.

When you change the video file or its storage, select the matching JSON again. For HDR10+ jobs, use the VOD wizard to submit both files together. Watch folders discover one object at a time.

HDR10+ requires Encoder `2.294.0` (Beta) or later and public API SDK `1.289.0` or later for the [REST API `1.289.0` input-stream feature](https://developer.bitmovin.com/encoding/docs/rest-api-services-12500-12990#12890). See the [input-stream reference](https://developer.bitmovin.com/encoding/reference/postencodingencodingsinputstreamshdr10plusbyencodingid) and [Encoder release notes](https://developer.bitmovin.com/encoding/docs/encoder-22500-22990#22940-beta).

### Video codecs and quality settings

Open each video row's "Advanced" section to configure its profile, level, frame rate, GOP, rate control, color, and related settings. A GOP is a group of pictures between keyframes. The keyframe interval also affects seeking and segment boundaries.

| Codec or category | Main advanced settings |
|---|---|
| H.264 | Profile, level, reference frames, B-frames, CABAC, motion search, look-ahead, AQ, and related settings |
| H.265 | Profile, level, High Tier, CTU, look-ahead, motion search, AQ, SAO, and related settings |
| HEVCv2 | Dedicated presets, pixel format, MCTF, perceptual quality, and dedicated Per-Title QP settings |
| VP9 | Quality and speed, tiles, quantization range, AQ, ARNR, and related settings |
| AV1 | Preset, frame rate, automatic level selection and its ceiling, detail preservation, HDR10 metadata, and dynamic range (SDR, HDR10, Dolby Vision Profile 10.0 or 10.1) |
| Color and HDR | Color space, primaries, transfer characteristics, copying input values, HDR10, and Dolby Vision metadata |

A blank field often means "not specified", rather than zero or disabled. "Default", "Auto", and "OFF" also have different meanings.

H.264 and H.265 advanced settings include minimum/maximum codec bitrate in bps and buffer size in bits. The VOD form also exposes CRF (0–51); leave the target bitrate blank for CRF alone. These codec settings are separate from Per-Title rendition bitrate bounds. The Live form exposes the bitrate, GOP and aspect controls too, while retaining its fixed target bitrate requirement. H.265 also exposes constant QP, maximum QP, reference/B-frame counts and strict CBR; strict CBR requires target-bitrate mode without CRF or constant QP. See the [H.264](https://developer.bitmovin.com/encoding/reference/postencodingconfigurationsvideoh264) and [H.265 configuration references](https://developer.bitmovin.com/encoding/reference/postencodingconfigurationsvideoh265).

GOP minimum/maximum lengths count frames; the existing keyframe intervals count seconds. Open GOP can reference frames in a previous GOP. Set both parts of a sample aspect ratio, or both parts of a display aspect ratio; do not combine the two ratios. Width is optional for H.264, H.265, VP9 and AV1. Explicit values override presets where supported, so inspect the actual output when checking compatibility.

In AV1's advanced settings, the level ceiling limits automatic level selection. It has no effect while automatic level selection is disabled; the form warns about this and retains the value. HDR10 mastering-display and light-level metadata can also be entered here. Use values that match the source metadata. Blank light-level fields are omitted; an explicit zero is retained. See the [AV1 configuration reference](https://developer.bitmovin.com/encoding/reference/postencodingconfigurationsvideoav1).

`detailPreservationMode` tunes AV1 to retain film grain and fine texture. Leave it blank to use the API default, `OFF`. `ON` applies the tuning to all AV1 renditions; `AUTO` applies it to renditions with at least 25% of the largest AV1 rendition's pixel count in the same encoding. For a largest output of 1920 × 1080, 960 × 540 meets that threshold. `ON` and `AUTO` require VOD Encoder `2.291.0` or later. A version alias cannot be checked locally; pin a compatible version if the form reports a warning.

For AV1, leave "Dynamic range format" at its default to omit the setting. Dolby Vision Profile 10.0/10.1 uses the fMP4 path in this application. Bitmovin added these profiles and Dolby Vision-to-SDR/HDR10 conversion in Encoder 2.287.0; encrypting Dolby Vision AV1 fMP4 requires the feature introduced in 2.290.0 (BETA). Check the selected encoder version and account availability before running a job. See the [official encoder release notes](https://developer.bitmovin.com/encoding/docs/encoder-22500-22990). Selecting a format does not establish playback or display compatibility.

Use one conversion format per Dolby Vision input stream within an encoding. Different resolutions can share that format, but mixing Profile 10.0 with 10.1, or Dolby Vision with SDR/HDR10 conversions of the same input stream, is rejected before the job starts. This also applies through trimming or concatenation. Create separate encodings when that input needs multiple conversion formats.

HEVCv2 appears for eligible accounts. The current profile retains `SMART_PASS`, `VOD_HIGH_QUALITY` and SDR; these are applicability limits, not ordinary H.265 choices. Width and sample/display aspect ratios can be set without changing account eligibility. Changing the encoder version keeps any saved BCF override. With Encoder 3.0.0 and **Encoder default**, set the Per-Title quality target with `targetQualityQp` and leave the start encoding mode at its default. Each video stream can feed one muxing. Use separate delivery and quality-only jobs when you need both streaming output and MP4 files for measurement. MCTF reduces temporal noise using motion compensation; choose `AUTO`, `OFF`, or `ON`. Conventional H.265 CRF and x265 settings are not automatically converted into HEVCv2 values. If incompatible settings remain after changing codecs, explicitly remove them.

When using H.264 or H.265 presets or rendition-level modes, avoid conflicting settings at the job level. If the interface displays "Use ladder encoding modes / presets", configure them in the ladder.

With H.264 VOD_STANDARD, selecting HIGH can still produce a Main-profile bitstream because the preset disables "Adaptive spatial transform". To require High, enable that advanced setting as described in [Bitmovin's H.264 presets](https://developer.bitmovin.com/encoding/docs/h264-presets), then check the actual output profile.

### Audio, subtitles, and watermarking

For audio, choose a suitable codec such as AAC, Opus, Dolby Digital, Dolby Digital Plus, or Dolby Atmos. In addition to bitrate, sample rate, and channel layout, supported codecs provide loudness measurement methods and dialogue detection. "Audio channel mix" defines the mapping and gain from input channels to output channels.

AAC accepts an optional cutoff frequency up to half the sample rate. Blank uses the API default. For older AC3 or EAC3 configurations, explicitly choose Dolby Digital or Dolby Digital Plus and check the new settings. Their APIs omit the cutoff field.

AV1 accepts a bitrate with SINGLE_PASS. H.264 supports up to 135 slices. HEVC provides controls for access unit delimiters and B-frame references. Replace retired presets and FTP or SFTP outputs before launching an older plan. See the [VOD guide](VOD.md#advanced-video-audio-and-subtitles) for the retired values.

For Nielsen PCM-to-ID3, supply a distributor ID and include an audio track that the encoder decodes. Audio passthrough alone cannot supply decoded audio.

Open **Input conditions** on a rendition to select an input attribute, comparison and value. Use **Require another condition (AND)** to require both rules, or **Allow an alternative (OR)** to accept either. For example, require an input height of at least 1080 pixels before creating a 1080p output. For stream IDs you can enter a decimal value or a hexadecimal PID such as `0x101`. VOD supports duration in seconds and audio/video bitrate in bps.

The ladder's `AUDIOSTREAMCOUNT > 0` guard creates audio only when the input contains an audio stream. Use it when handling files without audio. This is different from a file that contains an audio stream whose content is silent.

Distinguish subtitle tracks for delivery from subtitles burned into the video. IMSC uses a TTML source and `.ttml` output. HLS subtitles use WebVTT. "Burn in SRT subtitles" draws subtitles into the video, so they cannot be hidden during playback like a separate subtitle track.

HLS WebVTT keeps a boundary-crossing cue's full interval in both segments: a 1.75–2.25-second cue belongs in the 0–2-second and 2–4-second segments. A segment with no cues is valid. These rules follow [RFC 8216 §3.5](https://datatracker.ietf.org/doc/html/rfc8216#section-3.5). Do not delete repeated cues or rewrite outputs to force the files to match.

NexGuard is configured per rendition; Kantar is configured per encoding. Prepare the credentials, presets, identifiers, and report destination required by your service agreement. The presence of a setting in the interface does not establish that your account is entitled to use it.

### Filters and processing order

Define a filter with "Add filter", then assign it to the target rendition with "Attach filter". Defining a filter alone does not apply it.

| Processing | Main settings |
|---|---|
| Scale | Filter dimensions, scaling algorithm, and the pixel aspect ratio |
| Deinterlace, crop, and rotate | Field order, processing mode, crop amounts, and angle |
| Images and text | Input image, text, font, position, color, opacity, outline, and shadow |
| Volume and EBU R128 | Volume, loudness, and peak targets. Distinguish %, dB, LUFS, and dBTP. |
| HQDN3D | Luma and chroma noise reduction in the spatial and temporal dimensions |
| Unsharp | Sharpening or blurring through processing area and strength |
| Enhanced Deinterlace and Interlace | Field order and output mode, with optional vertical low-pass filtering for Interlace |
| Conform | Apply the same target fps to every video and audio stream in the encoding. An explicit video rate must match. Captions, subtitle streams and Dolby Atmos file inputs are incompatible. |
| Enhanced Watermark | Image from input storage, position, dimensions, and opacity from 0 to 1 |
| Audio Mix | Choose the speaker layout and gains for each output. Place Audio Mix before volume and loudness processing. Dolby Atmos file inputs bypass the mix. |
| Dolby Loudness | Target loudness in LKFS, maximum true peak in dBTP, and dialogue detection for supported audio codecs. Use separately from Audio Volume and EBU R128 single-pass. |

The Scale filter preserves the source aspect ratio when only one dimension is set, and the source dimensions when both are blank. Set both parts of the pixel aspect ratio or leave both blank. Its algorithm controls this filter's scaling; rendition output dimensions remain a separate setting. See the [Scale filter reference](https://developer.bitmovin.com/encoding/reference/postencodingfiltersscale).

Filter order matters. For operations whose results change with order, such as cropping and drawing text, check the filter sequence on each rendition.

### Containers, muxed audio, and DRM

Packaging combines encoded streams into files or segments. To create more than one format from a rendition, use "Add container format".

| Item | Main checks |
|---|---|
| fMP4, TS, and WebM | Segment length is in seconds. Also check initialization filenames, segment names, and paths. |
| MP4 | Filename, fragment duration in milliseconds, and compatible manifest types |
| CMAF | Check the H.264/AAC and DASH TEMPLATE/TIMELINE compatibility requirements for dedicated CMAF muxings. |
| Progressive TS, MOV, and WebM | One whole `.ts`, `.mov`, or `.webm` file for each video rendition, with the audio in the same file. TS and MOV hold H.264 or H.265 video; WebM holds VP9 or AV1 video with Opus audio. Set the file name. An audio rendition can also be written as a `.ts` file of its own. The list names them "TS (single file)", "MOV (single file)" and "WebM (single file)". These are standalone file outputs. See the compatible DRM options below. MOV and WebM have not been verified on a real encode: check the first output. |
| Muxed-in audio | Select the audio included in a video container. |
| Standalone container | Create an audio-only container and reference it from an audio group. |
| Thumbnails and sprites | Generation positions and intervals, units, image dimensions, layout, image names, and the VTT output destination |

Avoid having a video variant that already carries audio also reference an external group for that same audio. When turning off "Standalone container", check that the required audio is carried in video containers. Use Opus in supported WebM/DASH configurations; if you also generate HLS, provide another supported audio output. Do not confuse dedicated CMAF with fMP4 when using HLS or the applicable DRM configurations.

Configure DRM on the target container. Depending on whether you use CENC, FairPlay, or SPEKE, specify key credentials, KID, PSSH, IV, license URI, and related values. KID identifies a key; PSSH is DRM initialization information used mainly in manifests. Secret content keys are stored in credentials, and the plan holds references to them.

Open **Advanced** on a DRM row to set the resource name, description, and access for the encrypted output. VOD inherits the output access setting by default. Choose **Storage default** to use storage-side access settings. CENC encryption and signaling options and optional SPEKE IDs are also under **Advanced**.

In the VOD wizard, SPEKE supports fMP4, MP4, MPEG-TS, progressive TS, WebM and progressive WebM. A standalone progressive TS file can also use FairPlay, and a standalone progressive WebM file can use CENC. Save a bitovp preset or export Plan JSON to reuse SPEKE with its stored credential. Encoding-template YAML for progressive FairPlay and CENC includes the encrypted destination and a content-key placeholder.

For SPEKE, select the key provider and DRM systems. A Content ID is generated if omitted. Matching Content ID and KID values request the same keys. A FairPlay IV is 32 hexadecimal characters. Check that the encryption scheme, license service configuration, and player support agree.

Encrypted media and DASH encryption metadata must agree. When a DASH manifest selects a DRM configuration, bitovp uses its encrypted output path and associates the selected audio and video representations with that configuration. Segmented MP4 and WebM use ContentProtection, the DASH element that identifies encryption; DASH On-Demand uses the encrypted single-file MP4 representation. This also applies when adaptation sets are configured explicitly. YAML export is unavailable for encrypted DASH On-Demand MP4; run this configuration from the app.

For clear (unencrypted) DASH On-Demand, use MP4 containers without DRM. In a recorded shared-container test, clear manifests included initialization and index byte ranges from the encrypted file, together with its encryption metadata. A player would read the wrong parts of the clear file. bitovp rejects this combination before starting; create separate encoding plans for clear and encrypted MP4 outputs.

For local diagnostics, a separately configured player can use [ClearKey](https://shaka-project.github.io/shaka-player/docs/api/tutorial-drm-config.html) with a known test key. Apple's [TN2454 identity-key procedure](https://developer.apple.com/library/archive/technotes/tn2454/_index.html) instead uses a test HLS playlist and a key file to help distinguish content-authoring problems from FairPlay key-delivery problems. These checks do not establish production license acquisition or Dolby Vision display support. Keep identity-key delivery limited to testing.

Short AV1 Dolby Vision Profile 10.0/10.1 and AAC tests used Encoder 2.290.0 (BETA) and JavaScript SDK 1.285.0. After local decryption, the CENC (CTR) and FairPlay (CBCS) outputs matched the clear output in encoded packets, decoded video frames and audio samples. All 312 output video frames in each rendition decoded successfully. The encoder also reported an input-duration discrepancy; successful output decoding does not identify the cause of that warning.

The following observations use an Apple M5 Mac with Chrome 155.0.8059.85 and Safari 27.0.1. Profile 10.1 was checked at 720p, and Profile 10.0 at 360p and 720p. They cover test-key diagnostics, not production FairPlay, Widevine or PlayReady license acquisition or Dolby Vision display. A browser's decoded-frame counter can differ from the file frame count.

| Local playback check | Recorded scope |
|---|---|
| Profile 10.1 AV1/AAC, CENC and Chrome ClearKey | Visible video advanced and playback reached the end after about 13 seconds. The browser reported 316 decoded frames; the file contained 312 video frames. |
| Profile 10.0 AV1/AAC and Chrome | Media Source Extensions rejected the `dav1` codec string; Shaka reported error 6001. Playback is unqualified in this browser. |
| H.264 Main/AAC, CENC DASH On-Demand and Chrome ClearKey | Both standard and explicit adaptation-set manifests played to the end. The decrypted tracks matched clear video (240 frames) and audio. |
| Profile 10.0/10.1 AV1/AAC, CBCS and Safari with TN2454 identity keys | All three renditions reached the end after about 13 seconds without media errors. Decoded frames, frame-composition callbacks and changing, nonuniform canvas samples were recorded. Some native captures remained white. |
| H.264 Main/AAC, clear DASH On-Demand in a separate encoding plan | Both standard and explicit manifests had correct initialization/index byte ranges and no encryption metadata. Full audio/video decoding succeeded, including all 240 output video frames. Chrome played both unmodified manifests to the end, reporting 240 decoded frames and no dropped frames. |

The Safari identity check establishes known-test-key decryption and AV1 base-video decoding, with frame submission to the compositor and changing pixel samples. It does not establish Dolby Vision display, color accuracy or consecutive presentation of every output frame. White native captures were observed for two renditions; their cause remains unresolved. Corresponding clear HLS controls produced visible video.

### Manifests and generation timing

A manifest lists the video, audio, and subtitles available for playback and the locations of their files. Configure HLS, DASH, and additional formats such as SMOOTH as needed. Creating a container and including it in a manifest are separate settings.

See [Manifest options](MANIFESTS.md) for optional HLS/DASH attributes, media groups, ranges, custom tags and Default API generation.

For HLS, check audio group IDs, languages, media URIs, and variant names. If you create multiple master playlists, give their child playlists unique paths too. Changing only the master filename does not prevent child files from being overwritten.

For a fixed video rendition, **Video playlist URI** in manifest placement sets the child playlist filename, such as `main-720p.m3u8`. Live has the same field in each video card. Leave it blank to keep the derived name. Use a flat `.m3u8` filename starting with a letter or number, with letters, numbers, dots, underscores or hyphens; URLs, subdirectories, queries and fragments are unavailable. This sets [StreamInfo.uri](https://github.com/bitmovin/bitmovin-api-sdk-javascript/blob/v1.285.0/src/models/StreamInfo.ts), without changing segment filenames or timing.

When variants are created per audio group, include `{group}`, for example `main-{group}.m3u8`; the app expands it to a separate filename for each group. Other tokens are unavailable. Live accepts literal filenames only. A playlist is written beside its master even when its encrypted segments are elsewhere, so explicit names must not overlap other video, audio, subtitle or master playlists. Copied video renditions receive distinct names; I-frame filenames remain generated. Per-Title does not support this individual override: clear it and keep the manifest's average-bitrate or codec-bitrate naming option.

Check HLS `BANDWIDTH` against measured peak segment bitrates for the playable video/audio combination. [Apple's HLS authoring specification](https://developer.apple.com/documentation/http-live-streaming/hls-authoring-specification-for-apple-devices/) requires the VOD measured peak to be within 10% of that attribute. Three recorded clear AV1 controls declared 1,628–3,128 kb/s while measured combined peaks were about 252–396 kb/s. Apple's validator reported required fixes despite exiting with code 0. Inspect the report as well as the exit code. bitovp currently has no HLS bandwidth-override field; these three configurations did not pass Apple HLS validation.

A DASH adaptation set groups streams that a player can switch between. In multi-ladder or multilingual configurations, assign each rendition to a declared set. Do not put different video codecs in the same video adaptation set.

Distinguish post-encoding manifest generation from just-in-time generation. Just-in-time start placement can target VOD, preview, or both. Preview placement requires a compatible generation timing setting.

### Per-Title, quality measurement, and scene analysis

Per-Title analyzes the source and creates outputs with resolutions and bitrates suited to its content. A fixed ladder uses values you specify; Per-Title uses templates and analysis conditions.

A template is an input to that analysis, not a generated video output. One ordinary `PER_TITLE_TEMPLATE` can produce several `PER_TITLE_RESULT` video streams. The simulator's requested count refers to those video outputs, excluding audio streams and manifests; it is not an API output-count parameter. Two outputs are not a universal minimum: the short checks below also produced a single output. If exactly one video output is a hard requirement, configuring one ordinary rendition with Per-Title disabled is the simplest approach.

1. Select a Per-Title stream mode in the ladder.
2. In "Encoding", open the Per-Title settings for that codec.
3. Specify minimum and maximum bitrates, quality targets, spacing between adjacent bitrates, and other required settings.
4. Include `{uuid}` or `{bitrate}` in the output path. You can also use `{height}` and `{width}`, but these alone do not distinguish outputs and will cause a validation error.
5. Check that manifests are configured to be generated after the result renditions are known.

`PER_TITLE_TEMPLATE_FIXED_RESOLUTION` fixes the resolution. `PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE` also handles bitrate conditions. Set the fixed bitrate to `null` for ordinary Per-Title templates. `minBitrateStepSize` is a ratio, not a difference in bps: `1.5` requires the higher of two adjacent output bitrates to be at least 1.5 times the lower. HEVCv2 QP values cannot be treated as equivalent to conventional quality targets.

Both overall bitrate limits must be at least 10 kb/s (10,000 bit/s). Equal minimum and maximum values are allowed, both for the overall range and for an individual fixed rendition.

Automatic rendition generation includes `autoRepresentations` and configuration-adoption thresholds. Advanced fixed-resolution and fixed-bitrate settings provide conditions and calculation methods for adding higher outputs. Complexity factors and codec bitrate factors are separate from the basic minimum and maximum values.

**Per-Title simulator**

For a new configuration, select **Per-Title** under **Stream mode (all video renditions)** in "Ladder", then **Open simulator** → **New setup wizard**. The setup has three steps:

1. Choose how much to specify: let the encoder choose, enter only a count, require some resolutions, specify every resolution, or specify resolutions with bitrate ranges.
2. Enter the overall bitrate limits and any count requirement. Edit each Stream in the same rendition list, choosing its mode and the dimensions or bitrate limits it needs.
3. Review one proposed configuration and its ladder. **Inspect in simulator** opens it for further inspection. The encoding draft changes only after the existing difference review and **Apply to draft**.

To inspect an existing encoding, select **Load from Encoding ID** next to **New setup wizard**. An organization administrator can load settings using a saved Bitmovin account, or a temporary API key and optional Tenant Organization ID.

1. Select the account or enter the temporary credentials, then enter the Encoding ID.
2. Select **Fetch settings**. Review the available codecs, overall bitrate limits, template counts and any reported issues.
3. Select the codecs to load, then **Load selected settings**. Each codec keeps its own settings and comparison baseline while you switch between them.

The import reads the encoding-level Per-Title configuration and source Stream templates. It preserves the specified width and height, including a fixed Stream with only a width. It does not import generated `PER_TITLE_RESULT` streams as templates. The requested output count remains unspecified because the API does not store that requirement; set it in the simulator if needed. Settings that the simulator cannot represent are reported rather than silently removed. If the API omits the overall minimum or maximum bitrate, the import reports the missing limits without guessing encoder defaults.

If a spacing parameter is absent, the import review shows the simulator's starting value: 1.5 for `minBitrateStepSize` or 1.9 for `maxBitrateStepSize`. These are tool settings, not evidence of the original encoder's effective defaults. The comparison source retains the omitted values.

A temporary key is used only for this fetch and cleared when the import screen closes. Imported settings are for comparison and analysis only: **Apply to draft** is disabled, and the original job remains unchanged. You can save adjusted values with **Download requirements**. Fetching or loading never starts an encoding.

You can also enter **Quality target (TargetQualityCrf, optional)** for H.264, HEVC, VP9 or AV1. The proposal keeps your entered value, including when you switch codecs. Leaving it empty does not copy a previous configuration's quality target. Lower values favor quality, but the same number does not imply equal quality across codecs. The target does not determine bitrate bands without source analysis; supplied limits stay unchanged and omitted limits receive an initial allocation.

The setup wizard and simulator use the same three API Stream modes. `PER_TITLE_TEMPLATE` has an optional resolution hint in the same row. Leave it blank to let source analysis choose the resolution; a supplied hint does not require an output at that resolution.

| Stream mode | Resolution | Bitrate |
| --- | --- | --- |
| `PER_TITLE_TEMPLATE` | Optional resolution hint; otherwise chosen from source analysis | Chosen from source analysis |
| `PER_TITLE_TEMPLATE_FIXED_RESOLUTION` | Required resolution | Chosen from source analysis |
| `PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE` | Required resolution | Selected within the specified minimum and maximum |

Use **Add rendition** for any of these modes. Repeat a resolution in separate fixed-bitrate rows when you need two bands at that height. Add each `PER_TITLE_TEMPLATE` probe as its own row and enter its height hint if needed. Switching to `PER_TITLE_TEMPLATE` preserves existing dimensions as hints; clearing its height hint removes both height and width. Stream template count is not output count: in a checked mixed configuration, alternative template heights may share one possible output. The model checks the requested output structure separately.

For fixed-bitrate rows, supplied endpoints stay unchanged and empty endpoints receive an initial allocation. Compatible mixed configurations also derive spacing, shared complexity boundaries and forced-addition settings together. Rounded settings are checked across the complexity range. These are starting bitrate budgets, not measurements of source quality or savings, and are not provider defaults.

The configured-range graph and table include every Stream and its actual mode. A `PER_TITLE_TEMPLATE` row has no configured bitrate band; its rate depends on source analysis. Resolution-only rows distinguish overall bitrate constraints from a configured stream band. **Simulated output** remains a separate conditional view.

A checked mixed model can be applied through the normal difference review while its actual output count remains conditional. **Why these settings** and **Parameter derivation** list the unmeasured source conditions: the lowest-resolution `PER_TITLE_TEMPLATE` probe's analyzed bitrate after complexity scaling, sufficient source dimensions, and resolution and probe order. The analyzed-bitrate interval is a model assumption, not an output bitrate limit. Rounded widths must preserve the assumed resolution order and equal-width groups. Confirm actual count and quality by encoding representative sources; unsupported or conflicting settings remain blocked. Canceling setup returns to the simulator with its previous settings unchanged.

For a newly calculated count-only request of one, bitovp sets the spacing so the next arithmetic bitrate lies at least 1% above the overall maximum, rounded up to whole bit/s with a minimum margin of 1 bit/s. This is a tool policy prompted by the checks below, not an Encoding API default or an output-count guarantee. This guard only applies to fresh spacing calculations; existing Fixed values stay unchanged.

**Single-output checks — 23 October 2026**

These completed H.264 encodings used a synthetic 1080p, 10-second source, Encoder `2.287.0`, and overall limits of 100–200 kb/s. Each used one template. The table counts generated video `PER_TITLE_RESULT` streams after completion.

| Template and spacing | Video outputs | Result stream target bitrates |
| --- | --- | --- |
| Ordinary template with automatic generation; both steps approximately `2.00000000014` | 2 | 100 and 200 kb/s |
| Same configuration; both steps `2.02` | 1 | 100 kb/s |
| Ordinary template with automatic generation; steps `1.5`–`1.9` | 2 | 100 and 190 kb/s |
| Fixed resolution, 720p; steps approximately `2.82843` | 1 | 200 kb/s |
| Fixed resolution and bitrate range, 720p at 100–200 kb/s; steps approximately `2.82843` | 1 | 200 kb/s |

Separate H.264 checks produced one output with overall limits of 100–100 kb/s, and three outputs from three fixed-range templates whose lowest range was 100–100 kb/s. A request with an overall minimum of 5 kb/s was rejected with a 10 kb/s minimum requirement.

With both steps set to `2.02`, separate HEVC, VP9 and AV1 encodings also completed with one video output each. A 10-second Big Buck Bunny control produced one H.264 output at overall limits of 100–200 kb/s and one at 10–20 kb/s using the same guard. The latter also confirmed acceptance of the 10 kb/s lower limit. These checks used Encoder `2.287.0`.

All 23 video output files from 16 completed encodings were 10 seconds long and decoded completely with FFmpeg without errors. These are configuration-specific results, not a general minimum count or a quality guarantee. Listed bitrates are result-stream settings, not measured media bitrates. API acceptance, completion, output count and decoding are separate checks; browser playback was not tested here.

With **Per-Title** selected for all video renditions in "Ladder", select **Open simulator** to evaluate the current settings or review a recommended configuration for your requirements. It does not change the encoding draft until you review and apply the differences.

Choose what you want to specify:

- **Automatic:** let Per-Title choose resolutions and bitrates.
- **Count only:** enter a desired total count and let Per-Title choose resolutions.
- **Some required resolutions:** require selected resolutions and allow others.
- **All resolutions specified:** list the resolutions to use; let Per-Title choose bitrates.
- **Resolutions and bitrate bounds:** specify each resolution and its bitrate range.

Enter the overall minimum and maximum bitrates, a desired count if needed, and the required heights. All Stream modes share one rendition list. Add the same height twice when you need two renditions at that resolution. Each Per-Title parameter has an **Auto / Fixed** control and starts **Fixed**. Missing bitrate steps use 1.5 and 1.9; optional unset values stay unset. Saved explicit Auto choices are retained. Fixed captures the value currently displayed and keeps it unchanged when other requirements change. Editing a value also fixes it. Choose Auto explicitly to make that field follow the selected method. "Simulation" shows the output example and actual settings beside the inputs, including a "Calculated count limit" when the model can establish it.

Overall bitrate limits must be at least 10 kbps (10,000 bps), in whole bits per second. Rendition bounds must also use positive whole bits per second and fit inside the overall range. The simulator supports bitrate values up to 2,147,483,647 bps as its calculation range.

The left side includes global settings and each stream's settings. Choose an automatic method where available:

- **From requirements:** calculate bitrate bands, steps, complexity boundaries or additional-rendition rules from the current requirements and fixed values.
- **Proportional:** multiply the loaded bitrate by the new overall maximum divided by the loaded maximum. An automatic overall bound follows the other, fixed bound using the loaded ratio; if both are automatic, they use the loaded pair.
- **Logarithmic:** retain a bitrate's relative position between the loaded overall minimum and maximum on a logarithmic scale.
- **Encoder default:** omit an optional API setting. Quality and codec factors are not estimated from the ladder. Loaded explicit quality and codec-factor values start fixed. The overall bounds instead offer the loaded value, and bitrate steps offer the default ratios of 1.5 and 1.9.

When Auto is selected, calculations use the loaded reference rather than the previous slider position. Fixed values take precedence over adjustments: if they conflict, the dialog preserves them and reports the issue. Settings unsupported by the selected codec are not offered.

**Evaluate current settings** is available before any edit. The default objective, **Adapt bitrate to the content**, checks both the rendition-count requirement and whether spacing allows the upper bitrate limit. You can also choose **Optimize within the current bitrate limits and count** or **Prioritize the rendition count**, then select **Evaluate**. The count policy, overall bitrate bounds and required rows on the left are the evaluation requirements.

The count policy applies to every evaluation objective. If you start with **Automatic** and later choose an exact or maximum count, you can evaluate without changing the objective. When spacing needs adjustment, the tool checks proposed bitrate steps while retaining the overall bitrate limits. The actual output count still requires a media check.

With an unrestricted count and no forced additions, valid settings can be reviewed and applied to the draft even when the output count is unknown. This includes fixed ranges combined with ordinary templates. A forced-addition count of `0` disables those additions and remains in the API settings. Unresolved count requirements or active addition rules still need checking before application.

The evaluation checks each setting and its active conditions, row ranges against the overall limits, complexity boundaries, integer rounding, spacing and forced additions. Reaching the overall maximum alone is insufficient: it also checks interior input values, early saturation and room for additional rungs. The input interval between the overall minimum and maximum is an explicit analysis hypothesis, not a prediction of the media.

**Optimize within the current bitrate limits and count** retains both overall limits, the templates and the requested count. A preset can include this count requirement separately from its API settings. Evaluation still searches for adjustments when the current generated count is unknown. For mixed templates, it distinguishes lower outputs, required fixed outputs and alternative upper templates: two upper candidates can be choices for one output rather than two required outputs. Such proposals retain the declared structure; they do not certify the native output count. Any already checked count must remain checked after an adjustment. Compare generated outputs with media before accepting the actual count.

An ordinary template can be reused at several bitrates. If the overall minimum is `G` and the minimum step is `s`, two ratio steps reach roughly `G × s²`; the first fixed target and integer rounding determine whether another lower bitrate point fits. Count-directed options therefore adjust spacing, flexible fixed bands, complexity boundaries and the upper fallback factor together. Each rounded option is checked again over the full analysis interval. Maintained values stay unchanged, and arithmetic placement checks remain separate from media-dependent output selection.

When retaining the current limits and count, the tool first reduces room for outputs beyond the required lower and upper roles. Among equally feasible options, it prefers retaining the current forced-addition settings, then smaller relative changes to fixed bitrate ranges. It can reduce an unmaintained upper bound of the first fixed range instead of pushing the highest fixed output close to the overall maximum and reducing the additional factor. Mark the minimum or maximum values you want to retain with **Keep current**. Explicit proposals can also change complexity boundaries; the Auto boundary recipe below is a separate policy.

The evaluation conclusion stays visible above the details, including when no adjustment is offered. An empty proposal list does not mean the settings are optimal. Links for missing or conflicting settings open the corresponding input. If a checked alternative needs changes to maintained values, the result identifies those values; releasing them re-evaluates the settings without adopting changes. Open **Evaluation details → Full ladder** below the change list to compare every template, including automatic templates and repeated resolutions. Configured ranges, conditional targets and the recommended ranges are separate. Arithmetic placement room is not an output-count prediction. The same details include all current codec SDK parameters and their active, inactive, no-effect, unset, media-dependent or unverified status.

Quality and bandwidth savings require representative media, measured video bitrates, quality scores and visual comparisons. Do not raise CRF or shrink bitrate ranges without checking the quality effect.

The adaptive objective keeps quality controls unchanged. It checks room for unwanted outputs and permits the overall maximum when the count and spacing constraints allow it. Simpler content can still use lower bitrates. The maximum is a ceiling, not a target that every input must reach. Permission to reach that ceiling does not mean the top output tracks every intermediate analysis value; inspect **Top response, domain and segments** in the details for connection gaps. These checks do not establish a bandwidth saving or equal quality.

With mixed templates, the ordinary upper target is an assumed analysis result, and its output count remains unresolved. Forced additions apply only when normal calculation ends with a fixed rendition as the highest output. For `LAST_CALCULATED_BITRATE`, each forced step multiplies the actual last bitrate by the factor and rounds it. That factor does not cap ordinary upper outputs, and a forced count of one does not limit all upper outputs to one. The chart shows a forced fallback separately when it can calculate one; it is an alternative condition, not another simultaneous output.

When the declared count consists of the required fixed renditions, one lower output and one upper output, the simulator enforces at most one output above the highest fixed rendition. Settings that permit two upper outputs are an error. The check covers the conditional analysis interval, including interior values and rounding; an unresolved check also blocks application to the wizard. Evaluation searches for compatible adjustments without changing the overall bounds, template roles or maintained values. Partial edits remain available for re-evaluation. This check does not certify the total native output count or media quality.

After evaluation or a manual edit, the table shows the changes in one recommended configuration: target, parameter, current value and proposed value. Choose **Keep current** or **Apply proposed** for each parameter, then select **Re-evaluate selected decisions**. You can keep some values and apply others in the same batch. Settings change only when you press the button, which also recalculates the remaining options. To adopt a whole option, clear the decisions and select **Use this adjustment**. Open **Reasoning and scope** for the calculation details. When you increase the overall maximum, a joint option can preserve the overall minimum, template structure and count goal while adjusting rendition ranges and spacing together. It does not simply move the upper complexity boundary. Other options address coupled lower boundaries, ranges outside the overall limits, and dependent steps after range, count or spacing edits. The latest manual edit is retained, and candidates are recalculated to reject unlisted API changes or remaining conflicts. Evaluation also uses the currently calculated values of Auto fields. Adopting a changed Auto parameter makes that parameter Fixed; the change list shows this switch. Other automatic settings retain their modes. Loading a preset starts a new comparison.

**Ladder comparison** shows the current and proposed ladders on the same scale before you adopt changes. With no decisions selected, it previews the whole recommendation; once you make decisions, it previews only the parameters marked **Apply proposed**. Choosing only **Keep current** leaves the preview unchanged. The shared **Assumed analysis bitrate** control changes both graphs together without editing your settings. If selected changes conflict, the comparison reports the conflict instead of showing an achievable output.

Keeping a lower rendition range can require smaller increases in other ranges. The tool tries several growth amounts under your overall maximum and rechecks the constraints.

Applied changes appear in **Maintained values** and anchor the next calculation. Remaining recommendations are recalculated with those values. **Release** lets an applied field be adjusted again. After partial adoption, evaluate again with the maintained values. A partial change can leave a temporary conflict; the simulator reports it and checks the complete current settings before allowing application to the wizard.

Choose **Keep current** and select **Re-evaluate selected decisions** to retain that value while recalculating the remaining options. **Maintained values** lists these constraints; **Release** removes one and recalculates. The list remains available even when no checked option is found. These proposal constraints are separate from Auto/Fixed and remain after adoption or later manual edits, retaining each field's latest value. Reloading a preset, changing codec or starting a new session clears them. They are not included in API settings or saved preset and requirements files.

The joint maximum-bitrate option uses this calculation:

- With overall minimum G unchanged and no rendition bounds protected, `p = log(Unew / G) / log(Uold / G)` and each bound r maps to `round(G * (r / G)^p)`. Protected rendition bounds instead anchor a piecewise logarithmic mapping; unprotected bounds retain their relative position between those anchors.
- Unprotected minimum/maximum steps s/t and an existing additional factor f start from `s^p`, `t^p` and `f^p`. These are initial candidates, not invariants when bounds are protected. Every candidate is rechecked: minimum-step repairs must not increase global or row placement room, and effective intervals, connections, repeated rounding and the additional cap must also pass.
- Complexity boundaries L and H remain in source-analysis units, separate from the rendition-range mapping. Protected boundaries and custom H values are retained. The shared-L recipe is repaired only where applicable. If H matched the old overall maximum, an extension is considered only when an exact same-input comparison proves that upper targets do not decrease over the previous analysis range.

Changed numbers are tried at 2, 3 and 4 significant digits for bitrates and decimal places for steps and the additional factor. Connections are recalculated after rounding, and the final settings are rechecked. Connection checks take priority over numeric readability, so a checked precise candidate may be selected even when rounded candidates are available. Maintained values and the latest manual edit are unchanged.

H is a per-stream analysis threshold: the interpolated upper target reaches that row's maximum at H. A common H is a useful starting point when those upper targets should reach their maxima at the same analysis value; it does not make the output bitrates equal. If lower ranges stay fixed while upper ranges grow, raising every H to the new overall maximum can lower a target at the same analysis input. The tool tries a checked common H for previously coupled rows, which may stay below the new overall maximum, and retains per-row candidates and custom or maintained H values. A per-row result does not prove a common H impossible. See Bitmovin's [bandwidth-constraint guide](https://developer.bitmovin.com/encoding/docs/constraining-bandwidth-in-per-title-encoding) for the stream settings.

This is a tool calculation, not Bitmovin's native quality formula. A checked option does not guarantee picture quality or the generated count in a mixed automatic ladder.

"Simulated output" initially uses the overall maximum as an assumed analysis result. This is a limit, not a required output bitrate. With only ordinary `PER_TITLE_TEMPLATE` streams and an exact count, the chart shows that many numbered bitrate intervals when the bounds and spacing allow a complete integer placement. The first starts at the overall minimum. Each later interval contains values that can belong to a complete placement; values from different intervals cannot necessarily be combined freely. Resolutions remain unknown. Retained spacing can leave the last interval below the overall maximum. If the count does not fit, the chart reports it without reducing the requested count. A maximum count does not force that many outputs. Without an exact count, ordinary templates share one assumed range. These displays describe the settings, not a forecast of the encoded ladder.

For a new exact-count setup with ordinary templates and at least two renditions, the minimum step limits placement count, while the proposed maximum step also permits an integer placement ending at the overall maximum. For existing settings, **Adapt bitrate to the content** can propose revised spacing. A maximum count of N is checked as an upper bound: an arrangement of fewer than N renditions can also permit the overall maximum. The tool checks the count limit and cap-ending placement separately; it does not turn a maximum into an exact count. If a maintained step prevents this, the evaluation identifies the field. A top interval reaching 4 Mbps allows that value; the actual selection still depends on content analysis and the quality target. See Bitmovin's [Per-Title configuration options](https://developer.bitmovin.com/encoding/docs/per-title-configuration-options).

Change **Assumed top bitrate (kbps)** to explore a different analysis result without changing the API settings. The graph and table use the widths or heights specified in the original Streams to order their rows. Changing the assumption keeps that order; when dimensions cannot be compared, the original order is kept. A manually entered assumption is retained while you edit the current setup; **Reset** returns it to the current overall maximum. Loading an encoding or requirements file, completing a new setup or changing codec resets the assumption. Canceling the setup wizard retains the previous simulation and evaluation. The assumption is capped at the overall maximum. Fixed-range constraints can then raise the value used in the complexity calculation; the caption shows this adjustment and any aspect-ratio assumption.

For `PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE`, the main bar shows the effective minimum–maximum interval for that calculation. The configured band remains visible as a background and in the data table. A conditional calculation point can appear even when the effective interval spans multiple bitrates; neither the point nor the interval's upper edge guarantees the actual output bitrate.

For `PER_TITLE_TEMPLATE` streams with specified dimensions, a unique template smaller than the fixed resolutions can show a conditional start at the overall minimum when there is room below the first fixed range. Templates larger than the highest fixed resolution share an assumed bitrate range when spacing allows an output there; this does not specify how many outputs are selected. For example, two candidate heights remain alternatives; the tool does not choose a resolution from bitrate alone. This assumed upper range is separate from an additional rendition produced when the highest output is fixed. Only that latter branch uses the configured additional count, factor and calculation mode; the two branches are not shown as simultaneous output. Height-only comparisons assume a common aspect ratio. Automatic resolution generation can expand the candidate set. The bars do not predict source analysis or encoding quality. Select "Allowed ranges" to see the specified limits instead.

Both views keep the logarithmic axis fixed at the loaded minimum and four times the loaded maximum while you adjust the requirements. Values outside that display range remain in the calculation and are marked as clipped. "Calculated Per-Title settings" shows the overall bitrate and step values, additional-rendition rules, and every stream's mode, dimensions and applicable fixed-range settings. It shows the fields calculated here, rather than the job's entire codec configuration. Open the details for checks and explanations. Bitrate ratios and complexity boundaries are retained while Fixed. With Auto selected, they are calculated from the current requirements, including any loaded additional-rendition rule. The Logarithmic method retains loaded ranges' relative positions when the overall limits change. New rows receive alternating, equally spaced logarithmic bands and gaps; this is an initial configuration, not a content-quality estimate.

If a minimum-step adjustment range is shown, it keeps the same integer bitrate example and maximum ratio within the model's count limit. Its displayed endpoints are approximate. It does not describe optimal picture quality or all possible arrangements.

If conditions conflict, the dialog shows the issue and offers a checked adjustment when one is available for the edit. A row outside the overall bitrate range is kept visible with both limits and a diagnostic. Additional-output examples that exceed the overall maximum also show a warning. Inputs change only when you choose to use the corrected requirements.

Loaded dimensions are retained; changing a height preserves the aspect ratio when both original dimensions are known. New renditions receive a width when the existing dimensions establish a common aspect ratio. Bitrate selection and complexity boundaries can be automatic or fixed in each stream's settings. `PER_TITLE_TEMPLATE` resolutions are suggestions, not required outputs. Its fixed-bitrate settings do not apply: `minBitrate`, `maxBitrate` and `COMPLEXITY_RANGE` inside `fixedResolutionAndBitrateSettings` belong to `PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE`. If a file contains these settings on an ordinary template, they remain in the saved source data but are omitted from the recommendation for that template. The dialog shows a warning; it does not silently change the mode. The stream-level codec factors are separate settings for H.264 and HEVC and can also apply to ordinary templates. See the [SDK field definition](https://github.com/bitmovin/bitmovin-api-sdk-javascript/blob/v1.285.0/src/models/StreamPerTitleSettings.ts).

For a fixed-range template, the `COMPLEXITY_RANGE` boundaries refer to the top rendition's bitrate from content analysis. They are distinct from that row's allowed minimum and maximum and can be higher than the row's range. The complexity-boundary chart shows the low and high values included in the proposal and how they change from the comparison settings. Open "Parameter derivation" to inspect the joint calculation and changes. With "From requirements" selected, the tool uses these rules for fields that are not fixed:

- With automatic resolution generation disabled and explicit candidates above one highest fixed-resolution row, the recommended shared lower boundary is that row's minimum bitrate multiplied by the minimum bitrate step, truncated to whole bps. The upper boundary is the overall maximum. This leaves a step above the highest fixed minimum and maps each fixed row's full range to the same analysis interval. The additional-rendition factor does not enter this formula. Both boundaries must form a positive span. In other configurations, the recommendation retains the calculated lower-limit interval's upper end as its lower boundary. These are tool calibration policies, not API defaults; fixed boundaries are preserved.
- The minimum ratio is chosen above the bound that prevents multiple points in each effective interval, including integer rounding and the model's safety margin, and at or below the bound connecting adjacent rows. The maximum ratio covers those connections. Changing the minimum ratio requires recalculating the intervals and checking again.
- With no automatic templates and an exact count N, automatic additional-rendition settings reserve N minus the required rows. Fixed counts, factors and calculation methods are retained. For `LAST_CALCULATED_BITRATE`, the tool conservatively checks the cap by repeatedly applying the factor and integer rounding from the highest row's maximum. The actual additional renditions start from the last calculated bitrate. An automatic factor uses the calculated limit that stays within U. Ordinary bitrate steps do not apply to these additional renditions; count and cap are checked separately.

For calculation input C and complexity boundaries L and H, the interpolation fraction is `t = clamp((C - L) / (H - L), 0, 1)`. The row's upper target is `floor(min + (max - min) * t)`. At or below L it is the row minimum, halfway between L and H it is the midpoint, and at or above H it is the row maximum. For an assumed analysis result R and overall maximum U, first take V = min(R, U), then C = max(V, F), where F is the lower limit from the fixed-stream constraints. C is not capped again at U. Bitrate-step handling can widen the displayed effective interval below the interpolated target, so this target is not a promise of the final encoded bitrate. The source analysis and the choice between candidate resolutions are not calculated by this formula.

These calculations target count and bitrate limits, not optimal quality. The stated row order is a condition; mixed automatic templates, source analysis, probe ordering and actual encoded outputs remain unverified. See Bitmovin's [bandwidth constraints guide](https://developer.bitmovin.com/encoding/docs/constraining-bandwidth-in-per-title-encoding).

Open "Import or export requirements" to use "Download requirements" and "Load requirements file" for local JSON files. Saving records the current ranges. Loading a file establishes a new reference and keeps its values Fixed unless the file explicitly opts a field into Auto. Codec changes retain each codec's ranges and manually entered bounds during the session. Reference files retain original modes and quality settings and remain comparison-only. Automatic candidates and unresolved conditions keep the output count undetermined.

The calculated count limit bounds arithmetic bitrate placements at the overall maximum bitrate. It does not specify the actual output count. The Encoding API has no arbitrary total-count parameter, and a required resolution template does not guarantee exactly one output. Check the required rows separately from the total; audio tracks, containers and manifests are not video renditions. Source analysis and quality targets still affect the actual ladder. Bitmovin's [Per-Title configuration guide](https://developer.bitmovin.com/encoding/docs/per-title-configuration-options) explains the available controls.

Select "Review changes", inspect the differences, then "Apply to draft". Opening the dialog or applying settings does not start encoding. Some existing output or DRM bindings cannot be reshaped safely; in those cases applying is unavailable. Check the actual rendition count and bitrates after encoding.

See Chapter 11 for VMAF, PSNR, execution profiles, budgets, and interpreting results. The wizard's "VMAF only (skip delivery outputs)" mode disables delivery packaging, manifests, and AI Scene Analysis. The measured copies are written to `qc/` beside each rendition; select "Write the measured copies to one folder" to name one folder for them instead. A quality gate can either mark a result or block manifest generation; distinguish these behaviors. Holding delivery requires post-encoding manifest generation. It does not retract outputs that have already been published.

AI Scene Analysis supports scene analysis and placement of ad breaks. Analysis output always includes English. Add `ja` for Japanese, or leave additional languages blank for English only. Configure the asset description file, languages, automatic insertion at scene boundaries, and cue points at specified times. Positions, maximum allowed offsets, and durations are in seconds, and accept zero and fractional values. Even a zero allowed offset does not guarantee identical cut frames across codecs. View completed analysis in the Content Library.

To screen for tobacco, select **Detect tobacco (TOBACCO)** in the same section. Bitmovin must enable regulatory advisories for your organization before use. Findings are reported per shot in the asset description file. This option does not add advisory text to the video.

For Cloud Connect, specify the infrastructure ID together with its region. The overall job region changes to `EXTERNAL`. If you need a dedicated pool or label-based reporting, check those settings against the configuration prepared by your administrator.

## 6. Managing VOD jobs

### Filtering the list and bulk operations

Filter the job list by status, quality gate result, and labels. Use the column selection menu to choose which columns are visible. Select rows already loaded in the list for bulk operations. Changing the filters clears the selection, so check the targets before proceeding.

OPERATOR users and above can perform the following operations on selected jobs.

| Operation | Targets and considerations |
|---|---|
| Re-run | Create new jobs. Check output destinations and costs before proceeding. |
| Cancel | Stop queued or running jobs. |
| Delete | Remove application records for terminal jobs. This does not delete cloud output files or stop running jobs. |

Rows that could not be processed or were ineligible may remain selected after an operation. Check the results and review the selection before repeating the same operation.

### Checking progress and output

Open a job from the VOD job list. Its detail screen has "Overview" and "Resources" views.

![Sample VOD job detail screen](../../apps/site/public/screenshots/en/vod-job.png)

Figure 6-1. VOD job details in the demo. The screen uses sample data and does not show actual encoding performance or measured quality.

| Area | Information |
|---|---|
| Status and steps | Current processing, the last successful step, and failure locations and messages |
| Renditions | Codec, resolution, bitrate, and Per-Title results |
| Input and output | Sources actually used, output destinations, manifests, and supporting images |
| Analysis and quality | Scene analysis, quality gate, VMAF progress, and reports |
| Resources | Bitmovin encoding IDs and the IDs of individual resources |

In "Resources", inspect references between related resources and the details of recorded requests and responses. "Copy as cURL" is for inspecting a request; copying it does not execute an API call.

To run a copied command, replace the placeholders below locally and set the variables in your shell first. The copied command contains variable names; “Copy as cURL” does not read or copy the values from your shell.

```sh
export BITMOVIN_API_KEY='YOUR_BITMOVIN_API_KEY'
```

If the command includes an `X-Tenant-Org-Id` header, also set:

```sh
export BITMOVIN_TENANT_ORG_ID='YOUR_BITMOVIN_ORG_ID'
```

`FINISHED` means that encoding has completed. It does not mean CDN delivery or browser playback has been verified.

1. Check the expected output destination and manifests.
2. Play the video and audio in the preview.
3. Check switching between the expected resolutions, audio tracks, and subtitles.
4. If you use DRM, also verify license acquisition in the target player.

Per-Title results are matched to their original renditions using output identifiers and settings. Results that cannot be matched unambiguously are not assigned by guesswork. If any remain unmatched, check their output paths and settings together.

### Copying settings, re-running jobs, and templates

"Copy settings and edit" opens the wizard without starting new work. For "Re-run as new job (retry)", check input and output paths, the account, and enabled features. If you want to retain earlier outputs, do not reuse the same output path.

If queue delivery is uncertain, open the new job ID shown for the re-run. Check each affected item in a bulk re-run separately. Processing may already have started, so repeating a re-run can incur a second charge. If the job stays `QUEUED`, give the ID to the operator to check the queue and worker.

After changing an Azure connection, verify the original account and container. If multiple credentials use the same container name and the original accounts cannot be confirmed, review the destinations and use unused paths for a new job.

Save settings as a template if you intend to reuse them. Check that referenced credentials are still available and that inputs and delivery destinations are within the same organization's permitted scope. If the form cannot represent a loaded plan, keep it in JSON editing mode.

Some failed jobs can be retried using their existing resources. The recovery window is 2 hours. Resources for which automatic recovery has already recorded a stop request are no longer eligible for a retry using those same resources. Create a new job in that case.

### Cancellation and confirmation of completion

To stop processing, cancel the job and check its subsequent status. `CANCELED` is the application's cancellation record. Confirm that processing has stopped on Bitmovin by checking the provider's terminal status.

If a start request fails, you may not immediately know whether it never reached the provider or whether only the response was lost. If a request is already in flight, wait for its outcome and match it to the relevant encoding. If a failed stop or status request leaves confirmation pending, inspect the details rather than treating the operation as complete. Deleting a local record does not establish that cloud processing has stopped or that stored files have been deleted.

## 7. Live encoding

### Creating a Live channel

New configurations start with region `AUTO`, which lets Bitmovin select a region. Review the selected account and region before creating the channel; saved or copied settings may specify a different region.

Live encoding continuously processes incoming video and audio and writes output for delivery. Creating a channel starts provisioning immediately. Depending on your Live Encoding pricing plan, charges may accrue before the planned input feed time. Creating it in the wizard is not a reservation that delays processing until that time.

**Create just one channel for the first test.** If you already created it, open its details in Live Channels and go to step 4. Opening a sample starts a separate form. Submitting that form provisions a second channel.

1. For fixed RTMPS, open “1080p · Four-rendition ABR” in the samples gallery. To configure a channel from scratch, use the creation action in Live Channels.
2. Check the following 8 steps in order. Use only test material suitable for public viewing.
3. To schedule a stop, select **Set program times and automatic stop** in **Review**. Check the plan, warnings, destinations and stop conditions, then create the channel.
4. Send your feed to the input endpoint shown on the detail page, and follow Chapter 8 to confirm reception and delivery.

| Step | Main settings |
|---|---|
| Basics | Name, Bitmovin account, region and encoder version |
| Sources | Protocol, connection direction, redundancy, authentication and encryption |
| Ladder | Video and audio renditions, codecs and source track selection |
| Output | Storage or delivery service and mirrors |
| Packaging | Containers, bundled audio, media files, segment length, encryption and MP4 archive |
| Encoding | Automatic restart and stop, monitoring conditions, timeouts and caching |
| Manifests | HLS, DASH, DVR, publication delay, time and ad information |
| Review | Validation, Live HD or Custom Live assessment, paths, planned feed, program start and stop times, and a pre-program slate |

For low-latency relay delivery with Player Web X, see [Experimental MoQ delivery](LIVE.md#experimental-moq-delivery).

![Sample Live settings screen](../../apps/site/public/screenshots/en/live-settings.png)

Figure 7-1. Live ladder settings in the demo. The screen uses sample settings.

For a transport stream delivered over SRT, Zixi or HLS, open **Ladder → DVB subtitles**. Add one row for each bitmap subtitle track. Enter its zero-based position in the input, its language tag and the display name viewers should see. Choose **Segmented WebVTT** for clear HLS or DASH, or **WebVTT in fMP4** for clear DASH. Encrypted manifests exclude these unencrypted subtitles. The encoder applies OCR to the incoming pictures. The Live wizard writes each track to its own subtitle folder under the channel’s storage output. Saving a Live template or restoring a browser draft retains the tracks. Actual text accuracy depends on the incoming pictures. The Live HD assessment uses the existing input and ladder rules. Fixed-price eligibility for DVB OCR has not been separately verified. [Bitmovin Encoder 2.51.0 release notes](https://developer.bitmovin.com/encoding/docs/encoder-2500-2990)

For DVB TTML with Encoder 2.295.0 or later, choose CMAF or fMP4 for clear DASH or HLS. Segmented TTML text is available for DASH. Conversion to IMSC discards styling. For Live Media Ingest, ID3 passthrough moves generated Nielsen tags from all audio segments to the timed metadata track.

Choose 24/7 Live explicitly after checking charges and account limits. A running channel counts towards both channel and live encoding limits. By default, bitovp selects Live HD automatically when the configured channel meets its limits. For Custom Live, the creation screen shows the reasons, including any rendition that inherits its frame rate from the input. In addition to this assessment, check the account's eligibility and the provider's acceptance. As with VOD, copying settings or loading a plan does not start a new broadcast. Use JSON editing for settings that cannot be represented in the form. After restoring a draft, also check the settings excluded from draft storage.

### Send a first signal over fixed RTMPS

You can send video from OBS Studio or FFmpeg on a computer without a local GPU. Use `rtmps://live-input.bitmovin.com/live` as the server. With automatic key generation, the server stays the same and the stream key changes on each start.

Open the details of the channel you just created. If you have no channel yet, follow [Creating a Live channel](#creating-a-live-channel) and check the account, region, storage path and runtime limit before creating it.

The AWS S3 evaluation presets request private writes (`PRIVATE`) for both delivery and recording. Keep S3 Block Public Access enabled. A CloudFront distribution without viewer restrictions lets anyone with the playback URL watch the content. Verify playback and stored object permissions separately.

Check write access to both delivery and recording destinations. HLS output monitoring and MP4 inspection also require permission to list and read the relevant objects using the storage credentials configured in bitovp.

For the first test, choose automatic generation. To reuse a configured sender, select a separate reserved key for each input. Reservations survive cancellation and channel stops. Delete unused test reservations in Stream Keys.

If the connection drops during creation, return to the same form and select **Check previous submission**. You can recover the channel even if its key is already in use. Keep the original settings and reserved keys until the outcome is known.

1. When the channel is ready, check the current input on its detail page. In OBS, open Settings → Stream, set Service to Custom and paste the server address above. An operator can copy the current stream key into the separate Stream Key field. A key ID cannot send video.
2. Start streaming in OBS. Check that received bytes increase and that both video and audio play. On a new run, replace any generated key. Verify the current assignment before reusing a reservation.
3. Stop the sender and then stop the channel. Confirm cloud termination before closing the computer.

**Without a source file**, use the FFmpeg panel on the detail page. Select 2, 5 or 12 minutes and choose zsh on macOS, Bash on Linux or the matching PowerShell version on Windows. Enter the key only at the prompt. Keep it out of command history and shared notes. Process arguments and sender logs can expose it. Ending the test pattern alone can leave the cloud encoder running.

**Redundancy and DVR.** To identify primary and backup, use two named reservations. The order of generated keys does not identify the two paths. For a ten-minute rewind test, send the twelve-minute pattern. If setup takes longer, set the runtime limit to 45 minutes and the initial connection wait to 25 minutes before creation. Keep the input loss timeout at 600 seconds.

All eight new presets default to 30 minutes from encoder start. Automatic restarts do not reset this timer. The first connection wait is 15 minutes. The input loss timeout is 300 seconds, or 600 seconds for dual RTMPS with ten-minute DVR. An earlier stop condition still applies.

**SRT.** Use the two distinct destinations for the current run. For a listener input, paste the SRT address into the OBS Server field and leave Stream Key empty.

### Input protocols and connection direction

| Input | Configuration and operational checks |
|---|---|
| RTMP | Input endpoint and stream key. Omitting the input ID uses the account default |
| Redundant RTMP | Each ingest point, its key and the delay threshold used for switching |
| SRT | Caller or Listener, host, port, latency, passphrase, key length and stream identifiers |
| Redundant SRT | Connection direction and authentication for each ingest point, and the failover threshold |
| Zixi | Host, port, stream, authentication, decryption, latency and minimum bitrate |
| HLS Pull | Source URL and input-side SCTE-35 ad information |

An SRT Caller initiates the connection; a Listener waits for it. Check the pairing with the sender. Listener ports must be in the range 2088–2091. Latency is specified in milliseconds, and both endpoints' values affect the connection. When using encryption, match the stored passphrase and key length.

Stream keys are secrets. If the configuration uses a key from a managed ingest point, use the key assigned to that point. Do not substitute a channel name or a key from another broadcast run. Sending a stored MP4 is configured separately under “File input (pseudo-live)”; it is not an input type. See Chapter 10 for the procedure.

### Ladders and delivery destinations

The Live form supports H.264 and H.265 video, and AAC, Dolby Digital and Dolby Digital Plus audio. The VOD codec and DRM options do not all apply to the Live form. Check each rendition's resolution, bitrate, preset and advanced settings. Also review any warning shown when you select a VOD preset.

For H.264, “Default (VOD_HIGH_QUALITY)” and “None (use encoding mode)” are separate choices. None omits `presetConfiguration` from the API request. The H.265 default also leaves this parameter unspecified. Saved values outside the available choices remain visible for validation; select another preset if needed.

In **Packaging**, choose the container and segment length for each muxing. Select which audio to bundle with video and which audio uses a separate muxing. Match TS, fMP4 and CMAF to the codec and manifest compatibility conditions. Segment length is in seconds, bitrate in bps and audio sample rate in Hz.

In **Ladder**, each rendition's "Advanced" section includes its input track position and input path. Track positions start at zero; blank keeps video position `0` or audio position `1`. Leave the path blank to use the input protocol's default.

For storage outputs, open each track's "Advanced" section in **Packaging** to set media filenames and a media output subdirectory. This subdirectory replaces the complete generated media folder; it is not appended to the folder in "Output". Blank keeps automatic paths, `/` selects the output root, and each container needs a separate folder. Storage mirrors use the same path.

Choose either a segment filename pattern such as `seg_%number%.m4s`, or a naming template with random tokens. A custom init filename is available for fMP4. Audio needs its own container to use separate filenames or paths.

Choose storage or a supported delivery service as the destination. For Akamai MSL, match the credential's stream ID and event name with the output's MSL version and stream format. MSL5 requires a compatible numeric encoder version of `2.283.0` or later. MSL5 publishing supports HTTP Digest or no authentication; Header-only authentication is not supported. Digest publishing is for MSL5 and must not be used with MSL4.

MSL playback links use the public edge base URL configured in the credential. The input encoder's IP does not determine the playback hostname. Use a distinct path for each broadcast, and check that an earlier publisher is no longer sending to the same destination.

### Encryption and fallback regions

In **Packaging → Encryption**, choose CENC, FairPlay or SPEKE for fMP4, or FairPlay for MPEG-TS. Select a content-key credential or SPEKE provider, enter public DRM metadata, and use **Copy encryption settings to all compatible tracks** when the settings are shared. Keys remain in the encrypted credential store. Select the same encryption kind in each manifest so its media references and DASH encryption metadata use the correct output.

Open **Advanced** on the DRM row to edit its resource name, description, and encrypted output access.

Clear output is replaced by encrypted output unless you also request an unencrypted copy. Give those copies separate folders. HLS CENC intended for FairPlay needs CBC and FairPlay IV/URI metadata. Playback still requires the appropriate license configuration and player support. CMAF and the progressive MP4 archive do not use these encryption controls. Browser drafts omit URLs, including FairPlay URIs; re-enter them after restoring a draft.

The API client library (SDK) exposes `fallbackCloudRegions` on its shared encoding model, but the Live Encoding API rejects nonempty fallback lists at startup. Leave this setting unset for Live. VOD fallback regions remain available. If an imported plan or restored draft contains saved regions, **Basics** shows the list and **Clear fallback regions**. Clear them before creating the channel.

### HLS, DASH, and latency

| Setting | Meaning and unit |
|---|---|
| DVR / timeshift | How far back viewers can seek. Specified in seconds |
| HLS live-edge offset | Delay before publishing segments, in seconds. Separate from the player's starting position |
| DASH presentation delay and update interval | Milliseconds in the form; converted to the corresponding values in seconds when submitted |
| PDT | Maps HLS media time to a date and time. Configure the time source and insertion interval |
| SCTE-35 | Signals intervals such as ad breaks. Configure the HLS tag or DASH event format |

Blank HLS fields use the provider's defaults. Omitting the live-edge offset does not remove latency. A blank HLS DVR field does not necessarily mean no DVR either. In contrast, a blank DASH DVR field means live edge only. Check the field help for each setting.

Encoder `2.291.0` changes the omitted live-edge offset to 12 seconds for both HLS and DASH; earlier defaults were 120 seconds for HLS and 60 seconds for DASH. Explicit offsets are retained. An encoding that uses the `BETA` alias can therefore change behavior as the alias advances. See the [Encoder 2.291.0 release notes](https://developer.bitmovin.com/encoding/docs/encoder-22500-22990#22910-beta).

The DVR gauge estimates the number of manifest elements from the segment length and output configuration. If the estimate exceeds the limit, revise the window or configuration. Do not assume that entered values will be silently reduced to fit the limit.

### Automatic restart, automatic stop, and advanced settings

Automatic restart settings cover periods without segment, byte or frame writes, stalled HLS or DASH updates, and scheduled restarts. Automatic stop settings cover a lack of incoming bytes, the wait for a first connection and total running time. Distinguish a channel intended to wait without input from one intended to stop after input loss.

The incoming-byte timeout is in seconds; the first-connection wait and total running time are in minutes. These conditions or a maximum run time can stop the channel before the program's planned stop time.

For manifest and initialization-file reuploads, distinguish an unspecified value, a number and explicit `null`. Unspecified uses the default behavior; `null` means no reupload. Numeric interval fields require at least 30 seconds. Cache control is configured separately for HLS master and media playlists, DASH, initialization files and segments.

Other optional settings include static IPs, labels, Cloud Connect, ESAM POIS endpoints, authentication and identifiers, ad insertion, and clock synchronization. Estimates are based on the settings and do not determine the final bill. Chapter 9 covers scheduling and recording.

## 8. Live broadcast operations

### Changing automatic stop during a broadcast

On a `RUNNING` channel, open **Diagnostics & history → Maximum run time → Encoder automatic stop**. The panel shows the three timer values last recorded by bitovp. Changes made through another tool may differ. Edit the fields, choose **Review settings**, check all three values, and apply the update. Input loss requires at least 30 seconds; the other timers require at least 5 minutes. A blank field disables that timer. Disabling all three requires an explicit confirmation.

This is a complete replacement of the encoder's settings for the current broadcast. The next broadcast's start settings stay unchanged. The runtime timer starts again when the encoder accepts the update. For example, a broadcast started at 12:00 with a 120-minute timeout would stop at 14:00. Applying 150 minutes at 13:30 moves that stop to 16:00. The input-loss timer still counts from the last received data, and the first-input timer has no effect after input connects. The organization's maximum live runtime and bitovp's separate maximum run time still apply.

“Update queued” means the worker has yet to confirm acceptance. Check the accepted update and the encoder's returned shutdown time; input loss can still stop the broadcast earlier. An update may be rejected within ten seconds of an armed shutdown. If the result is uncertain, bitovp does not resend it automatically, because doing so could restart the runtime timer. Reload the status and resolve the result before trying again. When no delivery record is found, choose **Review and retry** to check the proposed settings and retry the same update. **Stop** remains available. Existing schedule times are not moved when a timer changes; review them separately. See the [Bitmovin API reference](https://developer.bitmovin.com/encoding/reference/livepostencodingencodingsliveupdateautoshutdownconfigbyencodingid).

### Input connection and delivery checks

Open the channel and check its input endpoint under “Input & pseudo-live”. Configure your sending software or external encoder with the endpoint, stream key, protocol, encryption and other required settings.

1. Check the channel's startup progress and confirm that the provider reports `RUNNING`.
2. Send video and audio to the specified input endpoint.
3. Confirm that the input card shows `CONNECTED` and a recent check time.
4. Confirm that the output manifests and segments are updating.
5. Play the preview and check video, audio and rendition switching.

![Sample Live monitoring screen](../../apps/site/public/screenshots/en/live-monitoring.png)

Figure 8-1. Live monitoring in the demo. The states and charts use sample data, not observations from an actual broadcast.

| Check | What it establishes and what to check separately |
|---|---|
| Channel `RUNNING` | The encoder is running. Check input connection and viewer playback separately |
| Input `CONNECTED` with a recent sample | Input is being received. Check output updates separately |
| Output monitoring | HLS updates, ENDLIST and live-edge delay. Check actual playback separately |
| Preview playback | Video and audio in that playback environment. Check any other required destinations and devices separately |

HLS output monitoring is separate from channel state and input heartbeat observations. Do not apply the HLS observation indicator to a DASH-only output. Generated Akamai links also require a separate delivery check.

Encoder `2.294.0` and later calculate Live HLS `BANDWIDTH` and `AVERAGE-BANDWIDTH` from produced bitrate, with a floor at the configured bitrate. This is encoder behavior; bitovp does not rewrite the playlist values. VOD manifests are unchanged. See the [Encoder release notes](https://developer.bitmovin.com/encoding/docs/encoder-22500-22990#22940-beta).

To preview `PRIVATE` S3 output in Live, you need a delivery URL the browser can play. In the storage credential's **Public base URLs (optional)**, an administrator maps each bucket to an existing delivery service's base URL (for example, a CDN), one `bucket = base URL` entry per line, and configures delivery authentication and CORS for browser access. Open **Show every manifest URL** to check each link or the reason a URL is unavailable. HLS output monitoring uses saved storage credentials, while the preview loads the delivery URL directly; verify output updates and actual playback separately.

### Heartbeat and history

Open **Settings → Bitmovin event receiver**. Under **Per-encoding registrations**, follow the link for the run. In **Heartbeat log**, verify the run number and the app receipt time under **Push heartbeat receipts**. This requires Operator or higher access. Registration and API polls alone do not confirm Push delivery. If the requested run is missing from the last 100 runs, keep the result unconfirmed. Do not substitute the latest run.

Heartbeat information provides periodic checks of input and encoding activity. On supported versions, the application registers signed Push notifications and prefers them while they are fresh. Otherwise, it uses fresh information retrieved from the provider. Missing Push notifications alone do not establish input loss.

The administrator-configured default Push interval is 20 seconds; zero disables registration. The interval is fixed for each broadcast run. The screen shows the last receipt time, provider sample time, receive rate, frame rate and events. Do not mistake delayed information or a duplicate delivery for a new input sample.

The stream table also shows aspect ratio, audio channel count and channel layout when populated by Encoder `2.294.0` or later. These values describe the **first input connection**, not continuously remeasured input properties. Missing, malformed or unrecognized values remain `—`; these fields alone do not establish input health.

Detailed history separates receipt time from sample time. Polling history is retained for 7 days while polling continues, and ended broadcast runs retain a summary. Stale data is not evidence that the encoder has stopped. `HEARTBEAT_STALE` is an alert about missing monitoring information.

The detail page groups information into operations, program, input, output, diagnostics and other sections. Depending on the screen width, use the side navigation or “Jump to”. Initial visibility and expanded states change with the stage of the broadcast; expand any section you need if it is closed.

### DVR, DNS, and diagnostics

“DVR / timeshift” shows the window and element count for each manifest. To reset a running channel, choose one of retained duration, offset from event start, or UTC cut time. Encoder 2.295.0 or later can remove segments starting at or before the UTC time. A future time cuts to the live edge. On that version you can also restart HLS numbering at zero before playback. Doing this mid-playback may stall players. Expand **Slow uploads** in the heartbeat history to compare paths and start times for the same segment across outputs. If no manifests are selected, the reset applies to all of them. Before resetting, check that it will not remove a viewing window you still need.

The DNS section lets you view and copy hostnames pointing to the running channel's encoder. Create and delete mappings in the account-level Live settings. These hostnames serve a different purpose from public playback URLs.

If there is a problem, review alerts, broadcast-run history, step logs, the ladder, heartbeat logs and provider diagnostics in order. Live VMAF capture requires a running channel with one confirmed looping file feed. Request the most recent 10–600 seconds. Review coverage in the export. An unaligned window has no representative score. See Chapter 11 for results and measurement conditions.

### Stop, startup cancellation, and repeat broadcasts

The maximum run time is measured in minutes from the point at which the channel was observed running. On the detail page, specify 1–10080 minutes, or save a blank field to remove the cap. This is separate from existing stop schedules and provider-side automatic stop settings, so review every stop condition when making a change.

1. If you are using a file input, stop its sending session.
2. Stop the channel.
3. Confirm the provider's terminal state.
4. Confirm that output updates have ended. If recording is enabled, check the files for the relevant broadcast run.

The time a stop is requested is different from the time billable processing ends. Cancellation during startup also requires an in-flight start request to settle. Failed responses or status checks can leave termination unconfirmed. A recovered STOP checks the current encoder status before sending an outstanding request. For an older confirmed STOP, recovery can send the first request for an active archived encoder when the earlier STOP excluded it. Managed AISA keeps separate records for stopping the Analysis and its Encoding.

Restarting a running encoding interrupts the broadcast until the encoder returns. A terminal Bitmovin encoding cannot be restarted. Broadcasting the same channel again creates a new broadcast run and encoding. Insertable content, including slates, is registered for each broadcast run. “Copy settings and edit” opens the wizard for a new channel; that action alone does not start it.

Stopping the channel, stopping the file input, stopping the current insertion and cancelling a schedule are separate operations. Deleting local records is not a substitute for those stops or for cloud resource cleanup.

## 9. Program scheduling and recording

### Planned input feed, program start, and stop times

In the Live creation wizard, open **Review** and select **Set program times and automatic stop**. Enter all three times for the input feed, program start and channel stop. Channel provisioning begins at creation. Depending on your Live Encoding pricing plan, charges may accrue before the planned feed time. See the [Live Encoding calculation rules](https://legal.bitmovin.com/legal/emcm). Connect your external input or file input by the planned input feed time.

| Time | Meaning |
|---|---|
| Planned input feed time | The time by which input should be connected; also the reference point for starting a pre-program slate |
| Planned program start | When the pre-program slate ends |
| Planned channel stop | When a stop is requested for the channel |

Set the input feed time at or before program start, and the stop time after program start. A slate requires a time window between the input feed and program start. The form takes local dates and times and converts them to the corresponding timestamps when saved. Review the displayed schedule before broadcasting.

On the detail page, “Schedule actions” lets you schedule or cancel individual starts, stops, slate insertions and other actions. The time a start command runs is separate from the on-air deadline. Auto-lead derives the action's execution time from regional startup measurements and a margin, using a default when there are too few measurements.

Each scheduled action runs once. Starts or slates that are too late may be marked not run; a late stop remains eligible for execution. Distinguish “Reserved”, “Requested”, acceptance by the provider and confirmation in the media. A successful dispatch does not establish that the intended video appeared on schedule.

A maximum run time or an automatic stop after input loss can end the broadcast before the planned time. When changing a schedule, review both the stop reservation and the cap. See Chapter 10 for starting and switching file inputs.

### Slate registration and insertion

A slate is a still image or video inserted in place of the incoming program. It is different from input switching, a still-image overlay or an input-loss replacement. It cannot render a slate on an empty channel without input.

1. Choose the source under “Content insertion”.
2. Run the compatibility check and review differences from the current input.
3. If conversion is needed, check the destination and convert the source.
4. Register the source and confirm `READY`.
5. Set the insertion time and duration.
6. Confirm insertion and the return to the program in the actual output.

Use the incoming Live input as the compatibility reference for inserted video. Match its video codec, resolution and frame rate, with video at stream position 0. Match the number of audio streams and their sample format, channel count and sample rate. Supported sources can be converted to MPEG-TS. See [Bitmovin’s content requirements](https://github.com/bitmovin/bitmovin-api-sdk-javascript/blob/v1.285.0/src/models/InsertableContent.ts).

`READY` describes the registered asset’s preparation state. After registration or acceptance of a schedule request, confirm the actual broadcast by watching the output before, during and after insertion. Check both picture and sound, and the return to the live program.

A pre-program slate waits until the input connects. If the insertion window closes while input is still disconnected, it becomes `MISSED`. To cancel a future insertion, cancel its reservation. To end the insertion currently playing, use “Emergency stop: inserted content”. [Stopping the current insertion](https://github.com/bitmovin/bitmovin-api-sdk-javascript/blob/v1.285.0/src/encoding/encodings/live/insertableContent/stop/StopApi.ts) does not cancel other reservations.

A recorded H.264/AAC test using RTMP input, AWS encoding and S3 output verified insertion, early stop and return to the main source. Inspection of the archive found eight black frames in seven transition intervals with a 10-second inserted clip; the registered clip itself contained no black frames. The cause has not been established. An offline timing adjustment has not been validated in the cloud. Check the archive around insertion starts, repetitions and returns when assessing continuity.

### Ad cues, SCTE-35, and ESAM

SCTE-35 signals boundaries such as a break start or a return to the program. Check ad decisions, replacement media and playback downstream. To switch the actual program content in bitovp, use content insertion.

| Goal | Method | First check |
|---|---|---|
| Signal an unscheduled break during a match | Fixed RTMPS and a manual cue | Start and end tags in the selected HLS media playlist |
| Preserve boundaries from playout | MPEG-TS carrying SCTE-35 over SRT or Zixi | Event types, timestamps and IDs on the wire |
| Re-encode an HLS feed | HLS Pull with `MANIFEST` for tags or `SEGMENTS` for in-segment data | Where the source actually carries the signals |
| Signal an event at a scheduled time | ESAM media point | Start-time permission, match time and offsets |
| Apply external rules to incoming markers | ESAM with a POIS endpoint | Input detection, request and response |
| Signal an origin that packages the feed | Live Media Ingest SCTE-35 passthrough | Metadata received by the origin and its published output |
| Register a signal on a recorded title | VOD SCTE-35 trigger before start | Target encoding and binary section |

**Try a manual cue over fixed RTMPS**

1. Choose the SCTE-35 ad markers sample. Start sending, verify advancing audio and video, and save the HLS media playlist.
2. As an operator or administrator, open **Insert SCTE-35 cue** on the running channel. Try 15 seconds and select one HLS manifest. **On first opening the page, an empty selection targets all manifests.** If the broadcast or encoder changes while the page is open, explicitly select individual outputs or confirm all manifests.
3. Submit once. Poll the media playlists and compare `#EXT-X-CUE-OUT`, `#EXT-X-CUE-IN`, program date/time and unselected outputs. If the response is lost, check history and output before considering another action.

**Carry signals in the input**

Before creating a channel with the same sample, switch to SRT LISTENER. Enter 3–20 ASCII letters for the required start stream key. Keep it separate from the SRT passphrase. Send MPEG-TS containing actual cues to the current broadcast. A plain OBS RTMPS feed or a test pattern alone cannot exercise this path. Enable SCTE-35 ad markers. Inspect program date/time and `#EXT-X-DATERANGE` in HLS, `EventStream` in the DASH MPD, and `emsg` within fMP4 independently.

**Schedule an out-of-band signal**

Enable ESAM media point insertion before startup. Enter the match time in the browser’s local time zone. The form converts it to UTC. Supply a Base64 SCTE-35 payload for each signal and any relative offset. For example, `PT2S` means two seconds after the match. Configure the POIS endpoint and any required authentication separately when processing markers already present in the input.

The [SCTE-35 test source](https://github.com/kazuhide/bitovp/tree/main/tools/scte35) generates an 80-second signal with five messages. Stop both the sender and the cloud encoding after the trial.

### Storage mirrors and MP4 archives

| Feature | What it stores |
|---|---|
| Storage mirror | Segments and manifests using the primary output's paths and public-access setting |
| MP4 archive | An MP4 combining existing H.264 video and AAC audio |
| Live-to-VOD | VOD manifests referencing segments from the live broadcast |

A mirror does not create an independent ladder. Choose a different storage credential or bucket from the primary output to avoid duplicate writes. Also check the mirror's permissions and delivery paths.

After enabling a storage mirror in “Output”, use “Add storage mirror” to add more. Each mirror has its own credential and bucket or container. The editor supports S3, compatible S3 storage, Azure and Google Cloud Storage. MSL mirrors require JSON. FTP and SFTP destinations are no longer available. If an archive or manifest references a mirror, change that destination before removing the mirror.

In “Manifests”, use “Add HLS manifest” or “Add DASH manifest” for additional manifests. Each has independent settings and an output folder. New entries start in separate folders so HLS media playlists do not overwrite one another. Review the path and access setting before saving. Copying and reopening a supported plan retains all entries; manifests still use the channel's shared ladder rather than selecting different renditions for each output.

Choose a manifest destination that also receives its media segments, such as the main delivery output or a storage mirror. Relative segment paths refer to files on that same storage. An output used only for an MP4 archive has no segments for the stream, so the editor excludes it from the destination choices. To deliver the stream there, add a storage mirror that writes the segments there too. An output alias pointing to storage that already receives the media remains usable.

For an MP4 archive, first add 1 H.264 video stream and AAC audio to the ladder, then select the streams to save. Choose dedicated storage or an available existing storage output, and set the path, filename and access permissions. No separate encode is created. MSL cannot be used as the archive destination.

Archive access is configured separately from the delivery mirror. Repeat broadcasts use paths that distinguish the broadcast run. Also avoid duplicate destinations when copying a channel.

1. Stop the channel at the end of the broadcast.
2. Wait for the provider to finish and finalize the file.
3. With Operator or higher access, open **Live-to-VOD → MP4 archive** on the channel detail page. After the first stop, record the run number, bucket and full path including the filename. Select **Inspect**.
4. After stopping a second broadcast, use **Recording run** to compare the two paths and inspection results. This selector affects only the recording inspection. It leaves the live controls and Live-to-VOD target unchanged.
5. In **Storage**, verify that the two MP4 files exist at distinct paths. Check video, audio and duration. If a run is missing from the last 100 runs or its destination cannot be verified, use the path recorded at shutdown. A planned path alone does not prove that a file was written.

The ordinary file inspection has a limited scope. It does not guarantee whole-file playback or audio/video synchronization.

### Live-to-VOD

Live-to-VOD creates VOD manifests from segments saved during the broadcast. It does not record a new MP4.

1. Stop the channel and confirm provider termination.
2. Under “Live-to-VOD”, check which output formats can be generated.
3. Specify the relative output-manifest path and the required HLS or DASH formats.
4. Check the result for each format and play the output.

Recorded TS segments support HLS; fMP4 supports HLS and DASH. A progressive MP4 archive is not added to these manifests. If a destination or output format cannot be generated, review the displayed reason. If only some formats fail, check each format's result before retrying.

## 10. Pseudo-live broadcasting

### File inputs and Live encoders

Pseudo-live sends a stored MP4 at real-time speed to an existing RTMP or SRT input. The process sending the file is a “feeder,” and one sending operation is a “session.” The GUI sends in a loop. The feeder API can also send once and end at EOF. [Single-pass feeder contract (Japanese)](../feeder-single-pass.md)

VIEWER users can view sessions. OPERATOR or ADMIN users can start, switch, stop and delete them. Prepare a credential that can read the input file and a live channel in advance. Chapter 7 covers channel configuration and startup; Chapter 8 covers monitoring during a broadcast.

### Source length and preparation time

For an initial input and playback check, choose a source lasting several minutes, such as the roughly 10-minute Big Buck Bunny sample. This gives you time to observe reception, output progression and playback without frequent returns to the start. A 10-second clip is useful for checking repeated loop boundaries; its short duration does not by itself prevent pseudo-live use.

Before sending, the worker waits for the channel to reach `RUNNING`, downloads the entire source and prepares a local MP4 for looping. Preparation uses CPU and can take several minutes for a long or high-resolution source. Allow time before the intended broadcast and enough temporary storage for both the downloaded source and the prepared file.

AAC audio is encoded in blocks of 1,024 samples, so its end does not necessarily coincide with the final video frame. Audio extending past the video can lengthen each repetition. bitovp prepares a constant-frame-rate loop with timestamps starting at zero and trims audio on AAC frame boundaries to keep it within the video span. This aligns timing; it does not make the ending and opening scenes join naturally. Check the loop boundary in playback as well as the middle of the source.

### Starting a file input

1. Open “Pseudo-Live Feeds” in the navigation and choose “Start file input”. You can also start it under “File input (pseudo-live)” on the channel detail page.
2. Use “Browse storage…” to choose the input MP4. Check that the credential, bucket and object name identify the intended source.
3. Choose the channel and wait for the current broadcast run's input endpoint to be ready. Check this run's endpoint rather than reusing an IP or stream key from an earlier broadcast.
4. Choose “RTMP push” or “SRT Caller”, the initiating side, and check the destination.
5. Once the required fields are complete, select “Start file input” and check the session state.

RTMP requires a URL and stream key. Redundant RTMP uses application names and keys specific to each ingest point; do not substitute a simple RTMP input URL. Static ingest uses an assigned stream key. Use “Reveal key & fill” to check the key; if there are multiple candidates, select the appropriate one in the “Live” settings.

SRT Caller initiates a connection from the feeder to the receiver. Specify the host and port for the receiving SRT Listener, and select a stored passphrase credential if encryption is required. Check the destination and the pairing of initiating and listening sides.

### Progress and source switching

`DOWNLOADING` covers waiting for the channel, retrieving the source and preparing the loop; `PUSHING` means the feeder is sending it. Check fresh input information on the channel detail page too, followed by output progression and playback. `PUSHING` alone does not establish that the encoder is receiving the feed or that viewers can play it.

To replace the source, choose the new MP4, enable “Switch from the active feeder (stage first, then swap)” and select “Stage and switch”. The application downloads and probes the new source and checks format compatibility before stopping the old session. It starts the new sender after confirming that the old sender has ended. This can leave a gap during the switch to avoid overlapping sends. It does not guarantee a seamless transition.

Distinguish “staging” and “ready — holding for the switch” from active sending. If startup is refused, check for an active session or one whose termination remains unconfirmed. Do not start another independent sender over it.

### Stop and history

Select “Stop” in the session list or detail page, then “Stop session” in the confirmation dialog. A stopped session cannot be resumed. Create a new session to send the file again.

Continue checking the state after submitting a stop request. A stopped or error state can still have a pending sender-exit confirmation; starting another sender or deleting the session is restricted while that confirmation is pending. “Diagnostics” on the detail page is for ADMIN users and shows the exit-confirmation time, recorded errors, loop boundaries and log tail.

Stopping the feeder and stopping the live encoder are separate operations. At the end of a broadcast, stop both and confirm termination on the channel side as well. Deleting history is not a substitute for stopping the sender.

## 11. Quality measurement and assessment

### Preparing for measurement

VMAF is a quality metric comparing a reference video with encoded video. bitovp calculates it using FFmpeg and libvmaf; it is not a value returned by the Bitmovin Encoding API. PSNR is a separate metric calculated from errors between corresponding pixels.

Quality measurement is disabled initially. An ADMIN enables “VMAF lab and QC” under “Settings” → “Features” and selects “Reload now”. QC means quality control. OPERATOR or ADMIN users can create, rerun and delete measurements; VIEWER users can read saved reports. Cloud execution also requires an execution profile enabled by an administrator.

### VOD measurement

For a new VOD job, enable VMAF on the creation wizard's “Encoding” step. A “QC mirror”, an unencrypted file output for measurement, is created for each video rendition and compared with the reference after encoding finishes. It normally uses MP4, or WebM for VP9. Check the QC mirror's destination and read permissions too.

To measure a completed job later, follow these steps.

1. In “VMAF Lab”, open “Measure an existing job…”.
2. Select the target under “Finished job”. Load more candidates if needed.
3. Choose the “Model” and “Run on” target. For cloud execution, also enter a “Budget (USD)”.
4. Under “Measurement options”, review the measurement source and PSNR. Normally, use “Automatic (use the job settings)”.
5. Select “Measure”, then follow the link to the new report.

For jobs without a QC mirror, eligible existing MP4 outputs can be used. The job must use a fixed ladder and allow direct reference to the entire original video, with exactly 1 unencrypted progressive MP4 for each video rendition. Plans with trimming, concatenation, filters or ambiguous outputs are not eligible for this method. It does not measure arbitrary MP4 files or HLS/DASH URLs entered by the user.

Remeasurements from job details and reports created in the lab do not change the original encode's automatic quality-gate verdict. If a measurement for the same job is in progress, wait for it to finish or fail before starting another.

For HDR base-layer measurement, choose an HDR model for an eligible finished job. It sets and locks **Existing HDR HLS output** and **Local CPU**. The default metric is **VMAF**. Select **VMAF + banding** to include CAMBI. The report identifies HDR PQ or HLG converted to PQ. [HDR measurement protocol](../HDR-QC.md)

### Execution targets and measurement methods

“Local” calculates scores on the application's worker. The worker chooses the number of calculation threads and concurrent tasks based on the reference video's size, CPU and available memory. Decoding a large reference still requires memory even when the measured output is small. More parallel tasks do not necessarily run faster.

For cloud execution, select the administrator's profile and specify a USD budget greater than 0 for 1 measurement run. The budget covers measurement across all outputs and is used to decide whether new tasks can start. It does not guarantee the final bill, including transfer, startup and interruption costs. Ask an administrator if you do not know an appropriate amount. Chapter 15 covers the configuration.

Pending and running VOD VMAF measurements, whether local or cloud, offer “Request cancellation”. Measured results are retained. Request acceptance does not confirm that processing has stopped.

Cloud execution shows progress for video retrieval, corresponding-frame checks, scoring, result storage and other stages. Resource cleanup can continue after cancellation is requested. Confirm “Cleaned up”, and do not delete required credentials while confirmation is pending.

The “Frame index · BT.709 · 10-bit” option under “Measurement method” appears when cloud execution and “Existing MP4 outputs” are selected in the lab. It pairs frames by index and compares them under common BT.709, 10-bit conditions. It requires correspondence between the entire original video and the output, and cannot be used with trimming, concatenation or filters. It uses a different scoring generation from the standard method, so do not interpret the numerical change after switching methods as a quality difference. It is not a general-purpose method that automatically detects HDR or other color conditions.

### Live capture

Live measurement compares pseudo-live output with the known MP4 sent by the feeder. It cannot infer the original video from an external live input with no reference video. Wait for one confirmed looping feed and readable output. If a switch or reconnect makes the feed ambiguous, measure a new broadcast run.

The capture covers media from the confirmed connection up to the request. When HLS program dates or dynamic DASH timing cannot verify the interval, the report withholds the score and keeps diagnostic readings. The chart aligns renditions at the start of their verified common window. Group CSV rows by `resultId` to distinguish repeated labels and aggregate only rows with `included=true`.

To investigate brief black frames, match the source and output frame rates and score every frame. If the remaining pictures confirm the alignment around an isolated defect, its measured score contributes to a reference estimate. For rankings, use only CSV results with `jobStatus=FINISHED` and `status=comparable`.

On a `RUNNING` channel's detail page, open “VMAF capture”, enter an integer from 10–600 in “Capture window (s)” and select “Capture VMAF”. The initial value is 120 seconds. Output segments corresponding to the current broadcast run must be available and readable for every video rendition. If they are not ready yet, check input and output, wait briefly and retry.

The feeder source used as the reference and a readable storage destination for that broadcast are required. If the primary output cannot be read, explicitly configure a supported storage mirror. Do not substitute an MP4 archive for live segments. If output names or destinations cannot be identified, the application does not treat the measurement as successful.

The effective segment filename must contain `%number%` so that capture can determine segment order. Random-only naming remains available for encoding, but cannot be used for VMAF capture.

### Reports and comparison

![Example VMAF report screen](../../apps/site/public/screenshots/en/quality.png)

Figure 11-1. Quality report in the demo. The scores are sample values, not measured results.

First check the report's target job, model, scoring generation, reference resolution, number of measured renditions and warnings. Read the following values alongside the mean.

| Display | Interpretation |
|---|---|
| Mean | Mean across all scored frames. Brief quality drops can be hidden |
| Harmonic mean (Harm.) / 1% low | Supplementary values that help show the effect of low scores |
| p1, p5, p10, p25, p50 | The distribution of frame scores. For example, p5 is the score at the 5th percentile |
| Min / Worst frame | The lowest score in the measured range and the corresponding frame position |
| Per-frame VMAF | Check drops, loop boundaries and missing intervals |

With the same model and reference conditions, a higher VMAF score indicates greater similarity to the reference. Do not use a common pass threshold across different models, viewing conditions or reference resolutions. Evaluating a low-resolution output against a high-resolution reference also includes the effect of upscaling.

The displayed chart is reduced to at most 1,500 points, retaining the worst frame in each interval. This is display downsampling. In contrast, when a measurement samples every few frames, the intervening frames are not scored. Its minimum is therefore not necessarily the worst score across all frames. All stored scored frames can be downloaded as JSON or CSV, including PSNR values when measured. If a download is interrupted, discard the partial file and download it again.

To compare reports, select up to 6 reports with results in the lab and open “Compare selected”. Match the reference, time range, model, scoring generation and sampling stride. HDR PQ, HLG and SDR appear in separate panels. When the reports represent two or three finished VOD jobs with accessible HLS or DASH outputs, the same page shows synchronized playback. Match the content and start time of the selected outputs.

For synchronized playback without QC reports, select two or three finished jobs in **VOD Jobs** and choose **Compare outputs**. [Output comparison controls](VOD.md#packaging-and-playback)

In a single report, “Open comparison preview” lets you select up to 2 VOD QC videos whose retained versions can be identified, and seek to a scored frame's time. Browser seeking or decoding may display a neighboring frame. This is unavailable for older reports or Live captures that were not retained. It does not show the current live stream as a substitute for previously measured frames.

### Banding interval inspection

CAMBI reports can open the measured rendition from an affected-interval row. Select **Play … s** to play that interval, stop at its exclusive end and replay it. Selecting another interval replaces the active video. Banding-only reports need no VMAF reference or average frame rate. The retained MP4/WebM must match the measured object version and remain readable. Missing media or unavailable browser presentation timing keeps playback unavailable while preserving scores and intervals. Seeking can show an adjacent frame and does not change scores or delivery gates. See the [banding guide](BANDING-QUALITY.md) for setup and limits.

### Frame boundaries and alignment

Video and audio are not divided into units of the same duration. For AAC, 1 frame normally contains 1,024 samples, or about 21.33 milliseconds at 48 kHz. A 2-second interval corresponds to 93.75 audio frames, so a whole number of audio frames cannot fit exactly into every 2-second video interval. Encoder priming (startup delay), end padding and timestamps also affect the starting position and duration. Container trim information can exclude priming and padding from playback. See [Apple’s explanation of AAC track timing](https://developer.apple.com/documentation/quicktime-file-format/using_track_structures_to_represent_encode_delay_explictly).

In the provider-encoded sample recorded on October 20, 2026, the joint MP4 had 10.000 seconds of video and 10.005 seconds of AAC audio. The concatenated AAC track in the separate fMP4 output contained 471 frames over 10.042667 seconds. Consider AAC frame boundaries, encoder delay and padding when interpreting these duration differences; they alone do not establish desynchronization.

A separate AV1/AAC check recorded 13.013 seconds of video (312 frames) and 13.055667 seconds of AAC container time: a difference of 2,048 samples at 48 kHz. The final AAC packet covered 1,008 samples while the decoder emitted 1,024, making the decoded track 13.056 seconds, or 16 samples (0.333 ms) longer than its timeline. No edit-list or skip/padding metadata explained the 2,048-sample difference; this measurement does not identify priming as its cause.

Do not assess synchronization from segment duration or packet counts alone. Check timing information and decoded video and audio. VMAF compares video frames; it does not measure audio/video synchronization.

In a quality comparison, even a 1-frame mismatch can produce a large difference in a moving scene. Frame-rate conversion and pseudo-live loop boundaries can also cause the alignment offset to change between intervals. bitovp records alignment confidence, correction offsets, drift and intervals that could not be measured. Diagnostic values with unconfirmed correspondence are not treated as verified quality differences. If scores are low, check the reference source and alignment warnings before changing compression settings.

### Quality gates

A quality gate applies configured criteria to VMAF or PSNR results. `PASS` means all specified criteria are met. `FAIL` includes scores below the criteria, missing target renditions or required PSNR values that are unavailable. Review each rule's value and the reason for any unmeasured result, separately from a failure of the measurement process itself.

Holding manifest publication requires post-encoding manifest generation. It does not make already published manifests private again. Review the verdict in job details. If you manually continue delivery, understand that the action is recorded separately from an automatic pass. Playback checks are still required after a gate passes.

## 12. Usage and operational status

### Usage dashboard

The dashboard shows account-wide encoding statistics for the selected Bitmovin account, including jobs created outside bitovp. VIEWER users can read it; OPERATOR or ADMIN users can import historical statistics and retry failed imports.

![Example usage dashboard screen](../../apps/site/public/screenshots/en/dashboard.png)

Figure 12-1. Dashboard in the demo. The numbers are sample values, not actual usage or charges.

1. Select the account. If only 1 account is registered, its name is displayed.
2. Select 7, 30 or 90 days, or specify the start and end dates, then select “Show range”. Day boundaries use UTC.
3. Check the statistics retrieval time and the number of missing days.
4. Review the daily charts, codec × resolution breakdown, transfer and other values separately for VOD and Live.

Under “Panels”, choose which charts and tables to show. Hiding a panel does not delete the underlying statistics.

Missing statistics for a day do not mean zero usage. Totals and trends over a period with missing days are based on partial data. Provider aggregation can be delayed, and previously collected values can be revised later. Compare changes after a refresh using the same account and date range.

### Metrics and historical statistics

“Encoding minutes (billable)” and “Live Units” (Live HD Units) are separate metrics. Do not convert minutes into Units or interpret Live minutes as Custom Live-only usage. The codec × resolution table breaks down encoding usage; feature and transmuxing values are shown separately. SD, HD and UHD are provider classes, not the actual width and height.

To retrieve historical values, select the account and period, then choose “Import statistics for this period”. Check “Waiting to import”, “Importing” and “Import complete”, and retry if the import fails. Previously imported statistics are refreshed too. Reloading the page alone does not necessarily retrieve all missing history.

Label filtering selects 1 label at a time and retrieves its combined VOD and Live usage for up to 90 days. Because 1 encoding can have multiple labels, adding values from separate labels can double-count usage. Label statistics do not include Live Units. While label candidates are loading, search covers only those already retrieved. Labels containing commas cannot be selected individually.

This screen is for checking usage, not a replacement for invoices or incident monitoring. Check job and channel details for current queue waits, input problems and stopped delivery. See Chapter 8 for live monitoring.

## 13. Content and storage

### Library records

Use "Content Library" to find completed VOD jobs and their analysis by title or tag. VIEWER can browse the library. API registration and metadata updates, and operations such as retries, require OPERATOR or higher.

The Library hides relative HTTPS paths that contain a query, which can grant private access even when its parameter has an unfamiliar name. It displays the exact object key when the capture or the original job identifies a storage input. A historical query path with no surviving input information appears blank.

| Term | Stored information | Purpose |
|---|---|---|
| Source | An import record containing a completed job, output locations, playback metadata, analysis results, and related information | Identify the processing result being referenced |
| Content | A title, description, tags, language, and links to sources | Organize entries into a searchable catalog |
| Revision | A record of the content when it was registered or updated | Review changes to metadata and linked sources |

Completed VOD jobs are normally imported automatically, with a content entry created using the job name as its title. For jobs that requested AI Scene Analysis, available analysis results are also imported. The library does not copy or back up video files. Moving or deleting files in output storage, or allowing a playback URL to expire, can make an entry unplayable even though its library record remains.

1. Open "Content Library" from the navigation.
2. Search content by title or tag. If needed, filter by archive status or the presence of playback metadata. Choose grid or list view as preferred.
3. Open an entry and review its linked sources, language, playback metadata, and analysis. "Playback metadata" means that a URL or other playback information is recorded; it does not establish that the current destination is reachable.

To register a source, attach it to the next revision of an existing entry, or change content metadata, use the [Library API](LIBRARY-AND-ADMIN.md#manage-content-records-through-the-api). If another operator has already saved an update, reload the current revision before retrying.

Archiving organizes the catalog; it does not delete output videos from storage, and archived entries can be restored. Check source imports for queued, running, ready, or error states. After an error, correct the permissions or destination before retrying. Imported QC information is a snapshot of the information available at that time, not a new quality measurement. See Chapter 11 for quality assessment and remeasurement.

### Clips and trailer proposals

Clip creation requires a configured local LLM and recent worker verification of GPU access. [Clip editing requirements and workflow](LIBRARY-AND-ADMIN.md#create-highlight-and-portrait-clips)

- The catalog shows how many clips have a successful export. Open the count to view the export or the clips panel. Play each preview directly from its card on the content page. On desktop, drag the panel boundary to adjust the width.
- Use “Watch export” to review the saved editing settings. The previous successful version stays available after a retry fails. Select “Re-edit” to open a new timeline from that version.
- Open “Generation history” to find a job by content name, status or update period. Open its progress page or jump to the edit or export when available.
- On the clip editing page for a source with AISA and local story analysis available, choose “Plan a trailer.” Enter “Make a 30-second trailer. Avoid spoilers.” Review the duration and disclosure before creating the project. The editor shows the selected original source ranges. Check the picture and audio, then adjust the edit before export. Audio sources require a full-source transcript.

### Scene search

Scene search requires AI Scene Analysis results for the source. Use it to find scenes within a video that may be difficult to locate through title search alone.

1. Select "Scenes" in the library and enter search words separated by spaces.
2. Under "Match", choose "All words" or "Any word".
3. Select the analysis language and sort order. The language filter selects analysis results; it does not translate your search words.
4. Review the content name, scene start and end times, and language, then open a result. If playback is available, you can seek to that scene.

Search covers scene titles, keywords, summaries, and shot descriptions. The relevance score of 0–100 ranks results within the same search. It is not a probability of correctness or an AI confidence score. Zoom in on the timeline to inspect scenes and shots more easily. If an old link no longer identifies a scene, select it again from the current list. A missing thumbnail does not establish whether playback is available; check playback separately.

### Credential types and storage browsing

Credentials contain the information used to connect to external services. You can register 21 credential types, but only 7 support bucket and object browsing in the storage screen.

| Category | Available credential types |
|---|---|
| Storage and ingest: 12 types | AWS S3, AWS S3 (role-based), Akamai Object Storage, OCI Object Storage, Generic S3, Google Cloud Storage (HMAC keys), Google Cloud Storage (service account), Azure Blob Storage, Akamai NetStorage, Akamai MSL (live delivery), Live Media Ingest, MoQ |
| DRM and watermarking: 4 types | DRM content key (CENC/FairPlay), PlayReady key seed, SPEKE key provider, Nagra NexGuard license |
| Live connections: 2 types | SRT passphrase (live ingest), Zixi credentials (live ingest) |
| External integrations: 3 types | POIS endpoint (ESAM basic auth), Kantar audio watermarking, Notification webhook (Slack/generic) |

The 7 types that support browsing are key-based AWS S3, Akamai Object Storage, OCI Object Storage, Generic S3, Google Cloud Storage using HMAC keys, Google Cloud Storage (service account), and Azure Blob Storage. AWS S3 (role-based) and NetStorage are not included. Some types without browsing support can still be used for encoding inputs or outputs. Enter the path directly in the corresponding field. See "Registering and updating connections" in Chapter 15 for credential creation and secret handling.

### Selecting input files and output destinations

The "Storage" screen uses saved credentials to access external storage, so it requires OPERATOR or higher.

1. Open "Storage" and select a credential.
2. Choose a bucket or container and browse its prefixes. A prefix is the beginning of an object name, displayed much like a folder.
3. If your permissions allow access to a bucket but not listing buckets, enter the permitted bucket name directly.
4. For input, select a file; for output, select a destination prefix. Name and save frequently used locations, keeping input and output locations distinct. Copy the URI if needed.

Search, extension filters, and pagination have limits on the range they retrieve. An object missing from one view may still exist elsewhere in the bucket. Successful listing or reading also does not establish that you have permission to create or delete output files.

Use "Inspect" on an object to examine its media structure. The processing service reads part of the actual file and examines its media information. This does not create an encoding, but it does make storage read requests. Inspection reads up to 8 MB from the beginning and, when needed, up to 4 MB of additional data including the end of the file, for a maximum of 12 MB.

Once inspection moves from queued or running to complete, review the container, duration, video and audio streams, resolution, frame rate, audio channels, and other reported properties. Reopening the inspection shows the latest saved result; up to 20 historical results are available. Whole-file bitrate is not calculated from this result because estimating it from a partial read can be misleading. Missing information or an error can be caused by permissions, header placement, or the read limit as well as file damage. Successful inspection does not verify decoding of the entire file, audio/video synchronization, or actual playback.

### Inspect and delete provider resources

Open **Resources** on a VOD job or select a run in the Live channel history. Select a creation step to retrieve its resource from the original Bitmovin account. Some resource types also list entries under the same parent.

Live runs provide read-only access to recorded resources. For a terminal VOD job, an operator can confirm an individual deletion by entering the displayed resource ID. bitovp checks ownership, references from other runs and whether the job has finished. If the response is interrupted, reopen the resource to check its deletion status. Start a new VOD job to encode again after deleting one of its resources.

### Inspect account resources and usage

Open **Settings → Bitmovin Encoding resources** and select an account to inspect its provider settings. Use **Check metadata** to see the number of metadata fields on a supported resource. Open **Bitmovin Encoding statistics** to see usage by day, workload, or label for the selected account. Date inputs use UTC. The daily date-range endpoint asks Bitmovin for a single response. When Bitmovin reports additional entries, use a shorter date range to retrieve them.

Administrators can open **Manage codec configurations** to create supported configurations in the selected provider account. Select a managed configuration and confirm its ID to remove it. After an interruption, reopen the list. **Resume creation** submits a saved request that was interrupted before dispatch. **Check provider** looks up the result of a request after dispatch was claimed.

## 14. Templates and automation

### Templates, delivery presets, and samples

"Templates" has the following tabs. VIEWER can browse them; saving, editing, deleting, and running require OPERATOR or higher.

| Tab | Contents | What to check first |
|---|---|---|
| Saved | Saved complete VOD plans and Live plans | Whether the account, credentials, input, and output destination are still suitable |
| Delivery presets | Settings that build a plan around requirements such as a delivery format | The requirements and whether the selected configuration meets them |
| Samples | Starting points for trying features and combinations | Whether placeholder values have been replaced with the actual account, inputs, and outputs |

1. Select an item in the appropriate tab and review its contents.
2. To edit it, make changes in the wizard and save. Saving records the configuration; it does not start an encoding.
3. Check the name, update time, and revision to select the intended version. If a concurrent edit causes your save to be rejected, reload the latest version and apply your changes again.

In the VOD run dialog, check the input, output prefix, and job name for this run. For Live, check the channel name and scheduling conditions. Make sure the expanded output destination does not overlap another run. The final creation action creates a new job or channel and can start billable work in an external service. Treat it separately from loading or saving a plan. A saved plan referenced by a watch folder cannot be deleted until that reference is removed.

### Importing a batch of work orders

1. On **VOD jobs**, choose **Import work orders** and select a UTF-8 XML or JSON document. The limit is 40 orders and 256 KiB per file. Select a saved VOD template if any order lacks a template ID.
2. Choose **Preview work orders** and check the source, destination, region, priority and AISA selection. Preview starts no encodings. An incomplete cost estimate leaves part of the cost unknown.
3. Choose **Queue encoding** for a single order or **Queue all eligible orders** to proceed in document order. Each accepted order can incur charges. Dispatch pauses when delivery is uncertain. Closing the tab stops subsequent launches, but a request already in flight can still succeed.

**If the batch stops**, preview the original document with the same organization, operator, format, mapping, template and AISA selection. Open existing jobs and check their status. After a retry or QC override, wait for a worker to start the new attempt even if the job ID is unchanged. Changing whitespace alone can create a separate batch. To continue after a cancellation or deletion, reconcile all accepted jobs and prepare a new document containing only the outstanding orders.

If the browser cannot save receipts, keep the page open and use the visible links to check existing jobs. Preview again after storage recovers. If both the page and the tab data are lost, only server records can be recovered. Check unanswered orders against the jobs list before sending them again.

### Creating a watch folder

A watch folder creates VOD jobs automatically for input objects in a selected location. It checks for new files periodically by default. Upload events can also start jobs through AWS Lambda, GCS Pub/Sub or Azure Event Grid. VIEWER can browse rules. Creating, enabling, disabling, deleting, and re-encoding require OPERATOR or higher. Keep the worker running and give its storage connection access to the input.

1. Save a complete VOD plan with 1 input first. Use one of the 7 browsable credential types described under "Credential types and storage browsing" in Chapter 13 for the watched location.
2. Open "Settings" → "Watch folders", enter a rule name, and choose the bucket and prefix to watch, allowed extensions, and saved plan. Use lowercase letters, numbers, and hyphens in the name.
3. Configure the output prefix template. It must contain `{basename}` or `{uuid}`. Include `{uuid}` as well if inputs may share a name, and keep the expanded output outside the watched input range.
4. Review the scope and create the rule. Rules created through the GUI are enabled immediately. With periodic checks, the first pass can detect existing input. To process new uploads, connect the event rule to [S3 and Lambda](./LIBRARY-AND-ADMIN.md#s3-events-with-aws-lambda) or [GCS Pub/Sub or Azure Event Grid](./LIBRARY-AND-ADMIN.md#gcs-pubsub-and-azure-event-grid).

Choose a single file for all audio and video tracks. Embedded captions are supported. Submit Dolby or HDR10+ streams, external subtitles, watermark images and prepared timelines as manual VOD jobs.

The QC mirror folder also sits under the output prefix. Each Azure output is bound to the storage account resolved at submission, including jobs watching S3 or GCS.

The default periodic check interval is 120 seconds. An object becomes a processing candidate after its key, size, and last-modified time remain the same across 2 observations. Each sweep examines up to 500 objects and resumes on the next sweep, so large collections or connection errors can delay detection.

Open a rule to review detection status, linked jobs, and errors. Monitoring does not move input files or write processed markers. Disabling a rule stops new detection and submission; stopping jobs already created requires a separate job stop action.

Wait until all linked jobs have left `QUEUED`, `RUNNING` and `AWAITING_QC` and their VOD measurements have finished before deleting the rule or resetting detection history. This includes measurements started on finished jobs. Keep the rule, history and original upload if you plan to retry, override a failed QC decision or measure the reference again.

Finish measuring the original job before re-encoding the same upload. A new encoding can replace the comparison file even when the input is unchanged. If the output can no longer be attributed to the original job, open the latest job and check its output before measuring it. Include `{uuid}` in the destination to keep separate copies.

"Re-encode" makes that file a processing candidate again. After confirmation, a new billable job may be created. If the result of the previous submission is uncertain, check the job list for duplicates first. Updates to the saved plan apply to future jobs.

**Before clearing history**, check processed files and pending notifications, including those for paused rules. A reset disables the rules and requires confirmation when you resume them. Polling can process the same files again and incur charges. To avoid repeat encodings, keep polling off until only new inputs match the rule. For events, enable the rule, issue a new token and update the forwarding function. Check earlier notifications against existing jobs before replaying them.

## 15. Shared settings and infrastructure

### Settings areas and permissions

"Settings" contains 17 areas. Permission to view an area is separate from permission to save or execute changes. ADMIN can also perform the OPERATOR actions shown below. Users, organizations, and access audit areas are hidden in configurations without individual user authentication.

| Settings area | Main purpose | Permission to change or execute |
|---|---|---|
| App name and icon | Display name and icon for the current organization | ADMIN |
| Bitmovin accounts | Encoding API keys, Bitmovin organization IDs, defaults, and connection tests | ADMIN |
| Features | Enable or disable VMAF lab and QC | ADMIN |
| Player & Analytics | Preview player and public client keys | ADMIN |
| Notifications | Destinations, event and label filters, enable/disable controls, and history | OPERATOR; ADMIN is required to create connection credentials |
| VMAF compute profiles | Cloud execution profiles and credentials | ADMIN, including viewing |
| Credentials | Non-secret connection settings and secret values | ADMIN; VIEWER can read metadata |
| Webhooks | Registration status, re-registration, deletion, and receipt history | OPERATOR for registration actions; ADMIN for detailed receipt and audit logs |
| Infrastructure | Cloud Connect, regions, static IPs, and prewarmed pools | OPERATOR for regular actions; ADMIN to create, start, stop, delete, or schedule pools |
| Live | Stream keys, DNS, alerts, heartbeat, standby pools, and startup probes | OPERATOR for keys, DNS, and alerts; ADMIN for heartbeat, standby pools, and probes |
| Watch folders | Automatic VOD creation from periodic checks or storage events | OPERATOR |
| API coverage | SDK operations, source references, and workflow evidence | VIEWER for viewing |
| Organizations | Organization list, creation, deactivation, and view switching | ADMIN screen; platform owner for platform-wide organization management |
| Access history | Organization access decisions and allowed IPs | ADMIN |
| API tokens | Issue, list, and revoke tokens | ADMIN |
| Users | Membership, roles, and active status | ADMIN; some actions, including creating users, are owner-only |
| Reset data | Delete selected organization data and related settings | ADMIN signed in as a user; API tokens are not accepted |

Select the language and theme on the Settings home screen to suit your display preferences. The app name and icon apply to the current organization within the app. Web build information at the bottom of the screen identifies the application serving that page, not the processing service or Bitmovin encoder version.

### Registering and updating connections

Bitmovin accounts are used for encoding operations; credentials are used for storage and external integrations. An organization within the app is separate from a Bitmovin organization ID.

1. As ADMIN, open "Bitmovin accounts" or "Credentials" and choose the action to add an entry.
2. Give it a descriptive name. Enter non-secret settings such as the endpoint, region, and bucket, along with secrets such as the API key.
3. After saving, select the entry in the job or execution profile that will use it. A Bitmovin account connection test makes an actual external request. Success does not verify every storage permission or contracted feature.

Secrets are stored encrypted and are not returned in later reads. When updating an entry, existing secrets are retained unless you choose to replace them. To change the credential type, create a new credential and update its references. Metadata such as endpoints and buckets is stored as readable information. Do not put confidential strings in names or descriptions.

An indication that a secret is stored does not mean the connection has succeeded. Some credential types do not require secrets. Losing the server's encryption key prevents recovery of saved secrets. Administrators must retain the key and data so that they can be restored together. Changing only the key setting does not re-encrypt existing secrets. The sign-in session secret is separate: changing it invalidates existing sign-ins, and it cannot replace the key used to decrypt credentials.

### QC, cloud execution, and preview

To use QC, an ADMIN enables "VMAF lab and QC" under "Features", saves, and reloads the page as instructed. It is disabled by default. Disabling it restricts new measurements and creation of plans containing QC, but actions to release existing jobs held at a gate and retrieve their evidence remain available.

For cloud execution, create an execution profile under "VMAF compute profiles". Check the compute credential, working storage, region, pinned execution image, queue and run timeouts, working space, and cost settings. Compute and working storage can use different credentials. Saving a profile does not start compute resources. Enabled profiles are available for new measurements; disabled profiles are excluded from new selections. Starting a measurement requires a budget greater than 0. The displayed budget is an admission limit, not a guarantee of the final bill. See Chapter 11 for preparation and measurement steps.

Under "Player & Analytics", choose the default hls.js/Shaka Player or Bitmovin Player. Bitmovin Player requires a Player license key; configure an Analytics key if needed. These are public client keys sent to the browser. Do not enter an Encoding API key. Configure the permitted domains appropriately, and use a separate Analytics key if test views should not be included in production viewing data. hls.js/Shaka Player previews do not send data to Bitmovin Analytics. Saved player settings take effect on the next page load. Destination reachability and CORS permission are still required regardless of the selected player.

### Notifications and webhooks

Before creating a notification destination, an ADMIN saves its URL in a notification webhook credential. Under "Notifications", an OPERATOR selects "Slack" or "Generic webhook", then chooses that credential, the target events, and optional label filters before saving. You can enable or disable the destination after saving it. Delivery history shows the latest 20 successes and 20 failures for your organization, ordered by completion time within each group. For confirmed Live STOP notifications, a refused destination appears as a failure. An event with no matching subscription has no delivery entry. Failed deliveries show the reason and attempt count. Successful retries also show how many attempts were needed. There is no dedicated test-send button. Deleting a notification destination also deletes its related rules, but retains its connection credential.

"Webhooks" configures incoming status notifications from Bitmovin. Managed registrations are normally created automatically for each encoding and cleaned up when it ends. The receiver must be reachable externally. Manually registering the same notification type does not give it the same treatment as an app-managed signed registration. Do not paste administrative URLs or signature-related values into shared material.

Open the delivery comparison to check which completed VOD steps had no matching receipt at the time of the status check. A difference between the provider history and the signed inbox needs investigation. An unavailable or partial history cannot establish a delivery failure. The time to display covers new entries in the visible history tab and includes the refresh interval.

When investigating registration problems, check the account, registration status, and last receipt time before re-registering. Re-registration updates the external registration. Deleting external registrations on a shared account can affect other installations, so check the target before deletion. Polling may continue tracking an encoding even when notifications are not received. Check registration status, receipt freshness, and encoding outcome separately.

### Shared infrastructure and Live resources

Under "Infrastructure", select a Bitmovin account and manage Cloud Connect with its regions and static IPs. Cloud Connect registers a connection to your own cloud environment. Prepare the required cloud permissions and resources first. Creation and deletion affect the external service; they do more than save a name in the app.

When using prewarmed pools, an ADMIN reviews the region, instance count, and schedule before creating or starting them. Started resources can incur charges while idle, even when no encoding is using them. After stopping a pool, distinguish acceptance of the stop request from confirmed shutdown of the external resources, and check the final state.

The items under "Live" have the following purposes.

| Item | Actions and checks |
|---|---|
| Reserved stream keys | Create, unassign, and delete keys. Treat a revealed key as a secret used to connect the stream source |
| DNS mappings | Manage the mapping between a hostname and an input encoder's IP. Registration alone does not guarantee external DNS propagation or stream reachability |
| Alerts | Configure monitoring conditions. If notifications are also needed, check the notification destination and target events |
| Heartbeat | Configure periodic notifications for each encoding. The default interval is 20 seconds; 0 disables registration. Reset restores the deployment default |
| Standby pools | Keep started Live encodings ready for use. These are separate from prewarmed pools and incur charges while waiting |
| Startup profiles and probes | Review observations from normal starts and, when needed, measure startup time with a dedicated test start |

Saved heartbeat settings apply to the next run. The interval of a run already in progress does not change, and the app does not need to be restarted to apply the setting. Monitoring may use polling alone when the encoder does not meet the requirements or registration fails. That display alone does not indicate an input video fault.

A startup probe starts an actual Live encoder, unlike observation of a normal broadcast. First designate a dedicated output credential, bucket, and prefix. Saving this destination also performs actual storage operations: a verification object is used within that dedicated area to check delete permission. Choose a prefix that is not shared with other streams.

In the probe destination settings, set an abandon deadline of 1–15 minutes, with a default of 8 minutes. At execution, select 1 region and a probe count of 1–10. Read the displayed worst-case cost estimate and confirmation before launching. Test compute, transfer, and storage can incur charges. Afterward, also confirm shutdown and cleanup results.

"API coverage" lists SDK operations and the calls found in source. Workflow evidence lists the reviewed app route or Worker entry point and the installed SDK transport test. Expand a recorded Bitmovin trial to see its date, tested bitovp revision and SDK, and observed result. Apply filters and download all matching operations and trial results as CSV.

The current body-model inventory lists top-level SDK properties by API operation. Search by property name, model, or API. Direct property evidence identifies an explicit key in an argument passed to an SDK call; it does not establish that the value is set, configurable in the GUI, or sent successfully. Nested properties, variables, and helper results are not expanded. SDK models can share request and response properties, so not every listed property is writable. Unexpanded bodies are shown separately. The older parameter survey has a different scope and remains separately dated reference information.

## 16. Users, organizations, and API tokens

### Roles and organizations

With individual user authentication, check the current organization and your role within the app before acting. Single-owner configurations, such as a shared password, do not manage individual memberships or roles. By default, sessions expire after 12 hours of inactivity or a maximum of 7 days from sign-in, requiring a new sign-in. Follow your administrator's settings if these periods have been changed.

| Role | Main permissions |
|---|---|
| VIEWER | View jobs, channels, the library, and permitted settings |
| OPERATOR | VIEWER permissions, plus creating and stopping jobs, editing content, and changing operational settings |
| ADMIN | OPERATOR permissions, plus managing connection secrets, users, tokens, features, data resets, and related settings |

The platform owner has administrative authority separate from an organization's ADMIN role. The owner can create and disable organizations and manage users across the platform. An ordinary ADMIN does not automatically have authority over every organization.

In **Settings**, the platform owner can refresh **Queue service memory (entire instance)** to see current usage and the Redis memory limit for the whole installation. Owners without an available organization can find the same reading on the **Organizations** recovery page (`/settings/organizations`). If the Redis limit is unset, the host or container can still impose its own limit.

Check the target under "Organizations". Switching to an organization you belong to is different from the owner's View-as function. View-as opens another organization as VIEWER. While viewing it this way, you cannot create jobs or change settings. To make changes, leave that view and return through the appropriate membership. Reusing the same external account or credentials across app organizations can still give access to the same external resources. Separation within the app does not itself separate permissions in storage or Bitmovin accounts.

### Users and organization members

1. As ADMIN, open "Settings" → "Users" to check membership, roles, and active status in the current organization.
2. The platform owner creates new users or adds existing users to another organization when needed.
3. Securely pass the temporary password to a new user when it is displayed. It is shown only once and expires after 72 hours. The user changes it to their own password after the first sign-in.
4. When responsibilities change, update membership roles or active status. Changes that would remove the last active ADMIN are protected.

Adding a membership to an existing user does not issue a new temporary password. The owner resets other users' passwords. When changing their own password, users must choose one with at least 12 characters. Disabling membership in the current organization has a different scope from the owner disabling the user across the platform.

### Issuing and revoking API tokens

An API token is a key for automating bitovp. It is separate from a Bitmovin Encoding API key.

1. An ADMIN signed in as a user opens "Settings" → "API tokens" and chooses the issue action. An API token cannot be used to issue another token.
2. Enter a descriptive name and, if needed, an expiry in days. A blank expiry means no expiration.
3. Save the secret in a secure location before closing the screen. It is displayed only once after issuance and cannot be revealed again later.
4. Revoke unneeded tokens from the list. A revoked value cannot be reactivated; issue a new token and update its consumers if necessary.

Issued tokens belong to the current organization and operate with OPERATOR permissions. They do not perform ADMIN management actions. Disabling the issuing user or their membership also restricts use of the token. Before issuing a replacement in response to an error, check the expiry, current organization, and issuer's membership status.

### Access history and allowed IPs

An ADMIN can review access decisions and allowed IPs for their organization under "Access history". These records show whether access to the app was allowed or denied; they are not a record of every completed external service operation.

For IP restrictions, first check the client IP shown on the screen, then enter permitted IPv4/IPv6 address ranges in CIDR notation, 1 per line. CIDR combines an address with a prefix length that defines its range. Leaving the field blank disables IP restrictions. If a proxy is involved, first check that the app recognizes the expected client address. The owner can also manage policies for other organizations. See Chapter 17 for help after saving an incorrect range.

### Data reset

An ADMIN signed in as a user can reset data for the current organization. API tokens cannot perform this action. It cannot be undone, so use the selection screen to distinguish the history you want to delete from the connections and settings you want to keep.

1. Open "Settings" → "Reset data" and select the data categories.
2. Check the related items added automatically and their counts. For example, deleting credentials also includes jobs, channels, presets, library entries, watch folders, and other records that reference them. Deleting a Bitmovin account also includes related execution history and other records. Application settings include QC execution profiles, so review the actual targets rather than relying only on category names.
3. If processing is in progress, understand that reset also requests shutdown and cleanup. Enter `RESET` in the confirmation field and execute the reset.
4. If the result reports incomplete cleanup, retain the displayed resource information and check the external resources. See Chapter 17 for investigation and recovery.

Users, organizations, memberships, other organizations, and platform settings remain after reset. Reset does not restart initial sign-in setup. It also does not delete output media or deployment environment files.

Jobs disappearing from the screen does not mean that external encoders have stopped or cloud resources have been released. Information needed for cleanup is retained until cleanup is complete. Keep the processing service running and the required connection permissions available while checking the result. Repeating the reset does not confirm shutdown.

Deleting watch-folder detection history disables the affected rules. Re-enabling a polling rule can detect existing files again. For event rules, issue a new token and update the forwarding function after the reset. To restore removed library entries from retained jobs, use "Register in library again" in the job details. Before removing history, check that any required analysis results have already been imported into the library.

## 17. Troubleshooting

### Investigation order

When a problem occurs, identify the operation time and time zone, organization, and specific job or run. Trace "browser request" → "queue and worker" → "provider" → "input" → "encoding" → "storage" → "delivery and player" → "quality measurement", recording how far each check has reached.

| Symptom | First checks |
|---|---|
| Cannot sign in, or protected pages return 503 | Ask the administrator to check the authentication mode and required settings. Also check for quotes or end-of-line comments in setting values. |
| Initial setup does not open | Check that individual user authentication is selected, no user already exists, and the connection uses HTTPS or explicitly permitted local HTTP. A data reset does not reopen initial setup. |
| Another page signs you out | Check whether multiple installations use different ports on the same host. Cookies for the same hostname are shared across ports. |
| A button or setting is missing | Check the organization, role, read-only View-as state, and whether optional features are enabled. |
| A job remains queued | Check queue submission errors in the details, worker availability, and processing capacity. Avoid repeatedly creating new jobs. |
| VOD fails | Check the last failed step, error category, input read permission, output write permission, and paths. |
| Cannot select an input | Check the credential type and browsing support. Some types support encoding inputs or outputs but not storage browsing. |
| Processing finished, but playback fails | Check the manifest, child playlists, media, storage permissions, CORS, CDN, and player, in that order. |
| Live is running, but there is no video | Check the current run's input endpoint, connection state and information freshness, output progress, and playback. |
| Pseudo-live remains in the sending state | Check reception on the channel. Check the assigned static input key, RTMP application name, and SRT listener settings. |
| A slate or scheduled action ran, but the video did not change | Check the operation result, target run, insertion compatibility results, and actual output. |
| Cannot select a VMAF target | Reload after enabling the feature. Check that the job completed, a QC mirror or supported existing MP4 is available, and the reference media is accessible. |
| Cannot start a cloud measurement | Check the enabled profile, a USD budget greater than 0, working storage, and execution permissions with the administrator. |
| Scores are low or outputs are missing | Check source/output identity, alignment, model, resolution, measurement generation, sampling, expected output count, and read permissions. |
| Library results are missing | Check the organization, search mode, words, language, archive filters, and analysis import status. |
| A watch folder does not work | Check the rule is enabled and review the input, preset, and latest sweep or event delivery. Keep output outside the watched input prefix. |
| Cannot overwrite saved settings | Check whether another operation updated them. Keep your edits, then reload the latest version. |
| Notifications or webhooks do not arrive | Check destination settings, the public receiver, registration status, and receipt times. Registration and successful receipt are separate checks. |
| Cannot save an infrastructure change | Check whether the resource requires deletion and recreation rather than an update. First check encodings using it and other dependencies. |
| Processing continues after closing the page | The worker runs separately from the page. Check enabled operational settings, such as watch folders and automatically replenished pools, with the administrator. |
| Token authentication or organization access is denied | Check expiry, revocation, role, selected organization, and allowed IPs with the administrator. Do not paste secrets into the support request. |

### Lost creation responses

If a VOD or Live creation response is interrupted, keep the same form in the same tab and retry without changing the settings. The wizard and template launch screen retain that tab's creation request and return the resource already created for the same request.

Changing settings, creating from another tab, or clearing browser session data can lead to a new creation. Check the list before starting again. After reloading, restore settings that are not saved in drafts and recheck the output destination. If browser session storage is unavailable, creation stops before sending the request; allow site storage and retry.

If a created row has a queue error, use that row's retry or start action. An old creation request cannot be reused after its original resource has been deleted. Review the output destination and cost before creating a new job or channel.

### Output, playback, and HTTP 404

Use the URL for the intended job or run, and check the manifest separately from the media it references. If the files exist in storage but the CDN returns 404, check the hostname, base path, delivery configuration, propagation, and cache. If the files are also missing from storage, check the output destination, placeholders, and created resources. Finding files from another run does not verify the intended output.

CORS allows a browser to retrieve media from a different origin. Successfully listing storage does not establish browser playback or write permission. The player's public license key and the Encoding API key also have different purposes.

Immediately after an HLS stream starts, the first manifest and segments may not yet be available. Check the input and publication buffer, address the cause, then use the player's retry action. Waiting for output is not successful playback.

### Status and shutdown confirmation

| Status | Meaning and next check |
|---|---|
| `QUEUED` | Waiting for processing. Check queue submission and the worker. |
| `RUNNING` | Processing or an encoder is running. Check input, output, and playback separately. |
| `CONNECTED` | An input connection was observed. Check the observation time and output. |
| `PUSHING` | The feeder is sending. Check the receiving input. |
| `FIRED` | A scheduled action was handed to the executor. Check the resulting video. |
| `FINISHED` | Encoding finished. Check the required files, renditions, and playback. |

Heartbeat updates stopping means that monitoring information is unavailable. It does not by itself establish input disconnection or encoder shutdown. Investigate Push receipts, Poll checks, and direct output observations separately.

Recording a stop or cancel request is not completion. If a start request has already been sent, the app may need to wait for its result before identifying and stopping the encoding. For pseudo-live, confirm the sending process has ended; for Live, confirm the channel and provider encoding have stopped; for cloud measurement, confirm compute cleanup is complete. Deleting a local row does not verify shutdown of external resources. If shutdown remains unconfirmed, hand the situation to an administrator and retain the worker and credentials needed for cleanup.

### Information for a support request

Include the screen, app build, time and time zone, expected behavior, actual state, error code, last step, input/output types, and results of retries, shutdown, and cleanup. State which storage and delivery checks have been completed.

Do not include API keys, storage secrets, stream keys, signed URL queries, private hostnames, account identifiers, customer names, or confidential media names in a public issue. Check screenshots, copied URLs, JSON/CSV exports, and logs before attaching them. Keep any resource identifiers needed for investigation in a private record.

## 18. Appendix

### Installation and first sign-in

Installation and first-run setup are now in [Chapter 1: Installation and first run](https://kazuhide.github.io/bitovp/guide/getting-started/#installation-and-first-sign-in). Follow it from Docker startup through the first administrator, Bitmovin API key, storage, and first encoding. The links below preserve existing bookmarks.

#### Getting the app

Continue at [Getting the app in Chapter 1](https://kazuhide.github.io/bitovp/guide/getting-started/#getting-the-app).

#### Encryption keys and authentication

Continue at [Encryption keys and authentication in Chapter 1](https://kazuhide.github.io/bitovp/guide/getting-started/#encryption-keys-and-authentication). The first-run instructions use individual user accounts. Other authentication choices are listed below.

| Authentication mode | Behavior |
|---|---|
| `users` | Individual accounts, organizations, and roles. Create the first administrator at `/setup` |
| `password` | A shared team password. Requires `AUTH_PASSWORD_HASH` and the session secret |
| `oidc` | Not implemented. Rejects requests with HTTP 503 rather than bypassing authentication |
| `none` | Explicitly disables authentication for local development. Anyone who can reach the app can use its API without a session |

A blank mode selects `password`. Copying `.env.example` without completing the required authentication settings results in HTTP 503. Generate the shared password hash with `pnpm --filter @bitovp/web auth:hash`. Supply the password through standard input, not a command argument.

The HTTP example in Chapter 1 is intended for a trusted local environment. For network access, configure an HTTPS `PUBLIC_BASE_URL`, accepted hosts, and a reverse proxy, and remove `AUTH_ALLOW_INSECURE_HTTP=true`. See the [operations guide](../OPERATIONS.md) for details.

#### Preparing the database

Continue at [Preparing the database in Chapter 1](https://kazuhide.github.io/bitovp/guide/getting-started/#preparing-the-database). For an existing database, use the upgrade procedure rather than initializing it again.

#### Startup and first sign-in

Continue at [Startup and first sign-in in Chapter 1](https://kazuhide.github.io/bitovp/guide/getting-started/#startup-and-first-sign-in). Retrieve the one-time setup code from the Web logs of the same Compose project that started the app.

#### Public receivers and multiple installations

Signed webhooks and Live Heartbeat require a public receiver reachable from Bitmovin. To use the optional quick tunnel, configure the following before startup.

```dotenv
INGRESS_MODE=quick-tunnel
COMPOSE_PROFILES=quick-tunnel
INGRESS_ORIGIN_URL=http://web:3100
INGRESS_QUICKTUNNEL_METRICS_URL=
```

The resolved public hostname normally accepts only `/api/webhooks/*` and `/api/health`. This configuration does not automatically expose the management GUI. See Chapter 8 for heartbeat checks when a tunnel is unavailable.

When running multiple installations on the same computer, separate their Compose project names, ports, databases, and environment files. Browser sign-in cookies are shared across ports on the same hostname. For example, use `localhost:3100` for the first installation and `127.0.0.1:13100` for the second, and use each hostname consistently.

If you change the database host port, the initialization option `--database-port` must match. See the [installation guide](./INSTALLATION.md) for examples.

### Upgrades, backups, and shutdown

Keep encrypted backups of the database, `.env`, and `.env.migrate` outside the repository. Having both the database and encryption key permits credential decryption, so restrict access to both. Test restoration in a separate database rather than overwriting a running database.

Before upgrading, record the current app and image versions and active external resources. Stop accepting new work, review migration notes, and update Web and Worker to the same version. While any resource still has unconfirmed shutdown or cleanup, retain the Worker and credentials it needs.

After backups and draining work, run `docker compose pull postgres redis` to fetch the selected data-service pins and `docker compose build --pull --no-cache migrate worker web` to refresh the application base and OS packages. This build compiles the Worker image's FFmpeg again, which takes several minutes. Pulling images does not replace running PostgreSQL/Redis services; recreate them during the maintenance window after checking their upgrade notes and preserving their volumes. See [Operations](../OPERATIONS.md#upgrades) for the upgrade sequence.

See the [database upgrade procedure](../DATABASE-UPGRADES.md) for requirements on existing databases. Reverting an image to an earlier version does not necessarily reverse database changes already applied.

Simply replacing `MASTER_KEY` makes existing credentials unreadable. Changing `AUTH_SESSION_SECRET`, on the other hand, invalidates sign-in sessions. Do not treat them as the same key.

Before shutting down the app, check feeders, channels, jobs, and shared cloud compute resources, and confirm external processing has ended. Closing the browser does not stop Worker job monitoring or enabled watch-folder processing.

```sh
docker compose down
```

This preserves the database volumes. Use `--volumes` only when you intend to delete saved data. Stopping the app is not a substitute for stopping external resources.

### Units and unspecified values

| Item | Unit or example | Interpretation |
|---|---|---|
| Video and audio bitrate | bit/s, shown as bps in the GUI | `4500000` is 4.5 Mbit/s. Do not confuse it with kbit/s |
| Video width and height | Pixels | Also check source/output resolution and aspect ratio |
| Frame rate | fps | Video frames per second. Conversion also affects frame correspondence in quality comparisons |
| Audio sample rate | Hz | `48000` means 48,000 samples per second |
| Segment length | Seconds | Target split length for HLS/DASH. It may not coincide with audio frame boundaries |
| MP4 fragment duration | Milliseconds | `fragmentDuration`. Distinguish it from segment length in seconds |
| Live edge offset | Seconds | Delay in publishing media, separate from the player's start position |
| DASH presentation delay and update interval | Milliseconds in the GUI | Converted to seconds when sent to the API |
| Per-Title minimum bitrate step | Ratio | `1.5` requires at least a 1.5-fold step between adjacent outputs |
| Scene-analysis cue position and tolerance | Seconds | 0 and fractional values are allowed. They do not guarantee exact coincidence with a video frame |
| Heartbeat registration interval | Seconds | Default 20 seconds. 0 disables Push registration, not all monitoring |
| Live quality capture window | Seconds | 10–600 seconds. Reference and output requirements also apply |
| Cloud quality measurement budget | USD, US dollars | A budget greater than 0, not a guarantee of the final bill |
| Dashboard dates | UTC | Date boundaries differ from Japan time |
| Blank field | Often unspecified | Does not necessarily mean 0, disabled, or unlimited. Read the field's help |

### A short-media verification example

Published local media verification includes a 10-second Big Buck Bunny excerpt. The following results were recorded in [Linux CI on October 19, 2026](https://github.com/kazuhide/bitovp/actions/runs/39211595682).

| Check | Recorded result |
|---|---|
| Media | 320×180, 24 fps, AAC 48 kHz, 10 seconds |
| Video frame count | 240 |
| HLS/DASH video segments | 5 each, 2 seconds and 48 frames per segment |
| Full audio/video decode of MP4, HLS, and DASH | Passed |
| VMAF coverage | All 240 frames in each comparison, `vmaf_v0.6.1` |
| Mean VMAF: identical video / encoded / deliberately degraded | 98.282 / 93.142 / 5.088 |

This example checks media conversion, segmentation, decoding, and the evaluation process. It does not establish Bitmovin API execution, browser playback, or a quality target for other content. See the [quality and monitoring guide](./QUALITY-AND-MONITORING.md) for detailed conditions and reproduction commands.

Audio boundaries and alignment are explained in Chapter 11. Big Buck Bunny is from the [Blender Foundation](https://peach.blender.org/about/) and is licensed under Creative Commons Attribution 3.0. Media credit: © copyright 2008, Blender Foundation / www.bigbuckbunny.org.

### Provider-encoded samples: October 27, 2026

Ten-second Big Buck Bunny inputs were encoded through Bitmovin with JavaScript API SDK 1.285.0 and 2-second segments. All initialization files and segments listed in each DASH manifest were downloaded from public S3 URLs, assembled without changing their bytes, and decoded to the end locally with FFmpeg. All 4 video tracks and 7 audio tracks completed decoding with `-xerror` enabled. FFmpeg 8.1.3 in the worker container also read each public DASH manifest directly and decoded 240 video frames and all audio streams to the end. The original job checks retain their HLS version warnings and one skipped VP9 bitrate check.

| Video codec | Decoded frames | Video duration (seconds) | Target bitrate (kbps) | Measured video bitrate (kbps) |
|---|---:|---:|---:|---:|
| H.264 | 240 | 10.000 | 800.0 | 813.1 |
| HEVC | 240 | 10.000 | 800.0 | 800.7 |
| VP9 | 240 | 9.999 | 800.0 | 799.6 |
| AV1 | 240 | 10.000 | 800.0 | 477.6 |

Target bitrate is the encoder setting. Measured video bitrate is the encoded video packet data divided by its presentation time, excluding container overhead; 1 kbps means 1,000 bits per second. In the local assembled-track check, the 7 audio tracks (AAC, AC3 and EAC3) each decoded to 479,232 samples at 48 kHz, or 9.984 seconds. See [audio boundaries in Chapter 11](./USER-GUIDE.en.md#frame-boundaries-and-alignment) for interpreting audio duration. These checks cover complete-track FFmpeg decoding. Browser/device compatibility and DRM license delivery require separate checks, as do audio/video synchronization, cutoff-frequency response and quality improvement.

### Provider-encoded samples: October 20, 2026

Ten-second Big Buck Bunny inputs were encoded through Bitmovin using the JavaScript API SDK 1.284.0. The following measurements describe those outputs separately from the local example above.

| Output sample | Recorded result |
|---|---|
| H.264 and HEVC with AAC in fMP4 HLS/DASH; H.264/AAC joint MP4 | Each segmented video track contained 240 frames over 10 seconds and five 2-second video segments. All concatenated fMP4 tracks decoded completely. |
| VP9 / Opus, WebM DASH | Complete concatenated-track decoding passed; video contained 240 frames over 10 seconds. |
| English WebVTT in H.264 / AAC HLS | Five subtitle segments preserved all four source cues, including a cue crossing a segment boundary and an empty segment. Chrome displayed all four cues during complete playback. The HLS tracks and joint MP4 decoded completely. |
| Local quality measurement of the provider-encoded H.264 / AAC joint MP4 | All 240 consecutive frames had finite VMAF and PSNR scores. Model `vmaf_v0.6.1`; mean VMAF 98.018, mean PSNR 50.763 dB. |

Chrome playback reached the end with 240 decoded video frames for HLS using hls.js 1.6.16 and for both DASH presentations using Shaka Player 5.2.8. It used unchanged downloaded files served locally. For the H.264/HEVC sample, direct FFmpeg reading of the DASH manifest was not qualified; the unchanged files passed concatenated-track decoding and browser playback.

These scores describe one reference/output pair and measurement method. They do not establish a quality target for other content or audio/video synchronization. The October 20 checks did not qualify AV1 output.

### Glossary

| Term | Meaning |
|---|---|
| VOD | Video on Demand. Encoding stored video and audio into a form that can be watched later. |
| Live channel | A unit that retains live-stream settings and history. Broadcasting again creates a new run. |
| Run | One broadcast on a channel. Its encoding, input endpoint, output, and observations are associated with that run. |
| Input / Ingest | Video and audio received by the encoder, from stored media, an external sender, or an existing stream. |
| Rendition | One video or audio output with a particular resolution, bitrate, or other configuration. |
| Ladder | A set of renditions from which the player selects. |
| Codec | A method of compressing and decoding video or audio, such as H.264 or AAC. It is separate from the container. |
| Bitrate | Data per unit of time. bps means bits per second. |
| Frame rate | Video frames per second, expressed in fps. |
| Keyframe / GOP | A frame that can serve as an independent decoding starting point, and the group of video frames containing it. They affect switching and seeking. |
| Sample rate | The number of audio samples per second. 48 kHz means 48,000 samples per second. |
| Container / Muxing | Combining video, audio, and other streams in a format such as TS or MP4, or the output configuration for doing so. |
| Segment | A short media interval retrieved and played in sequence in HLS/DASH. |
| Manifest | An HLS playlist or DASH document describing media locations and relationships between renditions. |
| HLS / DASH | HTTP-based segmented delivery formats that let a player select a suitable quality. |
| fMP4 / CMAF | fMP4 is MP4 divided into fragments. CMAF is a common specification for compatible fragmented media. The GUI may treat them as separate container settings. |
| Audio group | An HLS mechanism linking a separate audio playlist to a video variant. |
| DVR / Timeshift | The available playback window going back from the current live position. |
| Live-to-VOD | Generating VOD manifests from live output after a broadcast. It is separate from an MP4 archive. |
| Heartbeat | Periodic information about encoder input and state. It does not directly confirm viewer playback. |
| Push / Poll | Push is a notification received from another system; Poll is a periodic status request sent by the app. |
| Pseudo-live / Feeder | Sending stored media at real-time speed as a live input, and the process that sends it. GUI sessions loop. |
| Slate | A still image or video inserted into a live stream. Registration is separate from successful insertion and playback. |
| RTMP | A protocol for sending video and audio to a live input, using a URL and stream key. |
| SRT Caller / Listener | The initiating and listening sides of an SRT connection. Match the destination, port, and required encryption settings. |
| Per-Title | Analysis of source media to create resolutions and bitrates suited to its content. |
| VMAF | A video quality metric comparing reference and output. bitovp calculates it with libvmaf. It does not measure audio synchronization. |
| PSNR | A metric calculated from errors between corresponding pixels. Its scale and interpretation differ from VMAF. |
| QC mirror | An unencrypted file output for quality measurement, usually MP4, or WebM for VP9. Its purpose is separate from delivery media. |
| Quality gate | Rules comparing measurements against thresholds to produce a verdict or hold manifest publication. |
| Alignment / Drift | Alignment matches corresponding frames in reference and output. Drift is a change in that correspondence over time. |
| Model / Measurement generation | The model defines quality evaluation conditions; the measurement generation identifies the comparison method. Results from different conditions are not directly comparable. |
| Preset / Template | Reusable encoding settings. Delivery presets also retain checks for output requirements. |
| Credential | Access settings for storage, DRM, input, or an integration. It may include secrets that cannot be displayed after saving. |
| Bucket / Container / Prefix | A storage unit and the beginning of an object name. For example, `encodings/example/` is a prefix grouping output objects. |
| CORS | Permission for a browser to retrieve media from a different origin. |
| DRM | Encryption and license-based playback control. Encryption keys do not belong in plans or public documents. |
| SCTE-35 / ESAM | Signals and integration methods for program or advertisement insertion. Corresponding output settings are also required. |
| Organization | A scope for data and roles within bitovp, selected and managed separately from a Bitmovin organization. |
| VIEWER / OPERATOR / ADMIN | Roles for viewing, encoding operations, and administration. The required role depends on the screen or action. |
| Step history | The processing history of a job or run. Distinguish recorded requests from confirmed provider completion. |

### Screen reference

`[id]` is replaced by the ID of the selected job, channel, or other resource. Access to a screen does not imply permission to use every button. This table shows normal viewing access; check the text and on-screen guidance for permissions to make changes.

| Screen path | Contents | Access requirements |
|---|---|---|
| `/` | Usage dashboard | VIEWER or higher |
| `/vod/jobs` | VOD list | VIEWER or higher |
| `/vod/new` | VOD creation | OPERATOR or higher |
| `/vod/jobs/[id]` | VOD details | VIEWER or higher |
| `/live` | Live list | VIEWER or higher |
| `/live/new` | Live creation | OPERATOR or higher |
| `/live/[id]` | Channel details and run history | VIEWER or higher |
| `/live/feeders` | Pseudo-live session list and creation | VIEWER to view; OPERATOR or higher to create |
| `/live/feeders/[id]` | Sending session details | VIEWER or higher |
| `/qc` | Quality report list and measurement | QC enabled; VIEWER to view; OPERATOR or higher to measure |
| `/qc/[id]` | Quality report details | QC enabled; VIEWER or higher |
| `/qc/compare` | Report comparison | QC enabled; VIEWER or higher |
| `/library` | Content and scene search | VIEWER or higher |
| `/library/[id]` | Content details | VIEWER or higher |
| `/storage` | Storage browsing and inspection | OPERATOR or higher |
| `/presets` | Templates, delivery presets, and samples | VIEWER to view; OPERATOR or higher for actions |
| `/settings` | Language, theme, and settings entry points | VIEWER or higher |
| `/settings/branding` | App name and icon | VIEWER to view; ADMIN to change |
| `/settings/bitmovin` | Bitmovin accounts | VIEWER to view; ADMIN to change |
| `/settings/credentials` | Connections and secrets | VIEWER to view; ADMIN to change |
| `/settings/features` | Optional features | VIEWER to view; ADMIN to change |
| `/settings/player` | Preview playback | VIEWER to view; ADMIN to change |
| `/settings/notifications` | Notifications and delivery history | VIEWER to view; OPERATOR or higher for actions |
| `/settings/webhooks` | Webhook registration and receipts | VIEWER to view; OPERATOR or ADMIN depending on the action |
| `/settings/watch-folders` | Watch folders | VIEWER to view; OPERATOR or higher for actions |
| `/settings/infrastructure` | Cloud Connect and shared resources | VIEWER to view; OPERATOR or ADMIN depending on the action |
| `/settings/live` | Shared Live settings | VIEWER to view; OPERATOR or ADMIN depending on the action |
| `/settings/vmaf` | Quality compute environment | ADMIN |
| `/settings/tokens` | API tokens | ADMIN |
| `/settings/users` | Users and organization members | users mode; ADMIN or higher. Some actions are owner-only |
| `/settings/organizations` | Organization management | users mode; ADMIN screen. Some actions are owner-only |
| `/settings/access-audit` | Access decisions and IP restrictions | users mode; ADMIN |
| `/settings/api-coverage` | API coverage | VIEWER or higher |
| `/settings/reset` | Data reset | ADMIN signed in as a user; API tokens are not accepted |
| `/setup` | First administrator setup | users mode; initial setup available |
| `/login` | Sign-in | Depends on the installation's authentication mode |
| `/change-password` | Change your password | Individual user sign-in |

The compatibility paths `/templates`, `/settings/basic`, `/verification`, and `/verification/[id]` redirect to other screens. They do not need to be used as separate operational screens.

### References

- [Project page and demo](https://kazuhide.github.io/bitovp/)
- [English user guide](../USER-GUIDE.md)
- [Supported features and limits](../BITMOVIN-API-COVERAGE.md)
- [API usage](../API-USAGE.md)
- [Operations, upgrades, and backups](../OPERATIONS.md)
- [Authoring delivery presets](../DELIVERY-PRESET-AUTHORING.md)
- [Source code for the features covered in this guide](https://github.com/kazuhide/bitovp/tree/56f230502efc35ef74e619fdc54eb71afd46f3ec)

bitovp is published under the MIT license.
