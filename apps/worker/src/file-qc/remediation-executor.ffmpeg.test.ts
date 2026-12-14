import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	access,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remediationOrders } from "./remediation-decoded-video";
import { executeRemediation } from "./remediation-executor";
import { remediationRecipeSchema } from "./remediation-recipes";
import * as scratch from "./scratch";
import { inspectFileQcStructure, normalizeFileQcStructure } from "./structure";

let root: string;
let scratchDir: string;
let source: string;
const sourceBytes = "verified media input";
const renderedBytes = "rendered media output";
const timecodeRecipe = {
	kind: "REMUX_TIMECODE",
	timecode: "01:00:00:00",
} as const;
const fixtureProbe = {
	format: { format_name: "mov", size: String(renderedBytes.length) },
	program_version: { version: "fixture-probe-1.0" },
	streams: [
		{
			index: 0,
			codec_type: "video",
			codec_name: "h264",
			pix_fmt: "yuv420p",
			avg_frame_rate: "25/1",
			r_frame_rate: "25/1",
		},
	],
};
const fixtureMediaInfo = {
	creatingLibrary: { version: "fixture-media-info-1.0" },
	media: { track: [] },
};

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "remediation executor:"));
	scratchDir = join(root, "scratch");
	source = join(root, "verified-input.mov");
	await mkdir(scratchDir);
	await writeFile(source, sourceBytes);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function verifiedInput() {
	return {
		path: source,
		structure: normalizeFileQcStructure(
			{
				...fixtureProbe,
				format: { ...fixtureProbe.format, size: String(sourceBytes.length) },
			},
			fixtureMediaInfo,
		),
	};
}

async function fixtureTools(
	options: {
		progress?: string;
		diagnostics?: string;
		exitCode?: number;
		write?: "normal" | "empty" | "symlink" | "absent";
		activeMarker?: string;
		repeatProgress?: boolean;
		timecode?: boolean;
		intra?: { lastKey: number; lastTop: number };
	} = {},
) {
	const binary = join(root, "fixture-tool");
	const tmcd = {
		index: 1,
		codec_type: "data",
		codec_tag_string: "tmcd",
		tags: { timecode: timecodeRecipe.timecode },
	};
	const renderedProbe = options.intra
		? {
				...fixtureProbe,
				streams: fixtureProbe.streams.map((stream) => ({
					...stream,
					pix_fmt: "yuv422p10le",
					profile: "High 4:2:2 Intra",
					field_order: "tt",
				})),
			}
		: options.timecode === false
			? fixtureProbe
			: { ...fixtureProbe, streams: [...fixtureProbe.streams, tmcd] };
	const program = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "-version") {
  process.stdout.write("ffmpeg version fixture-1.0\\n");
} else if (args[0] === "--Output=JSON") {
  process.stdout.write(${JSON.stringify(JSON.stringify(fixtureMediaInfo))});
} else {
  const options = ${JSON.stringify(options)};
  const output = args.at(-1);
  if (options.write === "symlink") {
    fs.symlinkSync(${JSON.stringify(source)}, output);
  } else if (options.write !== "absent") {
    fs.writeFileSync(output, options.write === "empty" ? "" : ${JSON.stringify(renderedBytes)}, {flag: "wx"});
  }
  if (options.activeMarker) {
    fs.writeFileSync(options.activeMarker, "active");
    setInterval(() => {
      if (options.repeatProgress) {
        process.stdout.write("frame=1\\nout_time_us=40000\\nprogress=continue\\n");
      }
    }, 25);
  } else {
    process.stdout.write(options.progress ?? "out_time_us=1000000\\nprogress=end\\n");
    process.stderr.write(options.diagnostics ?? "[info] fixture render complete\\n");
    process.exitCode = options.exitCode ?? 0;
  }
}
`;
	await writeFile(binary, program, { mode: 0o700 });
	const ffprobePath = join(root, "fixture-ffprobe");
	// Run the probe fixture under the same Linux cap as the actual executable.
	await writeFile(
		ffprobePath,
		`#!/bin/sh
case " $* " in
  *" -show_frames "*)
    cat <<'DECODED_VIDEO'
frame|key_frame=1|pts=0|duration=1|interlaced_frame=1|top_field_first=1
frame|key_frame=${options.intra?.lastKey}|pts=1|duration=1|interlaced_frame=1|top_field_first=${options.intra?.lastTop}
DECODED_VIDEO
    case "$*" in
      *"verified-input.mov") echo 'frame|key_frame=1|pts=2|duration=1|interlaced_frame=1|top_field_first=1' ;;
    esac
    echo 'stream|time_base=1/25'
    exit 0 ;;
