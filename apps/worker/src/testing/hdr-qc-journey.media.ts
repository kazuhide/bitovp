import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { computePooled } from "@bitovp/core";
import {
	hdrJourneyReportPath,
	measureHdrJourney,
} from "./hdr-qc-journey-fixture";

test("the fixed comparison reports reproduce real HDR measurements", async () => {
	const actual = await measureHdrJourney(AbortSignal.timeout(90_000));
	const retained = JSON.parse(
		await readFile(hdrJourneyReportPath, "utf8"),
	) as typeof actual;
	assert.deepEqual(
		actual.map((report) => report.format),
		["HDR10", "HLG", "Dolby Vision 10.1"],
	);
	assert.deepEqual(actual[2]?.hdrMeasurement.distorted.dolbyVision, {
		profile: 10,
		compatibilityId: 1,
	});
	assert.equal(actual[1]?.hdrMeasurement.distorted.transfer, "arib-std-b67");
	assert.equal(actual[0]?.hdrMeasurement.distorted.transfer, "smpte2084");
	assert.equal(actual.length, retained.length);
	for (const [index, report] of actual.entries()) {
		const expected = retained[index];
		assert(expected);
		const { frames, pooled, ...identity } = report;
		const {
			frames: expectedFrames,
			pooled: expectedPooled,
			...expectedIdentity
		} = expected;
		assert.deepEqual(identity, expectedIdentity);
		assert.deepEqual(
			expectedPooled,
			computePooled(expectedFrames),
			`${report.format} stored aggregates must match the retained per-frame scores`,
		);
		assert.equal(frames.length, expectedFrames.length);
		for (const [i, frame] of frames.entries()) {
			const expectedFrame = expectedFrames[i];
			assert(expectedFrame);
			assert.equal(frame.frameNum, expectedFrame.frameNum);
			assert(
				Math.abs(frame.vmaf - expectedFrame.vmaf) <= 0.15,
				`${report.format} frame ${i} score differs from the stored comparison report`,
			);
		}
		assert(
			Math.abs(pooled.mean - expectedPooled.mean) <= 0.15,
			`${report.format} pooled score differs from the stored comparison report`,
		);
	}
});
