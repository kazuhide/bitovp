import {
	type ExperimentNvencSdkBinding,
	type ExperimentResult,
	type ExperimentTrialInput,
	experimentFrameCount,
	experimentNvencSdkVersion,
	type experimentQualityRequestSchema,
	experimentResultSchema,
	experimentRuntimeSchema,
	experimentScoringProfile,
	experimentSourceSchema,
	experimentTrialSchema,
	experimentVmafV1Profile,
	isExperimentNvencSdkFieldValue,
} from "@bitovp/core/encoding-experiments";
import { z } from "zod";
import { DEMO_VOD_SAMPLES } from "./vod-input-samples";

const digest = (letter: string) => letter.repeat(64);
const v1 = {
	scoringProfileId: experimentVmafV1Profile,
	scorerSha256: digest("b"),
	modelSha256: digest("c"),
	sourceSha256: digest("d"),
	officialRevision: "e".repeat(40),
	decoderRuntimeSha256: digest("f"),
};

export const gpuFixture = experimentRuntimeSchema.parse({
	schemaVersion: 1,
	runtimeId: digest("a"),
	gpuUuid: "GPU-00000000-0000-4000-8000-000000000001",
	gpuName: "Demo GPU",
	driverVersion: "0.0",
	supportedCodecs: ["H264", "HEVC", "AV1"],
	scoringProfileId: experimentScoringProfile,
	ffmpegSha256: digest("1"),
	ffprobeSha256: digest("2"),
	modelSha256: digest("3"),
	runnerSha256: digest("4"),
	sdkProbeSha256: digest("5"),
	maxNvencApiVersion: 208,
	additionalScoringProfiles: [v1],
	nvencSdk: { version: experimentNvencSdkVersion, catalogSha256: digest("6") },
});
export const capabilityId = gpuFixture.runtimeId;
export const demoCapabilities = (gpu: boolean) =>
	gpu
		? { ...gpuFixture, available: true, capabilityId }
		: { schemaVersion: 1, available: false, reason: "GPU_UNAVAILABLE" };

export const sources = DEMO_VOD_SAMPLES.filter(
	(sample) => sample.kind === "VIDEO",
).map((sample, i) => ({
	...experimentSourceSchema.parse({
		id: `demo-${sample.scene}`,
		label: sample.key.slice("samples/".length),
		sha256: digest(String(i + 1)),
	}),
	frames: (sample.durationMs * 30) / 1000,
}));

// A small subset of the checked-in 13.0 catalog. Never accept raw frame payloads.
const codecs = ["H264", "HEVC", "AV1"] as const;
export const sdkBindings: ExperimentNvencSdkBinding[] = [
	...["enableAQ", "enableTemporalAQ"].map((name) => ({
		field: `NV_ENC_RC_PARAMS.${name}`,
		phase: "session" as const,
		type: "boolean" as const,
		minimum: 0,
		maximum: 1,
		codecs,
	})),
	{
		field: "NV_ENC_PIC_PARAMS.encodePicFlags",
		phase: "picture",
		type: "integer",
		minimum: 0,
		maximum: 7,
		codecs,
	},
];

export type DemoTrial = Extract<ExperimentTrialInput, { preset: string }>;
export function supportsTrial(input: ExperimentTrialInput): input is DemoTrial {
	const source = sources.find((s) => s.id === input.sourceId);
	if (
		!source ||
		input.software ||
		Number(input.window.endPtsExclusive) > source.frames
	)
		return false;
	const valid = (
		fields: Record<string, boolean | number> | undefined,
		phase: string,
	) =>
		Object.entries(fields ?? {}).every(([field, value]) =>
			sdkBindings.some(
				(b) =>
					b.field === field &&
					b.phase === phase &&
					b.codecs.includes(input.codec) &&
					isExperimentNvencSdkFieldValue(b, value, input.codec),
			),
		);
	return (
		valid(input.sdk?.session, "session") &&
		(input.sdk?.pictures ?? []).every(
			(p) =>
				!p.qpMap && !p.metadata && !p.reconfigure && valid(p.fields, "picture"),
		)
	);
}

export const trialSchema = experimentTrialSchema.transform((input, ctx) => {
	if (supportsTrial(input)) return input;
	ctx.addIssue({
		code: "custom",
		message: "Use the demo source, frame range and NVENC catalog.",
	});
	return z.NEVER;
});

export function sampleTrial(
	codec: DemoTrial["codec"],
	rate: number,
): DemoTrial {
	return trialSchema.parse({
		sourceId: sources[0]?.id,
		window: {
			timeBase: { num: 1, den: 30 },
			startPts: "0",
			endPtsExclusive: "60",
		},
		codec,
		preset: "P5",
		tuning: "HIGH_QUALITY",
		config: {
			gopLength: 60,
			rcParams: { rateControlMode: "VBR", averageBitRate: rate },
		},
		additionalScoringProfiles: [experimentVmafV1Profile],
	});
}

