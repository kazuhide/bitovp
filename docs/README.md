# Documentation

Start with **Installation and first run**:
[English](https://kazuhide.github.io/bitovp/guide/getting-started/) ·
[日本語](https://kazuhide.github.io/bitovp/ja/guide/getting-started/).
It covers installation, the first administrator, Bitmovin and storage connections,
and the first encoding. Use the [user guide](./USER-GUIDE.md) for other tasks.

| Guide | Purpose |
|---|---|
| [CPU evaluation options (Japanese)](./EVALUATION-GUIDE.ja.md) | Choose a local PC, LAN or AWS environment and run a first evaluation |
| [Local CPU evaluation with Docker (Japanese)](./LOCAL-CPU-DOCKER.ja.md) | Start on one PC, receive signed webhooks, share over HTTPS and stop safely |
| User guide: [English](https://kazuhide.github.io/bitovp/guide/) · [Japanese](https://kazuhide.github.io/bitovp/ja/guide/) | Complete workflows, settings, and screenshots |
| [API usage](./API-USAGE.md) | Authentication and machine-client workflows |
| [Local NVIDIA encoding experiments](./user-guide/ENCODING-EXPERIMENTS.md) | Repeat NVENC trials, measure CUDA VMAF, and select a setting with Lean |
| [Supported features and limits](./BITMOVIN-API-COVERAGE.md) | Capabilities and technical restrictions that affect configuration |
| [HDR quality measurement](./HDR-QC.md) | Eligible HDR outputs, VMAF and banding protocols, and report provenance |
| [Operations](./OPERATIONS.md) | Deployment, backup, upgrades, and cleanup |
| [Deploy from main](../deploy/main/README.md) | Configure production updates or retire a previous dev installation |
| [MediaPackage v2 CMAF relay](./MEDIAPACKAGE-CMAF-RELAY.md) | Forward a Bitmovin Live Media Ingest output to a MediaPackage channel |
| [FFmpeg build record](./FFMPEG-BUILD.md) | Sources, commands, logs, and checks of the FFmpeg that the worker image compiles |
| [Database upgrades](./DATABASE-UPGRADES.md) | Checks and maintenance steps for affected existing databases |
| [Delivery preset authoring](./DELIVERY-PRESET-AUTHORING.md) | Importing reusable delivery requirements |
| [Verification prerequisites](./VERIFY-ENVIRONMENT.md) | Resolve missing resources when using optional verification tools |
| [Native editing preflight (Japanese)](./NATIVE-FEATURE-PREFLIGHT.ja.md) | Verify clip-generation dependencies and actual service permissions before analysis or deployment |

## Clip editing research

- [Font selection and verification (Japanese)](./research/CONTENT-EDITING-FONTS.ja.md)
- [Evaluation procedure and fixtures (Japanese)](./research/CONTENT-EDITING-EVALUATION.ja.md)
