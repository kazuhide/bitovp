import { gzipSync } from "node:zlib";
import { parseVmafJson, scoreLiveFrames, type VmafFrame } from "@bitovp/core";
import { describe, expect, it } from "vitest";
import { liveScoreRow } from "@/test/vmaf-live-scoring";
import { vmafExportStream } from "./vmaf-export";
import { readVmafChartData } from "./vmaf-frames";
import { liveScoreReader, publicLiveAlignment } from "./vmaf-live-scoring";

it("rejects the wrong compressed series even if its matching checksum travels with it", () => {
	const a = liveScoreRow("comparable");
	const b = liveScoreRow("reference");
	const checksum = b.pooled.live.scoring?.framesGzipSha256;
	if (!checksum || !a.pooled.live.scoring?.framesGzipSha256)
		throw Error("Expected checksummed Live rows");
	const mixed = {
		...a.pooled,
		live: {
			...a.pooled.live,
			scoring: { ...a.pooled.live.scoring, framesGzipSha256: checksum },
		},
	};
	expect(
		liveScoreReader(
			a.pooled,
			a.pooled.live.scoring.framesGzipSha256,
			"FINISHED",
		).summary().status,
	).toBe("comparable");
	for (const blob of [checksum, b.framesGzip]) {
		const reader = liveScoreReader(mixed, blob, "FINISHED");
		expect(reader.summary().status).toBe("unknown");
		expect(reader.pooled).toBeNull();
	}
});
function fixture(
	numbers: number[],
	total: number,
	stride: number,
	hole?: number,
) {
	const frames = numbers.map((frameNum, i) => ({
		frameNum,
		vmaf: frameNum === hole ? 0 : 95 - i * 0.17,
	}));
	const grid = Array.from({ length: total }, (_, i) => i);
	const { scoring, pooled } = scoreLiveFrames({
		frames,
		stride,
		masked: grid.map((i) => i === hole),
		aligned: grid.map(() => true),
		window: {
			comparable: true,
			disjoint: false,
			include: grid.map(() => true),
			commonSeconds: total / 30,
			reasons: [],
		},
	});
	return { raw: { ...pooled, live: { scoring } }, frames };
}
async function inspect(raw: unknown, frames: VmafFrame[], cap = 1500) {
	const blob = gzipSync(JSON.stringify(frames));
	const reader = liveScoreReader(raw, blob, "FINISHED");
	const chart = await readVmafChartData(
		blob,
		cap,
		undefined,
		undefined,
		reader,
	);
	const job = {
		id: "job",
		mode: "LIVE",
		status: "FINISHED",
		model: "model",
		results: [{ id: "r", renditionRef: {}, pooled: raw }],
	};
	const download = (format: "json" | "csv") =>
		new Response(
			vmafExportStream(
				job,
				format,
				async () => blob,
				new AbortController().signal,
			),
		);
	const [json] = (await download("json").json()).renditions;
	const csv = (await download("csv").text())
		.split("\n")
		.slice(1)
		.map((line) => line.split(","));
	return { reader, chart, json, csv };
}
describe("Live scoring evidence", () => {
	it.each([
		true,
		false,
	])("only publishes a typed Live capture window without object identifiers (valid=%s)", async (valid) => {
		const { raw, frames } = fixture([0, 1, 2], 3, 1);
		const timing = {
			requestedAt: "2026-12-27T00:00:00.000Z",
			startedAt: "2026-12-27T00:00:01.000Z",
			completedAt: "2026-12-27T00:00:02.000Z",
			versionVerified: true,
			decodedFrames: 6,
			ptsStartSec: 9.9,
			ptsEndSec: 10.1,
			presentationShiftSec: -0.05,
			commonStartSec: 10,
			commonEndSec: 10.1,
			commonDurationSec: 0.1,
			retainedShare: 0.5,
			comparable: true,
			disjoint: false,
			reasons: [],
		};
		const live = {
			...liveScoreRow().pooled.live,
			segments: [
				{
					index: 0,
					frameStart: 0,
					frameEnd: 3,
					offset: 0,
					confidence: 1,
					comparableFrames: 2,
					included: true,
					isolatedFrame: valid ? 0 : -1,
					internal: "private-object",
				},
			],
			captureSelection: {
				mode: "window",
				contiguous: true,
				segmentCount: 1,
				droppedForGap: 0,
				objects: ["private-object"],
				timing: {
					...timing,
					versionVerified: valid ? true : "unchecked",
					unverifiedExtra: "private-object",
				},
			},
		};
		const { json } = await inspect({ ...raw, live }, frames);
		const alignment = publicLiveAlignment(live);
		expect(alignment?.captureSelection?.timing).toEqual(
			valid ? timing : undefined,
		);
		expect(json.live?.captureSelection?.timing).toEqual(
			valid ? timing : undefined,
		);
		expect(json.live?.segments[0].isolatedFrame).toBe(valid ? 0 : undefined);
		const invalidDecoded = publicLiveAlignment({
			...live,
			captureSelection: {
				...live.captureSelection,
				timing: { ...timing, decodedFrames: 0 },
			},
		});
		expect(
			invalidDecoded?.captureSelection?.timing?.decodedFrames,
		).toBeUndefined();
		expect(invalidDecoded?.captureSelection?.timing?.versionVerified).toBe(
			true,
		);
		expect(JSON.stringify([alignment, json])).not.toContain("private-object");
	});
	it.each([
		{ numbers: [0, 2, 4, 6], total: 7, sampledOut: 3, missing: 0 },
		{ numbers: [0, 2, 6], total: 7, sampledOut: 3, missing: 1 },
		{ numbers: [0, 2, 4], total: 7, sampledOut: 3, missing: 1 },
	])("uses the original positions across stride, internal and trailing gaps $numbers", async ({
		numbers,
		total,
		sampledOut,
		missing,
	}) => {
		const { raw, frames } = fixture(numbers, total, 2, 2);
		const { reader, chart, json, csv } = await inspect(raw, frames);
		const accepted = numbers.filter((n) => n !== 2);
		expect(reader.summary()).toMatchObject({
			status: "reference",
			stride: 2,
			scored: numbers.length,
			missing,
			sampledOut,
			included: accepted.length,
		});
		expect(chart.distribution?.mean).toBe(raw.mean);
		expect(chart.frames.map((f) => f.frameNum)).toEqual(accepted);
		expect(chart.frames.find((f) => f.worst)?.frameNum).toBe(accepted.at(-1));
		expect(chart.diagnosticFrames?.map((f) => f.frameNum)).toEqual(numbers);
		expect(json.frames.map((f: VmafFrame) => f.frameNum)).toEqual(accepted);
		expect(json.diagnosticFrames.map((f: VmafFrame) => f.frameNum)).toEqual(
			numbers,
		);
		expect(
			csv.filter((row) => row[2] !== "").map((row) => Number(row[1])),
		).toEqual(accepted);
	});
	it("keeps the accepted minimum even if a deeper excluded dip occupies its chart bucket", async () => {
		const { raw, frames } = fixture(
			Array.from({ length: 250 }, (_, i) => i),
			250,
			1,
			248,
		);
		const { chart } = await inspect(raw, frames, 4);
		expect(chart.frames.length).toBeLessThanOrEqual(4);
		expect(chart.diagnosticFrames?.length).toBeLessThanOrEqual(4);
		expect(chart.frames.find((f) => f.worst)?.frameNum).toBe(249);
		expect(chart.diagnosticFrames?.find((f) => f.worst)?.frameNum).toBe(248);
		expect(chart.distribution?.mean).toBe(raw.mean);
		expect(chart.distribution?.bins.reduce((a, b) => a + b.count, 0)).toBe(249);
	});
	it.each([
		"missing",
		"duplicate",
		"position",
		"reordered",
		"changed",
		"invalid mask",
		"wrong worst",
		"unaligned",
	])("withholds an inconsistent aggregate and all adoption claims (%s)", async (scenario) => {
		const { raw, frames } = fixture([0, 2, 4, 6], 8, 2);
		if (scenario === "missing") frames.pop();
		if (scenario === "duplicate") frames[1] = { frameNum: 0, vmaf: 95 };
		if (scenario === "position") frames[1] = { frameNum: 3, vmaf: 95 };
		if (scenario === "reordered") frames.reverse();
		if (scenario === "changed") frames[1] = { frameNum: 2, vmaf: 0 };
		if (scenario === "invalid mask") raw.live.scoring.scored = 5;
		if (scenario === "wrong worst")
			raw.worstFrame = { frameNum: 0, vmaf: raw.min ?? 0 };
		if (scenario === "unaligned")
			Object.assign(raw.live, { pooledWithoutAlignment: true });
		const { reader, chart, json, csv } = await inspect(raw, frames);
		expect(reader.pooled).toBeNull();
		expect(chart).toMatchObject({
			frames: [],
			distribution: null,
			diagnosticFrameCount: frames.length,
		});
		expect(json.frames).toHaveLength(0);
		expect(json.diagnosticFrames).toHaveLength(frames.length);
		expect(
			json.diagnosticFrames.every(
				(f: { included: boolean | null }) => f.included === null,
			),
		).toBe(true);
		expect(
			csv.every(
				(row) => row[2] === "" && row[5] === "" && row[6] === "unknown",
			),
		).toBe(true);
	});
	it.each([
		"equal sum",
		"permutation",
		"psnr",
		"pooled",
		"decision",
	])("withholds an inconsistent Live series when simple statistics still agree (%s)", async (scenario) => {
		const frames = [70, 80, 90, 100].map((vmaf, frameNum) => ({
			vmaf,
			frameNum,
			psnr: 31 + frameNum,
		}));
		const { scoring, pooled } = scoreLiveFrames({
			frames,
			stride: 1,
			masked: frames.map(() => false),
			aligned: frames.map(() => true),
			window: {
				comparable: true,
				disjoint: false,
				include: frames.map(() => true),
				commonSeconds: 1,
				reasons: [],
			},
		});
		if (!pooled) throw Error("Expected accepted fixture");
		expect(pooled.percentiles.p25).toBe(77.5);
		const raw = { ...pooled, live: { scoring } };
		const changed = frames.map((f) => ({ ...f }));
		if (!changed[1] || !changed[2]) throw Error("Incomplete fixture");
		if (scenario === "equal sum") {
			changed[1].vmaf = 85;
			changed[2].vmaf = 85;
		}
		if (scenario === "permutation") {
			changed[1].vmaf = 90;
			changed[2].vmaf = 80;
		}
		if (scenario === "psnr") changed[1].psnr = 8;
		if (scenario === "pooled") raw.percentiles.p25 = 81.25;
		if (scenario === "decision") scoring.commonSeconds = 2;
		const { reader, chart, json, csv } = await inspect(raw, changed);
		expect(reader.summary().status).toBe("unknown");
		expect(reader.pooled).toBeNull();
		expect(chart.frames).toHaveLength(0);
		expect(json.frames).toHaveLength(0);
		expect(json.diagnosticFrames).toHaveLength(4);
		expect(csv.every((row) => row[2] === "" && row[6] === "unknown")).toBe(
			true,
		);
	});
	it.each([
		true,
		false,
	])("retains diagnostics without inventing sampled or missing counts for ambiguous positions (mixed %s)", async (mixed) => {
		const positions = mixed
			? [0, 2, undefined, 6]
			: [undefined, undefined, undefined, undefined];
		const raw = {
			frames: positions.map((frameNum, i) => ({
				frameNum,
				metrics: { vmaf: 90 + i },
			})),
		};
		const parsed = parseVmafJson(raw, { livePositions: true });
		const { scoring, pooled } = scoreLiveFrames({
			...parsed,
			stride: 2,
			masked: Array(8).fill(false),
			aligned: Array(8).fill(true),
			window: {
				comparable: true,
				disjoint: false,
				include: Array(8).fill(true),
				commonSeconds: 1,
				reasons: [],
			},
		});
		expect(pooled).toBeUndefined();
		expect(scoring).toMatchObject({
			status: "unavailable",
			scored: 4,
			included: 0,
			missing: null,
			sampledOut: null,
			counts: { "unknown-position": 4 },
		});
		const { reader, chart, json, csv } = await inspect(
			{ live: { scoring } },
			parsed.frames,
		);
		expect(reader.summary()).toMatchObject({
			status: "unavailable",
			missing: null,
			sampledOut: null,
		});
		expect(chart.frames).toHaveLength(0);
		expect(
			chart.diagnosticFrames?.map(reader.diagnostic).map((f) => f.frameNum),
		).toEqual(positions.map((n) => n ?? null));
		expect(
			json.diagnosticFrames.map((f: { frameNum: number | null }) => f.frameNum),
		).toEqual(positions.map((n) => n ?? null));
		expect(csv.map((row) => row[1])).toEqual(
			positions.map((n) => (n === undefined ? "" : String(n))),
		);
		expect(csv.map((row) => row[7])).toEqual(["90", "91", "92", "93"]);
		expect(
			csv.every((row) => row[2] === "" && row[6] === "unknown-position"),
		).toBe(true);
	});
	it("preserves an accepted zero and never writes a zero for a missing score", async () => {
		const frames = [{ frameNum: 0, vmaf: 0 }];
		const { scoring, pooled } = scoreLiveFrames({
			frames,
			stride: 1,
			masked: [false],
			aligned: [true],
			window: {
				comparable: true,
				disjoint: false,
				include: [true],
				commonSeconds: 1,
				reasons: [],
			},
		});
		const raw = { ...pooled, live: { scoring } };
		const { chart, csv } = await inspect(raw, frames);
		expect(chart.distribution?.mean).toBe(0);
		expect(csv[0]?.slice(1, 4)).toEqual(["0", "0", ""]);
		const empty = await inspect(raw, []);
		expect(empty.json.pooled).toBeNull();
		expect(empty.csv[0]?.slice(1, 5)).toEqual(["", "", "", "unknown"]);
	});
	it("never forwards private frame, issue, capture or provenance fields", async () => {
		const { raw, frames } = fixture([0, 1, 2], 3, 1, 1);
		raw.live.scoring.issues.push("s3://private/object");
		const secret = "s3://private/object";
		const live = {
			...liveScoreRow().pooled.live,
			internal: secret,
			scoring: raw.live.scoring,
			captureSelection: {
				mode: "window",
				contiguous: true,
				segmentCount: 1,
				droppedForGap: 0,
				objects: [secret],
			},
		};
		const alignment = publicLiveAlignment(live);
		expect(alignment?.captureSelection?.segmentCount).toBe(1);
		const { chart, json, csv } = await inspect(
			{ ...raw, live },
			frames.map((frame) => ({ ...frame, object: secret })),
		);
		expect(JSON.stringify({ alignment, chart, json, csv })).not.toContain(
			secret,
		);
	});
});
