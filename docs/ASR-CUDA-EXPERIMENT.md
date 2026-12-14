# Opt-in CUDA transcription

Content Library supports CUDA on standalone `TRANSCRIBE` tasks and whole-source `LOCAL_STORY` drafts. Requests opt in with `parameters.asrBackend: "cuda"`. Omitting it keeps CPU execution, including when the worker has a CUDA executable.

## Prepare the executable

Use an isolated Linux worker with an NVIDIA GPU and a matching CUDA toolkit. Build Whisper 1.9.5 from the same archive and with the same quality patch as the [worker image](../Dockerfile). The toolkit and device can be selected according to the documented [Whisper CUDA build options](https://github.com/ggml-org/whisper.cpp/blob/d1be6fde11ac6e0407606b4e42fe72d34add8037/README.md#nvidia-gpu-support). Run the following from the bitovp repository root. Set `BITOVP_ASR_CUDA_ARCH` to the CMake architecture for the test device.

```sh
bitovp_asr_source=$(rtk proxy mktemp -d)
rtk proxy curl -fL https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/d1be6fde11ac6e0407606b4e42fe72d34add8037 -o "$bitovp_asr_source/whisper.tgz"
rtk proxy sha256sum "$bitovp_asr_source/whisper.tgz"
```

Check that the archive SHA-256 is `645445da884df6dbd52b30f82d7be7c01d1767c938714e477e786b88d529e9f4` before extracting.

```sh
rtk proxy tar -xzf "$bitovp_asr_source/whisper.tgz" -C "$bitovp_asr_source" --strip-components=1
rtk proxy patch --directory="$bitovp_asr_source" -p1 --fuzz=0 < apps/worker/native/whisper-cli-quality.patch
rtk proxy python3 apps/worker/scripts/test-whisper-cli-quality.py "$bitovp_asr_source/examples/cli/cli.cpp"
rtk proxy cmake -S "$bitovp_asr_source" -B "$bitovp_asr_source/build" \
  -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_IS_DEV=OFF -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=OFF -DGGML_METAL=OFF -DGGML_BLAS=OFF -DGGML_OPENMP=OFF \
  -DWHISPER_COREML=OFF -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="$BITOVP_ASR_CUDA_ARCH"
rtk proxy cmake --build "$bitovp_asr_source/build" --target whisper-cli -j2
rtk proxy sha256sum "$bitovp_asr_source/build/bin/whisper-cli"
```

Set `WHISPER_CUDA_CLI_SHA256` to the executable's digest on Web and Worker, and set `WHISPER_CUDA_CLI_PATH` to its absolute path on Worker. Install the verified executable at a location writable only by the operator. Submit a fresh request key for each measurement. Standalone CUDA trials run fresh across request keys. They remain ineligible as external generation dependencies.

The request is tied to the configured executable digest. The worker checks a private executable copy and runs both the version check and recognition from those bytes. Use a build that resolves its CUDA libraries when the executable is copied to a temporary directory. The worker retains the same ASR and VAD model verification and quality admission and requires CUDA initialization during the native ASR call. The result records the binary digest and device. The device is `null` for silent PCM that skips the decoder.

CUDA speech tasks wait for a worker whose executable and Whisper model digests both match the request. This also applies when reclaiming expired leases. A worker with the matching CUDA executable and no ASR model can still process a confirmed video-only story. Any worker can handle cancellation. The temporary directory used by the worker and the benchmark must allow execution. If the default location is mounted with `noexec`, set `TMPDIR` for each process to a private directory on a filesystem that permits execution.

## Generate a whole-source story

In Content Library, open **Caption, framing and scene settings** on a story-led project and select **Transcribe with CUDA**. The checkbox starts unchecked and appears when local editing is available, the web server has a valid executable digest and the source is eligible for whole-source transcription. The setting indicates configuration. A matching worker must still claim the task. For audio-bearing CUDA drafts, the generation preflight checks the pinned CUDA executable on a private copy. A separate CPU executable is optional on a dedicated CUDA worker. The general CPU diagnostics still check the CPU executable.

Keep a CPU-capable worker on any queue that accepts default transcription or audio-bearing drafts. A worker with a configured CUDA runtime checks for an executable at `WHISPER_CLI_PATH` (default `whisper-cli` on its search path) before taking CPU speech work. With no such command, it leaves queued requests and expired leases for a CPU worker. Both CPU-only and mixed workers leave CPU speech jobs pinned to different Whisper weights for a matching worker, including expired leases. During a model rotation, keep a worker with the previous weights until its queue drains.

Workers can still handle cancellations, drafts without speech processing and confirmed video-only drafts without a CPU decoder. For a local story, any configured Whisper model must match the request even when the source has no audio. Each generation still runs the required native checks.

If the server rejects CUDA creation with `ASR_CUDA_NOT_CONFIGURED` after preparing the source, the form keeps the prepared media and CUDA selection. Restore the configuration or explicitly uncheck CUDA before retrying. The form rechecks the association and submits a new generation request against the same media. When the outcome is unknown, retrying reuses the original request key and settings.

For API clients, use the authenticated `POST /api/library/media-tasks` endpoint with the usual local-story permissions and model configuration. Supply a fresh request key and matching media, analysis and content UUIDs in place of the example values. The server supplies the executable digest. Clients cannot supply a binary path or proof.

```json
{
  "kind": "GENERATE",
  "requestKey": "10000000-0000-4000-8000-000000000001",
  "mediaVersionId": "20000000-0000-4000-8000-000000000002",
  "analysisRevisionId": "30000000-0000-4000-8000-000000000003",
  "parameters": {
    "contentId": "40000000-0000-4000-8000-000000000004",
    "policy": "LOCAL_STORY",
    "renderMode": "DRAFT",
    "targetDurationFrames": 900,
    "language": "ja",
    "asrBackend": "cuda"
  }
}
```

Leave out `storySceneId`, `storyWorkflowVersion` and `transcriptionTaskId`. The story engine transcribes the source itself and reuses those segments for generated captions. If the source has audio and recognition fails, the draft fails. If preparation reveals a video-only source, the worker keeps the no-audio result without requiring an installed ASR model or invoking Whisper.

The worker binds each window and any shorter retries to one executable digest, model, quality policy and source clock. Only complete coverage is saved. The sealed `local-story-transcript-v4` value records the executable digest and observed CUDA device per window. Silent windows record a null device. Replay rejects inconsistent devices, missing evidence and speech attributed to a skipped decoder. A matching complete transcript can serve a new draft. Historical CPU archives retain the v3 format, cache keys and validation.

If the first submission returns `ASR_CUDA_NOT_CONFIGURED`, both forms release the rejected request so you can clear the checkbox and submit again. If the response is lost, keep checking the same request until a receipt arrives. A configuration error from another web replica during recovery leaves the original request key and settings in place. After changing the executable or ASR model digest, create a new request. Retrying the old task with a different digest returns `ASR_CUDA_CONFIGURATION_CHANGED`. To return to CPU, omit `asrBackend` on a new request. Keep a matching CUDA worker until pending CUDA tasks finish or cancel them.

## Compare the same interval without a database

Use the branch workspace with dependencies installed. The harness uses the worker adapter, the same patched executable for both backends and the same authorized prepared media and model file. Set `WHISPER_VAD_MODEL_PATH` as for the worker. Provide a non-silent interval within the media duration.

```sh
rtk proxy pnpm --filter @bitovp/worker exec tsx scripts/benchmark-cuda-asr.ts \
  --cuda-cli /absolute/path/to/whisper-cli --cuda-sha256 "$BITOVP_CUDA_BINARY_SHA" \
  --media /absolute/path/to/prepared.mp4 --media-sha256 "$BITOVP_PREPARED_MEDIA_SHA" \
  --model /absolute/path/to/whisper-model.bin --model-sha256 "$BITOVP_WHISPER_MODEL_SHA" \
  --duration-us 180000000 --language ja --pairs 3
```

The samples include local source and model verification, PCM extraction, native execution and transcript validation. Both backends must produce detected speech intervals and at least one admitted speech segment overlapping an interval before the harness reports a comparison. For the full standalone task time, measure between task creation and saved success as well. The adapter does not include queueing, storage download or database publication. The harness prints hashes and timings. Use `--private-results /new/file.json` to save the actual transcripts locally for comparison against the same reference text and annotated speech boundaries.
