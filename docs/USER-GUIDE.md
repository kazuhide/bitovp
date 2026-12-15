# User guide

bitovp is a GUI for Bitmovin VOD and Live encoding. Use the browser to configure
encodings, review the complete plan, start work, and inspect the output.

For the first installation, follow **Installation and first run** in
[English](https://kazuhide.github.io/bitovp/guide/getting-started/) or
[Japanese](https://kazuhide.github.io/bitovp/ja/guide/getting-started/).
The same chapter takes you through the first administrator, Bitmovin API key,
storage connection, and first encoding. If the app is already installed, skip to
its sign-in and connection steps.

Read the complete guide on GitHub Pages in [English](https://kazuhide.github.io/bitovp/guide/)
or [Japanese](https://kazuhide.github.io/bitovp/ja/guide/). Editable sources:
[English](./user-guide/USER-GUIDE.en.md) · [Japanese](./user-guide/USER-GUIDE.ja.md).

| Task | Guide | Main screens |
|---|---|---|
| Install and sign in | [Installation](./user-guide/INSTALLATION.md) | `/setup`, `/login` |
| Connect accounts and storage | [Getting started](./user-guide/GETTING-STARTED.md) | `/settings`, `/storage` |
| Encode a file | [VOD](./user-guide/VOD.md) | `/vod/new`, `/vod/jobs` |
| Review a Per-Title ladder (Japanese) | [Per-Title シミュレーターの計算と設定](./user-guide/PER-TITLE-SIMULATOR.ja.md) | `/vod/new` |
| Broadcast and monitor a live stream | [Live](./user-guide/LIVE.md) | `/live/new`, `/live`, `/live/feeders` |
| Configure HLS and DASH playback descriptions | [Manifest options](./user-guide/MANIFESTS.md) | VOD and Live manifest settings |
| Review usage and video quality | [Quality and monitoring](./user-guide/QUALITY-AND-MONITORING.md) | `/`, `/qc` |
| Inspect banding scores and affected intervals | [Banding measurement](./user-guide/BANDING-QUALITY.md) | VOD quality settings, `/qc` |
| Try local GPU quality measurement | [Experimental GPU processing](./user-guide/GPU-QUALITY.md) | Worker configuration, `/qc` |
| Run NVENC trials and export training data | [Encoding experiments](./user-guide/ENCODING-EXPERIMENTS.md) | `/encoding-experiments` |
| Manage content, presets, and settings | [Library and administration](./user-guide/LIBRARY-AND-ADMIN.md) | `/library`, `/presets`, `/settings` |
| Investigate failures | [Troubleshooting](./user-guide/TROUBLESHOOTING.md) | Job, channel, and report details |
| Understand encoding terms | [Glossary](./user-guide/GLOSSARY.md) | All screens |

## Before starting work

- `VIEWER` can inspect jobs, channels, and reports.
- `OPERATOR` can create and operate encodings and browse storage.
- `ADMIN` also manages account configuration, credentials, users, tokens, and reset.
- Opening a wizard, importing a plan, or copying settings does not start encoding.
- Starting VOD or creating Live can incur charges and write to your output storage.
  Creating Live starts provisioning immediately; it is not a draft-only operation.
- Review input, renditions, output paths, and the plan preview before submission.

Field help is available from the information buttons beside settings. Advanced
parameters use their Bitmovin names so they can be compared with API requests.
See the [glossary](./user-guide/GLOSSARY.md) when a term is unfamiliar.

After submission, check the step history, provider state, actual output, and
playback. A successful HTTP request or a `RUNNING` label alone does not establish
that viewers can watch the stream.
