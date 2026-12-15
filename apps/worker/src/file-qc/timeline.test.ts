import { describe, expect, it } from "vitest";
import {
	compareFileQcVideoTimelines,
	createFileQcTimelineCapture,
	type FileQcVideoTimeline,
	fileQcVideoTimelineSchema,
} from "./timeline";

const expected: FileQcVideoTimeline = {
	clock: "FILTER_PRESENTATION",
	streamIndex: 1,
	timeBase: { num: 1001, den: 30000 },
	frameCount: 60,
	firstPts: 0,
	lastPts: 59,
	cadenceTicks: 1,
};

describe("File QC decoded presentation timeline", () => {
	it("captures exact endpoints, count and uniform cadence through chunk boundaries", () => {
		const capture = createFileQcTimelineCapture(7);
		capture.write(Buffer.from("0 1/30000 -1001\r\n1 1/30"));
		capture.write(Buffer.from("000 0\n2 1/30000 1001\n"));
		expect(capture.finish(true)).toEqual({
			clock: "FILTER_PRESENTATION",
			streamIndex: 7,
			timeBase: { num: 1, den: 30000 },
			frameCount: 3,
			firstPts: -1001,
			lastPts: 1001,
			cadenceTicks: 1001,
		});
		expect(capture.finish(false)).toBeNull();
	});

	it.each([
		"0 1/25 0\n2 1/25 1\n",
		"0 1/25 0\n1 1/24 1\n",
		"0 1/25 0\n1 1/25 1",
		"0 1/25 0\n1 1/25 0\n",
		"0 1/25 0\n1 1/25 NOPTS\n",
		`0 1/25 0\n${"a".repeat(1024)}\n`,
	])("withholds incomplete or ambiguous evidence %j", (rows) => {
		const capture = createFileQcTimelineCapture(0);
		capture.write(Buffer.from(rows));
		expect(capture.finish(true)).toBeNull();
	});

	it("records varied timestamps without claiming a uniform clock", () => {
		const capture = createFileQcTimelineCapture(0);
		capture.write(Buffer.from("0 1/25 0\n1 1/25 1\n2 1/25 3\n3 1/25 4\n"));
		expect(capture.finish(true)).toMatchObject({
			frameCount: 4,
			lastPts: 4,
			cadenceTicks: null,
		});
	});
});

