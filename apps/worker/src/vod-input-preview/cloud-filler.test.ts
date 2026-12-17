import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ObjectStorageBrowser } from "@bitovp/storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { runMediaProcess } from "../library-editing/process";
import { renderCloudFiller } from "./cloud-filler";
import {
	prepareVodInputCloudTimeline,
	prepareVodInputTimeline,
} from "./prepare-timeline";

let directory: string;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "bitovp-vod-filler-"));
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

function frames(
	pts: number[],
	startPts = 0,
	timeBase = "1/1000",
	origin = "0.000000",
) {
	return {
		stdout: JSON.stringify({
			streams: [
				{
					index: 0,
					codec_type: "video",
					time_base: timeBase,
					start_pts: startPts,
				},
			],
			format: { start_time: origin },
			frames: pts.map((pts) => ({ stream_index: 0, pts })),
		}),
		stderr: "",
	};
}

function fixture(gapMs = 500) {
	const credentialId = randomUUID();
	const sources = ["v", "a"].map((key) => ({
		key,
		credentialId,
		bucket: "media",
		objectKey: `${key}.mp4`,
	}));
	const identity = { size: 1024, etag: '"v1"' };
	const facts = sources.map(({ key }) => ({
		key,
		identity,
		durationMs: 30000,
		video: {
			streamIndex: 0,
			width: 1920,
			height: 1080,
			frameRate: { num: 30000, den: 1001 },
			pixelFormat: "yuv420p",
			durationMs: 30000,
		},
		audio: {
			streamIndex: 1,
			sampleRate: 48000,
			channels: 2,
			durationMs: 30000,
		},
	}));
	const request = {
		kind: "TIMELINE_PREPARE" as const,
		probeId: randomUUID(),
		document: {
			schemaVersion: 2 as const,
			id: randomUUID(),
			audioEnabled: true,
			durationMs: 2000,
			videoClips: [
				{
					id: randomUUID(),
					sourceKey: "v",
					startMs: gapMs,
					inMs: 0,
					outMs: 2000 - gapMs,
				},
			],
			audioClips: [
				{
					id: randomUUID(),
					sourceKey: "a",
					startMs: 0,
					inMs: 0,
					outMs: 2000 - gapMs,
				},
			],
		},
		output: { credentialId: randomUUID(), bucket: "output", prefix: "owned/" },
		mode: "CLOUD_CONCATENATION" as const,
	};
	const programme = {
		listBuckets: vi.fn(),
		listObjects: vi.fn(),
		headObject: vi.fn(async () => identity),
		getObject: vi.fn(),
		dispose: vi.fn(),
	};
	const outputIdentity = { size: 19808, etag: '"filler"' };
	let uploaded: Buffer;
	const output = {
		listBuckets: vi.fn(),
		listObjects: vi.fn(),
		headObject: vi.fn(async () => outputIdentity),
		putObject: vi.fn(async ({ filePath }: { filePath: string }) => {
			uploaded = await readFile(filePath);
		}),
		getObject: vi.fn(async () => Readable.from([uploaded])),
		dispose: vi.fn(),
	};
	const browserFor = vi.fn(
		async (id: string): Promise<ObjectStorageBrowser> =>
			id === credentialId ? programme : output,
	);
	const audio = {
		index: 1,
		codec_type: "audio",
		sample_rate: "48000",
		channels: 2,
		duration: "12.0",
	};
	const execute = vi.fn<typeof runMediaProcess>(async (_binary, args) =>
		args.includes("-show_frames")
			? frames([0])
			: {
					stdout: JSON.stringify({
						streams: [
							{
								index: 0,
								codec_type: "video",
								width: 640,
								height: 360,
								avg_frame_rate: "24/1",
								pix_fmt: "yuv420p",
								color_space: "bt709",
								duration: "12.0",
							},
							audio,
						],
					}),
					stderr: "",
				},
	);
	const input = {
		sources,
		facts,
		request,
		browserFor,
		execute,
		directory,
		organizationId: randomUUID(),
		taskId: randomUUID(),
		attemptId: randomUUID(),
		signal: new AbortController().signal,
	};
	return { input, programme, output, audio, outputIdentity };
}

