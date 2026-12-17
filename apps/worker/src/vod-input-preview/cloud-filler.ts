import { createHash } from "node:crypto";
import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { MAX_VOD_INPUT_PREPARATION_DURATION_MS } from "@bitovp/core/vod-input-timeline";
import {
	MediaOperationError,
	runMediaProcess,
} from "../library-editing/process";
import {
	VOD_INPUT_PREVIEW_MAX_OUTPUT_BYTES,
	type VodInputMediaDependencies,
} from "./media-profile";

const seedURL = new URL("./fixtures/black-silence.mp4", import.meta.url);
const seedSHA256 =
	"4705f11d76325f6c2f9f29ce3b120947bb8b62a0f19d757e86b99124daf60354";
const seedDurationMs = 12_000;
const sha256 = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

/** Only the pinned black video and local silence enter FFmpeg. No programme input or AVC encoder. */
export async function renderCloudFiller(
	input: Pick<
		VodInputMediaDependencies,
		"ffmpegPath" | "ffprobePath" | "execute" | "signal" | "timeoutMs"
	> & { directory: string },
	durationMs: number,
) {
	if (!isAbsolute(input.directory) || input.directory.includes("\0"))
		throw new MediaOperationError("INVALID_LOCAL_PATH");
	if (
		!Number.isInteger(durationMs) ||
		durationMs % 1000 !== 0 ||
		durationMs < seedDurationMs ||
		durationMs > MAX_VOD_INPUT_PREPARATION_DURATION_MS
	)
		throw new MediaOperationError("TIMELINE_CLOUD_UNSUPPORTED");
	const { signal } = input;
	signal.throwIfAborted();
	if ((await stat(seedURL)).size !== 19_808)
		throw new MediaOperationError("OUTPUT_INVALID");
	const seed = await readFile(seedURL, { signal });
	if (sha256(seed) !== seedSHA256)
		throw new MediaOperationError("OUTPUT_INVALID");
	const path = join(input.directory, "prepared.mp4");
	if (durationMs === seedDurationMs) {
		await writeFile(path, seed, { mode: 0o600, flag: "wx", signal });
		return { path, size: seed.length, sha256: seedSHA256, durationMs };
	}

	const execute = input.execute ?? runMediaProcess;
	const deadline = Date.now() + (input.timeoutMs ?? 180_000);
	const options = () => ({
		signal,
		timeoutMs: Math.max(1, deadline - Date.now()),
		maxOutputBytes: 1024 ** 2,
	});
	const read = ["-protocol_whitelist", "file", "-format_whitelist", "mov"];
	const common = [
		"-v",
		"error",
		"-nostdin",
		"-n",
		"-cpucount",
		"1",
		"-max_alloc",
		"134217728",
		"-filter_threads",
		"1",
		...read,
	];
	const copyVideo = [
		"-map",
		"0:v:0",
		"-map_metadata",
		"-1",
		"-map_chapters",
		"-1",
		"-c:v",
		"copy",
		"-fs",
		String(VOD_INPUT_PREVIEW_MAX_OUTPUT_BYTES),
	];
	const source = join(input.directory, "filler.mp4");
	const video = join(input.directory, "black.mp4");
	await writeFile(source, seed, { mode: 0o600, flag: "wx", signal });
	try {
		// Looping the muxed seed would accumulate AAC priming at every 12 s boundary,
		// even with -an. Loop a video-only copy to preserve the exact 24 fps clock.
		await execute(
			input.ffmpegPath ?? "ffmpeg",
			[...common, "-i", source, ...copyVideo, video],
			options(),
		);
		await execute(
			input.ffmpegPath ?? "ffmpeg",
			[
				...common,
				"-stream_loop",
				String(Math.ceil(durationMs / seedDurationMs) - 1),
				"-i",
				video,
				"-f",
				"lavfi",
				"-i",
				"anullsrc=channel_layout=stereo:sample_rate=48000",
				...copyVideo,
				"-map",
				"1:a:0",
				"-t",
				String(durationMs / 1000),
				"-c:a",
				"aac",
				"-b:a",
				"192k",
				"-ar",
				"48000",
				"-ac",
				"2",
				"-threads",
				"1",
				"-movflags",
				"+faststart",
				path,
			],
			options(),
		);
		const size = (await stat(path)).size;
		if (size < 1 || size >= VOD_INPUT_PREVIEW_MAX_OUTPUT_BYTES)
			throw new MediaOperationError("OUTPUT_LIMIT");
		const probe = await execute(
			input.ffprobePath ?? "ffprobe",
			[
				"-v",
				"error",
				...read,
				"-i",
				path,
				"-show_entries",
				"stream=codec_name,nb_frames,avg_frame_rate,duration",
				"-of",
				"json",
			],
			options(),
		);
		const { streams } = JSON.parse(probe.stdout);
		if (
			!Array.isArray(streams) ||
			streams.length !== 2 ||
			streams[0]?.codec_name !== "h264" ||
			streams[0].avg_frame_rate !== "24/1" ||
			Number(streams[0].nb_frames) !== (durationMs / 1000) * 24 ||
			streams[1]?.codec_name !== "aac" ||
			streams.some((stream) => Number(stream.duration) * 1000 !== durationMs)
		)
			throw new MediaOperationError("OUTPUT_INVALID");
		await chmod(path, 0o600);
		return {
			path,
			size,
			sha256: sha256(await readFile(path, { signal })),
			durationMs,
		};
	} finally {
		await Promise.all([source, video].map((file) => rm(file, { force: true })));
	}
}
