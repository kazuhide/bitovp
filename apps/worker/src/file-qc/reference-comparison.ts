import {
	comparableSceneSignatures,
	compareFileQcVideoTimelines,
	coversFileQcScene,
	createFileQcReferenceEvaluator,
	type FileQcOutputFinding,
	type FileQcReferenceDecision,
	fileQcReferenceRule,
	fileQcReferenceSnapshotSchema,
	fileQcSceneTransfer,
	fileQcTargetIdentitySchema,
	matchesFileQcReferenceAudioClock,
	matchingBlackLevels,
	matchingSilencePicture,
	type StandardFileQcProfile,
	sceneSignatureSchema,
	verificationRequestSha256,
} from "@bitovp/core";
import { fileQcReferenceMeasurementSha256 } from "@bitovp/db";
import { z } from "zod";
import type { FileQcAnalysis, FileQcInterval } from "./parser";
import { fileQcSceneSignature } from "./scene-signature";
import {
	type FileQcVideoTimeline,
	fileQcVideoTimelineSchema,
} from "./timeline";

const index = z.number().int().nonnegative();
const interval = z.object({ startMs: index, endMs: index });
const scan = z
	.object({
		completed: z.literal(true),
		progress: z.object({ ended: z.literal(true) }),
		decodeErrors: z.object({ count: z.literal(0) }),
		processErrors: z.object({ count: z.literal(0) }),
		truncated: z.object({
			stderrLines: z.literal(0),
			progressLines: z.literal(0),
			intervals: z.literal(0),
			intervalEdges: z.literal(0),
			filterInstances: z.literal(0),
		}),
		// Old reports remain valid for byte-identity transfers only.
		sceneSignature: sceneSignatureSchema.optional().catch(undefined),
		video: z.array(
			z.object({
				stream: index,
				black: z.array(interval),
				freeze: z.array(interval).optional(),
			}),
		),
		audio: z.array(
			z.object({
				track: z.object({ stream: index, isDolbyE: z.boolean() }),
				observedClock: z.unknown().optional(),
				silence: z.array(interval),
			}),
		),
	})
	.refine(
		({ video, audio }) =>
			video.length + audio.length ===
			new Set([
				...video.map(({ stream }) => stream),
				...audio.map(({ track }) => track.stream),
			]).size,
	);
const toolVersions = z.object({
	ffmpegVersion: z.string().min(1),
	ffprobeVersion: z.string().min(1),
	mediaInfoVersion: z.string().min(1),
	mediaInfoAvailable: z.literal(true),
});
const provenance = z.object({
	target: fileQcTargetIdentitySchema,
	runtime: toolVersions,
});
const timelineProbe = z.object({
	observedVideoTimeline: fileQcVideoTimelineSchema,
});

function containsInterval(
	ranges: readonly FileQcInterval[],
	candidate: FileQcInterval,
) {
	return ranges.some(
		({ startMs, endMs }) =>
			startMs === candidate.startMs && endMs === candidate.endMs,
	);
}

export type FileQcIntakeComparison = (
	ruleId: string,
	category: string,
	streamIndex: number,
	interval: FileQcInterval,
	severity: FileQcOutputFinding["severity"],
	sceneReview?: string,
) =>
	| (Omit<FileQcReferenceDecision, "status"> & {
			status:
				| FileQcReferenceDecision["status"]
				| ReturnType<typeof fileQcSceneTransfer>;
			basis?: "SAME_BYTES" | "MEASURED_SIGNALS";
	  })
	| null;

/** Strict comparisons retain the existing byte-identity requirement. For a
 * manually paired re-encode the full review path also checks measured content,
 * physical clocks and the original approved observation, without time warping. */