it("checks all source versions, probes selected frames and publishes nothing without gaps", async () => {
	const { input, programme, output } = fixture(0);
	expect(await prepareVodInputCloudTimeline(input)).toEqual({});
	expect(programme.headObject).toHaveBeenCalledTimes(2);
	expect(programme.getObject).not.toHaveBeenCalled();
	expect(input.browserFor).not.toHaveBeenCalledWith(
		input.request.output.credentialId,
	);
	expect(output.putObject).not.toHaveBeenCalled();
	expect(input.execute).toHaveBeenCalledExactlyOnceWith(
		"ffprobe",
		expect.arrayContaining([
			"-select_streams",
			"-show_frames",
			"-read_intervals",
		]),
		expect.objectContaining({ signal: input.signal }),
	);
	expect(await readdir(directory)).toEqual([]);
});

it("publishes one pinned black and silent input for both V1 and A1 gaps after V1 frame checks", async () => {
	const { input, programme, output, outputIdentity } = fixture();
	const { filler } = await prepareVodInputCloudTimeline(input);
	const key = [
		"owned",
		"bitovp-generated-inputs",
		input.organizationId,
		input.taskId,
		`${input.attemptId}.mp4`,
	].join("/");
	expect(filler).toMatchObject({
		source: {
			key: `prepared_${input.taskId.replaceAll("-", "")}`,
			objectKey: key,
			bucket: "output",
			credentialId: input.request.output.credentialId,
		},
		facts: {
			identity: outputIdentity,
			video: { width: 640, height: 360 },
			audio: { channels: 2, sampleRate: 48000 },
		},
		durationMs: 12000,
		sha256: "4705f11d76325f6c2f9f29ce3b120947bb8b62a0f19d757e86b99124daf60354",
	});
	expect(programme.headObject).toHaveBeenCalledTimes(2);
	expect(programme.getObject).not.toHaveBeenCalled();
	expect(output.putObject).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			key,
			filePath: join(directory, "prepared.mp4"),
			contentType: "video/mp4",
		}),
	);
	expect(output.getObject).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			key,
			expect: outputIdentity,
			range: { start: 0, end: outputIdentity.size - 1 },
		}),
	);
	expect(input.execute.mock.calls.map(([binary]) => binary)).toEqual([
		"ffprobe",
		"ffprobe",
	]);
	expect(input.execute.mock.calls[0]?.[1]).toContain("-show_frames");
	expect(input.execute.mock.calls[1]?.[1]).toContain("-show_streams");
});

it.each([
	0, 500,
])("refuses a changed A1 source before any upload (gap %ims)", async (gapMs) => {
	const { input, programme, output } = fixture(gapMs);
	programme.headObject
		.mockResolvedValueOnce({ size: 1024, etag: '"v1"' })
		.mockResolvedValueOnce({ size: 1024, etag: '"v2"' });
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "SOURCE_CHANGED",
	});
	expect(output.putObject).not.toHaveBeenCalled();
	expect(programme.dispose).toHaveBeenCalledTimes(2);
});

