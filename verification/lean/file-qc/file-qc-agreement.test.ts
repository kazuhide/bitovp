import { boundedReviewSlice, channelWindow } from "../../../apps/web/src/lib/file-qc-review-bounds";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareLine, sampleCue } from "../../../apps/web/src/app/qc/files/[id]/burnin-analysis";
import { type GainInput, projectGain } from "../../../apps/web/src/app/qc/files/[id]/channel-gain";
import { evidenceDurationMs } from "../../../apps/web/src/app/qc/files/[id]/review-coverage";
import {
	type FrameGrid,
	stepReviewFrame,
} from "../../../apps/web/src/app/qc/files/[id]/review-frames";
import {
	avDelta,
	previewLuma,
	readingFlags,
} from "../../../apps/web/src/app/qc/files/[id]/review-measures";
import {
	subtitleActive,
	subtitleSpeechDelta,
	subtitleTiming,
} from "../../../apps/web/src/app/qc/files/[id]/subtitle-timing";
import {
	type AdmCoverage,
	checkAdmCoverage,
} from "../../../apps/web/src/app/qc/files/adm/coverage";
import { includePeak } from "../../../apps/web/src/app/qc/files/adm/pcm-peak";
import {
	includeSample,
	reviewDelta,
} from "../../../apps/web/src/app/qc/files/review-delta";
import {
	matchesRemediationAvc,
	planRemediationAvc,
	type RemediationAvcOutput,
	type RemediationAvcRequest,
	type RemediationAvcTarget,
} from "../../../apps/worker/src/file-qc/remediation-avc";
import {
	chooseFileQcAcquisition,
	type FileQcAcquisitionEvidence,
	type FileQcAcquisitionPolicy,
	fileQcAcquisitionModeSchema,
	fileQcAcquisitionScopeSchema,
	fileQcStoragePlacementSchema,
	fileQcStructuralStateSchema,
	mayAcceptFileQcAcquisitionEvidence,
	pinFileQcRangeSource,
} from "../../../packages/core/src/file-qc/acquisition-policy";
import {
	classifyFileQcIntervalFinding,
	type FileQcIntervalFindingInput,
} from "../../../packages/core/src/file-qc/ignore-regions";
import {
	type StandardFileQcProfile,
	standardFileQcProfileSchema,
	standardFileQcStageChecks,
} from "../../../packages/core/src/file-qc/profiles";
import {
	mayBeginFileQcPromotion,
	mayCompleteFileQcPublication,
	mayRejectFirstFileQcPublicationConflict,
} from "../../../packages/core/src/file-qc/publication-fence";
import {
	createFileQcReferenceEvaluator,
	type FileQcOutputFinding,
	type FileQcReferenceAudioObservation,
	type FileQcReferenceContext,
	type FileQcReferenceReport,
	matchesFileQcReferenceAudioClock,
} from "../../../packages/core/src/file-qc/reference-diff";
import {
	refundRemediationCapacityWait,
	type RemediationCapacityInput,
	reserveRemediationAttempt,
	reserveRemediationRenderAttempt,
} from "../../../packages/core/src/file-qc/remediation-attempts";
import {
	type ArtifactCheck,
	type ArtifactConstraint,
	type ArtifactConstraintOutcome,
	artifactConstraintFindingSeverity,
	type ArtifactRegexEvidence,
	evaluateArtifactCheck,
	evaluateArtifactDeliverySpec,
} from "../../../packages/core/src/file-qc/spec-v2";
import type {
	FileQcDirection,
	FileQcOnFail,
} from "../../../packages/core/src/file-qc/types";
import {
	allowsFileQcPublication,
	computeFileQcVerdict,
	type FileQcFinding,
	type FileQcTargetIdentity,
} from "../../../packages/core/src/file-qc/verdict";

import {
	evaluateSampledFieldOrder,
	SAMPLED_MAX_FRAMES,
	type SampledFieldOrderInput,
} from "./sampled-field-order";

import { inspectWindow } from "../../../apps/web/src/app/qc/files/package-window";
import {
	fileQcSceneTransfer,
	intakeSceneDisposition,
	sceneOverlap,
	standardIntakeSceneNote,
} from "../../../packages/core/src/file-qc/scene-review";
import { fileQcWarningAccepted, fileQcPromotionReadiness, fileQcStageGateDecision } from "../../../packages/core/src/file-qc/stage-gates";

type Fraction = { num: number; den: number };
type WireValue =
	| "null"
	| { int: { value: number } }
	| { rat: { value: Fraction } }
	| { str: { value: string } }
	| { bool: { value: boolean } };

type WireCheck = {
	actual: WireValue | null;
	constraint: {
		requireMeasured: boolean;
		expect: {
			eq: WireValue | null;
			notEq: WireValue | null;
			oneOf: WireValue[] | null;
			gte: Fraction | null;
			lte: Fraction | null;
			regex: string | null;
		};
	};
	regexEvidence: ArtifactRegexEvidence | null;
};

type Approval = { actor: string; reason: string };
type CompletedReport = {
	reportId: string;
	direction: FileQcDirection;
	target: FileQcTargetIdentity;
	findings: FileQcFinding[];
};

type WireInterval = { startMs: number; endMs: number };

type InputByOperation = {
	window: Parameters<typeof inspectWindow>[0];
	sceneTransfer: Parameters<typeof fileQcSceneTransfer>[0];
	sceneDisposition: Parameters<typeof intakeSceneDisposition>[0];
	standardIntakeSceneNote: Parameters<typeof standardIntakeSceneNote>[0];
	sceneOverlap: Parameters<typeof sceneOverlap>[0];
	promotionReadiness: Parameters<typeof fileQcPromotionReadiness>[0];
	warningAccepted: Parameters<typeof fileQcWarningAccepted>[0];
	stageGate: Parameters<typeof fileQcStageGateDecision>[0];
	readingFlags: {
		metrics: Parameters<typeof readingFlags>[0];
		policy: Parameters<typeof readingFlags>[1];
	};
	avDelta: { video: Parameters<typeof avDelta>[0]; audio: Parameters<typeof avDelta>[1] };
	previewLuma: { r: number; g: number; b: number };
	evidenceDurationMs: WireInterval[];
	subtitleTiming: { cues: WireInterval[]; durationMs: number | null };
	subtitleActive: { cue: WireInterval; ms: number };
	subtitleSpeechDelta: {
		cue: WireInterval;
		speech: WireInterval | null;
		startToleranceMs: number;
		endToleranceMs: number;
	};
	reviewSlice: { size: number; start: number; limit: number };
	channelWindow: { durationMs: number; atMs: number };
	reviewFrameStep: {
		grid: FrameGrid;
		startUs: number;
		endUs: number;
		currentUs: number;
		direction: -1 | 1;
	};
	projectGain: GainInput;
	reviewDelta: {
		input: Parameters<typeof reviewDelta>[0];
		output: Parameters<typeof reviewDelta>[1];
	};
	pcmExtrema: number[];
	pcmPeak: number[];
	admCoverage: AdmCoverage;
	burninSample: Parameters<typeof sampleCue>[0];
	burninShape: Parameters<typeof compareLine>[0];
	pinRangeSource: { size: number; etag: string | null; versionId: string | null };
	chooseAcquisition: FileQcAcquisitionPolicy;
	acquisitionEvidence: FileQcAcquisitionEvidence;
	sampledFieldOrder: SampledFieldOrderInput;
	artifactConstraint: WireCheck;
	artifactFinding: {
		outcome: ArtifactConstraintOutcome;
		configured: ArtifactConstraint["severity"];
	};
	deliverySpec: {
		formatVersion: 1 | 2;
		planCompliant: boolean;
		artifactChecks: WireCheck[];
	};
	verdict: {
		findings: FileQcFinding[];
		remediableRules: string[];
		remediationEnabled: boolean;
	};
	publish: {
		mode: FileQcOnFail;
		expected: FileQcTargetIdentity;
		report: CompletedReport | null;
		override: { reportId: string; approval: Approval } | null;
	};
	firstPublicationConflict: Parameters<
		typeof mayRejectFirstFileQcPublicationConflict
	>[0];
	profile: { profile: StandardFileQcProfile; direction: FileQcDirection };
	ignoreRegions: FileQcIntervalFindingInput & { durationMs: number };
	referenceDiff: Omit<FileQcReferenceContext, "intake"> & {
		intake: Omit<FileQcReferenceReport, "status"> | null;
		output: FileQcOutputFinding;
	};
	referenceAudioClock: {
		intake: FileQcReferenceAudioObservation;
		output: FileQcReferenceAudioObservation;
	};
	remediationCapacity: RemediationCapacityInput;
	remediationAvc: RemediationAvcRequest;
	remediationAvcOutput: {
		target: RemediationAvcTarget;
		output: RemediationAvcOutput;
	};
};

type Operation = keyof InputByOperation;
type Request = {
	[K in Operation]: {
		schemaVersion: 1;
		operation: K;
		input: InputByOperation[K];
	};
}[Operation];
type Fixture = { name: string; request: Request; expected: unknown };

function request<K extends Operation>(
	operation: K,
	input: InputByOperation[K],
) {
	return { schemaVersion: 1 as const, operation, input };
}

