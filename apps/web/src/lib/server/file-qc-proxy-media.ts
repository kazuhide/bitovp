import "server-only";
import { spawn } from "node:child_process";
import { type FileHandle, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelWindow, MAX_PROXY_BYTES } from "@/lib/file-qc-review-bounds";
import type { PlaybackSource } from "./file-qc-playback";

export const MAX_AUDITION_BYTES = 1024 ** 2;
export type Audition = { audioStream: number; channel: number; atMs: number };

/** Remove the only directory entry before writing the first byte. Even a
 * process crash cannot leave a review copy on disk. The child receives no
 * storage locations and has only its inherited input/output descriptors. */
export async function anonymousReviewFile() {
	const directory = await mkdtemp(join(tmpdir(), "bitovp-review-"));
	let file: FileHandle | undefined;
	try {
		file = await open(join(directory, "media"), "wx+", 0o600);
		await rm(directory, { recursive: true });
		return file;
	} catch (error) {
		await file?.close();
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
}

export function auditionWindow(
	video: PlaybackSource["video"],
	choice: Audition,
) {
	const { audioStream, channel, atMs } = choice;
	const track = video.tracks.find((row) => row.index === audioStream);
	if (
		!track ||
		!Number.isSafeInteger(channel) ||
		channel < 0 ||
		channel >= track.channels
	)
		return null;
	return channelWindow(Math.round(video.durationSec * 1000), atMs);
}

function videoArgs(video: PlaybackSource["video"]) {
	const audio = video.tracks.find((t) => t.index === video.audioStream);
	return [
		"-map",
		`0:${video.index}`,
		...(video.copyVideo
			? ["-c:v", "copy"]
			: [
					// The existing LGPL runtime contains SVT-AV1. This path does
					// not depend on a GPU or a GPL encoder in the Web service.
					"-vf",
					"scale=960:540:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p",
					"-fps_mode",
					"passthrough",
					"-enc_time_base:v",
					"demux",
					"-c:v",
					"libsvtav1",
					"-preset",
					"12",
					"-svtav1-params",
					"lp=2",
					"-crf",
					"32",
					"-g",
					"48",
				]),
		...(audio
			? [
					"-map",
					`0:${audio.index}`,
					"-c:a",
					"aac",
					"-ar",
					"48000",
					"-ac",
					"2",
					"-b:a",
					"160k",
				]
			: ["-an"]),
		"-write_tmcd",
		"0",
		"-f",
		"mp4",
	];
}

export async function renderReviewMedia(
	input: FileHandle,
	video: PlaybackSource["video"],
	signal: AbortSignal,
	audition?: Audition,
) {
	signal.throwIfAborted();
	const interval = audition && auditionWindow(video, audition);
	if (audition && !interval) throw new Error("No such audition");
	const cap = audition ? MAX_AUDITION_BYTES : MAX_PROXY_BYTES;
	const result = await anonymousReviewFile();
	try {
		const args = [
			"-nostdin",
			"-hide_banner",
			"-v",
			"error",
			"-xerror",
			"-max_alloc",
			"134217728",
			"-filter_threads",
			"1",
			"-threads",
			"2",
			// A child shares the inherited source cursor. Subfile explicitly seeks
			// to byte zero, even after a previous decoder finished at EOF.
			"-protocol_whitelist",
			"subfile,fd",
			"-fd",
			"3",
			"-f",
			video.demuxer,
			...(interval ? ["-ss", (interval.start / 1000).toFixed(3)] : []),
			"-i",
			"subfile,,start,0,,:fd:",
			"-map_metadata",
			"-1",
			"-map_chapters",
			"-1",
			"-sn",
			"-dn",
			...(interval && audition
				? [
						"-t",
						((interval.end - interval.start) / 1000).toFixed(3),
						"-map",
						`0:${audition.audioStream}`,
						"-vn",
						"-af",
						`pan=mono|c0=c${audition.channel}`,
						"-ar",
						"48000",
						"-c:a",
						"pcm_s16le",
						"-f",
						"wav",
					]
				: videoArgs(video)),
			"-fs",
			String(cap),
			"-fd",
			"4",
			"fd:",
		];
		await new Promise<void>((resolve, reject) => {
			let error = false;
			const processHandle = spawn(process.env.FFMPEG_PATH ?? "ffmpeg", args, {
				stdio: ["ignore", "ignore", "ignore", input.fd, result.fd],
				timeout: audition ? 20_000 : 600_000,
				killSignal: "SIGKILL",
				signal,
				env: {
					NODE_ENV: process.env.NODE_ENV,
					PATH: process.env.PATH,
					LANG: "C",
				},
			});
			processHandle.once("error", () => {
				error = true;
			});
			// Wait for close even on an abort, before reusing the input cursor.
			processHandle.once("close", (code) => {
				if (error || code !== 0 || signal.aborted)
					reject(new Error("Review conversion failed"));
				else resolve();
			});
		});
		const { size } = await result.stat();
		if (size <= (audition ? 80 : 128) || size >= cap)
			throw new Error("Invalid review size");
		return { file: result, size };
	} catch (error) {
		await result.close();
		throw error;
	}
}
