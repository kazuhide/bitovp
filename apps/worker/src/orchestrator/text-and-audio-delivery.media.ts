import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compilePlan, encodingPlanSchema } from "@bitovp/core";
import { buildPlan, DEFAULT_WIZARD_STATE } from "@bitovp/core/wizard";
import { runMediaProcess } from "../library-editing/process";

// Requires drawtext with fontconfig and the libmp3lame/libvorbis encoders.
const ffmpeg = (args: string[]) =>
	runMediaProcess("ffmpeg", ["-v", "error", "-nostdin", ...args], {
		timeoutMs: 15_000,
	});
const ffprobe = (args: string[]) =>
	runMediaProcess("ffprobe", ["-v", "error", ...args], { timeoutMs: 15_000 });

const credential = "11111111-1111-4111-8111-111111111111";
const frameRate = "30000/1001";
const font = "drawtext=font=monospace:fontcolor=white:x=12:y=10";
const escapeTimecode = (timecode: string) => timecode.replaceAll(":", "\\:");

async function frameHashes(args: string[]) {
	const { stdout } = await ffmpeg([
		...args,
		"-pix_fmt",
		"yuv420p",
		"-f",
		"framemd5",
		"-",
	]);
	return stdout
		.split("\n")
		.filter((line) => line && !line.startsWith("#"))
		.map((line) => line.split(",").at(-1)?.trim());
}

test("burns four visible drop-frame labels with relative sizing at the probed source FPS", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bitovp-timecode-media-"));
	try {
		const source = join(dir, "source.mkv");
		const output = join(dir, "burn-in.mkv");
		await ffmpeg([
			"-f",
			"lavfi",
			"-i",
			`color=black:s=240x120:r=${frameRate}`,
			"-frames:v",
			"4",
			"-c:v",
			"ffv1",
			source,
		]);
		const rateOf = async (path: string) =>
			(
				await ffprobe([
					"-select_streams",
					"v:0",
					"-show_entries",
					"stream=avg_frame_rate",
					"-of",
					"csv=p=0",
					path,
				])
			).stdout.trim();

		const inspectedRate = await rateOf(source);
		assert.equal(inspectedRate, frameRate);
		const state = structuredClone(DEFAULT_WIZARD_STATE);
		state.name = "Text filter media fixture";
		Object.assign(state.inputFiles[0] ?? {}, {
			credentialId: credential,
			bucket: "source",
			path: "source.mkv",
		});
		Object.assign(state.output, { credentialId: credential, bucket: "output" });
		state.videos = [
			{
				height: 120,
				bitrate: 500_000,
				codec: "H264",
				extras: { filters: [{ filterKey: "clock", position: 0 }] },
			},
		];
		state.filters = [
			{
				key: "clock",
				kind: "TEXT",
				x: "12",
				y: "10",
				timecode: "00:00:59;28",
				rate: inspectedRate,
				fontSizeExpression: "h/6",
			},
		];
		const payload = compilePlan(
			encodingPlanSchema.parse(buildPlan(state)),
		).find((op) => op.kind === "CREATE_FILTER_TEXT")?.payload;
		assert.deepEqual(payload, {
			timecode: "00:00:59;28",
			rate: frameRate,
			fontSizeExpression: "h/6",
			x: "12",
			y: "10",
		});
		assert.ok(payload);
		const graph = `${font}:fontsize=${payload.fontSizeExpression}:timecode='${escapeTimecode(String(payload.timecode))}':timecode_rate=${payload.rate}`;
		await ffmpeg(["-i", source, "-vf", graph, "-c:v", "ffv1", output]);
		assert.equal(await rateOf(output), frameRate);

		const actual = await frameHashes(["-i", output]);
		const expected = await Promise.all(
			["00:00:59;28", "00:00:59;29", "00:01:00;02", "00:01:00;03"].map(
				async (label) =>
					(
						await frameHashes([
							"-i",
							source,
							"-frames:v",
							"1",
							"-vf",
							`${font}:fontsize=20:text='${escapeTimecode(label)}'`,
						])
					)[0],
			),
		);
		assert.equal(new Set(expected).size, 4);
		assert.deepEqual(actual, expected);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

for (const fixture of [
	{
		codec: "mp3",
		encoder: "libmp3lame",
		suffix: "mp3",
		layout: "mono",
		channels: 1,
	},
	{
		codec: "mp3",
		encoder: "libmp3lame",
		suffix: "mp3",
		layout: "stereo",
		channels: 2,
	},
	{ codec: "mp2", encoder: "mp2", suffix: "mp2", layout: "mono", channels: 1 },
	{
		codec: "mp2",
		encoder: "mp2",
		suffix: "mp2",
		layout: "stereo",
		channels: 2,
	},
	{
		codec: "vorbis",
		encoder: "libvorbis",
		suffix: "webm",
		layout: "5.1",
		channels: 6,
	},
]) {
	test(`probes a local ${fixture.codec} file encoded as ${fixture.layout}`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "bitovp-codec-media-"));
		try {
			const output = join(dir, `audio.${fixture.suffix}`);
			await ffmpeg([
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:sample_rate=48000:duration=0.25",
				"-c:a",
				fixture.encoder,
				"-channel_layout",
				fixture.layout,
				"-b:a",
				"192k",
				output,
			]);
			const { stdout } = await ffprobe([
				"-select_streams",
				"a:0",
				"-show_entries",
				"stream=codec_name,channels,sample_rate",
				"-of",
				"json",
				output,
			]);
			assert.deepEqual(JSON.parse(stdout).streams, [
				{
					codec_name: fixture.codec,
					sample_rate: "48000",
					channels: fixture.channels,
				},
			]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}