function decodeValue(value: WireValue | null) {
	if (value === null) return undefined;
	if (value === "null") return null;
	if ("int" in value) return value.int.value;
	if ("rat" in value) return value.rat.value;
	if ("str" in value) return value.str.value;
	return value.bool.value;
}

function decodeCheck({
	actual,
	constraint,
	regexEvidence,
}: WireCheck): ArtifactCheck {
	const expect = constraint.expect;
	return {
		actual: decodeValue(actual),
		constraint: {
			requireMeasured: constraint.requireMeasured,
			expect: {
				eq: decodeValue(expect.eq),
				notEq: decodeValue(expect.notEq),
				oneOf: expect.oneOf?.map(decodeValue),
				gte: expect.gte ?? undefined,
				lte: expect.lte ?? undefined,
				regex: expect.regex ?? undefined,
			},
		},
		regexEvidence,
	};
}

function interval({ startMs, endMs }: WireInterval) {
	return { from: startMs, to: endMs };
}

function evaluateInTypeScript(entry: Request): unknown {
	switch (entry.operation) {
		case "window": return inspectWindow(entry.input);
		case "sceneTransfer": return fileQcSceneTransfer(entry.input);
		case "sceneDisposition": return intakeSceneDisposition(entry.input);
		case "standardIntakeSceneNote": return standardIntakeSceneNote(entry.input);
		case "sceneOverlap": return sceneOverlap(entry.input);
		case "promotionReadiness":
			return fileQcPromotionReadiness(entry.input);
		case "warningAccepted": return fileQcWarningAccepted(entry.input);
		case "stageGate":
			return fileQcStageGateDecision(entry.input);
		case "readingFlags":
			return readingFlags(entry.input.metrics, entry.input.policy);
		case "avDelta":
			return avDelta(entry.input.video, entry.input.audio);
		case "previewLuma":
			return previewLuma(entry.input.r, entry.input.g, entry.input.b);
		case "evidenceDurationMs":
			return evidenceDurationMs(entry.input.map(interval));
		case "subtitleTiming":
			return subtitleTiming(entry.input.cues.map(interval), entry.input.durationMs);
		case "subtitleActive":
			return subtitleActive(interval(entry.input.cue), entry.input.ms);
		case "subtitleSpeechDelta":
			return subtitleSpeechDelta(
				interval(entry.input.cue),
				entry.input.speech ? interval(entry.input.speech) : null,
				{ startMs: entry.input.startToleranceMs, endMs: entry.input.endToleranceMs },
			);
		case "reviewSlice":
			return boundedReviewSlice(entry.input.size, entry.input.start, entry.input.limit);
		case "channelWindow":
			return channelWindow(entry.input.durationMs, entry.input.atMs);
		case "reviewFrameStep": {
			const { grid, startUs, endUs, currentUs, direction } = entry.input;
			const step = stepReviewFrame(
				grid,
				{ startSeconds: startUs / 1e6, endSeconds: endUs / 1e6 },
				currentUs / 1e6,
				direction,
			);
			return step && { index: step.index, timeUs: Math.round(step.seconds * 1e6) };
		}
		case "projectGain":
			return projectGain(entry.input);
		case "reviewDelta":
			return reviewDelta(entry.input.input, entry.input.output);
		case "pcmPeak": {
			let peak: ReturnType<typeof includePeak> | undefined;
			for (const [offset, sample] of entry.input.entries()) {
				peak = includePeak(peak, sample, offset);
			}
			return peak ?? null;
		}
		case "pcmExtrema": {
			let bin: ReturnType<typeof includeSample> | undefined;
			for (const sample of entry.input) bin = includeSample(bin, sample);
			return bin ?? null;
		}
		case "burninSample":
			return sampleCue(entry.input);
		case "burninShape":
			return compareLine(entry.input);
		case "admCoverage":
			return checkAdmCoverage(entry.input).issues.length === 0;
		case "artifactConstraint":
			return evaluateArtifactCheck(decodeCheck(entry.input));
		case "artifactFinding":
			return artifactConstraintFindingSeverity(entry.input.outcome, entry.input.configured);
		case "deliverySpec":
			return evaluateArtifactDeliverySpec(
				entry.input.planCompliant,
				entry.input.artifactChecks.map(decodeCheck),
			);
		case "verdict":
			return computeFileQcVerdict(
				entry.input.findings,
				entry.input.remediableRules,
				entry.input.remediationEnabled,
			);
		case "publish": {
			const { mode, expected, report, override } = entry.input;
			// Lean's CompletedQc constructor already establishes completion.
			const completed = report && { ...report, status: "FINISHED" };
			return allowsFileQcPublication(mode, expected, completed, override);
		}
		case "firstPublicationConflict":
			return mayRejectFirstFileQcPublicationConflict(entry.input);
		case "profile":
			return standardFileQcStageChecks(
				entry.input.profile,
				entry.input.direction,
			);
		case "ignoreRegions": {
			const { tailRegionUnavailable, ...result } =
				classifyFileQcIntervalFinding(entry.input);
			assert.equal(tailRegionUnavailable, false);
			return result;
		}
		case "pinRangeSource": {
			const { size, etag, versionId } = entry.input;
			const pinned = pinFileQcRangeSource({
				size,
				etag: etag ?? undefined,
				versionId: versionId ?? undefined,
			});
			return pinned && {
				size: pinned.size,
				etag: pinned.etag ?? null,
				versionId: pinned.versionId ?? null,
			};
		}
		case "chooseAcquisition":
			return chooseFileQcAcquisition(entry.input);
		case "acquisitionEvidence":
			return mayAcceptFileQcAcquisitionEvidence(entry.input);
		case "sampledFieldOrder":
			return evaluateSampledFieldOrder(entry.input);
		case "referenceDiff": {
			const { output, intake, ...context } = entry.input;
			const result = createFileQcReferenceEvaluator({
				...context,
				intake: intake && { ...intake, status: "FINISHED" },
			})(output);
			return {
				originalSeverity: result.originalSeverity,
				effectiveSeverity: result.effectiveSeverity,
				matchedIntakeReportId: result.matchedIntakeReportId,
			};
		}
		case "referenceAudioClock":
			return matchesFileQcReferenceAudioClock(
				entry.input.intake,
				entry.input.output,
			);
		case "remediationAvc":
			return planRemediationAvc(entry.input);
		case "remediationAvcOutput":
			return matchesRemediationAvc(entry.input.target, entry.input.output);
		case "remediationCapacity": {
			const { current, maxAttempts } = entry.input;
			return {
				claim: reserveRemediationAttempt(current, maxAttempts),
				nextRenderAttempt: reserveRemediationRenderAttempt(current, maxAttempts),
				refund: refundRemediationCapacityWait(entry.input),
			};
		}
	}
}

const oracle = fileURLToPath(
	new URL(".lake/build/bin/bitovp-file-qc-oracle", import.meta.url),
);

function evaluateInLean(
	requests: readonly { schemaVersion: 1; operation: string; input: unknown }[],
): unknown[] {
	assert.ok(
		existsSync(oracle),
		"Build the file QC oracle with lake build before running agreement",
	);
	const result: unknown = JSON.parse(
		execFileSync(oracle, {
			input: JSON.stringify(requests),
			encoding: "utf8",
			maxBuffer: 4 * 1024 * 1024,
			timeout: 30_000,
		}),
	);
	assert.ok(Array.isArray(result), "The oracle returned a batch");
	assert.equal(
		result.length,
		requests.length,
		"The oracle answered every request",
	);
	return result;
}

test("scene transfer cannot accept an extension or infer consent",()=>{
 checkMeasures(Array.from({length:128},(_,i)=>request("sceneTransfer",{
  aligned:!!(i&1),overlap:!!(i&2),contained:!!(i&4),exact:!!(i&8),
  comparable:!!(i&16),approved:!!(i&32),matchingFade:!!(i&64),
 })));
});

test("scene decisions agree for every evidence combination and at every duration boundary", () => {
 const cases: Request[]=[];
 for(let i=0;i<1024;i++)for(const durationMs of [0,1,1000,1001,5000,5001])
 cases.push(request("sceneDisposition",{
  eligible:!!(i&1),continuousPts:!!(i&2),interior:!!(i&4),fadeOut:!!(i&8),fadeIn:!!(i&16),
  audible:!!(i&32),silence:!!(i&64),boundedQuiet:!!(i&128),movingPicture:!!(i&256),soundFade:!!(i&512),durationMs,
 }));
 checkMeasures(cases);
});

test("standard intake scene notes agree across evidence flags, missing peaks and numeric limits", () => {
	const cases: Request[] = [];
	for (const sceneReview of ["PICTURE_SILENCE", "FADE_SILENCE", "SOUNDED_BLACK", "UNKNOWN"]) {
		for (let bits = 0; bits < 64; bits++) {
			const input = {
				standardIntake: !!(bits & 1),
				continuousPts: !!(bits & 2),
				interior: !!(bits & 4),
				pairedFade: !!(bits & 8),
				visualRamp: !!(bits & 16),
				audioAccent: !!(bits & 32),
				sceneReview,
				durationMs: sceneReview === "SOUNDED_BLACK" ? 500 : 2000,
				levelSpanLu: 3,
				stereoFloorCentiDbTp: -3500,
			};
			for (const durationMs of [-1, 0, 1, 499, 500, 1000, 1001, 1999, 2000, 5000, 5001]) {
				cases.push(request("standardIntakeSceneNote", { ...input, durationMs }));
			}
			for (const levelSpanLu of [-1, 0, 2, 3, 128, 129]) {
				cases.push(request("standardIntakeSceneNote", { ...input, levelSpanLu }));
			}
			for (const stereoFloorCentiDbTp of [
				-32768, -12001, -12000, -8501, -8500, -7501, -7500, -3501, -3500, 2000, 2001,
			]) {
				cases.push(request("standardIntakeSceneNote", { ...input, stereoFloorCentiDbTp }));
			}
		}
	}
	checkMeasures(cases);
});

