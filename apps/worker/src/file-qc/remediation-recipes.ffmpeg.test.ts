import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { qcProfileRulesSchema } from "@bitovp/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { evaluateFileQcSignals } from "./evaluate-signals";
import { ffmpegVersion } from "./ffmpeg-version";
import {
	inspectRemediationDecodedVideo,
	remediationOrders,
} from "./remediation-decoded-video";
import { executeRemediation } from "./remediation-executor";
import {
	buildRemediationCommand,
	buildRemediationLoudnessAnalysis,
	parseRemediationLoudnessStats,
	remediationRecipeSchema,
} from "./remediation-recipes";
import { readRemediationVerification } from "./remediation-verification";
import { scanFileQcSignals } from "./scan";
import { inspectFileQcStructure } from "./structure";

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "ffprobe";
const mediainfo =
	process.env.MEDIAINFO_PATH ?? "/usr/local/bin/bitovp-file-qc-mediainfo";

function present(binary: string, args: string[]) {
	return (
		spawnSync(binary, args, { stdio: "ignore", timeout: 3_000 }).status === 0
	);
}

const haveTools =
	present(ffmpeg, ["-version"]) &&
	present(ffprobe, ["-version"]) &&
	present(mediainfo, ["--Version"]);

function run(args: string[], binary = ffmpeg) {
	const result = spawnSync(binary, args, {
		encoding: "utf8",
		timeout: 15_000,
		maxBuffer: 2 * 1024 * 1024,
	});
	if (result.status !== 0)
		throw new Error(
			result.stderr || result.error?.message || "Media tool failed",
		);
	return result;
}

function packetHashes(path: string, stream: string): string[] {
	const response = run(
		[
			"-v",
			"error",
			"-select_streams",
			stream,
			"-show_packets",
			"-show_data_hash",
			"sha256",
			"-show_entries",
			"packet=data_hash",
			"-of",
			"json",
			path,
		],
		ffprobe,
	);
	const { packets } = JSON.parse(response.stdout) as {
		packets: { data_hash: string }[];
	};
	expect(packets).not.toHaveLength(0);
	return packets.map(({ data_hash }) => data_hash);
}

async function verified(path: string) {
	return { path, structure: await inspectFileQcStructure(path) };
}

