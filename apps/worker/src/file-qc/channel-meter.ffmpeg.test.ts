import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scanFileQcSignals } from "./scan";
import { normalizeFileQcStructure } from "./structure";

const binary = process.env.FFMPEG_PATH ?? "ffmpeg";
const version = /^ffmpeg version (\S+fileqc\d+\S*)/u.exec(
	spawnSync(binary, ["-version"], { encoding: "utf8", timeout: 3000 }).stdout ??
		"",
)?.[1];
it.skipIf(!version)(
	"captures isolated 5.1 pairs, raw sample peaks, true peak windows, and quiet channels from native FFmpeg",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "channel-meter-"));
		try {
			const path = join(root, "surround.wav");
			execFileSync(
				binary,
				[
					"-nostdin",
					"-v",
					"error",
					"-f",
					"lavfi",
					"-i",
					// A 12 kHz sine with a 45-degree phase offset has intersample
					// peaks above full scale but every 48 kHz sample is below it.
					"aevalsrc=0.1*sin(440*2*PI*t)|-0.1*sin(440*2*PI*t)|1.25*sin(12000*2*PI*t+PI/4)*between(t\\,0.6\\,1.1)|0|0.2*sin(110*2*PI*t)|0.2*sin(110*2*PI*t):s=48000:d=2.25:c=5.1",
					"-c:a",
					"pcm_s16le",
					path,
				],
				{ timeout: 10000 },
			);
			const structure = normalizeFileQcStructure(
				{
					format: { format_name: "wav", duration: "2.25" },
					streams: [
						{
							index: 0,
							codec_type: "audio",
							codec_name: "pcm_s16le",
							channels: 6,
							sample_rate: "48000",
							duration: "2.25",
							channel_layout: "5.1",
						},
					],
				},
				{ media: { track: [{ "@type": "Audio", Format: "PCM" }] } },
			);
			const { analysis, exitCode } = await scanFileQcSignals({
				inputPath: path,
				scratchDir: root,
				structure,
				ffmpegVersion: version ?? "",
				ffmpegPath: binary,
				rules: {
					loudnessTimeSeries: true,
					stereoPhase: true,
					captureScene: true,
				},
			});
			expect(exitCode, JSON.stringify(analysis.processErrors)).toBe(0);
			expect(analysis.completed, JSON.stringify(analysis.processErrors)).toBe(
				true,
			);
			const data = analysis.audio[0]?.channelReview;
			expect(data?.channels).toHaveLength(6);
			expect(data?.channels[2]?.peakEndMs).toBeGreaterThanOrEqual(600);
			expect(data?.channels[2]?.peakEndMs).toBeLessThanOrEqual(1200);
			expect(data?.channels[2]?.peakCentiDbTp).toBe(
				analysis.audio[0]?.loudness?.truePeakCentiDbTp,
			);
			expect(analysis.audio[0]?.channels[2]?.stats.peakCentiDb).toBeLessThan(
				-100,
			);
			expect(data?.channels[2]?.peakCentiDbTp).toBeGreaterThan(150);
			expect(data?.channels[3]?.quietMs).toBe(2200);
			expect(data?.phase[0]?.minimumMilli).toBeLessThan(-970);
			expect(data?.phase[1]?.minimumMilli).toBeGreaterThan(970);
			const wave = analysis.audio[0]?.signedWave;
			expect(wave).toMatchObject({ startMs: 0, endMs: 2250, stepMs: 1000 });
			expect(wave?.columns[3]).toEqual([
				[0, 0],
				[0, 0],
				[0, 0],
			]);
			expect(wave?.columns[2]?.[0]?.[0]).toBeLessThan(-883000);
			expect(wave?.columns[2]?.[0]?.[1]).toBeGreaterThan(883000);
			expect(wave?.columns[2]?.[2]).toEqual([0, 0]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	20000,
);