test("black and freeze interval intersections agree including equality, touching and invalid bounds", () => {
 const cases: Request[]=[];
 for (let aStart=0;aStart<=5;aStart++)for(let aEnd=0;aEnd<=5;aEnd++)
 for (let bStart=0;bStart<=5;bStart++)for(let bEnd=0;bEnd<=5;bEnd++)
 cases.push(request("sceneOverlap",{aStart,aEnd,bStart,bEnd}));
 checkMeasures(cases);
});

test("documented intent resolves only intake scene warnings in Lean and TypeScript", () => {
 checkMeasures(Array.from({length:64},(_,i)=>request("warningAccepted",{
  documented:!!(i&1), waivedOrFalsePositive:!!(i&2), confirmed:!!(i&4),
  intake:!!(i&8), intentional:!!(i&16), eligibleInterval:!!(i&32),
 })));
});

test("every combination of the seven delivery and intake gate conditions agrees with Lean", () => {
	checkMeasures(Array.from({ length: 128 }, (_, mask) => request("stageGate", {
		full: Boolean(mask & 1), finished: Boolean(mask & 2), failed: Boolean(mask & 4),
		versioned: Boolean(mask & 8), current: Boolean(mask & 16), complete: Boolean(mask & 32),
		openWarning: Boolean(mask & 64),
	})));
});

test("a pending review pauses only otherwise eligible promotion pairs", () => {
 const stages = ["INSPECTION_ONLY","FAILED","INCOMPLETE","UNVERSIONED","OUTDATED","EVIDENCE_MISSING","REVIEW_REQUIRED","PASSED"] as const;
 const cases: Request[] = [];
 for (const input of stages) for (const output of stages)
 for (const bindingsMatch of [true,false])
 cases.push(request("promotionReadiness",{input,output,bindingsMatch}));
 checkMeasures(cases);
});

test("manifest timing and exclusive byte ranges agree with Lean", () => {
 const cases: Request[]=[];
 for(let expectedUs=0;expectedUs<=2;expectedUs++)for(let startUs=0;startUs<=2;startUs++)
 for(let durationUs=0;durationUs<=2;durationUs++)for(let available=0;available<=3;available++)
 for(let from=0;from<=3;from++)for(let until=0;until<=3;until++)
 cases.push(request("window",{expectedUs,startUs,durationUs,available,from,until}));
 checkMeasures(cases);
});

function checkMeasures(cases: Request[]) {
	const answers = evaluateInLean(cases);
	for (const [index, entry] of cases.entries()) {
		assert.deepEqual(evaluateInTypeScript(entry), answers[index], JSON.stringify(entry));
	}
}

test("local AVC selection agrees on layouts, cadence, intra and unavailable encoders", () => {
	const cases: Request[] = [];
	for (const encoder of [
		"h264_nvenc",
		"h264_vaapi",
		"h264_videotoolbox",
		"libx264",
		"cloud",
		"",
	]) {
		for (const pixelFormat of [
			"yuv420p", "yuv420p10le", "yuv422p", "yuv422p10le",
			"yuv444p", "yuv444p10le", "gray", "gray10le", "yuv422p12le", "nv16",
		]) {
			for (const interlaced of [false, true]) {
				for (const intra of [false, true]) {
					cases.push(request("remediationAvc", { encoder, pixelFormat, interlaced, intra }));
				}
			}
		}
	}
	checkMeasures(cases);
});

test("AVC output checks agree on missing evidence, conflicting orders and downgrades", () => {
	const cases: Request[] = [];
	for (const pixelFormat of [
		"yuv420p", "yuv420p10le", "yuv422p", "yuv422p10le",
		"yuv444p", "yuv444p10le", "gray",
	]) {
		for (const intra of [true, false]) {
			for (const profile of [
				null, "High", "High 10", "High 4:2:2", "High 4:2:2 Intra",
				"High 4:4:4 Predictive", "Multiview High",
			]) {
				cases.push(request("remediationAvcOutput", {
					target: { pixelFormat, intra, range: null, order: "PROGRESSIVE" },
					output: { codec: "h264", profile, pixelFormat, range: null, orders: ["PROGRESSIVE"] },
				}));
			}
		}
	}
	for (const intra of [false, true]) {
		for (const range of ["pc", "tv", null] as const) {
			for (const order of ["TFF", "BFF", "PROGRESSIVE", null] as const) {
				const target = { pixelFormat: "yuv422p10le", intra, range, order };
				const expected = order ?? "PROGRESSIVE";
				const output: RemediationAvcOutput = {
					codec: "h264", profile: intra ? "High 4:2:2 Intra" : "High 4:2:2", pixelFormat: target.pixelFormat,
					range, orders: [expected, expected],
				};
				const changes: Partial<RemediationAvcOutput>[] = [
					{}, { codec: null }, { codec: "hevc" }, { profile: "High 4:2:2" },
					{ profile: null }, { pixelFormat: "yuv422p" }, { pixelFormat: "yuv420p10le" },
					{ pixelFormat: null }, { range: null }, { range: range === "tv" ? "pc" : "tv" },
					{ orders: [] }, { orders: ["BFF", "TFF"] }, { orders: ["TFF"] },
					{ orders: ["BFF", "BFF"] }, { orders: ["PROGRESSIVE"] },
				];
				for (const change of changes) {
					cases.push(request("remediationAvcOutput", {
						target, output: { ...output, ...change },
					}));
				}
			}
		}
	}
	checkMeasures(cases);
});

test("reading limits agree at equality, on either side and for large durations", () => {
	const cases: Request[] = [];
	const standard = { minMs: 1000, maxCps: 20, maxLine: 10, maxLines: 2 };
	for (const policy of [
		{ minMs: 1, maxCps: 1, maxLine: 1, maxLines: 1 },
		standard,
		{ minMs: 10_000, maxCps: 100, maxLine: 120, maxLines: 10 },
	]) {
		const { minMs, maxCps, maxLine, maxLines } = policy;
		for (const durationMs of [minMs - 1, minMs, minMs + 1, 999, 1000, 1001, Number.MAX_SAFE_INTEGER]) {
			for (const characters of [0, maxCps - 1, maxCps, maxCps + 1, 4096, 4097]) {
				for (const longestLine of [maxLine - 1, maxLine, maxLine + 1, characters]) {
					for (const lines of [1, maxLines, maxLines + 1, 4096]) {
						const metrics = { durationMs, characters, longestLine, lines };
						cases.push(request("readingFlags", { metrics, policy }));
					}
				}
			}
		}
	}
	const metrics = { durationMs: 1000, characters: 20, longestLine: 10, lines: 2 };
	for (const [field, max] of Object.entries({
		minMs: 10_000, maxCps: 100, maxLine: 120, maxLines: 10,
	})) {
		for (const bad of [0, max + 1]) {
			cases.push(request("readingFlags", { metrics, policy: { ...standard, [field]: bad } }));
		}
	}
	for (const bad of [{ characters: -1 }, { longestLine: -1 }, { lines: 0 }, { lines: 4097 }]) {
		cases.push(request("readingFlags", { metrics: { ...metrics, ...bad }, policy: standard }));
	}
	assert.equal(cases.length, 2_028);
	checkMeasures(cases);
});

test("signed stream offsets agree at both bounds with either duration missing", () => {
	const max = 1_000_000_000_000;
	const clocks = [-max - 1, -max, -1, 0, 1, max, max + 1].flatMap((startMs) =>
		[null, -1, 0, 1, max, max + 1].map((durationMs) => ({ startMs, durationMs })),
	);
	const cases = clocks.flatMap((video) =>
		clocks.map((audio) => request("avDelta", { video, audio })),
	);
	assert.equal(cases.length, 1_764);
	checkMeasures(cases);
});

test("preview luma agrees on gray codes, half steps and out-of-range channels", () => {
	const values = [-1, 0, 1, 7, 15, 16, 17, 127, 128, 129, 234, 235, 236, 254, 255, 256];
	const cases = values.flatMap((r) => values.flatMap((g) =>
		values.map((b) => request("previewLuma", { r, g, b })),
	));
	for (let x = 0; x < 256; x++) cases.push(request("previewLuma", { r: x, g: x, b: x }));
	for (const [g, b] of [[5, 179], [14, 76], [24, 157]] as const) {
		cases.push(request("previewLuma", { r: 0, g, b }));
	}
	assert.equal(cases.length, 4_355);
	checkMeasures(cases);
});

