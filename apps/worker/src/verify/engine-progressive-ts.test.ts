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
