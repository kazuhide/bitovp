# bitovp

A self-hosted graphical application for configuring and operating Bitmovin VOD
(video on demand) and Live encodings. Build encoding ladders, configure advanced
codec parameters, package HLS/DASH outputs, and inspect each job or live broadcast
from one interface.

The goal is broad coverage of the Bitmovin Encoding API through an approachable
GUI. Complete API coverage is a goal, not a claim about the current release.
The application also includes storage browsing, reusable presets, pseudo-live
file playback, scheduling, slate insertion, and VMAF video-quality measurement.

[Explore the features and screenshots](https://kazuhide.github.io/bitovp/)
([Japanese](https://kazuhide.github.io/bitovp/ja/)),
or [try the interactive demo](https://kazuhide.github.io/bitovp/#/demo)
without an account. The demo uses sample data and simulates job creation in your
browser; it does not run cloud encodings.

## Install and open bitovp

[Choose a CPU evaluation environment](docs/EVALUATION-GUIDE.ja.md) or
[run the local Docker evaluation without host Node.js or pnpm](docs/LOCAL-CPU-DOCKER.ja.md) (Japanese).

For a CPU-only host, set `BITOVP_LOCAL_GPU_ENABLED=false` on both Web and
Worker. Leaving the variable unset keeps the existing GPU behavior.
See the [CPU, GPU and cloud feature matrix (Japanese)](docs/LOCAL-GPU.ja.md).
Create a private VPC and deploy with the [AWS setup guide (Japanese)](docs/AWS-SETUP.ja.md).
See the [AWS evaluation guide (Japanese)](docs/AWS-CPU-EVAL-DEPLOYMENT.ja.md)
for on-demand startup, safe shutdown and S3 Watch Folder configuration.

Start with **Installation and first run**:
[English](https://kazuhide.github.io/bitovp/guide/getting-started/) ·
[日本語](https://kazuhide.github.io/bitovp/ja/guide/getting-started/).
Follow Docker installation, first administrator creation, Bitmovin API key,
storage access, and the first VOD or Live encoding in order.
If your administrator already installed the app, continue with sign-in and
connection settings in that guide.

The default local application address is **http://localhost:3100**.

- [Installation details and alternative local ports](./docs/user-guide/INSTALLATION.md)
- User guide: [English](https://kazuhide.github.io/bitovp/guide/) · [日本語](https://kazuhide.github.io/bitovp/ja/guide/)
- [Configure a VOD encoding](./docs/user-guide/VOD.md)
- [Queue and resume a VOD Work Order](./docs/VOD-WORK-ORDER.md#queue-and-resume-a-batch)
- [Set up Watch folders](./docs/user-guide/LIBRARY-AND-ADMIN.md#watch-folders)
- [Inspect and publish a private video-only HLS or DASH package](./docs/FILE-QC-ABR.md)
- [Configure and monitor Live](./docs/user-guide/LIVE.md)
- [Optional Grafana live dashboard](./deploy/observability/README.md)

You configure Bitmovin accounts and storage credentials in the application.
They are not required to open the application or check its health.

For Content Library clip editing, the [Japanese preview guide](./docs/EDITING-PREVIEW.ja.md)
shows how to configure a GPU-backed local model and start the isolated Docker preview.

## What you can configure

- VOD: fixed and Per-Title ladders, video/audio/subtitles, filters, trimming,
  packaging, HLS/DASH manifests, file export (MP4, MPEG-TS, QuickTime),
  encryption, and quality checks.
- Live: RTMP, redundant RTMP, SRT, Zixi, and HLS pull inputs; output storage and
  delivery; heartbeat monitoring; schedules; slate insertion; Live-to-VOD;
  and optional MP4 archives.
- Operations: multiple organizations and roles, API tokens, storage browsing,
  content library, presets, watch folders, infrastructure, and notifications.
- Quality: local or configured cloud VMAF computation, reports, comparisons,
  and quality gates.

The UI supports English and Japanese. See [supported features and technical
limits](./docs/BITMOVIN-API-COVERAGE.md) for restrictions that affect your plans.
Availability also depends on your Bitmovin account and encoder version.

## Releases

Download a source archive from the [published releases](https://github.com/kazuhide/bitovp/releases) and
follow the installation guide. Release assets include source archives and SHA-256
checksums. The default installation builds locally. Where available,
[verified prebuilt images](./docs/PREBUILT-IMAGES.md) skip the local web and
worker builds.
See the [changelog](./CHANGELOG.md) for released and unreleased changes.

## Installation requirements

Use Docker and **Docker Compose 2.30.0** or newer. Initial database setup also
requires Node.js 24 or newer and the pnpm version pinned in `package.json`.
The [installation guide](./docs/user-guide/INSTALLATION.md)
explains configuration, authentication, database roles, and startup.

Authentication is required by default. There are no default sign-in credentials.
Starting an encoding or creating a live channel can incur provider charges.

For upgrades, follow the [site reopening checklist](./docs/OPERATIONS.md#reopen-a-site-after-an-upgrade).
Review [history retention](./docs/OPERATIONS.md#history-retention) before enabling optional deletion.
For automation alongside the GUI, read [API usage](./docs/API-USAGE.md).

### Compose health and shutdown

Use `docker compose ps` to check Web and Worker. In production, `/api/health`
checks the Web SDK, database and Redis login limits. The worker checks its
queue connections and database on the container's loopback interface.
A draining worker stops answering. Compose gives it 120 seconds
to stop before forced termination. Avoid overriding this with a shorter stop timeout.
Long jobs can still exceed the grace period.

The worker alone mounts the project-scoped `file-qc-scratch` volume. It holds
temporary media, can survive a restart and shares the Docker host's capacity by
default. Monitor free space and protect the volume like the input material.

The worker image sets `FILE_QC_WORKDIR=/file-qc-scratch` as a default. A worker
env file can still select another directory. Keep its existing writable mount
and capacity when upgrading. Drain pending work before migrating scratch storage.

## Development checks

Write the project name as `bitovp` in the console and documentation.
`pnpm test:repo-contracts` checks for former spellings.

Install [actionlint 1.7.12](https://github.com/rhysd/actionlint/releases/tag/v1.7.12)
and [ShellCheck](https://www.shellcheck.net/) for local development checks.
`pnpm check` runs Biome and validates GitHub Actions expressions and shell
steps, including those in the shared setup action. CI uses checksum-pinned
actionlint and the runner's ShellCheck.

Use `pnpm verify:change plan --base <local-base-revision>` to select the fixed
contracts affected by a change and show integration checks that remain pending.
The [change workflow](./docs/verification/change-workflow.md) explains running
them and reading their receipts. The [verification foundation contract](./docs/verification/completion-contract.md)
defines the required CI, defect-detection controls and speed measurements.

## License

[MIT](./LICENSE).
