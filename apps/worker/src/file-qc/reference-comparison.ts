import {
	createFileQcReferenceEvaluator,
	type FileQcOutputFinding,
	fileQcReferenceRule,
	fileQcReferenceSnapshotSchema,
	fileQcTargetIdentitySchema,
	matchesFileQcReferenceAudioClock,
	type StandardFileQcProfile,
	verificationRequestSha256,
} from "@bitovp/core";
import { fileQcReferenceMeasurementSha256 } from "@bitovp/db";
import { z } from "zod";
import type { FileQcAnalysis, FileQcInterval } from "./parser";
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
		video: z.array(z.object({ stream: index, black: z.array(interval) })),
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
) => ReturnType<ReturnType<typeof createFileQcReferenceEvaluator>> | null;

/** Same complete bytes and matching measured clocks give an identity mapping, without guessing a transform. */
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
	if (
		input.profile !== "STRICT_DUAL_FULL" ||
		!expected?.findings.length ||
		reference?.mode !== "FULL" ||
		reference.direction !== "INTAKE" ||
		reference.status !== "FINISHED" ||
		reference.targetSha256 !== expected.target.sha256 ||
		file.sha256 !== expected.target.sha256 ||
		file.bytes !== expected.byteCount ||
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
	const videoStreamIndex =
		intakeTimeline &&
		outputTimeline &&
		verificationRequestSha256(intakeTimeline) ===
			verificationRequestSha256(outputTimeline)
			? outputTimeline.streamIndex
			: null;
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
	return (ruleId, category, index, interval, severity) => {
		const mappedRule = fileQcReferenceRule(ruleId, category);
		if (!mappedRule) return null;
		const ranges =
			mappedRule === "VIDEO_BLACK_FRAME"
				? index === videoStreamIndex
					? outputVideo?.black
					: undefined
				: matchingAudio.get(index)?.output;
		if (!ranges || !containsInterval(ranges, interval)) return null;
		return evaluate({
			ruleId: mappedRule,
			interval,
			severity,
			referenceStreamId: String(index),
		});
	};
}
