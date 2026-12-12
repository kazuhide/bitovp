import { describe, expect, it } from "vitest";
import {
	compareFileQcVideoTimelines,
	createFileQcTimelineCapture,
	type FileQcVideoTimeline,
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