export function createObservedFileQcIntakeComparison(input: {
	profile: StandardFileQcProfile;
	jobId: string;
	organizationId: string;
	expected: unknown;
	reference: {
		id: string;
		status: string;
		direction: "INTAKE" | "OUTPUT";
		mode: "FULL" | "FAST_STRUCTURAL";
		provenance: unknown;
		structuralProbe: unknown;
		signalSummary: unknown;
		targetSha256: string | null;
	} | null;
	file: { sha256: string; bytes: number };
	outputAlgorithmVersion: string;
	outputTools: unknown;
	outputAnalysis: FileQcAnalysis | null;
	outputTimeline: FileQcVideoTimeline | null;
}): FileQcIntakeComparison | undefined {
	const { reference, file } = input;
	const expected = fileQcReferenceSnapshotSchema.safeParse(input.expected).data;
	const review = input.profile === "FULL_SIGNAL_REVIEW";
	const sameBytes = file.sha256 === expected?.target.sha256;
	if (
		(!review && input.profile !== "STRICT_DUAL_FULL") ||
		!expected ||
		(!review && !expected.findings.length) ||
		reference?.mode !== "FULL" ||
		reference.direction !== "INTAKE" ||
		reference.status !== "FINISHED" ||
		reference.targetSha256 !== expected.target.sha256 ||
		!Number.isSafeInteger(file.bytes) ||
		file.bytes <= 0 ||
		!/^[a-f0-9]{64}$/u.test(file.sha256) ||
		(sameBytes ? file.bytes !== expected.byteCount : !review) ||
		input.outputAlgorithmVersion !== expected.target.algorithmVersion ||
		fileQcReferenceMeasurementSha256(reference) !== expected.measurementSha256
	)
		return undefined;
	const observed = provenance.safeParse(reference.provenance).data;
	const tools = toolVersions.safeParse(input.outputTools).data;
	const intake = scan.safeParse(reference.signalSummary).data;
	const output = scan.safeParse(input.outputAnalysis).data;
	if (
		!observed ||
		!tools ||
		!intake ||
		!output ||
		verificationRequestSha256(observed.runtime) !==
			verificationRequestSha256(tools)
	)
		return undefined;

	const intakeTimeline = timelineProbe.safeParse(reference.structuralProbe).data
		?.observedVideoTimeline;
	const outputTimeline = fileQcVideoTimelineSchema.safeParse(
		input.outputTimeline,
	).data;
	// The complete intake proof was checked against the admission digest above.
	// The optional count-only annotation is never generated by a strict output
	// scan. Compare the same measured clock fields as before it was introduced.
	const { quantizedCadence: _intakeCountProof, ...measuredClock } =
		intakeTimeline ?? {};
	const alignedVideo =
		!!intakeTimeline &&
		!!outputTimeline &&
		intakeTimeline.streamIndex === outputTimeline.streamIndex &&
		(review
			? compareFileQcVideoTimelines({
					expected: intakeTimeline,
					output: outputTimeline,
					outputToExpectedOffsetSeconds: { num: 0, den: 1 },
				}).status === "MATCH"
			: verificationRequestSha256(measuredClock) ===
				verificationRequestSha256(outputTimeline));
	const videoStreamIndex = alignedVideo ? outputTimeline.streamIndex : null;
	const inputVideo = intake.video.find(
		({ stream }) => stream === videoStreamIndex,
	);
	const outputVideo = output.video.find(
		({ stream }) => stream === videoStreamIndex,
	);
	const matchingAudio = new Map(
		intake.audio.flatMap((track) => {
			const matched = output.audio.find(
				({ track: candidate }) => candidate.stream === track.track.stream,
			);
			if (
				!matched ||
				!matchesFileQcReferenceAudioClock(
					{ ...track.track, clock: track.observedClock },
					{ ...matched.track, clock: matched.observedClock },
				)
			)
				return [];
			return [
				[
					track.track.stream,
					{ intake: track.silence, output: matched.silence },
				] as const,
			];
		}),
	);
	const source = intake.sceneSignature;
	const destination =
		review && input.outputAnalysis
			? fileQcSceneSignature(input.outputAnalysis, undefined, outputTimeline)
			: undefined;
	const signalsMatch =
		review &&
		!!inputVideo &&
		!!outputVideo &&
		intake.video.length === 1 &&
		output.video.length === 1 &&
		intake.audio.length === 1 &&
		output.audio.length === 1 &&
		matchingAudio.size === 1 &&
		source?.audio === intake.audio[0]?.track.stream &&
		comparableSceneSignatures(
			source,
			destination,
			intakeTimeline,
			outputTimeline,
		);
	const evaluate = createFileQcReferenceEvaluator({
		profile: input.profile,
		outputReportId: input.jobId,
		outputOrgId: input.organizationId,
		timelineAligned: true,
		expectedIntake: expected,
		intake: {
			reportId: reference.id,
			target: observed.target,
			status: reference.status,
			direction: reference.direction,
			findings: expected.findings.flatMap((finding) => {
				const ranges =
					finding.ruleId === "VIDEO_BLACK_FRAME"
						? finding.streamIndex === videoStreamIndex
							? inputVideo?.black
							: undefined
						: matchingAudio.get(finding.streamIndex)?.intake;
				return ranges && containsInterval(ranges, finding.interval)
					? [
							{
								...finding,
								streamId: String(finding.streamIndex),
								confirmedIntentional: true,
							},
						]
					: [];
			}),
		},
	});
	return (ruleId, category, index, interval, severity, sceneReview) => {
		const freeze =
			review && ruleId === "VIDEO_FREEZE" && category === "VIDEO_DEFECT";
		const mappedRule = freeze
			? "VIDEO_BLACK_FRAME"
			: fileQcReferenceRule(ruleId, category);
		if (!mappedRule) return null;
		const black = mappedRule === "VIDEO_BLACK_FRAME";
		const ranges = black
			? index === videoStreamIndex
				? outputVideo?.black
				: undefined
			: matchingAudio.get(index)?.output;
		const original = black
			? inputVideo?.black
			: matchingAudio.get(index)?.intake;
		// A remux can move the audio stream even when its timestamps are
		// identical. Surface the unverified mapping without guessing equivalence.
		if (!ranges || !original)
			return review
				? {
						status: "UNVERIFIED",
						originalSeverity: severity,
						effectiveSeverity: severity,
						matchedIntakeReportId: null,
					}
				: null;
		// A repeated frame may be inherent to a blackout. A freeze with even
		// one additional millisecond must retain its own failure.
		const event = freeze
			? ranges.find((w) => coversFileQcScene(w, interval))
			: interval;
		if (
			!event ||
			!containsInterval(ranges, event) ||
			(freeze &&
				(!containsInterval(inputVideo?.freeze ?? [], interval) ||
					!containsInterval(outputVideo?.freeze ?? [], interval)))
		)
			return null;
		const decision = evaluate({
			ruleId: mappedRule,
			interval: event,
			severity,
			referenceStreamId: String(index),
		});
		if (!review || !["MATCHED", "UNCOVERED"].includes(decision.status))
			return decision;
		const originalIndex = original.findIndex(
			(w) => w.startMs === event.startMs && w.endMs === event.endMs,
		);
		const eligible =
			decision.status === "MATCHED" &&
			expected.findings.some(
				(f) =>
					f.ruleId === mappedRule &&
					f.streamIndex === index &&
					f.interval.startMs === event.startMs &&
					f.interval.endMs === event.endMs,
			);
		// Require positive agreement on the audio heard *during* black, even
		// when the global sample happens to miss this part of a long program.
		const outputIndex = ranges.findIndex(
			(w) => w.startMs === event.startMs && w.endMs === event.endMs,
		);
		const samePicture =
			black ||
			matchingSilencePicture(
				source?.silencePicture?.[originalIndex],
				destination?.silencePicture?.[outputIndex],
			);
		const sound = source?.blackSound[originalIndex];
		const sameSound =
			!black ||
			(!!sound &&
				sound !== "?" &&
				sound === destination?.blackSound[outputIndex] &&
				matchingBlackLevels(
					source?.blackLevels?.[originalIndex],
					destination?.blackLevels?.[outputIndex],
				));
		// An independently measured cinematic observation is reported
		// separately from an explicit operator approval. Neither an old
		// source without the per-event proof nor an output-only fade qualifies.
		const code = source?.fades[originalIndex];
		const matchingFade =
			black &&
			sameSound &&
			signalsMatch &&
			((code === "C" &&
				(sceneReview === "CINEMATIC_FADE" ||
					(freeze && sceneReview === "FREEZE_INSIDE_CINEMATIC_FADE"))) ||
				(code === "O" && sceneReview === "OPENING_FADE"));
		const status = fileQcSceneTransfer({
			aligned: alignedVideo,
			overlap: original.some(
				(w) => w.startMs < event.endMs && event.startMs < w.endMs,
			),
			contained: original.some((w) => coversFileQcScene(w, event)),
			exact: originalIndex >= 0,
			comparable: sameBytes || (signalsMatch && sameSound && samePicture),
			approved: eligible,
			matchingFade,
		});
		if (status === "CINEMATIC_MATCH")
			return {
				status,
				originalSeverity: severity,
				effectiveSeverity: "INFO",
				matchedIntakeReportId: reference.id,
				basis: "MEASURED_SIGNALS",
			};
		return status === "MATCHED"
			? {
					...decision,
					status,
					basis: sameBytes ? "SAME_BYTES" : "MEASURED_SIGNALS",
				}
			: {
					status,
					originalSeverity: severity,
					effectiveSeverity: severity,
					matchedIntakeReportId: null,
				};
	};
}