it.each([
	"digest",
	"unversioned upload",
	"identity",
	"local bytes",
	"short silence",
	"mono audio",
] as const)("refuses an invalid filler after upload (%s)", async (mode) => {
	const { input, output, audio, outputIdentity } = fixture();
	if (mode === "digest")
		output.getObject.mockResolvedValue(
			Readable.from([Buffer.alloc(outputIdentity.size)]),
		);
	if (mode === "unversioned upload")
		output.headObject.mockResolvedValue({ ...outputIdentity, etag: "" });
	if (mode === "local bytes")
		output.getObject.mockImplementation(async () => {
			const path = join(directory, "prepared.mp4");
			const uploaded = await readFile(path);
			await writeFile(path, "changed");
			return Readable.from([uploaded]);
		});
	if (mode === "identity")
		output.headObject
			.mockResolvedValueOnce(outputIdentity)
			.mockResolvedValueOnce(outputIdentity)
			.mockResolvedValue({ ...outputIdentity, etag: '"changed"' });
	if (mode === "short silence") audio.duration = "11.999";
	if (mode === "mono audio") audio.channels = 1;
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "PREPARATION_OUTPUT_UNVERIFIED",
	});
	expect(output.putObject).toHaveBeenCalledOnce();
	expect(output.dispose).toHaveBeenCalled();
});

it("refuses an unsupported cloud request without invoking the legacy full render", async () => {
	const { input } = fixture();
	for (const fact of input.facts) fact.video.pixelFormat = "yuv420p10le";
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "TIMELINE_CLOUD_UNSUPPORTED",
	});
	await expect(prepareVodInputTimeline(input)).rejects.toMatchObject({
		code: "INVALID_INTENT",
	});
	expect(input.execute).not.toHaveBeenCalled();
	expect(input.browserFor).not.toHaveBeenCalled();
});

it.each([
	0, 11000, 12001, 3601000,
])("rejects invalid filler length %ims before running FFmpeg", async (durationMs) => {
	const { input } = fixture();
	await expect(renderCloudFiller(input, durationMs)).rejects.toMatchObject({
		code: "TIMELINE_CLOUD_UNSUPPORTED",
	});
	expect(input.execute).not.toHaveBeenCalled();
	expect(await readdir(directory)).toEqual([]);
});

it("bounds the video-only loop and rejects a clock with a missing frame before upload", async () => {
	const { input, output } = fixture();
	input.request.document.audioClips[0] = {
		id: randomUUID(),
		sourceKey: "a",
		startMs: 0,
		inMs: 23001,
		outMs: 24501,
	};
	input.execute.mockImplementation(async (binary, args) => {
		if (args.includes("-show_frames")) return frames([0]);
		if (binary === "ffprobe")
			return {
				stdout: JSON.stringify({
					streams: [
						{
							codec_name: "h264",
							avg_frame_rate: "24/1",
							nb_frames: "599",
							duration: "25",
						},
						{ codec_name: "aac", duration: "25" },
					],
				}),
				stderr: "",
			};
		const path = args.at(-1);
		if (!path) throw new Error("Expected a local output");
		await writeFile(path, "filler");
		return { stdout: "", stderr: "" };
	});
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "OUTPUT_INVALID",
	});
	expect(output.putObject).not.toHaveBeenCalled();
	const [, remux, loop] = input.execute.mock.calls;
	expect(remux?.[1]).not.toContain("1:a:0");
	expect(loop?.[1]).toContain(
		"anullsrc=channel_layout=stereo:sample_rate=48000",
	);
	for (const call of [remux, loop]) {
		const args = call?.[1] ?? [];
		expect(args[args.indexOf("-c:v") + 1]).toBe("copy");
		expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file");
		expect(args).toContain("-fs");
	}
	const args = loop?.[1] ?? [];
	expect(args[args.indexOf("-stream_loop") + 1]).toBe("2");
	expect(args[args.indexOf("-t") + 1]).toBe("25");
	expect(await readdir(directory)).not.toContain("black.mp4");
	expect(await readdir(directory)).not.toContain("filler.mp4");
});

