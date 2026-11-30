import { readFileSync } from "node:fs";
import { compileExpectedArtefacts, encodingPlanSchema } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import { type EngineDeps, verifyArtefacts } from "./engine";

function muxedAvFixture() {
	return JSON.parse(
		readFileSync(
			new URL(
				"../../../../packages/core/src/plan/__fixtures__/mp4-muxed-av-progressive.plan.json",
				import.meta.url,
			),
			"utf8",
		),
	);
}

it.each([
	["timeline.ts", "PASS"],
	["unrelated-timeline.ts", "FAIL"],
	["nested/timeline.ts", "FAIL"],
] as const)("verifies the exact progressive TS filename (%s)", async (filename, verdict) => {
	const raw = muxedAvFixture();
	raw.muxings[0] = {
		...raw.muxings[0],
		kind: "PROGRESSIVE_TS",
		filename: "timeline.ts",
	};
	const expected = compileExpectedArtefacts(encodingPlanSchema.parse(raw));
	const prefix = expected.muxings[0]?.dir.prefix ?? "";
	const fetchConcatenated = vi.fn(async (_output: string, keys: string[]) => {
		expect(keys).toHaveLength(1);
		return keys[0] ?? "";
	});
	const unexpected = async (): Promise<never> => {
		throw new Error("segmented/manifest operation on a progressive TS file");
	};
	const deps: EngineDeps = {
		listAll: async () => [{ key: `${prefix}${filename}`, size: 1024 }],
		fetchObject: unexpected,
		fetchConcatenated,
		probe: async () => ({
			width: 1920,
			height: 1080,
			videoCodec: "h264",
			profile: "high",
			fps: 25,
			durationSec: 12,
			bitrateBps: 5000000,
			audioCodec: "aac",
			audioChannels: 2,
			audioSampleRate: 48000,
			audioBitrateBps: 192000,
		}),
		scanBoxes: unexpected,
		readText: unexpected,
		parseHls: unexpected,
		parseDash: unexpected,
	};
	const report = await verifyArtefacts(expected, deps);
	expect(report.checks).toContainEqual(
		expect.objectContaining({ id: "muxing:file:file", verdict }),
	);
	if (verdict === "PASS") {
		expect(report.checks).toContainEqual(
			expect.objectContaining({
				id: "rendition:v1080:audio-present",
				verdict: "PASS",
			}),
		);
		expect(fetchConcatenated).toHaveBeenCalledWith("origin", [
			`${prefix}timeline.ts`,
		]);
	} else {
		expect(fetchConcatenated).not.toHaveBeenCalled();
	}
});

function aesTsFixture(method: "AES_128" | "SAMPLE_AES", clearCopy: boolean) {
	const raw = muxedAvFixture();
	const { destination, ...muxing } = raw.muxings[0];
	raw.muxings[0] = {
		...muxing,
		kind: "PROGRESSIVE_TS",
		filename: "timeline.ts",
		...(clearCopy && { destination: { ...destination, path: "clear-files/" } }),
	};
	raw.drm = [
		{
			key: "file-aes",
			kind: "AES",
			muxingKey: muxing.key,
			credentialId: "00000000-0000-4000-8000-000000000010",
			method,
			keyFileUri: "delivery.key",
			destination: { ...destination, path: "protected-files/" },
		},
	];
	return compileExpectedArtefacts(encodingPlanSchema.parse(raw));
}

it.each([
	"AES_128",
	"SAMPLE_AES",
] as const)("checks presence of a %s Progressive TS file without running a clear-media probe", async (method) => {
	const expected = aesTsFixture(method, false);
	const listAll = vi.fn(async () => [
		{ key: "protected-files/delivery.key", size: 16 },
		{ key: "protected-files/timeline.ts", size: 1024 },
	]);
	const unavailable = vi.fn(async (): Promise<never> => {
		throw new Error("a clear codec probe cannot read an encrypted file");
	});
	const report = await verifyArtefacts(expected, {
		listAll,
		fetchConcatenated: unavailable,
		probe: unavailable,
		fetchObject: unavailable,
		scanBoxes: unavailable,
		readText: unavailable,
		parseHls: unavailable,
		parseDash: unavailable,
	});
	expect(listAll).toHaveBeenCalledWith("origin", "protected-files/");
	expect(report.checks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "muxing:file:file", verdict: "PASS" }),
			expect.objectContaining({
				id: "muxing:file:file-bytes",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "rendition:v1080",
				verdict: "SKIP",
				detail: expect.stringContaining("decrypted"),
			}),
			expect.objectContaining({
				id: "drm:file-aes:file:origin",
				verdict: "PASS",
			}),
			expect.objectContaining({
				id: "drm:file-aes:key-object:origin",
				verdict: "PASS",
			}),
			expect.objectContaining({ id: "drm:file-aes", verdict: "SKIP" }),
		]),
	);
	expect(unavailable).not.toHaveBeenCalled();
});

