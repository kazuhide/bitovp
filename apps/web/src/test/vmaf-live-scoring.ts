import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { computePooled, type LiveScoring, scoreLiveFrames } from "@bitovp/core";

export function liveScoreRow(
	status: LiveScoring["status"] | "unknown" | "unaligned" = "comparable",
) {
	const frames = [
		{ frameNum: 0, vmaf: 96, psnr: 32 },
		{ frameNum: 1, vmaf: 0, psnr: 0 },
		{ frameNum: 2, vmaf: 94, psnr: 30 },
	];
	if (status === "comparable") frames[1] = { frameNum: 1, vmaf: 95, psnr: 31 };
	const framesGzip = gzipSync(JSON.stringify(frames));
	const { scoring, pooled } = scoreLiveFrames({
		framesGzipSha256: createHash("sha256").update(framesGzip).digest("hex"),
		frames,
		stride: 1,
		masked: [false, status !== "comparable", false],
		aligned: frames.map(() => status !== "unavailable"),
		window: {
			comparable: true,
			disjoint: false,
			include: [true, true, true],
			commonSeconds: 0.1,
			reasons: [],
		},
	});

	const unknown = status === "unknown" || status === "unaligned";
	return {
		id: status,
		renditionRef: { label: status },
		framesGzip,
		pooled: {
			...(unknown ? computePooled(frames) : pooled),

			live: {
				offset: 0,
				confidence: 0.95,
				lowConfidence: false,
				fps: 30,
				sourceFrames: 30,
				distortedFrames: 3,
				coarseOffset: 0,
				drift: { detected: false, maxDriftFrames: 0, perSegmentOffsets: [] },
				loopMap: [],
				...(status === "unaligned" && { pooledWithoutAlignment: true }),
				...(!unknown && {
					scoring,
					includedFrames: scoring.included,
					unscoredFrames: scoring.total - scoring.scored,
				}),
			},
		},
	};
}

export function liveScoreJob() {
	return {
		id: "00000000-0000-4000-8000-0000000000a1",
		mode: "LIVE",
		model: "vmaf_v0.6.1",
		createdAt: new Date(),
		updatedAt: new Date(),
		status: "FINISHED",
		scoringVersion: 14,
		results: [
			liveScoreRow(),
			liveScoreRow("reference"),
			liveScoreRow("unavailable"),
			liveScoreRow("unknown"),
			liveScoreRow("unaligned"),
		],
	};
}
