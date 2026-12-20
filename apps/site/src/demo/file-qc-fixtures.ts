import {
	computeFileQcVerdict,
	type FileQcFinding,
	type QcProfileRules,
	qcProfileRulesSchema,
	type RemediationRecipe,
	standardFileQcStageChecks,
} from "@bitovp/core";
import { clock } from "@/app/qc/files/[id]/review-clock";
import type {
	FileQcDetail,
	FileQcFindingItem,
	FileQcListItem,
} from "@/app/qc/files/file-qc-shared";
import { DEMO_BUCKET, demoSession } from "./fixtures";

const durationMs = 10_000;
const fps = 24;
const sampleId = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function finding(
	id: string,
	ruleId: "VIDEO_BLACK" | "VIDEO_FREEZE" | "AUDIO_SILENCE" | "AUDIO_TRUE_PEAK",
	message: string,
	startSec: number | null,
	endSec: number | null,
): FileQcFindingItem {
	const video = ruleId.startsWith("VIDEO");
	const peak = ruleId === "AUDIO_TRUE_PEAK";
	const durationSec =
		startSec !== null && endSec !== null ? endSec - startSec : null;
	return {
		id,
		ruleId,
		category: video ? "VIDEO_DEFECT" : peak ? "AUDIO_LOUDNESS" : "AUDIO_DEFECT",
		severity: ruleId === "VIDEO_BLACK" ? "ERROR" : "WARN",
		streamIndex: video ? 0 : 1,
		ignoredByRegion: false,
		startSec,
		endSec,
		durationSec,
		startFrame: video && startSec !== null ? startSec * fps : null,
		endFrame: video && endSec !== null ? endSec * fps : null,
		timecodeStart: startSec === null ? null : clock(startSec * 1000),
		timecodeEnd: endSec === null ? null : clock(endSec * 1000),
		message,
		measured:
			durationSec === null
				? { truePeakCentiDbTp: -70 }
				: { effectiveDurationMs: durationSec * 1000 },
		expected: peak
			? { maximumCentiDbTp: -200 }
			: { minimumMs: ruleId === "VIDEO_BLACK" ? 500 : 2000 },
		hasEvidenceThumbnail: false,
		reviewStatus: "OPEN",
		reviewNote: null,
		reviewedAt: null,
	};
}

// Independent examples of a failed intake and two output checks, all simulated.
export function demoFileQcSamples(now: number) {
	return [
		{
			name: "master",
			height: 1080,
			size: 14_000_000,
			findings: [
				finding(
					sampleId(911),
					"VIDEO_BLACK",
					"Black frames persist for one second during the transition.",
					3,
					4,
				),
				finding(
					sampleId(912),
					"AUDIO_SILENCE",
					"The stereo track falls silent across the same transition.",
					2.5,
					5,
				),
				finding(
					sampleId(913),
					"VIDEO_FREEZE",
					"The picture remains unchanged for 60 frames.",
					7,
					9.5,
				),
			],
		},
		{
			name: "1080p",
			height: 1080,
			size: 5_800_000,
			findings: [
				finding(
					sampleId(914),
					"AUDIO_TRUE_PEAK",
					"The measured true peak is -0.7 dBTP, above the -2 dBTP limit.",
					null,
					null,
				),
			],
		},
		{ name: "720p", height: 720, size: 3_200_000, findings: [] },
	].map((sample, index) => ({
		...sample,
		id: sampleId(901 + index),
		createdAt: now - (index + 1) * 60_000,
	}));
}
export type Sample = ReturnType<typeof demoFileQcSamples>[number] & {
	objectKey?: string;
	credentialId?: string;
	width?: number;
	durationMs?: number;
	direction?: FileQcListItem["direction"];
	referenceQcJobId?: string;
	rules?: QcProfileRules;
	canceledAt?: number;
	requestKey?: string;
	intent?: string;
	centiLufs?: number;
	peak?: number;
	frameRate?: { num: number; den: number };
	timecode?: string;
	codec?: string;
	audioPassthrough?: boolean;
	corrected?: boolean;
};