// Enumerate all start-ordered lists of up to four positive intervals.
function* orderedIntervals(
	limit: number,
	intervals: WireInterval[] = [],
): Generator<WireInterval[]> {
	yield intervals;
	if (intervals.length === 4) return;
	for (let startMs = intervals.at(-1)?.startMs ?? 0; startMs < limit; startMs++) {
		for (let endMs = startMs + 1; endMs <= limit; endMs++) {
			yield* orderedIntervals(limit, [...intervals, { startMs, endMs }]);
		}
	}
}

test("subtitle flags agree with all other cue positions, including equal cues", () => {
	const cases: Request[] = [];
	const expected: ReturnType<typeof subtitleTiming>[] = [];
	for (const cues of orderedIntervals(4)) {
		for (const durationMs of [null, 1, 2, 3, 4, 5]) {
			cases.push(request("subtitleTiming", { cues, durationMs }));
			expected.push(cues.map((x, i) => ({
				overlap: cues.some((y, j) => i !== j &&
					Math.max(x.startMs, y.startMs) < Math.min(x.endMs, y.endMs)),
				overrun: durationMs === null ? null : x.endMs > durationMs,
			})));
		}
	}
	assert.equal(cases.length, 12_762);
	const good = { startMs: 1, endMs: 3 };
	for (const input of [
		{ cues: [good], durationMs: 0 },
		{ cues: [good], durationMs: -1 },
		{ cues: [{ startMs: -1, endMs: 1 }], durationMs: null },
		{ cues: [good, { startMs: 1, endMs: 1 }], durationMs: null },
		{ cues: [good, { startMs: 3, endMs: 1 }], durationMs: 2 },
		{ cues: [good, { startMs: 0, endMs: 2 }], durationMs: 4 },
	]) {
		cases.push(request("subtitleTiming", input));
		expected.push(null);
	}
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries()) {
		assert.deepEqual(answers[i], expected[i], JSON.stringify(entry));
		assert.deepEqual(evaluateInTypeScript(entry), expected[i], JSON.stringify(entry));
	}
});

test("active subtitles agree with the set of covered integer milliseconds", () => {
	const cases: Request[] = [];
	const expected: boolean[] = [];
	for (let startMs = -1; startMs <= 5; startMs++) {
		for (let endMs = -1; endMs <= 5; endMs++) {
			const ticks = new Set<number>();
			if (startMs >= 0) {
				for (let t = startMs; t < endMs; t++) ticks.add(t);
			}
			for (let ms = -1; ms <= 5; ms++) {
				cases.push(request("subtitleActive", { cue: { startMs, endMs }, ms }));
				expected.push(ticks.has(ms));
			}
		}
	}
	assert.equal(cases.length, 343);
	assert.deepEqual(evaluateInLean(cases), expected);
	assert.deepEqual(cases.map(evaluateInTypeScript), expected);
});

test("signed subtitle offsets agree for independent tolerances and unknown speech", () => {
	const cases: Request[] = [];
	const rows = [...orderedIntervals(4)].flatMap((list) => list.length === 1 ? list : []);
	rows.push({ startMs: -1, endMs: 1 }, { startMs: 1, endMs: 1 },
		{ startMs: 1, endMs: Number.MAX_SAFE_INTEGER });
	for (const cue of rows) {
		for (const speech of [null, ...rows]) {
			for (const startToleranceMs of [-1, 0, 1, 2, 10000, 10001]) {
				for (const endToleranceMs of [0, 1, 2]) {
					cases.push(request("subtitleSpeechDelta", {
						cue, speech, startToleranceMs, endToleranceMs,
					}));
				}
			}
		}
	}
	checkMeasures(cases);
});

test("evidence duration matches the distinct covered milliseconds", () => {
	type Intervals = InputByOperation["evidenceDurationMs"];
	const cases: Request[] = [];
	const expected: (number | null)[] = [];
	function add(intervals: Intervals, duration: number | null) {
		cases.push(request("evidenceDurationMs", intervals));
		expected.push(duration);
	}

	for (const intervals of orderedIntervals(5)) {
		const points = new Set<number>();
		for (const { startMs, endMs } of intervals) {
			for (let ms = startMs; ms < endMs; ms++) points.add(ms);
		}
		add(intervals, points.size);
	}
	assert.equal(cases.length, 8_157);

	const max = Number.MAX_SAFE_INTEGER;
	add([{ startMs: 0, endMs: max - 1 }, { startMs: 1, endMs: max }], max);
	add([{ startMs: 0, endMs: max - 2 }, { startMs: max - 1, endMs: max }], max - 1);
	add([{ startMs: -1, endMs: 1 }], null);
	add([{ startMs: 1, endMs: 1 }], null);
	add([{ startMs: 1, endMs: 0 }], null);
	add([{ startMs: 2, endMs: 3 }, { startMs: 0, endMs: 1 }], null);
	add([
		{ startMs: 0, endMs: max },
		{ startMs: 10, endMs: 11 },
		{ startMs: 9, endMs: 12 },
	], null);
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries()) {
		assert.equal(answers[i], expected[i], JSON.stringify(entry));
		assert.equal(evaluateInTypeScript(entry), expected[i], JSON.stringify(entry));
	}
});

test("frame steps agree on rational boundaries and clipped first and last frames", () => {
	const cases: Request[] = [];
	const grids = [
		{ num: 1, den: 1, count: 3 },
		{ num: 1, den: 25, count: 4 },
		{ num: 1, den: 240, count: 1_000 },
		{ num: 1001, den: 30_000, count: 100 },
		{ num: 1001, den: 60_000, count: 1_000_000 },
		{ num: 300_000_000_000_000, den: 7_500_000_000_000_000, count: Number.MAX_SAFE_INTEGER },
		{ num: 0, den: 25, count: 2 },
		{ num: 1, den: 0, count: 2 },
		{ num: 1, den: 25, count: 0 },
		{ num: 2, den: 1, count: 2 },
		{ num: 1, den: 241, count: 2 },
	];
	for (const grid of grids) {
		for (const [startUs, endUs] of [
			[0, 3_337_000], [0, 0], [1_000, 999], [33_366, 33_368],
			[33_367, 66_734], [39_999, 40_001], [50_000, 100_100],
			[1_000_999, 1_001_001], [14_414_300_000, 14_414_500_000],
		] as const) {
			for (const currentUs of [
				0, 4_166, 4_167, 33_366, 33_367, 39_999, 40_000, 66_733,
				66_734, 99_999, 100_100, 1_001_000, 3_336_666, 3_336_667,
				14_414_400_000, startUs, endUs,
			]) {
				for (const direction of [-1, 1] as const) {
					cases.push(request("reviewFrameStep", {
						grid, startUs, endUs, currentUs, direction,
					}));
				}
			}
		}
	}
	assert.equal(cases.length, 3_366);
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries()) {
		assert.deepEqual(evaluateInTypeScript(entry), answers[i], JSON.stringify(entry));
	}
});

test("gain previews agree with Lean at both limits, missing measurements and the silence boundary", () => {
	const cases: Request[] = [];
	for (const integrated of [null, -7000, -6999, -2400, -1850, 100001]) {
		for (const peak of [null, -100001, -2300, -200, -199, 60]) {
			for (const target of [-100001, -2400, -2300]) {
				for (const maximum of [-200, 0, 100001]) {
					cases.push(request("projectGain", { integrated, peak, target, maximum }));
				}
			}
		}
	}
	assert.equal(cases.length, 324);
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries()) {
		assert.deepEqual(evaluateInTypeScript(entry), answers[i], JSON.stringify(entry));
	}
});

test("audio deltas require equal timestamps and preserve output minus input", () => {
	const limit = Number.MAX_SAFE_INTEGER;
	const readings: Parameters<typeof reviewDelta>[0][] = [null];
	for (const atMs of [-1, 0, 1, 999, 1000, limit]) {
		for (const value of [null, -limit, -2400, 0, 500, limit]) {
			readings.push({ atMs, value });
		}
	}
	const cases = readings.flatMap((input) =>
		readings.map((output) => request("reviewDelta", { input, output })),
	);
	assert.equal(cases.length, 1_369);
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries()) {
		const { input, output } = entry.input;
		let expected: number | null = null;
		if (
			input?.value != null &&
			output?.value != null &&
			input.atMs === output.atMs &&
			input.atMs >= 0
		) {
			const delta = BigInt(output.value) - BigInt(input.value);
			if (delta >= -BigInt(limit) && delta <= BigInt(limit)) {
				expected = Number(delta);
			}
		}
		assert.equal(answers[i], expected, JSON.stringify(entry));
		assert.equal(evaluateInTypeScript(entry), answers[i], JSON.stringify(entry));
	}
});

test("the review adapter refuses times and values outside the integer wire domain", () => {
	const valid = { atMs: 0, value: 0 };
	for (const n of [NaN, Infinity, -Infinity, 0.5, 2 ** 53, -(2 ** 53)]) {
		const invalidTime = { atMs: n, value: 0 };
		const invalidValue = { atMs: 0, value: n };
		assert.equal(reviewDelta(invalidTime, invalidTime), null);
		assert.equal(reviewDelta(invalidValue, valid), null);
		assert.equal(reviewDelta(valid, invalidValue), null);
	}
	assert.equal(reviewDelta(valid, { atMs: 0, value: -0 }), 0);
});

