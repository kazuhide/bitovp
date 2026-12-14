# Local AVC hardware on Linux

The Linux worker selects `h264_nvenc` by default. The base Compose file
does not grant device access. Use one of the overlays below for a
[source installation](user-guide/INSTALLATION.md) that runs local AVC jobs.
Use the [native instructions](#native-worker) for a systemd deployment.
The customer image launcher and editing preview stack have separate
manifests and do not accept these overlays.

The worker encodes live feeds, slates, previews, prepared inputs, library
exports and eligible File QC remedies. If the requested device or profile
cannot be used, the operation fails. It does not fall back to another local
encoder or submit work to a paid service. Bitmovin encoding remains available
through its normal workflow.

The web service uses ffprobe and stream copy for MoQ archives. Slate
normalization runs on the worker. The overlays grant the worker one GPU and
leave the web, database, migration, Redis and ingress services unchanged.
AVC selection is independent of the VMAF scoring backend and of any local
semantic gateway.

## Select one source overlay

Use Docker Compose 2.30 or later. Run the commands from the source root in
one shell after preparing the normal private environment files. Leave
`BITOVP_AVC_ENCODER` and `BITOVP_VAAPI_DEVICE` out of shared Compose env
files. The overlay sets these variables on the worker.

### NVIDIA

The Linux host must have a working video encoder, a compatible NVIDIA
driver and the NVIDIA Container Toolkit configured for Docker. Choose the
host device by index or GPU UUID. The overlay requests its compute, video
and utility capabilities. The default device is 0.

```sh
export BITOVP_NVENC_DEVICE_ID=0
export BITOVP_AVC_OVERLAY=deploy/local-avc/compose.nvenc.yaml
```

### AMD through VA-API

Choose the render node that belongs to the intended AMD adapter. The
example uses `renderD128`. Check the vendor and PCI device, then set the
actual node number. Compose passes through this node with read and write
access and adds its numeric group to the non-root worker.

```sh
for node in /sys/class/drm/renderD*; do
  printf '%s %s %s\n' "$node" "$(cat "$node/device/vendor")" "$(readlink -f "$node/device")"
done
export BITOVP_VAAPI_RENDER_INDEX=128
render_node="/dev/dri/renderD$BITOVP_VAAPI_RENDER_INDEX"
test -c "$render_node" &&
test "$(cat "/sys/class/drm/renderD$BITOVP_VAAPI_RENDER_INDEX/device/vendor")" = 0x1002 &&
BITOVP_VAAPI_RENDER_GID=$(stat -c '%g' "$render_node") &&
export BITOVP_VAAPI_RENDER_GID &&
export BITOVP_AVC_OVERLAY=deploy/local-avc/compose.vaapi.yaml
```

The shared FFmpeg build includes the VA-API loader. The AMD overlay adds
Debian's `mesa-va-drivers` and selects `radeonsi`. The base source stack
builds `migrate` and `worker` from identical inputs, so the overlay extends
the `migrate` **image** before the web build copies the media executables
from the worker. The migration process and its runtime credentials are not
part of that build. The layer runs as `node` after package installation.
Check that this version of Mesa supports the adapter and the requested
encoding modes. File QC hardware remediation on VA-API currently accepts
progressive 8-bit 4:2:0 without an intra-only requirement.

## Verify the candidate

Retain the same project name and overlay for subsequent Compose operations.
Use the [upgrade procedure](OPERATIONS.md#upgrades) for existing deployments.
This example validates configuration without displaying the resolved
environment, then builds the candidate images.

```sh
bitovp_gpu_compose() {
  docker compose -f docker-compose.yml -f "${BITOVP_AVC_OVERLAY:?Select one overlay}" "$@"
}
GIT_COMMIT=$(node scripts/source-revision.mjs) &&
export GIT_COMMIT &&
bitovp_gpu_compose config --quiet &&
bitovp_gpu_compose build --pull --no-cache migrate worker web
```

Use the product binaries with the live, slate, preview, editing and input
preparation plans. This checks the build flags, licence output and codecs,
encodes synthetic frames in memory and decodes them with ffprobe.

```sh
bitovp_gpu_compose run --rm --no-deps -T \
  -e FFMPEG_PATH=/usr/local/bin/ffmpeg -e FFPROBE_PATH=/usr/local/bin/ffprobe \
  worker node /app/scripts/qualify-local-avc.mjs
```

Expect 25 H.264 frames for each plan. Check the actual delivery formats
separately, especially interlacing, higher bit depths and 4:2:2. If the
smoke test fails, inspect driver compatibility, device permissions and the
worker logs before enabling local AVC jobs. Continue the normal installation
with `bitovp_gpu_compose up -d --no-build` only after qualification.

To verify just the overlay merges, `node --test deploy/local-avc/compose.test.mjs`
uses synthetic settings and `docker compose config` with private environment
file resolution disabled. It needs the Compose CLI and does not run a container.

## Native worker

[Native production updates](../deploy/main/README.md) manage systemd services.
The Compose overlays have no effect there. Configure the worker's runtime
environment and ensure its service account has access to the encoder.

| Device | Worker settings | Runtime requirements |
|---|---|---|
| NVIDIA | `BITOVP_AVC_ENCODER=h264_nvenc` or leave it unset. Unset `BITOVP_VAAPI_DEVICE`. | Compatible driver and access to the selected adapter |
| AMD | `BITOVP_AVC_ENCODER=h264_vaapi` and `BITOVP_VAAPI_DEVICE=/dev/dri/renderD128` using the actual device path | Matching VA-API driver and read/write access to the render node |

Use the [shared build](FFMPEG-BUILD.md) for `FFMPEG_PATH` and `FFPROBE_PATH`.
Check `FILE_QC_BIN_DIR`, `VMAF_FFMPEG_PATH`, `VMAF_HDR_FFMPEG_PATH` and
`VMAF_HDR_FFPROBE_PATH` for stale overrides before claiming a single
installation. File QC also needs the confined MediaInfo launcher.
Run `node scripts/qualify-local-avc.mjs` with Node 24 from the checkout
under the service identity with both paths absolute. Recheck after any
driver or group changes.

## Verification scope

The hardware check uses the configured adapter and fails on an unsupported
plan. It does not qualify broadcast profiles, visual quality, or capacity.
The separate `scripts/test-only` harness lets headless CI create synthetic
AVC fixtures with the distribution FFmpeg and simulate hardware arguments
for application tests. Those temporary images carry a test-only label.
Do not publish them. Standard image builds exclude the harness and contain
no fallback encoder. The software encoder experiments use their own optional
runtime and are outside this installation.