export function audioLevels(sample: Sample) {
	return {
		integratedCentiLufs: sample.centiLufs ?? -2400,
		truePeakCentiDbTp: sample.peak ?? (sample.name === "1080p" ? -70 : -270),
	};
}

// An output can introduce a violation even when the source was clean.
// Use the same profile snapshot and threshold units on both sides.
export function peakFindings(
	peak: number,
	profile?: QcProfileRules,
): FileQcFindingItem[] {
	const rule = profile?.rules.find((r) => r.id === "AUDIO_TRUE_PEAK");
	if (rule?.enabled === false) return [];
	const raw = rule?.thresholds.maximumCentiDbTp;
	const limit = typeof raw === "number" ? raw : raw ? raw.num / raw.den : -200;
	if (peak <= limit) return [];
	const message = `The measured true peak is ${peak / 100} dBTP, above the ${limit / 100} dBTP limit.`;
	return [
		{
			...finding(crypto.randomUUID(), "AUDIO_TRUE_PEAK", message, null, null),
			measured: { truePeakCentiDbTp: peak },
			expected: { maximumCentiDbTp: limit },
			severity: rule?.severity ?? "WARN",
		},
	];
}

export function correctedSample(
	source: Sample,
	recipe: RemediationRecipe,
	id: string,
	createdAt: number,
): Sample {
	const loudness = recipe.kind === "LOUDNESS_2PASS_NORMALIZE" ? recipe : null;
	const peak = loudness
		? Math.round(loudness.truePeakDbtp * 100)
		: audioLevels(source).truePeakCentiDbTp;
	const output = structuredClone(source);
	output.id = id;
	output.createdAt = createdAt;
	output.objectKey = `corrected/${id}/output.mp4`;
	output.direction = "OUTPUT";
	output.referenceQcJobId =
		fileQcListItem(source).direction === "INTAKE"
			? source.id
			: source.referenceQcJobId;
	delete output.requestKey;
	delete output.intent;
	output.corrected = true;
	if (recipe.kind === "REMUX_TIMECODE") output.timecode = recipe.timecode;
	if (recipe.kind === "HARD_TELECINE")
		output.frameRate = { num: 30000, den: 1001 };
	if (recipe.kind === "INVERSE_TELECINE")
		output.frameRate = { num: 24000, den: 1001 };
	if (recipe.kind === "NORMALIZE_INTERMEDIATE_CODEC")
		output.codec = recipe.codec;
	if (recipe.kind === "REMUX_AUDIO_PASSTHROUGH") output.audioPassthrough = true;
	if (recipe.kind === "PILLARBOX_SCALE_PAD") {
		output.height = recipe.height;
		output.width = recipe.width;
	}
	if (loudness) {
		output.centiLufs = Math.round(loudness.targetLufs * 100);
		output.peak = peak;
	}
	output.findings = output.findings
		.filter((f) => f.ruleId !== "AUDIO_TRUE_PEAK")
		.map((f) => ({
			...f,
			id: crypto.randomUUID(),
			reviewStatus: "OPEN",
			reviewNote: null,
			reviewedAt: null,
		}));
	output.findings.push(...peakFindings(peak, output.rules));
	return output;
}

function verdictFinding(finding: FileQcFindingItem): FileQcFinding {
	const { id, ruleId, severity, ignoredByRegion, reviewStatus } = finding;
	const approval = {
		actor: demoSession.displayName,
		reason: finding.reviewNote ?? "",
	};
	return {
		id,
		ruleId,
		severity,
		ignoredByRegion,
		review: reviewStatus === "WAIVED" ? { WAIVED: { approval } } : reviewStatus,
	};
}