describe("File QC rounded presentation times", () => {
	const rate = { num: 24, den: 1 };
	function measured(
		changes: Record<number, number> = {},
		count = 21_312,
		timeBase = "1/1000",
	) {
		const capture = createFileQcTimelineCapture(0, rate);
		const rows = Array.from({ length: count }, (_, i) => {
			const tick = Math.round((i * 1000) / 24) + (changes[i] ?? 0);
			return `${i} ${timeBase} ${tick - 500}\n`;
		});
		capture.write(Buffer.from(rows.join("")));
		return capture.finish(true);
	}

	it("checks every frame of a 24 fps title on a millisecond clock without making it an exact clock", () => {
		const reference = measured();
		expect(reference).toMatchObject({
			frameCount: 21_312,
			firstPts: -500,
			lastPts: 887458,
			cadenceTicks: null,
			quantizedCadence: { version: 1, frameRate: rate, checkedFrames: 21_312 },
		});
		expect(fileQcVideoTimelineSchema.parse(reference)).toEqual(reference);
		expect(
			compareFileQcVideoTimelines({
				expected: reference,
				output: reference,
				outputToExpectedOffsetSeconds: { num: 0, den: 1 },
			}),
		).toEqual({ status: "UNMEASURED", reason: "NONUNIFORM_CLOCK" });
	});

	it("withholds evidence for short, irregular or interrupted clocks, including a single reordered 41/42 tick pair", () => {
		expect(measured({}, 3)?.quantizedCadence).toBeUndefined();
		expect(measured({}, 24, "2/2000")?.quantizedCadence).toBeUndefined();
		expect(measured({ 10000: -1 })?.quantizedCadence).toBeUndefined();
		expect(measured({ 5: 41 }, 24)?.quantizedCadence).toBeUndefined();
		expect(measured({ 1: -42 }, 24)).toBeNull();
		expect(measured({ 1: -43 }, 24)).toBeNull();
		const capture = createFileQcTimelineCapture(0, rate);
		capture.write(
			Buffer.from("0 1/1000 0\n1 1/1000 42\n2 1/1000 83\n3 1/1000 125\n"),
		);
		expect(capture.finish(false)).toBeNull();
	});

	it.each([
		1502, 1501,
	])("checks half-tick rounding for fractional rates at tick %i", (tick) => {
		const capture = createFileQcTimelineCapture(2, { num: 24_000, den: 1001 });
		const row = (i: number) => `${i} 1/1000 ${Math.round((1001 * i) / 24)}\n`;
		// 36 * 1001 / 24 = 1501.5 rounds up. A tie cannot alternate direction.
		capture.write(
			Buffer.from(
				Array.from({ length: 36 }, (_, i) => row(i)).join("") +
					`36 1/1000 ${tick}\n`,
			),
		);
		expect(capture.finish(true)?.quantizedCadence?.checkedFrames).toBe(
			tick === 1502 ? 37 : undefined,
		);
	});

	it("rejects inconsistent, unsupported and malformed proofs and preserves legacy evidence", () => {
		const timeline = measured({}, 24);
		const proof = { version: 1, frameRate: rate, checkedFrames: 24 };
		const rounded = { ...timeline, quantizedCadence: proof };
		const valid = (row: unknown) =>
			fileQcVideoTimelineSchema.safeParse(row).success;
		expect(valid(rounded)).toBe(true);
		for (const quantizedCadence of [
			null,
			{},
			{ ...proof, version: 2 },
			{ ...proof, extra: true },
			{ ...proof, checkedFrames: 23 },
			{ ...proof, frameRate: { num: 48, den: 2 } },
			{ ...proof, frameRate: { num: Number.MAX_VALUE, den: 1 } },
			{ ...proof, frameRate: { num: 25, den: 1 } },
		])
			expect(valid({ ...rounded, quantizedCadence })).toBe(false);
		expect(valid({ ...rounded, lastPts: 457 })).toBe(false);
		expect(
			valid({ ...rounded, timeBase: { num: 2_147_484, den: 2_147_484_000 } }),
		).toBe(false);
		expect(valid({ ...rounded, timeBase: { num: 2, den: 2000 } })).toBe(false);
		expect(valid({ ...rounded, frameCount: 1, firstPts: 0, lastPts: 0 })).toBe(
			false,
		);
		expect(valid({ ...rounded, cadenceTicks: 42, lastPts: 466 })).toBe(false);
		expect(valid({ ...expected, cadenceTicks: null })).toBe(true);
	});
});

describe("File QC compared presentation timelines", () => {
	it.each([
		[1001, 59059, "LEADING"],
		[0, 58058, "TRAILING"],
		[1, 58059, "UNDETERMINED"],
	] as const)("compares exact fractional rates and localizes only whole slots", (firstPts, lastPts, missingPosition) => {
		const result = compareFileQcVideoTimelines({
			expected,
			output: {
				...expected,
				streamIndex: 4,
				timeBase: { num: 1, den: 30000 },
				cadenceTicks: 1001,
				frameCount: 59,
				firstPts,
				lastPts,
			},
			outputToExpectedOffsetSeconds: { num: 0, den: 1 },
		});
		expect(result).toEqual({
			status: "DIFFERENT",
			frameDelta: -1,
			durationDeltaSeconds: { num: "-1001", den: "30000" },
			missingPosition,
		});
	});

	it("does not treat independent origins as aligned and applies a verified shift exactly", () => {
		const output = { ...expected, firstPts: -60, lastPts: -1 };
		expect(
			compareFileQcVideoTimelines({
				expected,
				output,
				outputToExpectedOffsetSeconds: null,
			}),
		).toEqual({ status: "UNMEASURED", reason: "UNVERIFIED_ALIGNMENT" });
		expect(
			compareFileQcVideoTimelines({
				expected,
				output,
				outputToExpectedOffsetSeconds: { num: 1001, den: 500 },
			}),
		).toMatchObject({ status: "MATCH", frameDelta: 0, missingPosition: null });
	});

	it.each([
		[null, "MISSING_EVIDENCE"],
		[{ ...expected, lastPts: 57 }, "MISSING_EVIDENCE"],
		[{ ...expected, cadenceTicks: null }, "NONUNIFORM_CLOCK"],
		[{ ...expected, timeBase: { num: 1, den: 30 } }, "DIFFERENT_CADENCE"],
	] as const)("withholds a result if the timeline evidence lacks a comparable clock", (output, reason) => {
		expect(
			compareFileQcVideoTimelines({
				expected,
				output,
				outputToExpectedOffsetSeconds: { num: 0, den: 1 },
			}),
		).toEqual({ status: "UNMEASURED", reason });
	});
});