it.each([
	{ clear: true, media: false, key: true },
	{ clear: false, media: true, key: false },
	{ clear: true, media: true, key: false },
	{ clear: true, media: true, key: true },
])("checks the protected Progressive TS file and key independently (clear=$clear, media=$media, key=$key)", async ({
	clear,
	media,
	key,
}) => {
	const expected = aesTsFixture("AES_128", clear);
	const listAll = vi.fn(async (_output: string, path: string) =>
		path === "clear-files/"
			? [
					{ key: "clear-files/timeline.ts", size: 1024 },
					{ key: "clear-files/delivery.key", size: 16 },
				]
			: [
					...(media
						? [{ key: "protected-files/timeline.ts", size: 1024 }]
						: []),
					...(key ? [{ key: "protected-files/delivery.key", size: 16 }] : []),
					{ key: "protected-files/nested/timeline.ts", size: 1024 },
					{ key: "protected-files/nested/delivery.key", size: 16 },
				],
	);
	const fetchConcatenated = vi.fn(
		async (_output: string, [path]: string[]) => path ?? "",
	);
	const unexpected = async (): Promise<never> => {
		throw new Error("unexpected media read");
	};
	const report = await verifyArtefacts(expected, {
		listAll,
		fetchConcatenated,
		probe: async () => ({
			width: 1920,
			height: 1080,
			videoCodec: "h264",
			profile: "high",
			fps: 25,
			durationSec: 12,
			bitrateBps: 5_000_000,
			audioCodec: "aac",
			audioChannels: 2,
			audioSampleRate: 48000,
			audioBitrateBps: 192_000,
		}),
		fetchObject: unexpected,
		scanBoxes: unexpected,
		readText: unexpected,
		parseHls: unexpected,
		parseDash: unexpected,
	});
	expect(listAll).toHaveBeenCalledWith("origin", "protected-files/");
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "drm:file-aes:file:origin",
			verdict: media ? "PASS" : "FAIL",
		}),
	);
	expect(report.checks).toContainEqual(
		expect.objectContaining({
			id: "drm:file-aes:key-object:origin",
			verdict: key ? "PASS" : "FAIL",
		}),
	);
	expect(report.failed).toBe(Number(!media) + Number(!key));
	expect(fetchConcatenated.mock.calls).toEqual(
		clear ? [["origin", ["clear-files/timeline.ts"]]] : [],
	);
});

it.each([
	true,
	false,
])("checks the selected Broadcast TS PIDs and language (matching = %s)", async (matching) => {
	const raw = muxedAvFixture();
	raw.renditions[1].metadata = { language: "ja-JP" };
	raw.renditions.push({
		key: "dvb",
		codec: "DVB_SUBTITLE",
		ingestKey: "caption",
	});
	raw.captionStreams = [
		{
			key: "caption",
			kind: "DVB",
			inputKey: "main",
			inputPath: "input.ts",
			selectionMode: "POSITION_ABSOLUTE",
			position: 2,
		},
	];
	raw.muxings[0] = {
		...raw.muxings[0],
		kind: "BROADCAST_TS",
		filename: "broadcast.ts",
		additionalStreamKeys: ["a192", "dvb"],
		configuration: { streamPids: { v1080: 320, a192: 321, dvb: 322 } },
	};
	const expected = compileExpectedArtefacts(encodingPlanSchema.parse(raw));
	const file = `${expected.muxings[0]?.dir.prefix}broadcast.ts`;
	const unexpected = async (): Promise<never> => {
		throw new Error("Unexpected verification operation");
	};
	const report = await verifyArtefacts(expected, {
		listAll: async () => [{ key: file, size: 2048 }],
		fetchConcatenated: async (_output, keys) => keys.join(""),
		probe: async () => ({
			transportStreams: [
				{ kind: "video", pid: 320 },
				{ kind: "audio", pid: 321, language: matching ? "jpn" : "eng" },
				{ kind: "subtitle", pid: matching ? 322 : 323, codec: "dvb_subtitle" },
			],
		}),
		fetchObject: unexpected,
		scanBoxes: unexpected,
		readText: unexpected,
		parseHls: unexpected,
		parseDash: unexpected,
	});
	for (const [track, verdict] of [
		["v1080", "PASS"],
		["a192", matching ? "PASS" : "FAIL"],
		["dvb", matching ? "PASS" : "FAIL"],
	] as const)
		expect(report.checks).toContainEqual(
			expect.objectContaining({ id: `muxing:file:track:${track}`, verdict }),
		);
});