// Fixed curves for comparing settings in the UI. No source bytes are read.
export function trialResult(input: DemoTrial): ExperimentResult {
	const { codec, config, sdk } = input;
	const frameCount = experimentFrameCount(input.window);
	const rate = config.rcParams.averageBitRate;
	const preset = Number(input.preset.slice(1));
	const boost = { H264: 0, HEVC: 3, AV1: 5 }[codec];
	const aq =
		sdk?.session?.["NV_ENC_RC_PARAMS.enableAQ"] ?? config.rcParams.enableAQ;
	const meanVmaf = Math.min(
		99,
		Math.round(
			(68 + (18 * rate) / (rate + 1800000) + boost + preset + (aq ? 1 : 0)) *
				100,
		) / 100,
	);
	const scoreMilli = Math.round(meanVmaf * 1000);
	const fieldCount =
		Object.keys(sdk?.session ?? {}).length +
		(sdk?.pictures ?? []).reduce(
			(n, p) => n + Object.keys(p.fields ?? {}).length,
			0,
		);
	return experimentResultSchema.parse({
		schemaVersion: 1,
		scoringProfileId: experimentScoringProfile,
		runtimeId: capabilityId,
		frameCount,
		scoreMilli,
		meanVmaf,
		videoBytes: String(
			Math.max(1, Math.round((rate * frameCount * 0.96) / 240)),
		),
		durationTicks: String(frameCount),
		timeBase: { num: 1, den: 30 },
		encodeMs: frameCount * (preset + 2 + boost),
		scoreMs: frameCount * 2,
		observedGopFrames: Math.min(config.gopLength, frameCount),
		...(fieldCount
			? { nvencSdkApplied: { fieldCount, manifestSha256: digest("7") } }
			: {}),
		...(input.additionalScoringProfiles
			? {
					additionalScores: [
						{
							status: "succeeded",
							scoringProfileId: v1.scoringProfileId,
							meanVmaf: (scoreMilli - 850) / 1000,
							scoreMilli: scoreMilli - 850,
							scoreMs: frameCount * 3,
							scorerSha256: v1.scorerSha256,
							modelSha256: v1.modelSha256,
						},
					],
				}
			: {}),
	});
}

type Candidate = {
	id: string;
	input: DemoTrial;
	result: ExperimentResult | null;
};
export function selectTrial(
	request: z.infer<typeof experimentQualityRequestSchema>,
	trials: Candidate[],
) {
	const { sourceId, window, scoringProfileId, constraints: c } = request;
	const rows = trials.filter(
		({ input }) =>
			input.sourceId === sourceId &&
			input.window.startPts === window.startPts &&
			input.window.endPtsExclusive === window.endPtsExclusive,
	);
	let incompleteCount = 0;
	// Match the assessment order in QualitySelection.lean. A known violation
	// takes precedence over missing evidence; equal scores prefer smaller IDs.
	const eligible = rows.flatMap(({ id, input, result }) => {
		if (c.codec && c.codec !== input.codec) return [];
		if (result) {
			if (
				c.bitrateLimitBps !== undefined &&
				BigInt(result.videoBytes) * 8n * BigInt(result.timeBase.den) >
					BigInt(c.bitrateLimitBps) *
						BigInt(result.durationTicks) *
						BigInt(result.timeBase.num)
			)
				return [];
			if (
				c.encodeTimeLimitMs !== undefined &&
				result.encodeMs > c.encodeTimeLimitMs
			)
				return [];
			if (
				c.gopFrames !== undefined &&
				result.observedGopFrames !== undefined &&
				c.gopFrames !== result.observedGopFrames
			)
				return [];
		}
		const additional = result?.additionalScores?.[0];
		const score =
			result?.scoringProfileId === scoringProfileId
				? result.scoreMilli
				: additional?.status === "succeeded" &&
						additional.scoringProfileId === scoringProfileId
					? additional.scoreMilli
					: undefined;
		if (
			score === undefined ||
			(c.gopFrames !== undefined && result?.observedGopFrames === undefined)
		) {
			incompleteCount++;
			return [];
		}
		return [{ id, score }];
	});
	const best = eligible.sort(
		(a, b) => b.score - a.score || (a.id < b.id ? -1 : 1),
	)[0];
	return {
		schemaVersion: 1,
		scoringProfileId,
		candidateCount: rows.length,
		eligibleCount: eligible.length,
		incompleteCount,
		ineligibleCount: rows.length - incompleteCount - eligible.length,
		status: best
			? "selected"
			: incompleteCount
				? "insufficient_evidence"
				: "no_feasible_candidate",
		trialId: best?.id,
	};
}
