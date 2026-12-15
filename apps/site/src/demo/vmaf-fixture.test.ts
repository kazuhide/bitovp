import {
	assessBandingFrames,
	computeBandingPooled,
	computePsnrPooled,
	localVmafExecutionOf,
} from "@bitovp/core";
import { expect, it } from "vitest";
import { validVmafDistribution } from "@/app/qc/vmaf-violin-geometry";
import { demoVmafReport } from "./fixtures";

it("charts all illustrative VMAF and PSNR scores across the bitrate ladder", () => {
	const job = demoVmafReport();
	expect(job.results.map((row) => row.renditionRef.height)).toEqual([
		1080, 720, 360,
	]);
	for (const row of job.results) {
		const { distribution, frames, frameCount, pooled } = row;
		expect(validVmafDistribution(distribution)).toBe(true);
		expect(distribution).toMatchObject({
			frameCount: frames.length,
			mean: pooled.mean,
			min: pooled.min,
			max: pooled.max,
		});
		expect(distribution.binWidth).toBeGreaterThan(0);
		expect(frames.filter((frame) => frame.worst)).toEqual([
			{ ...pooled.worstFrame, worst: true },
		]);
		expect(frames).toHaveLength(frameCount);
		expect(frames.every((frame) => Number.isFinite(frame.psnr))).toBe(true);
		expect(pooled.psnr).toEqual(
			computePsnrPooled(frames.map((frame) => frame.psnr)),
		);
		expect(localVmafExecutionOf(row)?.scoring.model).toBe(job.model);
		expect(row.preview).not.toHaveProperty("url");
	}
});

it("shows CAMBI plots and example review intervals from the same timed scores", () => {
	const job = demoVmafReport();
	expect(job.banding).toBe(true);
	expect(job.results.map((row) => row.bandingAssessment.severity)).toEqual([
		"PASS",
		"WARN",
		"FAIL",
	]);
	for (const row of job.results) {
		const { bandingFrames, bandingAssessment } = row;
		expect(bandingFrames).toHaveLength(row.bandingFrameCount);
		const scores = bandingFrames.map(
			({ frameNum, timestampSeconds, durationSeconds, cambi }) => ({
				frameNum,
				timestampSeconds,
				durationSeconds,
				cambi,
			}),
		);
		expect(row.pooled.banding).toEqual(computeBandingPooled(scores));
		expect(row.pooled.banding.durationSeconds).toBeCloseTo(10);
		expect(bandingAssessment).toMatchObject(
			assessBandingFrames(scores, bandingAssessment),
		);
		expect(row.bandingPreview).not.toHaveProperty("url");
	}
});