test("PCM peak sign and first offset agree across ties and signed full scales", () => {
	const values = [
		-2147483648, -2147483647, -8388608, -8388607, -32768, -32767,
		-1, 0, 1, 32767, 8388607, 2147483647,
	];
	const cases = [request("pcmPeak", [])];
	function extend(samples: number[]) {
		if (samples.length === 4) return;
		for (const sample of values) {
			const window = [...samples, sample];
			cases.push(request("pcmPeak", window));
			extend(window);
		}
	}
	extend([]);
	// Exercise the full reader window, with a tie at the final two offsets.
	for (const depth of [16, 24, 32]) {
		const max = 2 ** (depth - 1) - 1;
		cases.push(request("pcmPeak", [...Array(95_998).fill(0), -max, max]));
	}
	assert.equal(cases.length, 22_624);
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries()) {
		const samples = entry.input;
		const magnitude = samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
		const offset = samples.findIndex((x) => Math.abs(x) === magnitude);
		const expected = offset < 0 ? null : { sample: samples[offset], offset };
		assert.deepEqual(answers[i], expected, `Lean PCM peak case ${i}`);
		assert.deepEqual(evaluateInTypeScript(entry), expected, `TypeScript PCM peak case ${i}`);
	}
});

test("PCM display bins preserve signed extrema without inserting zero", () => {
	const samples = [-2147483648, -8388608, -32768, -1, 0, 1, 32767, 8388607, 2147483647];
	const cases = [request("pcmExtrema", [])];
	for (const a of samples) {
		cases.push(request("pcmExtrema", [a]));
		for (const b of samples) {
			cases.push(request("pcmExtrema", [a, b]));
			for (const c of samples) {
				cases.push(request("pcmExtrema", [a, b, c]));
			}
		}
	}
	assert.equal(cases.length, 820);
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries()) {
		const expected = entry.input.length
			? { min: Math.min(...entry.input), max: Math.max(...entry.input) }
			: null;
		assert.deepEqual(answers[i], expected, JSON.stringify(entry));
		assert.deepEqual(evaluateInTypeScript(entry), answers[i], JSON.stringify(entry));
	}
});

test("burn-in seeks agree for short cues, clipping and the safe clock boundary", () => {
	const max = Number.MAX_SAFE_INTEGER;
	const cases: Request[] = [];
	for (const from of [-1, 0, 10, max - 502]) {
		for (const span of [-1, 0, 1, 2, 4, 5, 6, 499, 500, 501, 502]) {
			const to = from + span;
			for (const endMs of [to - 1, to, max]) {
				cases.push(request("burninSample", { from, to, endMs }));
			}
		}
	}
	assert.equal(cases.length, 132);
	checkMeasures(cases);
});

test("burn-in geometry agrees across inclusive limits and missing correspondence", () => {
	const cases: Request[] = [];
	for (const matched of [false, true]) {
		for (const aligned of [false, true]) {
			for (const cropped of [false, true]) {
				for (const widthB of [-1, 0, 87, 88, 100, 112, 113, 4096, 4097]) {
					for (const heightA of [0, 1, 20, 40, 4096, 4097]) {
						cases.push(request("burninShape", {
							widthA: 200, heightA, widthB, heightB: 20, matched, aligned, cropped,
						}));
					}
				}
			}
		}
	}
	assert.equal(cases.length, 432);
	checkMeasures(cases);
});

test("ADM physical coverage and track UID bindings agree with the oracle", () => {
	const cases: Request[] = [];
	const left = { uid: "ATU_00000001", trackRef: "AT_00010001_01", packRef: "AP_00010002" };
	const right = { ...left, uid: "ATU_00000002", trackRef: "AC_00010002" };
	const a = { ...left, pcmMatches: true };
	const b = { ...right, pcmMatches: true };
	for (const channels of [0, 1, 2, 3]) {
		for (const declaredTracks of [0, 1, 2, 3]) {
			for (const index of [0, 1, 2, 3]) {
				for (const row of [left, right]) {
					for (const axml of [
						[], [a], [a, a], [a, b], [b, a], [a, b, b],
						[a, { ...b, packRef: "" }], [a, { ...b, trackRef: left.trackRef }],
						[a, { ...b, pcmMatches: false }],
					]) {
						cases.push(request("admCoverage", {
							channels, declaredTracks, chna: [{...left, index: 1}, {...row, index}], axml,
						}));
					}
				}
			}
		}
	}
	assert.equal(cases.length, 1152);
	const answers = evaluateInLean(cases);
	// One channel with two UIDs or stereo, in either XML order.
	assert.equal(answers.filter(Boolean).length, 4);
	for (const [i, entry] of cases.entries()) {
		assert.equal(evaluateInTypeScript(entry), answers[i], JSON.stringify(entry));
	}
});

function handWrittenFixtures(): Fixture[] {
	return JSON.parse(
		execFileSync(
			"python3",
			[
				"-B",
				"-c",
				[
					"import json",
					"from test_cli import artifact_cases, profile_cases, publish_cases, reference_cases, region_cases, remediation_capacity_cases, verdict_cases, request",
					"cases = [*artifact_cases(), *verdict_cases(), *publish_cases(), *profile_cases(), *region_cases(), *reference_cases(), *remediation_capacity_cases()]",
					"print(json.dumps([dict(name=name, request=request(op, data), expected=expected) for name, op, data, expected in cases]))",
				].join("\n"),
			],
			{
				cwd: new URL(".", import.meta.url),
				encoding: "utf8",
				timeout: 10_000,
			},
		),
	);
}

function deterministicRequests(): Request[] {
	let state = 0x5143_0001;
	function sample(limit: number): number {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % limit;
	}
	function pick<T>(values: readonly [T, ...T[]]): T {
		const value = values[sample(values.length)];
		assert.ok(value !== undefined);
		return value;
	}
	const formatVersion = () => pick([1, 2] as const);
	const boolean = () => sample(2) === 1;
	const rational = (): Fraction => ({
		num: sample(2_000) - 1_000,
		den: sample(17),
	});
	const rule = () =>
		pick(["AUDIO_SILENCE", "VIDEO_BLACK_FRAME", "OUTPUT_DURATION_FRAME_DELTA"]);
	const text = () =>
		pick(["H264", "HEVC", "H264 🎬", "", "0", "null", "H\u0000264"]);

	function value(): WireValue {
		switch (sample(5)) {
			case 0:
				return "null";
			case 1:
				return { int: { value: sample(2_000) - 1_000 } };
			case 2:
				return { rat: { value: rational() } };
			case 3:
				return { bool: { value: boolean() } };
			default:
				return { str: { value: text() } };
		}
	}

	function artifactCheck(): WireCheck {
		const actual = pick([null, value(), value()]);
		const lower = rational();
		const regex = pick([
			null,
			null,
			"^H264$",
			"^HEVC$",
			"[".repeat(201),
			"H\u0000264",
		]);
		return {
			actual,
			constraint: {
				requireMeasured: boolean(),
				expect: {
					eq: pick([null, actual, value()]),
					notEq: pick([null, actual, value()]),
					oneOf: pick([null, [], [value()], [actual ?? "null", value()]]),
					gte: pick([null, lower, rational()]),
					lte: pick([null, lower, rational()]),
					regex,
				},
			},
			regexEvidence:
				regex && boolean()
					? {
							pattern: boolean() ? regex : "^different$",
							input:
								typeof actual === "object" &&
								actual &&
								"str" in actual &&
								boolean()
									? actual.str.value
									: text(),
							matched: boolean(),
						}
					: null,
		};
	}

	function approval(): Approval {
		return {
			actor: pick(["reviewer", "reviewer", "", "\u00a0"]),
			reason: pick(["Verified", "Verified", "", "\u3000\t"]),
		};
	}

	function findings(): FileQcFinding[] {
		return Array.from({ length: sample(5) }, (_, index) => ({
			id: `finding-${index}`,
			ruleId: rule(),
			severity: pick(["INFO", "WARN", "ERROR", "FATAL"]),
			ignoredByRegion: sample(4) === 0,
			review: pick<FileQcFinding["review"]>([
				"OPEN",
				"CONFIRMED",
				"FALSE_POSITIVE",
				{ WAIVED: { approval: approval() } },
			]),
		}));
	}

	const target: FileQcTargetIdentity = {
		orgId: "org",
		credentialId: "credential",
		namespaceId: "store",
		bucket: "bucket",
		key: "result 🎬.mov",
		objectVersion: "v1",
		sha256: "1".repeat(64),
		profileDigest: "2".repeat(64),
		algorithmVersion: "q1",
	};

	const requests: Request[] = [];
	for (let index = 0; index < 994; index++) {
		switch (index % 4) {
			case 0:
				requests.push(request("artifactConstraint", artifactCheck()));
				break;
			case 1: {
				const version = formatVersion();
				requests.push(
					request("deliverySpec", {
						formatVersion: version,
						planCompliant: boolean(),
						artifactChecks:
							version === 1
								? []
								: Array.from({ length: sample(4) }, artifactCheck),
					}),
				);
				break;
			}
			case 2:
				requests.push(
					request("verdict", {
						findings: findings(),
						remediableRules: Array.from({ length: sample(5) }, rule),
						remediationEnabled: boolean(),
					}),
				);
				break;
			case 3: {
				const field = pick([
					"orgId",
					"credentialId",
					"namespaceId",
					"bucket",
					"key",
					"objectVersion",
					"sha256",
					"profileDigest",
					"algorithmVersion",
				] as const);
				const expected = boolean()
					? target
					: { ...target, [field]: "3".repeat(64) };
				const observed = boolean() ? target : expected;
				requests.push(
					request("publish", {
						mode: pick(["BLOCK_PUBLISH", "BLOCK_PUBLISH", "MARK_ONLY"]),
						expected,
						report:
							sample(5) === 0
								? null
								: {
										reportId: pick(["report", "report", "another", "\u3000"]),
										direction: pick(["OUTPUT", "OUTPUT", "INTAKE"]),
										target: observed,
										findings: findings(),
									},
						override: boolean()
							? { reportId: "report", approval: approval() }
							: null,
					}),
				);
				break;
			}
		}
	}
	for (const profile of standardFileQcProfileSchema.options) {
		for (const direction of ["INTAKE", "OUTPUT"] as const) {
			requests.push(request("profile", { profile, direction }));
		}
	}
	return requests;
}