it.each([
	[1000, 1040],
	[1000, 1034],
	[1015, 1034],
])("fails before creating gap media when decoded PTS %i and %i miss [1016,1034)", async (left, right) => {
	const { input, output } = fixture();
	const video = input.request.document.videoClips[0];
	if (!video) throw new Error("Expected a clip");
	for (const fact of input.facts) fact.video.frameRate = { num: 30, den: 1 };
	Object.assign(video, { inMs: 1016, outMs: 1034, startMs: 0 });
	input.execute.mockResolvedValueOnce(frames([left, right]));
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "TIMELINE_CLOUD_UNSUPPORTED",
	});
	expect(input.execute).toHaveBeenCalledOnce();
	expect(input.browserFor).not.toHaveBeenCalledWith(
		input.request.output.credentialId,
	);
	expect(output.putObject).not.toHaveBeenCalled();
	expect(await readdir(directory)).toEqual([]);
});

it.each([
	[
		"bad stream index",
		{
			streams: [
				{ index: 1, codec_type: "video", time_base: "1/1000", start_pts: 0 },
			],
		},
	],
	[
		"missing start",
		{ streams: [{ index: 0, codec_type: "video", time_base: "1/1000" }] },
	],
	["delayed video", { format: { start_time: "-0.500000" } }],
	[
		"missing frame PTS",
		{ frames: [{ stream_index: 0, best_effort_timestamp: 0 }] },
	],
	[
		"unsafe frame PTS",
		{ frames: [{ stream_index: 0, pts: Number.MAX_SAFE_INTEGER + 1 }] },
	],
	["wrong frame track", { frames: [{ stream_index: 1, pts: 0 }] }],
	["no frames", { frames: [] }],
] as const)("rejects incomplete frame evidence (%s)", async (_case, patch) => {
	const { input } = fixture(0);
	input.execute.mockResolvedValueOnce({
		stdout: JSON.stringify({ ...JSON.parse(frames([0]).stdout), ...patch }),
		stderr: "",
	});
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "TIMELINE_CLOUD_UNSUPPORTED",
	});
});

it("makes a single bounded seek list for selected V1 cuts, skipping A1-only and unused video", async () => {
	const { input } = fixture(0);
	const clip = input.request.document.videoClips[0];
	if (!clip) throw new Error("Expected a clip");
	input.request.document.videoClips = [4000, 0, 500, 4000].map(
		(inMs, index) => ({
			...clip,
			id: randomUUID(),
			inMs,
			outMs: inMs + 500,
			startMs: index * 500,
		}),
	);
	input.execute.mockResolvedValueOnce(frames([0, 500, 4000]));
	await expect(prepareVodInputCloudTimeline(input)).resolves.toEqual({});
	expect(input.execute).toHaveBeenCalledOnce();
	const [, args, options] = input.execute.mock.calls[0] ?? [];
	expect(args).toContain("0us%1500000us,4000000us%5000000us");
	expect(args).toContain("-show_frames");
	expect(args).toContain("http,tcp");
	expect(options).toMatchObject({
		maxOutputBytes: 2 * 1024 ** 2,
		timeoutMs: 30_000,
	});
	input.execute.mockResolvedValueOnce(frames([0, 500, 4500]));
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "TIMELINE_CLOUD_UNSUPPORTED",
	});
});

it("retries a nonzero origin using absolute seeks, then compares fractional ticks without rounding", async () => {
	const { input } = fixture(0);
	const clip = input.request.document.videoClips[0];
	if (!clip) throw new Error("Expected a clip");
	Object.assign(clip, { inMs: 1000, outMs: 3000 });
	const probe = (pts: number[]) =>
		frames(pts, 10_000_000, "1/2000000", "5.000000");
	input.execute
		.mockResolvedValueOnce(probe([]))
		.mockResolvedValueOnce(probe([12_000_000]));
	await expect(prepareVodInputCloudTimeline(input)).resolves.toEqual({});
	expect(input.execute.mock.calls[1]?.[1]).toContain("6000000us%7000000us");
	input.execute.mockResolvedValue(probe([11_999_999, 16_000_000]));
	await expect(prepareVodInputCloudTimeline(input)).rejects.toMatchObject({
		code: "TIMELINE_CLOUD_UNSUPPORTED",
	});
});