export function fileQcListItem(
	sample: Sample,
	includeSummary = false,
	stage: 0 | 1 | 2 = 2,
): FileQcListItem {
	const status =
		sample.canceledAt !== undefined
			? "CANCELED"
			: (["PENDING", "ANALYZING", "FINISHED"] as const)[stage];
	const finishedAt =
		sample.canceledAt ??
		(stage === 2 ? sample.createdAt + (sample.objectKey ? 1800 : 15000) : null);
	const verdict =
		status !== "FINISHED"
			? null
			: computeFileQcVerdict(sample.findings.map(verdictFinding), [], false);
	// Detections stay in the summary after review, as in the installed queue.
	const lead = sample.findings[0];
	return {
		id: sample.id,
		bucket: DEMO_BUCKET,
		objectKey: sample.objectKey ?? `samples/big-buck-bunny-${sample.name}.mp4`,
		direction:
			sample.direction ?? (sample.name === "master" ? "INTAKE" : "OUTPUT"),
		status,
		progressPct: status === "CANCELED" ? 0 : stage * 50,
		verdict,
		encodingJobId: null,
		referenceQcJobId: sample.referenceQcJobId ?? null,
		createdAt: new Date(sample.createdAt).toISOString(),
		finishedAt: finishedAt === null ? null : new Date(finishedAt).toISOString(),
		cancelRequestedAt:
			sample.canceledAt === undefined
				? null
				: new Date(sample.canceledAt).toISOString(),
		...(includeSummary && verdict && lead && verdict !== "PASS"
			? {
					queueSummary: {
						count: sample.findings.length,
						ruleId: lead.ruleId,
						category: lead.category,
						severity: lead.severity,
						startSec: lead.startSec,
						reviewStatus: lead.reviewStatus,
						confirmedIntentional: false,
						unmeasured: false,
					},
				}
			: {}),
	};
}

export function fileQcDetail(
	sample: Sample,
	stage: 0 | 1 | 2 = 2,
): FileQcDetail {
	const { height, size } = sample;
	const item = fileQcListItem(sample, false, stage);
	const finished = item.status === "FINISHED";
	const findings = finished ? sample.findings : [];
	const structureOnly =
		sample.rules &&
		standardFileQcStageChecks(sample.rules.standardProfile, item.direction)
			.signalScan === "STRUCTURE_ONLY";
	const versionId = `demo-${sample.corrected ? sample.id : sample.name}-v1`;
	return {
		...item,
		findings,
		error: null,
		targetBytes: String(size),
		sourceIdentity: { size, versionId },
		provenance: {
			simulated: true,
			target: {
				objectVersion: versionId,
				sha256: "simulated",
				profileDigest: "simulated",
			},
			runtime: {
				ffmpegVersion: "simulated",
				ffprobeVersion: "simulated",
				mediaInfoVersion: "simulated",
			},
		},
		profileSnapshot: {
			formatVersion: 1,
			rules:
				sample.rules ??
				qcProfileRulesSchema.parse({
					formatVersion: 1,
					standardProfile: "FULL_SIGNAL_REVIEW",
					rules: findings.map((f) => ({
						id: f.ruleId,
						severity: f.severity,
						thresholds: f.expected,
					})),
				}),
		},
		structuralProbe: !finished
			? null
			: {
					container: {
						formats: ["mp4"],
						durationMs: sample.durationMs ?? durationMs,
						...(sample.timecode ? { timecode: sample.timecode } : {}),
					},
					video: [
						{
							index: 0,
							codec: "h264",
							...(sample.codec
								? {
										pixelFormat:
											sample.codec === "H264_INTRA_10BIT"
												? "yuv420p10le"
												: "yuv420p",
									}
								: {}),
							width: sample.width ?? (height * 16) / 9,
							height,
							frameRate: sample.frameRate ?? { num: fps, den: 1 },
							frameRateMode: "CFR",
							attachedPicture: false,
						},
					],
					audio: [
						{
							index: 1,
							codec: "aac",
							channels: 2,
							channelLayout: "stereo",
							sampleRate: 48_000,
						},
					],
				},
		signalSummary:
			!finished || structureOnly
				? null
				: {
						durationMs: sample.durationMs ?? durationMs,
						audio: [
							{
								track: { stream: 1, isDolbyE: false },
								loudnessSampleCount: 10,
								phaseSampleCount: 0,
								loudness: audioLevels(sample),
							},
						],
					},
		findingCounts: {
			FATAL: findings.filter((f) => f.severity === "FATAL").length,
			ERROR: findings.filter((f) => f.severity === "ERROR").length,
			WARN: findings.filter((f) => f.severity === "WARN").length,
			INFO: findings.filter((f) => f.severity === "INFO").length,
		},
		recommendedActions: null,
	};
}
