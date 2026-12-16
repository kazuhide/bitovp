import type { ProcessRunner } from "../feeder/supervisor";
import type { LocalQualityWork } from "../vmaf/local-resources";
import { ResourceUnavailableError } from "../vmaf/resource-admission";
import { VmafResourceLeaseError } from "../vmaf/resource-leases";
import type { NormalizedStructuralProbe } from "./structure";

export type FileQcQualityWork = {
	run: LocalQualityWork;
	supervisedRunner?: ProcessRunner;
};

const MIB = 1024 ** 2;
export const FILE_QC_STRUCTURAL_PROBE_BYTES = 512 * MIB;

function requiredPositiveInteger(value: number | null): number {
	if (value === null || !Number.isSafeInteger(value) || value <= 0)
		throw new ResourceUnavailableError("metadata");
	return value;
}

/** Conservative admission estimate for the single-threaded software graph.
 * Allows for decoder frame pools, video filters and audio track fan-out.
 * Actual peak RSS is workload dependent. */
export function estimateFileQcScanBytes(
	structure: NormalizedStructuralProbe,
	shadow = false,
) {
	const video = structure.video.find((candidate) => !candidate.attachedPicture);
	const pixels = video
		? requiredPositiveInteger(video.width) *
			requiredPositiveInteger(video.height)
		: 0;
	const audioBytes = structure.audio
		.filter((track) => !track.skipAudioAnalysis)
		.reduce(
			(bytes, track) =>
				bytes +
				32 * MIB +
				64 *
					requiredPositiveInteger(track.channels) *
					requiredPositiveInteger(track.sampleRate),
			0,
		);
	const streams = structure.audio.filter(
		(t) => !t.skipAudioAnalysis && !t.isDolbyE,
	).length;
	const native = streams * 512 * 1024 + (video ? 2 * pixels + 256 * 1024 : 0);
	// Reserve the bounded native state plus parser objects and scratch space.
	const measurement = shadow
		? native + (streams + Number(!!video)) * 8 * MIB
		: 0;
	return 512 * MIB + 128 * pixels + audioBytes + measurement;
}

/** Plan for additional one-thread encoder and scale/filter frame pools. */
export function estimateFileQcRemediationBytes(
	structure: NormalizedStructuralProbe,
	recipes: readonly RemediationRecipe[],
) {
	const video = structure.video.find((track) => !track.attachedPicture);
	const sourcePixels = video
		? requiredPositiveInteger(video.width) *
			requiredPositiveInteger(video.height)
		: 0;
	const largestFrame = recipes.reduce(
		(pixels, recipe) =>
			recipe.kind === "PILLARBOX_SCALE_PAD"
				? Math.max(pixels, recipe.width * recipe.height)
				: pixels,
		sourcePixels,
	);
	return estimateFileQcScanBytes(structure) + 256 * MIB + 192 * largestFrame;
}

export function fileQcAdmissionFailure(error: unknown): {
	code: string;
	retry: boolean;
} | null {
	if (error instanceof VmafResourceLeaseError)
		return {
			code:
				error.code === "LOST"
					? "FILE_QC_RESOURCE_LEASE_LOST"
					: "FILE_QC_RESOURCE_COORDINATOR_UNAVAILABLE",
			retry: true,
		};
	if (!(error instanceof ResourceUnavailableError)) return null;
	switch (error.reason) {
		case "metadata":
			return { code: "FILE_QC_RESOURCE_METADATA_UNAVAILABLE", retry: false };
		case "unknown":
			return { code: "FILE_QC_RESOURCE_MEASUREMENT_UNAVAILABLE", retry: false };
		case "estimate":
			return { code: "FILE_QC_RESOURCE_CAPACITY_EXCEEDED", retry: false };
		case "headroom":
			return { code: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE", retry: true };
	}
}

import type { RemediationRecipe } from "@bitovp/core";