esac
cat <<'FILE_QC_PROBE'
${JSON.stringify(renderedProbe)}
FILE_QC_PROBE
`,
		{ mode: 0o700 },
	);
	return { ffmpegPath: binary, ffprobePath, mediaInfoPath: binary };
}

describe("local remediation execution", () => {
	it.each([
		[0, 1, [2], /non-keyframes/],
		[1, 0, [2], /field order differs/],
		[1, 1, [3, null], /changed the source video frame count/],
	] as const)("withholds apparently valid Intra after decoded check (%i, %i, %j)", async (lastKey, lastTop, counts, error) => {
		const input = verifiedInput();
		const video = input.structure.video[0];
		if (!video) throw new Error("Missing fixture video");
		const consume = vi.fn();
		vi.stubEnv("BITOVP_AVC_ENCODER", "h264_nvenc");
		vi.stubEnv("BITOVP_VAAPI_DEVICE", undefined);
		try {
			for (const frames of counts) {
				// The untagged input has three decoded frames and no nb_frames.
				video.declaredFrameCount = frames;
				video.ffprobeScanOrder = frames === null ? null : "TFF";
				await expect(
					executeRemediation({
						input,
						recipes: [
							{
								kind: "NORMALIZE_INTERMEDIATE_CODEC",
								codec: "H264_INTRA_10BIT",
							},
						],
						scratchDir,
						tools: await fixtureTools({ intra: { lastKey, lastTop } }),
						consume,
					}),
				).rejects.toThrow(error);
				expect(consume).not.toHaveBeenCalled();
				expect(await readdir(scratchDir)).toEqual([]);
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("sets a hard render budget before the muxer runs and refuses an oversized result", async () => {
		const tools = await fixtureTools();
		const limiter = join(root, "fixture-limiter");
		const started = join(root, "limit-started");
		await writeFile(
			limiter,
			`#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [limit, core, separator, ffmpeg, ...args] = process.argv.slice(2);