describe.skipIf(!haveTools)("File QC remediation with real FFmpeg", () => {
	let version: string;
	beforeAll(async () => {
		version = await ffmpegVersion(ffmpeg);
	});
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "file-qc remediation:"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	function media(name: string, args: string[]) {
		const path = join(root, name);
		execFileSync(
			ffmpeg,
			[
				"-v",
				"error",
				"-nostdin",
				"-n",
				"-filter_threads",
				"1",
				...args,
				"-threads",
				"1",
				path,
			],
			{
				stdio: ["ignore", "ignore", "pipe"],
				timeout: 15_000,
			},
		);
		return path;
	}

	it("measures quiet PCM twice, reaches the target, and copies video packets", async () => {
		const path = media("quiet.mov", [
			"-f",
			"lavfi",
			"-i",
			"testsrc2=s=160x96:r=25:d=4",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:sample_rate=48000:duration=4",
			"-map",
			"0:v",
			"-map",
			"1:a",
			"-af",
			"volume=-12dB",
			"-c:v",
			"libx264",
			"-c:a",
			"pcm_s16le",
		]);
		const first = await verified(path);
		const recipe = remediationRecipeSchema.parse({
			kind: "LOUDNESS_2PASS_NORMALIZE",
		});
		if (recipe.kind !== "LOUDNESS_2PASS_NORMALIZE")
			throw new Error("Expected loudness recipe");
		const pass1 = buildRemediationLoudnessAnalysis({ input: first, recipe });
		const stats = parseRemediationLoudnessStats(run(pass1.args).stderr);
		expect(stats.inputI).toBeLessThan(-33);
		const outputPath = join(root, "normalized.mov");
		const pass2 = buildRemediationCommand({
			input: first,
			recipe,
			outputPath,
			loudnessStats: stats,
		});
		expect(run(pass2.args).stdout).toContain("progress=end");
		const output = await verified(outputPath);
		const corrected = parseRemediationLoudnessStats(
			run(buildRemediationLoudnessAnalysis({ input: output, recipe }).args)
				.stderr,
		);
		expect(Math.abs(corrected.inputI - recipe.targetLufs)).toBeLessThan(0.25);
		expect(corrected.inputTruePeak).toBeLessThanOrEqual(recipe.truePeakDbtp);
		expect(output.structure.audio[0]).toMatchObject({
			sampleRate: 48_000,
			bitDepth: 24,
		});
		expect(packetHashes(outputPath, "v:0")).toEqual(packetHashes(path, "v:0"));
	});

	it("requires observed 3:2 cadence before reversing hard telecine", async () => {
		const film = await verified(
			media("film.mov", [
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=160x96:r=24000/1001:d=2.002",
				"-c:v",
				"libx264",
			]),
		);
		const reference = await scanFileQcSignals({
			ffmpegVersion: version,
			inputPath: film.path,
			scratchDir: root,
			structure: film.structure,
			captureTimeline: true,
		});
		expect(reference.timeline).toMatchObject({ frameCount: 48 });
		const telecinedPath = join(root, "telecined.mov");
		run(
			buildRemediationCommand({
				input: film,
				outputPath: telecinedPath,
				recipe: { kind: "HARD_TELECINE" },
			}).args,
		);
		const telecined = await verified(telecinedPath);
		const decoded = await inspectRemediationDecodedVideo({
			path: telecinedPath,
			streamIndex: 0,
			ffprobePath: ffprobe,
			idleTimeoutMs: 10_000,
		});
		expect(decoded.scanOrder).toBe("TFF");
		expect(
			telecined.structure.video[0]?.ffprobeScanOrder ?? decoded.scanOrder,
		).toBe("TFF");
		expect(telecined.structure.video[0]).toMatchObject({
			frameRate: { num: 30_000, den: 1001 },
			declaredFrameCount: 60,
		});
		const nativeNtsc = await verified(
			media("native-ntsc.mov", [
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=96x64:r=30000/1001:d=2.002",
				"-c:v",
				"libx264",
				"-qp",
				"0",
				"-video_track_timescale",
				"60000",
			]),
		);
		const nativeFrames = packetHashes(nativeNtsc.path, "v:0");
		await expect(
			executeRemediation({
				input: nativeNtsc,
				recipes: [{ kind: "INVERSE_TELECINE", order: "tff" }],
				scratchDir: root,
				async consume() {
					throw new Error("Ordinary 29.97p must never render");
				},
			}),
		).rejects.toThrow("verified 3:2 cadence");
		expect(packetHashes(nativeNtsc.path, "v:0")).toEqual(nativeFrames);

		for (const [order, firstField] of [
			["tff", "top"],
			["bff", "bottom"],
		] as const) {
			// Lossless encoding retains the pixels of deliberately repeated fields.
			const input = await verified(
				media(`lossless-${order}.mov`, [
					"-f",
					"lavfi",
					"-i",
					// Exercise the same cadence above the GPU minimum frame size.
					"testsrc2=s=160x96:r=24000/1001:d=2.002",
					"-vf",
					`telecine=pattern=23:first_field=${firstField},setfield=${order}`,
					"-c:v",
					"libx264",
					"-qp",
					"0",
					"-flags",
					"+ilme+ildct",
					"-x264-params",
					`${order}=1`,
					"-video_track_timescale",
					"60000",
				]),
			);
			const wrongOrder = order === "tff" ? "bff" : "tff";
			await expect(
				executeRemediation({
					input,
					recipes: [{ kind: "INVERSE_TELECINE", order: wrongOrder }],
					scratchDir: root,
					async consume() {
						throw new Error("Wrong field order must never render");
					},
				}),
			).rejects.toThrow("verified 3:2 cadence");
			const recipes = [{ kind: "INVERSE_TELECINE", order }] as const;
			const { receipt } = await executeRemediation({
				input,
				recipes,
				scratchDir: root,
				async consume({ path, structure, receipt }) {
					expect(new Set(remediationOrders(structure.video[0]))).toEqual(
						new Set(["PROGRESSIVE"]),
					);
					expect(structure.video[0]).toMatchObject({
						frameRate: { num: 24_000, den: 1001 },
						declaredFrameCount: 48,
					});
					const signal = new AbortController().signal;
					const output = await scanFileQcSignals({
						ffmpegVersion: version,
						inputPath: path,
						scratchDir: root,
						structure,
						captureTimeline: true,
						signal,
					});
					expect(output.timeline).toMatchObject({ frameCount: 48 });
					const verification: Parameters<typeof evaluateFileQcSignals>[0] = {
						structure,
						analysis: output.analysis,
						observedVideoTimeline: output.timeline,
						direction: "OUTPUT",
						requiresSignals: true,
						requiresMeasuredLoudness: true,
						remediation: readRemediationVerification(recipes, receipt),
						profile: qcProfileRulesSchema.parse({
							formatVersion: 1,
							standardProfile: "STANDARD_FULL_GUARD",
						}),
						artifactConstraints: [],
						signal,
					};
					const independent = await evaluateFileQcSignals(verification);
					expect(independent.findings).not.toContainEqual(
						expect.objectContaining({ ruleId: "REMEDIATION_CADENCE_MISMATCH" }),
					);
					const inherited = await evaluateFileQcSignals({
						...verification,
						referenceRequested: true,
						referenceVideoTimeline: reference.timeline,
					});
					// The matching reference adds no finding. Retain all independent
					// findings, including those from signal-based field-order detection.
					expect(inherited.findings).toEqual(independent.findings);
					expect(inherited.verdict).toBe(independent.verdict);
				},
			});
			expect(receipt.steps[0]?.telecineEvidence).toEqual({
				order,
				pattern: "23",
				startFrame: 0,
				sourceFrameCount: 60,
			});
		}
	}, 30_000);

	it("centers pillarbox bars, refuses overwrite, and normalizes raw AVI to intra 10-bit", async () => {
		const original = await verified(
			media("white.mov", [
				"-f",
				"lavfi",
				"-i",
				"color=white:s=128x96:r=25:d=1",
				"-c:v",
				"libx264",
			]),
		);
		const borderedPath = join(root, "bordered.mov");
		const pad = buildRemediationCommand({
			input: original,
			outputPath: borderedPath,
			recipe: { kind: "PILLARBOX_SCALE_PAD", width: 192, height: 108 },
		});
		run(pad.args);
		const bordered = await verified(borderedPath);
		expect(bordered.structure.video[0]).toMatchObject({
			width: 192,
			height: 108,
			sampleAspectRatio: { num: 1, den: 1 },
		});
		// Decode the artwork rather than trusting the estimator under test.
		const gray = execFileSync(
			ffmpeg,
			[
				"-nostdin",
				"-v",
				"error",
				"-i",
				borderedPath,
				"-frames:v",
				"1",
				"-pix_fmt",
				"gray",
				"-f",
				"rawvideo",
				"pipe:1",
			],
			{ timeout: 15000 },
		);
		expect(gray).toHaveLength(192 * 108);
		expect(
			gray.every((value, index) => {
				const x = index % 192;
				return x >= 24 && x < 168 ? value > 192 : value < 64;
			}),
		).toBe(true);
		const before = await readFile(borderedPath);
		const duplicate = spawnSync(ffmpeg, pad.args, {
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(duplicate.stderr).toMatch(/exists|overwrit/iu);
		expect(duplicate.stdout).not.toContain("progress=end");
		expect(await readFile(borderedPath)).toEqual(before);

		const raw = await verified(
			media("raw.avi", [
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=160x96:r=25:d=1",
				"-c:v",
				"rawvideo",
				"-pix_fmt",
				"uyvy422",
			]),
		);
		const { result: frames } = await executeRemediation({
			input: raw,
			recipes: [
				{ kind: "NORMALIZE_INTERMEDIATE_CODEC", codec: "H264_INTRA_10BIT" },
			],
			scratchDir: root,
			async consume({ path, structure }) {
				expect(structure.video[0]).toMatchObject({
					codec: "h264",
					pixelFormat: "yuv422p10le",
					declaredFrameCount: 25,
				});
				return run(
					[
						"-v",
						"error",
						"-select_streams",
						"v:0",
						"-show_frames",
						"-show_entries",
						"frame=key_frame",
						"-of",
						"json",
						path,
					],
					ffprobe,
				);
			},
		});
		expect(
			(JSON.parse(frames.stdout) as { frames: { key_frame: number }[] }).frames,
		).toMatchObject(Array.from({ length: 25 }, () => ({ key_frame: 1 })));
	});

	it("replaces timecode and selects original audio packets without re-encoding", async () => {
		const destination = await verified(
			media("destination.mov", [
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=160x96:r=30000/1001:d=1.001",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=220:sample_rate=48000:duration=1.001",
				"-map",
				"0:v",
				"-map",
				"1:a",
				"-timecode",
				"01:00:00;00",
				"-c:v",
				"libx264",
				"-c:a",
				"pcm_s16le",
			]),
		);
		const tcPath = join(root, "new-tc.mov");
		run(
			buildRemediationCommand({
				input: destination,
				outputPath: tcPath,
				recipe: { kind: "REMUX_TIMECODE", timecode: "02:01:00;02" },
			}).args,
		);
		const updated = await verified(tcPath);
		expect(
			updated.structure.timecode.ffprobeTracks.map(({ first }) => first),
		).toEqual(["02:01:00;02", "02:01:00;02"]);
		expect(updated.structure.other).toHaveLength(1);

		const donor = await verified(
			media("donor.mov", [
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=330:sample_rate=48000:duration=1.001",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=660:sample_rate=48000:duration=1.001",
				"-map",
				"0:a",
				"-map",
				"1:a",
				"-c:a:0",
				"pcm_s16le",
				"-c:a:1",
				"pcm_s24le",
			]),
		);
		const rewrappedPath = join(root, "rewrapped.mov");
		run(
			buildRemediationCommand({
				input: updated,
				audioSource: donor,
				outputPath: rewrappedPath,
				recipe: { kind: "REMUX_AUDIO_PASSTHROUGH", audioStreamIndexes: [1] },
			}).args,
		);
		const rewrapped = await verified(rewrappedPath);
		expect(rewrapped.structure.audio).toHaveLength(1);
		expect(rewrapped.structure.audio[0]).toMatchObject({
			codec: "pcm_s24le",
			bitDepth: 24,
		});
		expect(packetHashes(rewrappedPath, "a:0")).toEqual(
			packetHashes(donor.path, "a:1"),
		);
		expect(packetHashes(rewrappedPath, "v:0")).toEqual(
			packetHashes(destination.path, "v:0"),
		);
		expect(
			rewrapped.structure.timecode.ffprobeTracks.map(({ first }) => first),
		).toEqual(["02:01:00;02", "02:01:00;02"]);
	});
});