test("Lean and TypeScript satisfy the handwritten File QC fixtures", () => {
	const fixtures = handWrittenFixtures();
	const results = evaluateInLean(fixtures.map((fixture) => fixture.request));
	for (const [index, fixture] of fixtures.entries()) {
		assert.deepEqual(results[index], fixture.expected, `Lean: ${fixture.name}`);
		assert.deepEqual(
			evaluateInTypeScript(fixture.request),
			fixture.expected,
			`TypeScript: ${fixture.name}`,
		);
	}
});

test("reference audio needs the same independently measured track, clock and sample rate", () => {
	const base = { firstPts: -48, endPts: 96, sampleRate: 48_000 };
	const clocks = [
		null,
		base,
		{ ...base, firstPts: -47 },
		{ ...base, endPts: 97 },
		{ ...base, sampleRate: 44_100 },
		{ ...base, endPts: base.firstPts },
		{ ...base, sampleRate: 0 },
		{ ...base, sampleRate: 768_001 },
		{
			firstPts: Number.MIN_SAFE_INTEGER,
			endPts: Number.MAX_SAFE_INTEGER,
			sampleRate: 768_000,
		},
	];
	const cases = [[0, 0], [0, 1], [-1, -1], [1, 1]].flatMap(
		([intakeStream, outputStream]) =>
			[false, true].flatMap((intakeDolbyE) =>
				[false, true].flatMap((outputDolbyE) =>
					clocks.flatMap((intakeClock) =>
						clocks.map((outputClock) =>
							request("referenceAudioClock", {
								intake: {
									stream: intakeStream,
									isDolbyE: intakeDolbyE,
									clock: intakeClock,
								},
								output: {
									stream: outputStream,
									isDolbyE: outputDolbyE,
									clock: outputClock,
								},
							}),
						),
					),
				),
			),
	);
	const evidence = evaluateInLean(cases);
	assert.equal(cases.length, 1_296);
	assert.equal(evidence.filter((matched) => matched === true).length, 10);
	for (const [index, entry] of cases.entries())
		assert.equal(evaluateInTypeScript(entry), evidence[index], JSON.stringify(entry));
});

test("Lean and TypeScript accept normalized scalar evidence independently of authoring", () => {
	const subject = "H\u0000264";
	const actual: WireValue = { str: { value: subject } };
	const blankExpect: WireCheck["constraint"]["expect"] = {
		eq: null,
		notEq: null,
		oneOf: null,
		gte: null,
		lte: null,
		regex: null,
	};
	const cases: { check: WireCheck; expected: unknown }[] = [
		...["a".repeat(201), "[", subject].map((pattern) => ({
			check: {
				actual,
				constraint: {
					requireMeasured: true,
					expect: { ...blankExpect, regex: pattern },
				},
				regexEvidence: { pattern, input: subject, matched: true },
			},
			expected: "pass",
		})),
		{
			check: {
				actual,
				constraint: {
					requireMeasured: true,
					expect: { ...blankExpect, regex: "a".repeat(201) },
				},
				regexEvidence: {
					pattern: "a".repeat(200),
					input: subject,
					matched: true,
				},
			},
			expected: "unmeasuredFail",
		},
		{
			check: {
				actual,
				constraint: {
					requireMeasured: true,
					expect: { ...blankExpect, eq: actual, oneOf: [actual] },
				},
				regexEvidence: null,
			},
			expected: "pass",
		},
	];
	const requests = cases.map(({ check }) =>
		request("artifactConstraint", check),
	);
	const expected = cases.map((entry) => entry.expected);
	assert.deepEqual(evaluateInLean(requests), expected);
	assert.deepEqual(requests.map(evaluateInTypeScript), expected);
});

test("Lean and TypeScript agree on every DeliverySpec outcome and configured severity", () => {
	const cases = [
		{ outcome: "pass", expected: [null, null, null, null] },
		{ outcome: "skippedOptional", expected: [null, null, null, null] },
		{ outcome: "unmeasuredFail", expected: ["ERROR", "ERROR", "ERROR", "FATAL"] },
		{ outcome: { fail: { reason: "mismatch" } }, expected: ["INFO", "WARN", "ERROR", "FATAL"] },
		{ outcome: { fail: { reason: "invalidMeasurement" } }, expected: ["ERROR", "ERROR", "ERROR", "FATAL"] },
		{ outcome: { fail: { reason: "invalidConstraint" } }, expected: ["ERROR", "ERROR", "ERROR", "FATAL"] },
		{ outcome: { fail: { reason: "invertedRange" } }, expected: ["ERROR", "ERROR", "ERROR", "FATAL"] },
	] as const;
	const configuredSeverities = ["INFO", "WARN", "ERROR", "FATAL"] as const;
	const requests = cases.flatMap(({ outcome }) =>
		configuredSeverities.map((configured) => request("artifactFinding", { outcome, configured })),
	);
	const expected = cases.flatMap((entry) => entry.expected);
	assert.deepEqual(evaluateInLean(requests), expected);
	assert.deepEqual(requests.map(evaluateInTypeScript), expected);
});

test("Lean and TypeScript agree on 1,002 deterministic artifact, delivery, verdict, publish and profile requests", () => {
	const requests = deterministicRequests();
	assert.equal(requests.length, 1_002);
	const expected = evaluateInLean(requests);
	for (const [index, entry] of requests.entries()) {
		assert.deepEqual(
			evaluateInTypeScript(entry),
			expected[index],
			`request ${index}: ${JSON.stringify(entry)}`,
		);
	}
});

test("Lean and TypeScript agree on the small-state remediation capacity boundary", () => {
	const requests: Request[] = [];
	for (const maxAttempts of [1, 2, 3]) {
		for (let attempts = 0; attempts <= maxAttempts; attempts++) {
			for (const recoveryAttempts of [-1, 0, 1, 2, 3, 4]) {
				for (const dstSha256 of [null, "a".repeat(64)]) {
					const current = { attempts, recoveryAttempts, dstSha256 };
					const candidate = {
						current,
						maxAttempts,
						canceled: false,
						hasValidation: false,
						error: "FILE_QC_SCRATCH_FULL",
						waitForCapacity: current,
					};
					const variants: Partial<RemediationCapacityInput>[] = [
						{},
						{ error: "FILE_QC_RESOURCE_HEADROOM_UNAVAILABLE" },
						{ error: "REMEDIATION_UPLOAD_UNCONFIRMED" },
						{ canceled: true },
						{ hasValidation: true },
						{ waitForCapacity: null },
						{ waitForCapacity: { ...current, attempts: attempts + 1 } },
						{ waitForCapacity: { ...current, recoveryAttempts: recoveryAttempts + 1 } },
						{ waitForCapacity: { ...current, dstSha256: "b".repeat(64) } },
					];
					for (const variant of variants)
						requests.push(request("remediationCapacity", { ...candidate, ...variant }));
				}
			}
		}
	}
	assert.equal(requests.length, 972);
	const expected = evaluateInLean(requests);
	for (const [index, entry] of requests.entries()) {
		assert.deepEqual(
			evaluateInTypeScript(entry),
			expected[index],
			`request ${index}: ${JSON.stringify(entry)}`,
		);
	}
});

