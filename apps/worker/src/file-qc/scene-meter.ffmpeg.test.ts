import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { qcProfileRulesSchema } from "@bitovp/core";
import { expect, it } from "vitest";
import { evaluateFileQcSignals } from "./evaluate-signals";
import { scanFileQcSignals } from "./scan";
import { normalizeFileQcStructure } from "./structure";

const binary = process.env.FFMPEG_PATH ?? "ffmpeg";
const version = /^ffmpeg version (\S+fileqc\d+\S*)/u.exec(
	spawnSync(binary, ["-version"], { encoding: "utf8", timeout: 3000 }).stdout ??
		"",
)?.[1];
it.skipIf(!version)(
	"correlates real decoded frames, 100 ms sound and an independent presentation clock",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "scene-meter-"));
		try {
			const path = join(root, "fade.mov");
			execFileSync(
				binary,
				[
					"-nostdin",
					"-v",
					"error",
					"-f",
					"lavfi",
					"-i",
					"testsrc2=s=160x96:r=25:d=12",
					"-f",
					"lavfi",
					"-i",
					"sine=f=400:d=12:r=48000",
					"-vf",
					"fade=t=out:st=2:d=0.75:enable='lt(t,3.5)',fade=t=in:st=3.5:d=0.75:enable='gte(t,3.5)'",
					"-af",
					"volume=0:enable='between(t,6,9)'",
					"-c:v",
					"mpeg4",
					"-q:v",
					"2",
					"-c:a",
					"pcm_s16le",
					path,
				],
				{ timeout: 15000 },
			);
			const structure = normalizeFileQcStructure(
				{
					format: { format_name: "mov", duration: "12" },
					streams: [
						{
							index: 0,
							codec_type: "video",
							codec_name: "mpeg4",
							avg_frame_rate: "25/1",
							width: 160,
							height: 96,
						},
						{
							index: 1,
							codec_type: "audio",
							codec_name: "pcm_s16le",
							channels: 1,
							sample_rate: "48000",
							channel_layout: "mono",
						},
					],
				},
				{
					media: {
						track: [
							{ "@type": "General", Format: "MPEG-4" },
							{ "@type": "Video", FrameRate_Mode: "CFR" },
							{ "@type": "Audio", Format: "PCM" },
						],
					},
				},
			);
			const { analysis, timeline, exitCode } = await scanFileQcSignals({
				inputPath: path,
				scratchDir: root,
				structure,
				ffmpegPath: binary,
				ffmpegVersion: version ?? "",
				captureTimeline: true,
				rules: {
					signalScan: "FULL",
					loudness: true,
					loudnessTimeSeries: true,
					captureScene: true,
					captureAudioClock: true,
				},
			});
			expect(exitCode, JSON.stringify(analysis.processErrors)).toBe(0);
			expect(timeline?.frameCount).toBe(300);
			expect(analysis.video[0]?.lumaMeter?.values.length).toBe(300);
			expect(analysis.video[0]?.motionMeter?.values.length).toBe(300);
			expect(analysis.audio[0]?.soundMeter?.values.length).toBe(120);
			const result = await evaluateFileQcSignals({
				structure,
				analysis,
				observedVideoTimeline: timeline,
				artifactConstraints: [],
				requiresSignals: true,
				direction: "INTAKE",
				profile: qcProfileRulesSchema.parse({
					formatVersion: 1,
					standardProfile: "STANDARD_FULL_GUARD",
				}),
				signal: new AbortController().signal,
			});
			expect(
				result.findings.find((f) => f.ruleId === "VIDEO_BLACK"),
			).toMatchObject({
				severity: "INFO",
				measured: { sceneReview: "CINEMATIC_FADE" },
			});
			expect(
				result.findings.find((f) => f.ruleId === "AUDIO_SILENCE"),
			).toMatchObject({
				severity: "WARN",
				measured: { sceneReview: "PICTURE_SILENCE" },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	30000,
);
