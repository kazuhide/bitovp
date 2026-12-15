import { execFileSync } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fileQcPlaybackVideo } from "@/app/qc/files/file-qc-shared";
import { renderReviewMedia } from "./file-qc-proxy-media";

// Only synthetic fixtures use the CI AVC adapter. Rendering uses the product
// binary with seekable inherited descriptors, including repeated auditions.
it
	.runIf(process.env.BITOVP_QC_PROXY_FFMPEG_TEST === "1")
	.each(["mov", "mp4", "mxf"])(
	"plays only the selected second track from %s and auditions each source channel",
	async (ext) => {
		const dir = await mkdtemp(join(tmpdir(), "qc-review-fixture-"));
		const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
		try {
			const input = join(dir, `fixture.${ext}`);
			execFileSync(ffmpeg, [
				"-nostdin",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=320x180:rate=25:duration=3",
				"-f",
				"lavfi",
				"-i",
				"anullsrc=r=48000:cl=stereo:d=3",
				"-f",
				"lavfi",
				"-i",
				"aevalsrc=0.2*sin(440*2*PI*t)|0:s=48000:d=3",
				"-map",
				"0:v",
				"-map",
				"1:a",
				"-map",
				"2:a",
				"-c:v",
				ext === "mxf" ? "mpeg2video" : "libx264",
				"-c:a",
				ext === "mp4" ? "aac" : "pcm_s16le",
				input,
			]);
			const parsed = fileQcPlaybackVideo(input, {
				container: { formats: [ext], startMs: 0, durationMs: 3000 },
				video: [
					{
						index: 0,
						codec: ext === "mxf" ? "mpeg2video" : "h264",
						attachedPicture: false,
						width: 320,
						height: 180,
						startMs: 0,
						durationMs: 3000,
					},
				],
				audio: [1, 2].map((index) => ({
					index,
					startMs: 0,
					channels: 2,
					isDolbyE: false,
					skipAudioAnalysis: false,
				})),
			});
			if (!parsed) throw new Error("Invalid fixture");
			expect(parsed.direct).toBe(false);
			const source = await open(input, "r");
			const render = async (channel?: number) => {
				const media = await renderReviewMedia(
					source,
					{ ...parsed, audioStream: 2 },
					new AbortController().signal,
					channel === undefined
						? undefined
						: { audioStream: 2, atMs: 1500, channel },
				);
				try {
					const bytes = Buffer.alloc(media.size);
					expect(
						(await media.file.read(bytes, 0, bytes.length, 0)).bytesRead,
					).toBe(bytes.length);
					return bytes;
				} finally {
					await media.file.close();
				}
			};
			try {
				const path = join(dir, "review.mp4");
				await writeFile(path, await render());
				const peak = (pcm: Buffer) => {
					let max = 0;
					for (let offset = 0; offset < pcm.length; offset += 2)
						max = Math.max(max, Math.abs(pcm.readInt16LE(offset)));
					return max;
				};
				const pcm = execFileSync(ffmpeg, [
					"-v",
					"error",
					"-xerror",
					"-i",
					path,
					"-map",
					"0:a:0",
					"-f",
					"s16le",
					"-",
					"-map",
					"0:v",
					"-f",
					"null",
					"-",
				]);
				expect(peak(pcm)).toBeGreaterThan(1024);
				for (const channel of [0, 1]) {
					const wav = await render(channel);
					expect(wav.byteLength).toBeLessThanOrEqual(1024 ** 2);
					expect(wav.readUInt16LE(22)).toBe(1);
					expect(wav.readUInt32LE(24)).toBe(48000);
					expect(peak(wav.subarray(wav.indexOf("data") + 8)) > 1024).toBe(
						channel === 0,
					);
				}
			} finally {
				await source.close();
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
);