test("Lean and TypeScript pin only structural sources with a safe size and a concrete selector", () => {
	const sizes = [
		[-1, false],
		[0, false],
		[1, true],
		[Number.MAX_SAFE_INTEGER - 1, true],
		[Number.MAX_SAFE_INTEGER, true],
	] as const;
	const tags = [
		[null, false],
		["", false],
		['""', true],
		["*", false],
		['"*"', true],
		['W/"token"', false],
		['"first", "second"', false],
		['"token"\n', false],
		['"token"\r\n', false],
		['\n"token"', false],
		['" "', false],
		['"!"', true],
		['"inside"quote"', false],
		['"#"', true],
		['"~"', true],
		['"\x7f"', false],
		['"\x80"', true],
		['"\xff"', true],
		['"\u0100"', false],
		['"a\tb"', false],
		["bare", false],
	] as const;
	const versions = [
		[null, false],
		["", false],
		["null", false],
		["NULL", true],
		["version-1", true],
		["version 1", true],
		[" version-1", false],
		["version-1\t", false],
		["version\n1", false],
		["version\u0000", false],
		["version\u001f", false],
		["\u007f", false],
		["\u0080", true],
		["\u0085", true],
		["\u009f", true],
		["\u00a0version", false],
		["version\ufeff", false],
		["version\u3000", false],
		["version\u20281", true],
		["version\u2028", false],
		["\u180eversion", true],
		["\ud7ff", true],
		["\ue000", true],
		["\u{1f6f0}", true],
		["\u{10ffff}", true],
	] as const;
	const requests: Request[] = [];
	const expected = [];
	for (const [size, safe] of sizes)
		for (const [etag, strong] of tags)
			for (const [versionId, exact] of versions) {
				requests.push(request("pinRangeSource", { size, etag, versionId }));
				expected.push(
					safe && (strong || exact)
						? {
								size,
								etag: strong ? etag : null,
								versionId: exact ? versionId : null,
							}
						: null,
				);
			}
	assert.equal(requests.length, 2_625);
	const lean = evaluateInLean(requests);
	for (const [index, entry] of requests.entries()) {
		assert.deepEqual(lean[index], expected[index], JSON.stringify(entry));
		assert.deepEqual(evaluateInTypeScript(entry), expected[index], JSON.stringify(entry));
	}
});

test("the range source adapter refuses JavaScript sizes outside the oracle's integer domain", () => {
	const invalidSizes = [
		0.25,
		2.5,
		Number.MAX_SAFE_INTEGER + 1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
	];
	for (const size of invalidSizes) {
		assert.equal(
			pinFileQcRangeSource({ size, etag: '"recorded"', versionId: "version-1" }),
			null,
		);
	}
});

test("Lean and TypeScript agree over all File QC acquisition decisions and evidence scopes", () => {
	const truth = [false, true];
	const capabilities = truth.flatMap((rangeQualified) =>
		truth.flatMap((sameRegionWorkerQualified) =>
			truth.map((wholeTransferAllowed) => ({
				rangeQualified,
				sameRegionWorkerQualified,
				wholeTransferAllowed,
			})),
		),
	);
	const scopes = fileQcAcquisitionScopeSchema.options;
	const decisions: Request[] = [];
	for (const requested of fileQcAcquisitionModeSchema.options) {
		for (const required of scopes) {
			for (const placement of fileQcStoragePlacementSchema.options) {
				for (const structuralState of fileQcStructuralStateSchema.options) {
					for (const capability of capabilities) {
						decisions.push(request("chooseAcquisition", {
							requested,
							required,
							placement,
							structuralState,
							...capability,
						}));
					}
				}
			}
		}
	}
	const evidence: Request[] = [];
	for (const required of scopes) {
		for (const scope of [null, ...scopes]) {
			for (const completed of truth) {
				for (const matchesSource of truth) {
					for (const mandatoryFactsMeasured of truth) {
						evidence.push(request("acquisitionEvidence", {
							required,
							receipt: { scope, completed, matchesSource, mandatoryFactsMeasured },
						}));
					}
				}
			}
		}
	}
	const cases = [...decisions, ...evidence];
	assert.equal(cases.length, 1_536);
	const agreement = evaluateInLean(cases);
	for (const [index, entry] of cases.entries()) {
		const result = evaluateInTypeScript(entry);
		assert.deepEqual(agreement[index], result, JSON.stringify(entry));
		if (entry.operation === "acquisitionEvidence") {
			const { required, receipt } = entry.input;
			if (required === "FULL" && receipt.scope !== "FULL") assert.equal(result, false);
		}
	}
});

test("sampled decoder flags agree on exact PTS, unknown evidence and acquisition scope", () => {
	const base = {
		window: { startMs: 500, endMs: 501 },
		timeBase: { num: 1, den: 90_000 },
	};
	const marking = { interlaced: true, topFieldFirst: true };
	const boundary = request("sampledFieldOrder", {
		...base,
		frames: [
			{ pts: 44_999, ...marking },
			{ pts: 45_000, ...marking },
			{ pts: 45_001, interlaced: true, topFieldFirst: false },
			{ pts: 45_002, interlaced: false, topFieldFirst: null },
			{ pts: 45_003, interlaced: null, topFieldFirst: false },
			{ pts: 45_089, interlaced: true, topFieldFirst: null },
			{ pts: 45_090, ...marking },
			{ pts: null, ...marking },
		],
	});
	const wireEvidence = {
		receipt: {
			scope: "SAMPLED" as const,
			completed: true,
			matchesSource: true,
			mandatoryFactsMeasured: true,
		},
		required: "FULL" as const,
	};
	const atFrameLimit = request("sampledFieldOrder", {
		...base,
		frames: Array.from({ length: SAMPLED_MAX_FRAMES }, (_, index) => ({
			pts: 45_000 + index,
			...marking,
		})),
	});
	const refused = [
		{
			...base,
			frames: [{ pts: 45_000, ...marking }],
			timeBase: { num: 0, den: 1 },
		},
		{
			...base,
			frames: [{ pts: 45_000, ...marking }],
			timeBase: { num: 1, den: 0 },
		},
		{ ...base, frames: [], window: { startMs: 500, endMs: 500 } },
		{ ...base, frames: [], window: { startMs: 501, endMs: 500 } },
		{ ...base, frames: [], window: { startMs: 500, endMs: 2501 } },
		{
			...base,
			frames: [...atFrameLimit.input.frames, { pts: null, ...marking }],
		},
	];
	const max = Number.MAX_SAFE_INTEGER;
	const nearLimitPts = 9_007_199_254_740;
	const largeExactProducts = request("sampledFieldOrder", {
		window: { startMs: nearLimitPts * 1_000 - 1, endMs: nearLimitPts * 1_000 },
		timeBase: { num: max - 1, den: max },
		frames: [
			{ pts: nearLimitPts - 1, ...marking },
			{ pts: nearLimitPts, ...marking },
			{ pts: nearLimitPts + 1, ...marking },
		],
	});
	const flags = [null, false, true];
	const requests: Request[] = [
		boundary,
		request("acquisitionEvidence", wireEvidence),
		atFrameLimit,
		...refused.map((input) => request("sampledFieldOrder", input)),
		largeExactProducts,
	];
	for (const timeBase of [
		base.timeBase,
		{ num: 299, den: 9_000 },
		{ num: 1_001, den: 24_000 },
		{ num: 1, den: 1 },
	]) {
		for (const interlaced of flags) {
			for (const topFieldFirst of flags) {
				for (const startMs of [0, 1, 500, 1_000, 1_001, 90_000]) {
					const frames = [null, 0, 1, 20, 45_000, 90_000, max].map((pts) => ({
						pts,
						interlaced,
						topFieldFirst,
					}));
					requests.push(
						request("sampledFieldOrder", {
							window: { startMs, endMs: startMs + 2_000 },
							timeBase,
							frames,
						}),
					);
				}
			}
		}
	}

	const lean = evaluateInLean(requests);
	assert.deepEqual(lean[0], {
		scope: "SAMPLED",
		...base,
		observations: [
			{ pts: 45_000, fieldOrder: "TFF" },
			{ pts: 45_001, fieldOrder: "BFF" },
			{ pts: 45_002, fieldOrder: "PROGRESSIVE" },
			{ pts: 45_003, fieldOrder: null },
			{ pts: 45_089, fieldOrder: null },
		],
	});
	assert.equal(lean[1], false);
	assert.deepEqual(lean[2], {
		scope: "SAMPLED",
		...base,
		observations: atFrameLimit.input.frames.map(({ pts }) => ({
			pts,
			fieldOrder: "TFF",
		})),
	});
	assert.deepEqual(
		lean.slice(3, 3 + refused.length),
		refused.map(() => null),
	);
	assert.deepEqual(lean[3 + refused.length], {
		scope: "SAMPLED",
		window: largeExactProducts.input.window,
		timeBase: largeExactProducts.input.timeBase,
		observations: [{ pts: nearLimitPts, fieldOrder: "TFF" }],
	});
	for (const [index, entry] of requests.entries())
		assert.deepEqual(
			evaluateInTypeScript(entry),
			lean[index],
			JSON.stringify(entry),
		);
});

