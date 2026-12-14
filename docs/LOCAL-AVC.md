# Local AVC hardware on Linux

The Linux worker selects `h264_nvenc` by default. Both the source and
customer Compose stacks start without GPU access. Select a device explicitly
for local AVC jobs using the [customer launcher](#verified-customer-images)
or a [source overlay](#select-one-source-overlay). For systemd deployments,
follow the [native instructions](#native-worker). The editing preview stack
has its own deployment procedure.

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

## Verified customer images

First [verify the signed image pair](PREBUILT-IMAGES.md#customer-context) for
the target Docker daemon. Keep those exact `CUSTOMER_WEB_IMAGE` and
`CUSTOMER_WORKER_IMAGE` digest references in the private application file.
The launcher accepts a single device selector before the Compose command.
It adds a fixed worker-only overlay with no builds, image substitutions,
host directory mounts or changes to migration access.

Use Bash in the matching release checkout. Set `CUSTOMER_NAME`,
`APP_ENV_FILE` and `MIGRATION_ENV_FILE` to the existing customer identifier
and separate private file paths. Choose **one** of the following arrays.
Replace the example ID or node and group with the values on the Docker
host. The [NVIDIA](#nvidia) and [AMD](#amd-through-va-api) sections below
describe the driver and device checks.

```bash
# NVIDIA device index or full GPU UUID
customer_hardware=(--nvenc 0)
```

```bash
# AMD render node and its non-root numeric group on the Docker host
customer_hardware=(--vaapi /dev/dri/renderD128 107)
```

Use that selection for each operation, including upgrades and restarts.
Keep GPU selection out of the private env files. The launcher clears
inherited Compose settings and does not accept arbitrary Compose files.

```bash
bitovp_customer_avc() {
  bash scripts/customer-compose.sh "${CUSTOMER_NAME:?}" "${APP_ENV_FILE:?}" \
    "${MIGRATION_ENV_FILE:?}" "${customer_hardware[@]}" "$@"
}
bitovp_customer_avc config --quiet &&
bitovp_customer_avc run --rm --no-deps -T worker node /app/scripts/qualify-local-avc.mjs
```

Expect 25 decoded H.264 frames for each synthetic plan. Stop on a failure
and check the selected driver and worker device permissions. After the
[upgrade checks](OPERATIONS.md#upgrades), start with
`bitovp_customer_avc up -d --no-build`. The original launcher invocation
without a device selector still grants no GPU. Omitting the selector on a
subsequent `up` can therefore remove worker device access.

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

The shared Linux worker image includes the VA-API loader and Debian's
`mesa-va-drivers`. The AMD overlay selects `radeonsi` and leaves the worker
image and non-root user unchanged.
Check that this version of Mesa supports the adapter and the requested
encoding modes. File QC hardware remediation on VA-API currently accepts
progressive 8-bit 4:2:0 without an intra-only requirement.

## Verify the source candidate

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

### Running the native media suite

The native service launcher runs `node scripts/qualify-local-avc.mjs --check-runtime`
before the worker accepts jobs. Run this check as the service user with its
environment before upgrading. It verifies the local pair, filters and configured
File QC and VMAF aliases without encoding a frame. Use absolute tool paths.
For an unset path, startup rejects relative or empty search directories before
the selected program on `PATH`. Stale or non-executable overrides fail startup.
Keep the previous application and tools together for rollback.

The standalone device check accepts native executables with matching
revision and configure flags. Point it directly at the installed pair.
The test adapter and shell wrappers are rejected even through symlinks.

The broader `pnpm test:native-media` suite also authors synthetic AVC inputs.
Use the isolated `scripts/test-only/install.sh` setup from the native CI job
in a disposable test directory with the distribution fixture encoder.
Prepend the adapter's directory to `PATH` and keep `FFMPEG_PATH` unset.
For hardware testing set `BITOVP_TEST_AVC_MODE=hardware` and select the device.
Only the explicitly authored software inputs use the fixture encoder then.
The full suite needs a device that can encode the broadcast profiles too.
The default `headless` mode simulates NVIDIA encoding and cannot certify a GPU.
