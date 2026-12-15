import {
	computeFileQcVerdict,
	type FileQcFinding,
	qcProfileRulesSchema,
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
	number: number,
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
		id: sampleId(number),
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
					911,
					"VIDEO_BLACK",
					"Black frames persist for one second during the transition.",
					3,
					4,
				),
				finding(
					912,
					"AUDIO_SILENCE",
					"The stereo track falls silent across the same transition.",
					2.5,
					5,
				),
				finding(
					913,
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
					914,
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
type Sample = ReturnType<typeof demoFileQcSamples>[number];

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
): FileQcListItem {
	const verdict = computeFileQcVerdict(
		sample.findings.map(verdictFinding),
		[],
		false,
	);
	// Detections stay in the summary after review, as in the installed queue.
	const lead = sample.findings[0];
	return {
		id: sample.id,
		bucket: DEMO_BUCKET,
		objectKey: `samples/big-buck-bunny-${sample.name}.mp4`,
		direction: sample.name === "master" ? "INTAKE" : "OUTPUT",
		status: "FINISHED",
		progressPct: 100,
		verdict,
		encodingJobId: null,
		referenceQcJobId: null,
		createdAt: new Date(sample.createdAt).toISOString(),
		finishedAt: new Date(sample.createdAt + 15_000).toISOString(),
		cancelRequestedAt: null,
		...(includeSummary && lead && verdict !== "PASS"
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

export function fileQcDetail(sample: Sample): FileQcDetail {
	const { height, findings, size } = sample;
	const versionId = `demo-${sample.name}-v1`;
	return {
		...fileQcListItem(sample),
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
			rules: qcProfileRulesSchema.parse({
				formatVersion: 1,
				standardProfile: "FULL_SIGNAL_REVIEW",
				rules: findings.map((f) => ({
					id: f.ruleId,
					severity: f.severity,
					thresholds: f.expected,
				})),
			}),
		},
		structuralProbe: {
			container: { formats: ["mp4"], durationMs },
			video: [
				{
					index: 0,
					codec: "h264",
					width: (height * 16) / 9,
					height,
					frameRate: { num: fps, den: 1 },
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
		signalSummary: {
			durationMs,
			audio: [
				{
					track: { stream: 1, isDolbyE: false },
					loudnessSampleCount: 10,
					phaseSampleCount: 0,
					loudness: {
						integratedCentiLufs: -2400,
						truePeakCentiDbTp: sample.name === "1080p" ? -70 : -270,
					},
				},
			],
		},
		findingCounts: {
			FATAL: 0,
			ERROR: findings.filter((f) => f.severity === "ERROR").length,
			WARN: findings.filter((f) => f.severity === "WARN").length,
			INFO: 0,
		},
		recommendedActions: null,
	};
}