test("The publication fence agrees on the lease, cancellation, report, and destination", () => {
	const expected = {
		orgId: "organization",
		credentialId: "staging-credential",
		namespaceId: "object-store",
		bucket: "staging",
		key: "bitovp-file-qc-staging/job.mp4",
		objectVersion: "staged-version",
		sha256: "a".repeat(64),
		profileDigest: "b".repeat(64),
		algorithmVersion: "file-qc-v1",
	};
	const destination = {
		orgId: expected.orgId,
		credentialId: "delivery-credential",
		object: {
			namespaceId: expected.namespaceId,
			bucket: "delivery",
			key: "out.mp4",
		},
	};
	const intent = {
		encodingJobId: "encoding",
		reportId: "output-report",
		referenceReportId: "input-report",
		expected,
		byteCount: 42,
		destination,
	};
	const staged = {
		encodingJobId: intent.encodingJobId,
		referenceReportId: intent.referenceReportId,
		byteCount: intent.byteCount,
		status: "FINISHED",
		measuredVerdict: "PASS",
		requiredEvidenceComplete: true,
		report: {
			reportId: intent.reportId,
			direction: "OUTPUT",
			target: expected,
			findings: [] as FileQcFinding[],
		},
	};
	const delivered = {
		ownerJobId: intent.encodingJobId,
		object: destination.object,
		objectVersion: "stored-version",
		sha256: expected.sha256,
		byteCount: intent.byteCount,
	};
	const waiting = {
		phase: "AWAITING_FILE_QC",
		ownsLease: true,
		cancelPending: false,
		resetPending: false,
		intent,
		receipt: staged,
	};
	const promoting = {
		phase: "PROMOTING",
		ownsLease: true,
		intent,
		receipt: delivered,
	};
	const checks: {
		operation: "beginPromotion" | "completePublication";
		input: unknown;
		expected: boolean;
	}[] = [];
	for (const phase of [
		"AWAITING_FILE_QC",
		"PROMOTING",
		"PUBLISHED",
		"BLOCKED",
		"CANCELED",
	]) {
		for (const ownsLease of [true, false]) {
			checks.push({
				operation: "completePublication",
				input: { ...promoting, phase, ownsLease },
				expected: phase === "PROMOTING" && ownsLease,
			});
			for (let flags = 0; flags < 8; flags++) {
				const cancelPending = (flags & 1) !== 0;
				const resetPending = (flags & 2) !== 0;
				const requiredEvidenceComplete = (flags & 4) !== 0;
				for (const status of [
					"PENDING",
					"STAGING",
					"PROBING",
					"ANALYZING",
					"EVALUATING",
					"FINISHED",
					"ERROR",
					"CANCELED",
				]) {
					for (const measuredVerdict of [
						"PASS",
						"PASS_WITH_WARNINGS",
						"NEEDS_REMEDIATION",
						"FAIL",
					]) {
						checks.push({
							operation: "beginPromotion",
							input: {
								...waiting,
								phase,
								ownsLease,
								cancelPending,
								resetPending,
								receipt: {
									...staged,
									status,
									measuredVerdict,
									requiredEvidenceComplete,
								},
							},
							expected:
								phase === "AWAITING_FILE_QC" &&
								ownsLease &&
								!cancelPending &&
								!resetPending &&
								requiredEvidenceComplete &&
								status === "FINISHED" &&
								["PASS", "PASS_WITH_WARNINGS"].includes(measuredVerdict),
						});
					}
				}
			}
		}
	}
	const reservedDestination = {
		...destination,
		object: { ...destination.object, key: expected.key },
	};
	checks.push(
		{
			operation: "beginPromotion",
			input: { ...waiting, intent: { ...intent, destination: reservedDestination } },
			expected: false,
		},
		{
			operation: "completePublication",
			input: {
				...promoting,
				intent: { ...intent, destination: reservedDestination },
				receipt: { ...delivered, object: reservedDestination.object },
			},
			expected: false,
		},
	);
	const invalidStaged = [
		null,
		{ ...staged, encodingJobId: "another-encoding" },
		{ ...staged, referenceReportId: "another-reference" },
		{ ...staged, byteCount: 43 },
		{ ...staged, report: { ...staged.report, direction: "INTAKE" } },
		{ ...staged, report: { ...staged.report, reportId: "manual-report" } },
		...[true, false].map((ignoredByRegion) => ({
			...staged,
			report: {
				...staged.report,
				findings: [
					{
						id: "fatal",
						ruleId: "MEDIA_DECODE_ERROR",
						severity: "FATAL",
						ignoredByRegion,
						review: { WAIVED: { approval: { actor: "a", reason: "b" } } },
					},
				],
			},
		})),
		...Object.keys(expected).map((field) => ({
			...staged,
			report: {
				...staged.report,
				target: {
					...expected,
					[field]:
						field === "sha256" || field === "profileDigest"
							? "c".repeat(64)
							: "another-value",
				},
			},
		})),
	];
	for (const receipt of invalidStaged) {
		checks.push({
			operation: "beginPromotion",
			input: { ...waiting, receipt },
			expected: false,
		});
	}
	for (const receipt of [
		null,
		{ ...delivered, ownerJobId: "another-encoding" },
		{ ...delivered, objectVersion: "" },
		{ ...delivered, objectVersion: "null" },
		{ ...delivered, sha256: "d".repeat(64) },
		{ ...delivered, byteCount: 43 },
		{ ...delivered, object: { ...delivered.object, key: "other.mp4" } },
	]) {
		checks.push({
			operation: "completePublication",
			input: { ...promoting, receipt },
			expected: false,
		});
	}
	for (const invalidDestination of [
		{ ...destination, orgId: "another-organization" },
		{
			...destination,
			object: {
				namespaceId: expected.namespaceId,
				bucket: expected.bucket,
				key: expected.key,
			},
		},
	]) {
		const invalidIntent = { ...intent, destination: invalidDestination };
		checks.push(
			{
				operation: "beginPromotion",
				input: { ...waiting, intent: invalidIntent },
				expected: false,
			},
			{
				operation: "completePublication",
				input: { ...promoting, intent: invalidIntent },
				expected: false,
			},
		);
	}
	const outputs = checks.map((check) => check.expected);
	assert.equal(outputs.length, 2_600);
	assert.deepEqual(
		evaluateInLean(
			checks.map(({ operation, input }) => ({
				schemaVersion: 1,
				operation,
				input,
			})),
		),
		outputs,
	);
	assert.deepEqual(
		checks.map(({ operation, input }) =>
			operation === "beginPromotion"
				? mayBeginFileQcPromotion(input)
				: mayCompleteFileQcPublication(input),
		),
		outputs,
	);
});

test("The first conditional create conflict requires the prepared token, intent and named version", () => {
	const token = "a".repeat(64);
	const intent = "b".repeat(64);
	const anotherDigest = "c".repeat(64);
	const whitespace =
		" \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005" +
		"\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
	const versions: [version: string | null, named: boolean][] = [
		[null, false],
		["", false],
		[whitespace, false],
		["null", false],
		[whitespace + "null" + whitespace, false],
		["opaque-version", true],
		[whitespace + "opaque-version" + whitespace, true],
		["NULL", true],
		["nu ll", true],
		["\u0085", true],
		["null\u0085", true],
		["v".repeat(1023), true],
		["v".repeat(1024), true],
		["v".repeat(1025), false],
		[" " + "v".repeat(1023), true],
		[" " + "v".repeat(1024), false],
		["界".repeat(341) + "v", true],
		["界".repeat(341) + "vv", false],
		["🧪".repeat(255) + "abc", true],
		["🧪".repeat(256), true],
		["🧪".repeat(256) + "v", false],
		["v".repeat(1022) + "\u00a0", true],
		["v".repeat(1023) + "\u00a0", false],
	];
	const checks = [];
	for (const [storedFirstCreateTokenSha256, originalToken] of [
		[token, true],
		[anotherDigest, false],
		[null, false],
	] as const) {
		for (const [storedIntentSha256, sameIntent] of [
			[intent, true],
			[anotherDigest, false],
		] as const) {
			for (const [observedVersionId, named] of versions) {
				checks.push({
					request: request("firstPublicationConflict", {
						firstCreateTokenSha256: token,
						storedFirstCreateTokenSha256,
						intentSha256: intent,
						storedIntentSha256,
						observedVersionId,
					}),
					expected: originalToken && sameIntent && named,
				});
			}
		}
	}
	assert.equal(checks.length, 138);
	const lean = evaluateInLean(checks.map((entry) => entry.request));
	for (const [index, entry] of checks.entries()) {
		const diagnostic = JSON.stringify(entry.request.input);
		assert.equal(lean[index], entry.expected, diagnostic);
		assert.equal(evaluateInTypeScript(entry.request), entry.expected, diagnostic);
	}

	const retained = {
		firstCreateTokenSha256: token,
		storedFirstCreateTokenSha256: token,
		intentSha256: intent,
		storedIntentSha256: intent,
		observedVersionId: "opaque-version",
	};
	assert.equal(
		mayRejectFirstFileQcPublicationConflict({
			...retained,
			storedFirstCreateTokenSha256: undefined,
		}),
		false,
	);
	assert.equal(
		mayRejectFirstFileQcPublicationConflict({
			...retained,
			observedVersionId: undefined,
		}),
		false,
	);
});

test("review byte bounds and audition windows agree with Lean through exact limits", () => {
	const cases: Request[] = [];
	for (const durationMs of [0, 1, 4999, 5000, 10000, 596462])
		for (const atMs of [0, 1, 4999, 5000, 5001, 460833, 596461, 596462])
			cases.push(request("channelWindow", { durationMs, atMs }));
	for (const size of [0, 1, 4194304, 4194305, 4563402752, 4563402753])
		for (const start of [0, 1, 4194303, 4563402751, 4563402752])
			for (const limit of [0, 1, 4194303, 4194304, 4563402751, 4563402752])
				cases.push(request("reviewSlice", { size, start, limit }));
	const answers = evaluateInLean(cases);
	for (const [i, entry] of cases.entries())
		assert.deepEqual(evaluateInTypeScript(entry), answers[i], JSON.stringify(entry));
});