if (limit !== "--fsize=8:8" || core !== "--core=0:0" || separator !== "--") process.exit(2);
writeFileSync(${JSON.stringify(started)}, limit);
process.exitCode = spawnSync(ffmpeg, args, { stdio: "inherit" }).status;
`,
			{ mode: 0o700 },
		);
		const consume = vi.fn();
		const beforeNativeWork = vi.fn(async () => {});
		const options = {
			input: verifiedInput(),
			recipes: [timecodeRecipe],
			scratchDir,
			tools,
			maximumOutputBytes: 8,
			fileSizeLimiterPath: limiter,
			beforeNativeWork,
			consume,
		};
		const budget = vi
			.spyOn(scratch, "readFileQcScratchBudget")
			.mockResolvedValueOnce({
				root: scratchDir,
				availableBytes: 0n,
				maximumBytes: 1024n,
			});
		try {
			await expect(executeRemediation(options)).rejects.toMatchObject({
				code: "FILE_QC_SCRATCH_FULL",
				retry: true,
			});
			expect(beforeNativeWork).not.toHaveBeenCalled();
			await expect(access(started)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			budget.mockRestore();
		}
		await expect(executeRemediation(options)).rejects.toThrow(
			"REMEDIATION_OUTPUT_TOO_LARGE",
		);
		expect(beforeNativeWork).toHaveBeenCalledOnce();
		expect(await readFile(started, "utf8")).toBe("--fsize=8:8");
		expect(consume).not.toHaveBeenCalled();
		expect(await readFile(source, "utf8")).toBe(sourceBytes);
		expect(await readdir(scratchDir)).toEqual([]);
	});

	it("publishes a digest receipt to a consumer and removes only its own scratch", async () => {
		const tools = await fixtureTools();
		const unrelated = join(scratchDir, "step-1.mov");
		await writeFile(unrelated, "existing distinct output");
		let ownedPath = "";
		const { receipt, result } = await executeRemediation({
			input: verifiedInput(),
			recipes: [timecodeRecipe, timecodeRecipe],
			scratchDir,
			tools,
			async consume(output) {
				ownedPath = output.path;
				const directory = dirname(output.path);
				expect((await stat(directory)).mode & 0o777).toBe(0o700);
				expect(await readdir(directory)).toEqual(["step-2.mov"]);
				expect(await readFile(output.path, "utf8")).toBe(renderedBytes);
				expect(output.receipt.size).toBe(renderedBytes.length);
				return "consumed";
			},
		});
		expect(result).toBe("consumed");
		expect(receipt).toMatchObject({
			sha256: createHash("sha256").update(renderedBytes).digest("hex"),
			size: renderedBytes.length,
			algorithmVersion: "file-qc-remediation-v1",
			runtime: {
				ffmpegVersion: "fixture-1.0",
				ffprobeVersion: "fixture-probe-1.0",
				mediaInfoVersion: "fixture-media-info-1.0",
				wallClockMs: expect.any(Number),
			},
			steps: [{ recipe: timecodeRecipe }, { recipe: timecodeRecipe }],
			loudnessTargets: [],
		});
		expect(receipt.steps[0]?.redactedArgv[0]).toContain("-n");
		expect(receipt.steps[0]?.redactedArgv[0]).toContain("<local-output>");
		expect(JSON.stringify(receipt)).not.toContain(root);
		await expect(access(ownedPath)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readdir(scratchDir)).toEqual(["step-1.mov"]);
		expect(await readFile(unrelated, "utf8")).toBe("existing distinct output");
		expect(await readFile(source, "utf8")).toBe(sourceBytes);
	});

	it.each([
		[
			"zero exit without completion",
			{ progress: "out_time_us=100000\nprogress=continue\n" },
			/progress=end/,
		],
		[
			"invalid progress",
			{
				progress: "not a progress record\nout_time_us=1000000\nprogress=end\n",
			},
			/Malformed.*progress/,
		],
		[
			"oversized progress",
			{ progress: `foo=${"x".repeat(513)}\nprogress=end\n` },
			/Malformed.*progress/,
		],
		[
			"unstructured diagnostics",
			{ diagnostics: "not an FFmpeg log line\n" },
			/Malformed.*diagnostics/,
		],
		[
			"fatal diagnostic with zero exit",
			{ diagnostics: "[out#0/mov @ 0xab] [fatal] refused\n" },
			/reported a remediation error/,
		],
		["nonzero exit", { exitCode: 3 }, /did not complete successfully/],
		[
			"empty result",
			{ write: "empty" as const },
			/nonempty regular media file/,
		],
		[
			"symlink result",
			{ write: "symlink" as const },
			/nonempty regular media file/,
		],
		[
			"playable output without the requested timecode track",
			{ timecode: false as const },
			/output timecode track does not match/,
		],
	])("does not deliver %s", async (_title, scenario, message) => {
		const consume = vi.fn(async () => {});
		await expect(
			executeRemediation({
				input: verifiedInput(),
				recipes: [timecodeRecipe],
				scratchDir,
				tools: await fixtureTools(scenario),
				consume,
			}),
		).rejects.toThrow(message);
		expect(consume).not.toHaveBeenCalled();
		expect(await readdir(scratchDir)).toEqual([]);
		expect(await readFile(source, "utf8")).toBe(sourceBytes);
	});

	it("cancels an active render, waits for child closure, and removes partial output", async () => {
		const activeMarker = join(root, "render-started");
		const controller = new AbortController();
		const reason = new Error("Test canceled");
		const consume = vi.fn(async () => {});
		const execution = executeRemediation({
			input: verifiedInput(),
			recipes: [timecodeRecipe],
			scratchDir,
			tools: await fixtureTools({ activeMarker }),
			signal: controller.signal,
			consume,
		}).catch((error: unknown) => error);
		try {
			await vi.waitFor(() => access(activeMarker));
		} finally {
			controller.abort(reason);
		}
		expect(await execution).toBe(reason);
		expect(consume).not.toHaveBeenCalled();
		expect(await readdir(scratchDir)).toEqual([]);
		expect(await readFile(source, "utf8")).toBe(sourceBytes);
	});

	it("times out a stalled renderer despite repeated progress blocks", async () => {
		const activeMarker = join(root, "stalled-render-started");
		const consume = vi.fn(async () => {});
		await expect(
			executeRemediation({
				input: verifiedInput(),
				recipes: [timecodeRecipe],
				scratchDir,
				tools: await fixtureTools({ activeMarker, repeatProgress: true }),
				nativeIdleTimeoutMs: 500,
				consume,
			}),
		).rejects.toThrow("stopped making progress");
		await expect(access(activeMarker)).resolves.toBeUndefined();
		expect(consume).not.toHaveBeenCalled();
		expect(await readdir(scratchDir)).toEqual([]);
		expect(await readFile(source, "utf8")).toBe(sourceBytes);
	});
});

const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const haveTools = [
	[ffmpeg, "-version"],
	[process.env.FFPROBE_PATH ?? "ffprobe", "-version"],
	[
		process.env.MEDIAINFO_PATH ?? "/usr/local/bin/bitovp-file-qc-mediainfo",
		"--Version",
	],
].every(
	([binary, flag]) =>
		binary !== undefined &&
		flag !== undefined &&
		spawnSync(binary, [flag], { stdio: "ignore", timeout: 3_000 }).status === 0,
);

it.skipIf(!haveTools)(
	"runs real loudness and timecode recipes in separate local stages",
	async () => {
		execFileSync(
			ffmpeg,
			[
				"-hide_banner",
				"-v",
				"error",
				"-nostdin",
				"-y",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=s=160x96:r=25:d=2",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:sample_rate=48000:duration=2",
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
				"-threads",
				"1",
				source,
			],
			{ stdio: ["ignore", "ignore", "pipe"], timeout: 15_000 },
		);
		const priorBytes = await readFile(source);
		const input = {
			path: source,
			structure: await inspectFileQcStructure(source),
		};
		const normalize = remediationRecipeSchema.parse({
			kind: "LOUDNESS_2PASS_NORMALIZE",
		});
		const finalLoudness = remediationRecipeSchema.parse({
			kind: "LOUDNESS_2PASS_NORMALIZE",
			targetLufs: -23.25,
			truePeakDbtp: -1.75,
		});
		const { receipt, result } = await executeRemediation({
			input,
			recipes: [normalize, finalLoudness, timecodeRecipe],
			scratchDir,
			async consume({ path, structure }) {
				expect(structure.timecode.ffprobeTracks).toContainEqual({
					index: 0,
					first: timecodeRecipe.timecode,
				});
				expect(structure.audio[0]?.bitDepth).toBe(24);
				return createHash("sha256")
					.update(await readFile(path))
					.digest("hex");
			},
		});
		expect(receipt.sha256).toBe(result);
		expect(receipt.steps[0]?.pass1Stats?.inputI).toBeLessThan(-33);
		expect(receipt.steps[0]?.redactedArgv).toHaveLength(2);
		expect(receipt.steps[1]?.redactedArgv).toHaveLength(2);
		expect(receipt.steps[2]?.redactedArgv).toHaveLength(1);
		expect(receipt.loudnessTargets).toEqual([
			{
				audioOrdinal: 0,
				recipeIndex: 1,
				targetCentiLufs: -2325,
				maximumCentiDbTp: -175,
			},
		]);

		const remuxed = await executeRemediation({
			input,
			audioSource: input,
			recipes: [
				normalize,
				{ kind: "REMUX_AUDIO_PASSTHROUGH", audioStreamIndexes: [1] },
			],
			scratchDir,
			async consume() {},
		});
		expect(remuxed.receipt.loudnessTargets).toEqual([]);
		expect(await readdir(scratchDir)).toEqual([]);
		expect(await readFile(source)).toEqual(priorBytes);
	},
);

it.skipIf(!haveTools)(
	"preserves exact video duration through telecine, canvas and intra normalization",
	async () => {
		const synthesize = (frames: number) => {
			execFileSync(
				ffmpeg,
				[
					"-v",
					"error",
					"-y",
					"-f",
					"lavfi",
					"-i",
					"testsrc2=s=160x96:r=24000/1001",
					"-frames:v",
					String(frames),
					"-c:v",
					"libx264",
					"-threads",
					"1",
					source,
				],
				{ timeout: 15_000, stdio: ["ignore", "ignore", "pipe"] },
			);
		};
		const hard = { kind: "HARD_TELECINE" } as const;
		const consume = vi.fn(async () => {});
		synthesize(7);
		await expect(
			executeRemediation({
				input: {
					path: source,
					structure: await inspectFileQcStructure(source),
				},
				recipes: [hard],
				scratchDir,
				consume,
			}),
		).rejects.toThrow("requires a complete pulldown cycle");
		expect(consume).not.toHaveBeenCalled();

		synthesize(8);
		const { receipt, result } = await executeRemediation({
			input: { path: source, structure: await inspectFileQcStructure(source) },
			recipes: [
				hard,
				{ kind: "PILLARBOX_SCALE_PAD", width: 256, height: 96 },
				{ kind: "NORMALIZE_INTERMEDIATE_CODEC", codec: "H264_INTRA_10BIT" },
			],
			scratchDir,
			async consume({ structure }) {
				return structure.video[0];
			},
		});
		expect(receipt.cadence).toEqual({
			source: { frameCount: 8, rateNumerator: 24_000 },
			output: { frameCount: 10, rateNumerator: 30_000 },
		});
		expect(new Set(remediationOrders(result))).toEqual(new Set(["TFF"]));
		expect(result).toMatchObject({
			width: 256,
			height: 96,
			sampleAspectRatio: { num: 1, den: 1 },
			codec: "h264",
			profile: "High 4:2:2 Intra",
			pixelFormat: "yuv422p10le",
		});
	},
);
