import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
	type ArtifactConstraint,
	artifactConstraintFindingSeverity,
	classifyFileQcIntervalFinding,
	computeFileQcVerdict,
	evaluateArtifactConstraint,
	type FileQcDirection,
	fileQcVideoTimelineSchema,
	normalizeFileQcIgnoreRegions,
	type QcProfileRules,
	remediationLoudnessRecipeSchema,
	standardFileQcStageChecks,
} from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import { matchFileQcArtifactRegex } from "./artifact-regex";
import {
	assessFileQcTelecine,
	checkFileQcFieldOrderAgreement,
	type FileQcAnalysis,
	type FileQcInterval,
} from "./parser";
import type { FileQcIntakeComparison } from "./reference-comparison";
import {
	matchesRemediationCadence,
	REMEDIATION_INTEGRATED_TOLERANCE_LU,
	type readRemediationVerification,
	remediationLoudnessMeetsTarget,
	remediationStructureMismatches,
} from "./remediation-verification";
import { classifyFileQcScenes } from "./scene-context";
import { fileQcSceneSignature } from "./scene-signature";
import type { NormalizedStructuralProbe } from "./structure";
import type { FileQcVideoTimeline } from "./timeline";

type Finding = Omit<
	Prisma.FileQcFindingCreateManyInput,
	"organizationId" | "qcJobId"
>;
type Series = Omit<
	Prisma.FileQcTimeSeriesCreateManyInput,
	"organizationId" | "qcJobId"
>;

const MAX_FINDINGS = 4_000;
const SERIES_COMPRESSION_BYTES = 32_768;

export function fileQcThreshold(
	profile: QcProfileRules,
	id: string,
	key: string,
	fallback: number,
): number {
	const raw = profile.rules.find((rule) => rule.id === id)?.thresholds[key];
	const value =
		typeof raw === "number" ? raw : raw ? raw.num / raw.den : fallback;
	return Number.isFinite(value) ? value : fallback;
}

export function fileQcDetectionLength(
	profile: QcProfileRules,
	id: string,
	fallback: number,
) {
	const value = Math.round(fileQcThreshold(profile, id, "minimumMs", fallback));
	return value > 0 && value <= 2_147_483_647 ? value : fallback;
}

function serializeSeries(
	analysis: FileQcAnalysis | null,
	scenes: ReturnType<typeof classifyFileQcScenes>,
	clock?: FileQcVideoTimeline | null,
): {
	summary: Prisma.InputJsonObject | undefined;
	timeSeries: Series[];
} {
	if (!analysis) return { summary: undefined, timeSeries: [] };
	const timeSeries: Series[] = [];
	const save = (
		streamTag: string,
		metric: string,
		samples: Prisma.InputJsonArray,
	) => {
		if (samples.length === 0) return "[]";
		// Canonical v1 CROP order for both gzip and SHA-256. PostgreSQL jsonb
		// preserves the series order but may reorder fields in each sample.
		const keys =
			metric === "CROP" ? ["atMs", "width", "height", "x", "y"] : undefined;
		const text = JSON.stringify(samples, keys);
		timeSeries.push({
			streamTag,
			metric,
			intervalMs: 1_000,
			...(Buffer.byteLength(text) > SERIES_COMPRESSION_BYTES
				? { samplesGzip: Uint8Array.from(gzipSync(text)) }
				: { samplesJson: samples }),
		});
		return text;
	};
	const sceneSignature = fileQcSceneSignature(analysis, scenes, clock);
	return {
		summary: {
			...analysis,
			...(sceneSignature ? { sceneSignature } : {}),
			audio: analysis.audio.map(
				(
					{
						soundMeter: _soundMeter,
						stereoBed: _stereoBed,
						loudnessSamples,
						phaseSamples,
						...track
					},
					ordinal,
				) => {
					save(`a${ordinal}`, "LOUDNESS", loudnessSamples);
					save(`a${ordinal}`, "STEREO_PHASE", phaseSamples);
					return {
						...track,
						loudnessSampleCount: loudnessSamples.length,
						phaseSampleCount: phaseSamples.length,
					};
				},
			),
			video: analysis.video.map(
				(
					{
						lumaMeter: _lumaMeter,
						motionMeter: _motionMeter,
						cropSamples,
						...track
					},
					ordinal,
				) => {
					const text = save(`v${ordinal}`, "CROP", cropSamples);
					return {
						...track,
						cropSampleCount: cropSamples.length,
						...(track.activeArea
							? {
									activeArea: {
										...track.activeArea,
										samplesSha256: createHash("sha256")
											.update(text)
											.digest("hex"),
									},
								}
							: {}),
					};
				},
			),
		},
		timeSeries,
	};
}

export async function evaluateFileQcSignals(options: {
	structure: NormalizedStructuralProbe;
	analysis: FileQcAnalysis | null;
	profile: QcProfileRules;
	artifactConstraints: readonly ArtifactConstraint[];
	direction: FileQcDirection;
	requiresSignals: boolean;
	requiresMeasuredLoudness?: boolean;
	remediation?: ReturnType<typeof readRemediationVerification>;
	signal: AbortSignal;
	observedVideoTimeline?: FileQcVideoTimeline | null;
	referenceVideoTimeline?: FileQcVideoTimeline | null;
	referenceRequested?: boolean;
	referenceAudioTracks?: number;
	compareKnownIntakeFinding?: FileQcIntakeComparison;
	remediationEnabled?: boolean;
}) {
	const { structure, analysis, profile } = options;
	const findings: Finding[] = [];
	const settings = new Map(profile.rules.map((rule) => [rule.id, rule]));
	// A tail exclusion needs the end reached by a complete scan. Container
	// duration can disagree with the presentation timeline.
	const outTimeUs =
		analysis?.completed &&
		analysis.progress.ended &&
		analysis.truncated.progressLines === 0
			? analysis.progress.outTimeUs
			: null;
	const scanEndMs =
		outTimeUs !== null && outTimeUs > 0 ? Math.round(outTimeUs / 1_000) : null;
	const verifiedAudioEnds = new Set(
		analysis?.audio
			.filter(({ observedEndMs }) => observedEndMs !== undefined)
			.map(({ track }) => track.stream),
	);
	// A skipped track can extend past every stream mapped to FFmpeg's output.
	const durationMs = structure.audio.every(({ index }) =>
		verifiedAudioEnds.has(index),
	)
		? scanEndMs
		: null;
	const ignore = normalizeFileQcIgnoreRegions(profile.ignoreRegions);
	const pictureClock = fileQcVideoTimelineSchema.safeParse(
		options.observedVideoTimeline,
	).data;
	const observations = classifyFileQcScenes({
		profile,
		analysis,
		structure,
		durationMs,
		clock: pictureClock,
		enabled:
			options.direction === "INTAKE" || !!options.compareKnownIntakeFinding,
		standardIntake:
			options.direction === "INTAKE" &&
			options.requiresSignals &&
			!options.referenceRequested &&
			!options.compareKnownIntakeFinding &&
			options.artifactConstraints.length === 0,
		remediation: !!options.remediation,
	});
	// Output classifications are evidence for a pinned pair only. Never
	// import the standalone intake severity into an output report.
	const scenes = options.direction === "INTAKE" ? observations : undefined;
	let discarded = 0;
	function emit(
		ruleId: string,
		category: Finding["category"],
		severity: Finding["severity"],
		message: string,
		measured: Prisma.InputJsonObject,
		details: {
			streamIndex?: number;
			interval?: FileQcInterval;
			minimumMs?: number;
			required?: boolean;
		} = {},
	) {
		const rule = settings.get(ruleId);
		if (rule?.enabled === false && severity !== "FATAL" && !details.required)
			return;
		const effectiveSeverity =
			severity === "FATAL" || details.required
				? severity
				: (rule?.severity ?? severity);
		if (findings.length >= MAX_FINDINGS) {
			discarded++;
			return;
		}
		const interval = details.interval;
		const effective =
			interval && effectiveSeverity !== "FATAL" && !details.required
				? classifyFileQcIntervalFinding({
						target: interval,
						minTriggerMs: details.minimumMs ?? 1,
						durationMs,
						spec: ignore,
						ruleId,
					})
				: null;
		if (effective && !effective.ignoredByRegion && !effective.triggers) return;
		const comparison =
			interval &&
			details.streamIndex !== undefined &&
			!effective?.ignoredByRegion &&
			!details.required &&
			(effectiveSeverity === "WARN" || effectiveSeverity === "ERROR") &&
			options.direction === "OUTPUT" &&
			standardFileQcStageChecks(profile.standardProfile, "OUTPUT")
				.compareKnownIntakeFindings &&
			!options.remediation &&
			!rule &&
			!profile.ignoreRegions.headSec &&
			!profile.ignoreRegions.tailSec &&
			!profile.ignoreRegions.explicitRanges.length &&
			!profile.rules.some((r) =>
				["VIDEO_BLACK", "VIDEO_FREEZE", "AUDIO_SILENCE"].includes(r.id),
			)
				? options.compareKnownIntakeFinding?.(
						ruleId,
						category,
						details.streamIndex,
						interval,
						effectiveSeverity,
						observations.get(interval)?.sceneReview,
					)
				: null;
		const match =
			comparison?.status === "MATCHED" ||
			comparison?.status === "CINEMATIC_MATCH"
				? comparison
				: null;
		const pairedScene =
			match?.status === "CINEMATIC_MATCH" && interval
				? observations.get(interval)
				: undefined;
		findings.push({
			ruleId,
			category,
			severity: match?.effectiveSeverity ?? effectiveSeverity,
			message,
			ignoredByRegion: effective?.ignoredByRegion ?? false,
			streamIndex: details.streamIndex,
			...(interval
				? {
						startSec: interval.startMs / 1_000,
						endSec: interval.endMs / 1_000,
						durationSec: (interval.endMs - interval.startMs) / 1_000,
					}
				: {}),
			measured: {
				...measured,
				...(pairedScene?.sceneReview
					? {
							sceneReview: pairedScene.sceneReview,
							sceneEvidence: pairedScene.sceneEvidence,
						}
					: {}),
				...(effective
					? {
							remainingIntervals: effective.remainingIntervals,
							effectiveDurationMs: effective.effectiveDurationMs,
							tailRegionUnavailable: effective.tailRegionUnavailable,
						}
					: {}),
				...(comparison &&
				(match || profile.standardProfile === "FULL_SIGNAL_REVIEW")
					? { referenceComparison: comparison }
					: {}),
			},
		});
	}

	if (!structure.tools.mediaInfoAvailable) {
		emit(
			"MEDIAINFO_UNAVAILABLE",
			"CONTAINER",
			"ERROR",
			"MediaInfo structural evidence is unavailable",
			{},
			{ required: true },
		);
	}
	const remediationCadence = options.remediation?.cadence;
	if (options.remediation) {
		for (const issue of remediationStructureMismatches(
			options.remediation.recipes,
			structure,
		))
			emit(
				issue.ruleId,
				issue.category,
				"ERROR",
				issue.message,
				issue.measured,
				{ required: true },
			);
	}
	if (
		remediationCadence &&
		!matchesRemediationCadence(
			options.observedVideoTimeline,
			remediationCadence.output,
		)
	)
		emit(
			"REMEDIATION_CADENCE_MISMATCH",
			"VIDEO_TECH",
			"ERROR",
			"The decoded cadence or frame count does not match the requested telecine correction",
			{
				observed: options.observedVideoTimeline ?? null,
				expected: remediationCadence.output,
			},
			{ required: true },
		);
	for (const target of options.remediation?.loudness ?? []) {
		const streamIndex = structure.audio[target.audioOrdinal]?.index;
		const measurements =
			analysis?.completed && analysis.progress.ended
				? analysis.audio.find(({ track }) => track.stream === streamIndex)
						?.loudness
				: undefined;
		if (!remediationLoudnessMeetsTarget(measurements, target))
			emit(
				"REMEDIATION_LOUDNESS_TARGET",
				"AUDIO_LOUDNESS",
				"ERROR",
				"The output track did not verify the requested loudness correction",
				{
					...target,
					integratedCentiLufs: measurements?.integratedCentiLufs ?? null,
					truePeakCentiDbTp: measurements?.truePeakCentiDbTp ?? null,
					rangeCentiLu: measurements?.rangeCentiLu ?? null,
					toleranceCentiLu: REMEDIATION_INTEGRATED_TOLERANCE_LU * 100,
				},
				{ streamIndex, required: true },
			);
	}
	if (
		options.direction === "OUTPUT" &&
		options.referenceRequested &&
		(options.referenceAudioTracks ?? 0) > 0 &&
		structure.audio.length === 0 &&
		!(
			structure.tools.mediaInfoAvailable &&
			structure.container.audioStreamCount === 0 &&
			structure.video.some((v) => !v.attachedPicture) &&
			options.artifactConstraints.some(
				(rule) =>
					rule.path === "container.audioStreamCount" &&
					rule.requireMeasured &&
					(rule.severity === "ERROR" || rule.severity === "FATAL") &&
					rule.expect.eq === 0 &&
					Object.keys(rule.expect).length === 1,
			)
		)
	) {
		emit(
			"OUTPUT_AUDIO_MISSING",
			"AUDIO_TECH",
			"ERROR",
			"The referenced intake contains audio but the output has no audio stream",
			{ referenceTracks: options.referenceAudioTracks, outputTracks: 0 },
			{ required: true },
		);
	}
	if (structure.unresolvedDolbyE) {
		emit(
			"AUDIO_TRACK_UNRESOLVED",
			"AUDIO_TECH",
			"ERROR",
			"A Dolby E track could not be identified across the two probes",
			{},
			{ required: true },
		);
	}
	const dolbyEOnly =
		structure.audio.length > 0 &&
		structure.audio.every((track) => track.isDolbyE === true) &&
		!structure.video.some((track) => !track.attachedPicture);
	if (
		options.requiresSignals &&
		!dolbyEOnly &&
		(!analysis?.completed ||
			!analysis.progress.ended ||
			analysis.processErrors.count > 0)
	) {
		emit(
			"MEDIA_SIGNAL_SCAN_INCOMPLETE",
			"CONTAINER",
			"FATAL",
			"The required signal scan did not complete",
			{},
		);
	}
	if (
		standardFileQcStageChecks(profile.standardProfile, options.direction)
			.perceptualQuality === "REQUIRED"
	) {
		emit(
			"VIDEO_PERCEPTUAL_QUALITY_UNAVAILABLE",
			"VIDEO_TECH",
			"ERROR",
			"Perceptual quality evidence required by the profile is unavailable",
			{},
			{ required: true },
		);
	}
	if (analysis?.decodeErrors.count) {
		emit(
			"MEDIA_DECODE_ERROR",
			"CONTAINER",
			"FATAL",
			"FFmpeg found media decode errors",
			{ count: analysis.decodeErrors.count },
		);
	}
	if (
		analysis?.truncated &&
		Object.values(analysis.truncated).some((count) => count > 0)
	) {
		emit(
			"MEDIA_SIGNAL_EVIDENCE_TRUNCATED",
			"CONTAINER",
			"ERROR",
			"Some signal evidence exceeded its measurement limit",
			analysis.truncated,
			{ required: true },
		);
	}

	for (const video of structure.video) {
		if (video.attachedPicture) continue;
		const streamIndex = video.index;
		if (video.standardFrameRate === false) {
			emit(
				"CONTAINER_FPS_NONSTANDARD",
				"VIDEO_TECH",
				"WARN",
				"Video uses a nonstandard frame rate",
				{ frameRate: video.frameRate },
				{ streamIndex },
			);
		}
		if (video.frameRateMode === "VFR") {
			emit(
				"VIDEO_VARIABLE_FRAME_RATE",
				"VIDEO_TECH",
				"WARN",
				"Video uses a variable frame rate",
				{},
				{ streamIndex },
			);
		}
		const signal = analysis?.video.find(
			(track) => track.stream === streamIndex,
		);
		const counts = signal?.idet.at(-1)?.counts;
		const disagreement = counts
			? checkFileQcFieldOrderAgreement({
					containerDecl: video.containerScanOrder ?? video.ffprobeScanOrder,
					streamDecl: video.bitstreamScanOrder,
					idetCounts: counts,
					minConfidencePct: 90,
				})
			: null;
		if (disagreement || video.scanOrderMatchesContainer === false) {
			emit(
				"VIDEO_FIELD_ORDER_TAG_MISMATCH",
				"VIDEO_TECH",
				"ERROR",
				"Video field-order evidence disagrees",
				disagreement ?? {
					containerDecl: video.containerScanOrder,
					streamDecl: video.bitstreamScanOrder,
				},
				{ streamIndex },
			);
		}
		if (
			Object.values(video.color).some((evidence) => evidence.matches === false)
		) {
			emit(
				"VIDEO_COLOR_TAG_MISMATCH",
				"HDR_COLOR",
				"ERROR",
				"Container and bitstream color metadata disagree",
				video.color,
				{ streamIndex },
			);
		}
		if (counts) {
			const cadence = assessFileQcTelecine(counts, 150);
			if (cadence.telecine) {
				emit(
					"VIDEO_TELECINE_CANDIDATE",
					"VIDEO_TECH",
					"WARN",
					"Field cadence may indicate telecine",
					cadence,
					{ streamIndex },
				);
			}
		}
		for (const [id, message, intervals, minimumMs] of [
			["VIDEO_BLACK", "Black video interval", signal?.black ?? [], 500],
			["VIDEO_FREEZE", "Frozen video interval", signal?.freeze ?? [], 2_000],
		] as const) {
			for (const interval of intervals) {
				const scene = scenes?.get(interval);
				emit(
					id,
					"VIDEO_DEFECT",
					scene?.severity ?? "ERROR",
					message,
					scene
						? {
								...(scene.sceneReview
									? { sceneReview: scene.sceneReview }
									: {}),
								sceneEvidence: scene.sceneEvidence,
							}
						: {},
					{
						streamIndex,
						interval,
						minimumMs: fileQcDetectionLength(profile, id, minimumMs),
					},
				);
			}
		}
	}

	for (const audio of structure.audio) {
		const streamIndex = audio.index;
		if (audio.isDolbyE) {
			emit(
				"AUDIO_DOLBY_E_DETECTED",
				"AUDIO_TECH",
				"INFO",
				"Dolby E track identified",
				{},
				{ streamIndex },
			);
		} else if (options.requiresSignals && audio.skipAudioAnalysis) {
			emit(
				"AUDIO_SIGNAL_EVIDENCE_UNAVAILABLE",
				"AUDIO_TECH",
				"ERROR",
				"Required audio measurements were withheld because the payload could not be identified",
				{ codec: audio.codec },
				{ streamIndex, required: true },
			);
		}
		const track = analysis?.audio.find(
			({ track }) => track.stream === streamIndex,
		);
		if (
			options.requiresMeasuredLoudness &&
			!audio.skipAudioAnalysis &&
			(track?.loudness?.integratedCentiLufs == null ||
				(track.loudness.truePeakCentiDbTp === null &&
					!track.loudness.truePeakIsNegativeInfinity))
		) {
			emit(
				"AUDIO_LOUDNESS_UNMEASURED",
				"AUDIO_LOUDNESS",
				"ERROR",
				"Verification requires integrated loudness and true peak evidence",
				{},
				{ streamIndex, required: true },
			);
		}
		if (!track) continue;
		for (const interval of track.silence) {
			const scene = scenes?.get(interval);
			emit(
				"AUDIO_SILENCE",
				"AUDIO_DEFECT",
				scene?.severity ?? "ERROR",
				scene?.sceneReview === "LOW_LEVEL_AUDIO"
					? "Low-level audio continues through the interval"
					: "Sustained audio silence",
				scene
					? {
							...(scene.sceneReview ? { sceneReview: scene.sceneReview } : {}),
							sceneEvidence: scene.sceneEvidence,
						}
					: {},
				{
					streamIndex,
					interval,
					minimumMs: fileQcDetectionLength(profile, "AUDIO_SILENCE", 2_000),
				},
			);
		}
		const nanOrInf = track.channels.filter(
			({ stats }) => (stats.nanCount ?? 0) > 0 || (stats.infCount ?? 0) > 0,
		);
		if (nanOrInf.length > 0) {
			emit(
				"AUDIO_INVALID_SAMPLES",
				"AUDIO_DEFECT",
				"FATAL",
				"Non-finite audio samples detected",
				{ channels: nanOrInf.map((channel) => channel.channel) },
				{ streamIndex },
			);
		}
		const quiet = track.channels.filter(
			({ stats }) =>
				stats.rmsIsNegativeInfinity ||
				(stats.rmsCentiDb !== null && stats.rmsCentiDb < -7_000),
		);
		if (
			quiet.length > 0 &&
			track.channels.some(
				({ stats }) => stats.rmsCentiDb !== null && stats.rmsCentiDb > -4_000,
			)
		) {
			emit(
				"AUDIO_CHANNEL_SILENT",
				"AUDIO_DEFECT",
				"ERROR",
				"A channel is silent while another carries signal",
				{ channels: quiet.map(({ channel }) => channel) },
				{ streamIndex },
			);
		}
		for (const { channel, stats } of track.channels) {
			if (
				stats.peakCentiDb !== null &&
				stats.peakCentiDb >= -5 &&
				(stats.flatFactorMilli ?? 0) > 0
			) {
				emit(
					"AUDIO_CLIPPING",
					"AUDIO_DEFECT",
					"ERROR",
					"Audio channel shows repeated full-scale samples",
					{ channel, peakCentiDb: stats.peakCentiDb },
					{ streamIndex },
				);
			}
		}
		const measured = track.loudness?.integratedCentiLufs;
		if (measured !== null && measured !== undefined) {
			const target = fileQcThreshold(
				profile,
				"AUDIO_LOUDNESS_TARGET",
				"targetCentiLufs",
				-2_400,
			);
			const tolerance = fileQcThreshold(
				profile,
				"AUDIO_LOUDNESS_TARGET",
				"toleranceCentiLu",
				200,
			);
			if (Math.abs(measured - target) > Math.max(0, tolerance)) {
				emit(
					"AUDIO_LOUDNESS_TARGET",
					"AUDIO_LOUDNESS",
					"WARN",
					"Integrated loudness is outside the profile target",
					{
						integratedCentiLufs: measured,
						targetCentiLufs: target,
						toleranceCentiLu: tolerance,
					},
					{ streamIndex },
				);
			}
		}
		const peak = track.loudness?.truePeakCentiDbTp;
		if (
			peak !== null &&
			peak !== undefined &&
			peak >
				fileQcThreshold(profile, "AUDIO_TRUE_PEAK", "maximumCentiDbTp", -200)
		) {
			emit(
				"AUDIO_TRUE_PEAK",
				"AUDIO_LOUDNESS",
				"WARN",
				"True peak exceeds the profile limit",
				{ truePeakCentiDbTp: peak },
				{ streamIndex },
			);
		}

		const phase = track.phaseSamples.filter(
			({ atMs }) =>
				!track.silence.some(
					(interval) => atMs >= interval.startMs && atMs < interval.endMs,
				),
		);
		const trackEndMs = track.observedEndMs ?? scanEndMs;
		let run: { startMs: number; last: (typeof phase)[number] } | null = null;
		function emitPhaseRun() {
			if (!run || run.startMs === run.last.atMs) return;
			const windowEndMs = run.last.atMs + 1_000;
			const endMs = Math.min(windowEndMs, trackEndMs ?? windowEndMs);
			if (endMs <= run.startMs) return;
			emit(
				"AUDIO_PHASE_INVERTED",
				"AUDIO_DEFECT",
				"WARN",
				"Sustained negative stereo correlation",
				{ correlationMilli: run.last.correlationMilli },
				{
					streamIndex,
					interval: {
						startMs: run.startMs,
						endMs,
					},
				},
			);
		}
		for (const sample of phase) {
			const inverted = sample.correlationMilli < -500;
			if (run && (!inverted || sample.atMs - run.last.atMs !== 1_000)) {
				emitPhaseRun();
				run = null;
			}
			if (inverted) {
				run ??= { startMs: sample.atMs, last: sample };
				run.last = sample;
			}
		}
		emitPhaseRun();
		const correlated = phase.filter(
			(sample) => sample.correlationMilli >= 999,
		).length;
		if (phase.length >= 2 && correlated * 100 >= phase.length * 99) {
			emit(
				"AUDIO_FAKE_STEREO",
				"AUDIO_DEFECT",
				"INFO",
				"Stereo channels have near-identical phase",
				{ correlated, samples: phase.length },
				{ streamIndex },
			);
		}
	}

	if (
		options.direction === "OUTPUT" &&
		options.referenceRequested &&
		remediationCadence
	) {
		// The inherited intake can predate the cadence change that the
		// remediation restores. The output's own cadence check remains required.
		const reference = options.referenceVideoTimeline;
		if (
			!matchesRemediationCadence(reference, remediationCadence.source) &&
			!matchesRemediationCadence(reference, remediationCadence.output)
		)
			emit(
				"REMEDIATION_REFERENCE_CADENCE_MISMATCH",
				"VIDEO_TECH",
				"ERROR",
				"The inherited reference must match the measured source or corrected cadence and frame count",
				{
					reference: reference ?? null,
					expected: remediationCadence.source,
					expectedAfterCorrection: remediationCadence.output,
				},
				{ required: true },
			);
	} else if (options.direction === "OUTPUT" && options.referenceRequested) {
		const output = options.observedVideoTimeline;
		const input = options.referenceVideoTimeline;
		const cadence = (timeline: FileQcVideoTimeline) =>
			BigInt(timeline.cadenceTicks ?? 0) * BigInt(timeline.timeBase.num);
		// Only a complete rounded intake clock may anchor a count comparison
		// against an exact output period. Never infer a common presentation origin.
		const rate =
			!options.remediation &&
			(profile.standardProfile === "STANDARD_FULL_GUARD" ||
				profile.standardProfile === "FULL_SIGNAL_REVIEW")
				? input?.quantizedCadence?.frameRate
				: undefined;
		const comparable =
			output?.cadenceTicks &&
			input &&
			(input.cadenceTicks !== null
				? cadence(output) * BigInt(input.timeBase.den) ===
					cadence(input) * BigInt(output.timeBase.den)
				: rate &&
					cadence(output) * BigInt(rate.num) ===
						BigInt(rate.den) * BigInt(output.timeBase.den));
		if (!comparable) {
			emit(
				"OUTPUT_TIMELINE_COMPARISON_UNAVAILABLE",
				"VIDEO_TECH",
				"WARN",
				"A common observed frame cadence could not be established for the output and its reference",
				{},
			);
		} else if (output.frameCount !== input.frameCount) {
			emit(
				"OUTPUT_DURATION_FRAME_DELTA",
				"VIDEO_TECH",
				"ERROR",
				"The output and reference have different frame counts at the same observed cadence",
				{
					outputFrames: output.frameCount,
					expectedFrames: input.frameCount,
					frameDelta: output.frameCount - input.frameCount,
				},
			);
		}
	}

	const facts = {
		container: structure.container,
		video: structure.video
			.filter((video) => !video.attachedPicture)
			.map((video) => ({
				...video,
				frameCount:
					options.observedVideoTimeline?.streamIndex === video.index
						? options.observedVideoTimeline.frameCount
						: undefined,
			})),
		audio: structure.audio.map((audio) => {
			const metrics = analysis?.audio.find(
				({ track }) => track.stream === audio.index,
			)?.loudness;
			return {
				...audio,
				loudness: metrics
					? {
							integratedLufs:
								metrics.integratedCentiLufs !== null
									? metrics.integratedCentiLufs / 100
									: null,
							truePeakDbTp:
								metrics.truePeakCentiDbTp !== null
									? metrics.truePeakCentiDbTp / 100
									: null,
						}
					: undefined,
			};
		}),
		timecode: structure.timecode,
	};
	// Normalized nulls mean no observation; only the explicitly recorded
	// values can satisfy a measured artifact constraint.
	const measuredFacts: unknown = JSON.parse(
		JSON.stringify(facts, (_key, value) =>
			value === null ? undefined : value,
		),
	);
	const artifactConstraintResults: Prisma.InputJsonObject[] = [];
	if (options.direction === "OUTPUT") {
		for (const rule of options.artifactConstraints) {
			const regexEvidence = await matchFileQcArtifactRegex(
				rule,
				measuredFacts,
				options.signal,
			);
			const outcome = evaluateArtifactConstraint(
				rule,
				measuredFacts,
				regexEvidence,
			);
			artifactConstraintResults.push({
				id: rule.id,
				path: rule.path,
				requirement: rule.requirement,
				severity: rule.severity,
				outcome,
			});
			const severity = artifactConstraintFindingSeverity(
				outcome,
				rule.severity,
			);
			if (severity !== null) {
				emit(
					rule.id,
					"ARTIFACT_SPEC",
					severity,
					"Delivery artifact constraint was not satisfied",
					{
						outcome,
						path: rule.path,
					},
					{ required: true },
				);
			}
		}
	}
	if (discarded > 0) {
		findings.push({
			ruleId: "FILE_QC_FINDINGS_TRUNCATED",
			category: "CONTAINER",
			severity: "FATAL",
			message: "The finding limit was reached",
			measured: { discarded },
		});
	}

	const loudnessRecommendations = new Map<
		number,
		{
			ruleIds: string[];
			recipe: ReturnType<typeof remediationLoudnessRecipeSchema.parse>;
		}
	>();
	if (
		options.remediationEnabled &&
		analysis?.completed &&
		analysis.progress.ended &&
		!findings.some((finding) => finding.severity === "FATAL")
	) {
		for (const audio of structure.audio) {
			if (
				!audio.codec ||
				audio.skipAudioAnalysis ||
				audio.isDolbyE !== false ||
				audio.hasAtmos === true ||
				!audio.channels ||
				!audio.sampleRate
			)
				continue;
			const report = analysis.audio.find(
				({ track }) => track.stream === audio.index,
			);
			const integrated = report?.loudness?.integratedCentiLufs;
			if (integrated == null || integrated <= -7_000) continue;
			const affected = findings.filter(
				(finding) =>
					finding.category === "AUDIO_LOUDNESS" &&
					(finding.severity === "WARN" || finding.severity === "ERROR") &&
					!finding.ignoredByRegion &&
					finding.streamIndex === audio.index &&
					["AUDIO_LOUDNESS_TARGET", "AUDIO_TRUE_PEAK"].includes(finding.ruleId),
			);
			if (affected.length === 0) continue;
			const recipe = remediationLoudnessRecipeSchema.safeParse({
				kind: "LOUDNESS_2PASS_NORMALIZE",
				audioStreamIndex: audio.index,
				targetLufs:
					fileQcThreshold(
						profile,
						"AUDIO_LOUDNESS_TARGET",
						"targetCentiLufs",
						-2_400,
					) / 100,
				truePeakDbtp:
					fileQcThreshold(
						profile,
						"AUDIO_TRUE_PEAK",
						"maximumCentiDbTp",
						-200,
					) / 100,
			});
			if (recipe.success) {
				loudnessRecommendations.set(audio.index, {
					ruleIds: affected.map(({ ruleId }) => ruleId),
					recipe: recipe.data,
				});
			}
		}
	}
	const recommendedActions = [...loudnessRecommendations.values()];
	const candidateRules = new Set(
		recommendedActions.flatMap(({ ruleIds }) => ruleIds),
	);
	for (const finding of findings) {
		if (
			finding.severity === "ERROR" &&
			!finding.ignoredByRegion &&
			(finding.category !== "AUDIO_LOUDNESS" ||
				!loudnessRecommendations
					.get(finding.streamIndex ?? -1)
					?.ruleIds.includes(finding.ruleId))
		)
			candidateRules.delete(finding.ruleId);
	}
	const verdict = computeFileQcVerdict(
		findings.map((finding, i) => ({
			id: String(i),
			ruleId: finding.ruleId,
			severity: finding.severity,
			ignoredByRegion: finding.ignoredByRegion ?? false,
			review: "OPEN",
		})),
		[...candidateRules],
		options.remediationEnabled === true,
	);
	const count = { INFO: 0, WARN: 0, ERROR: 0, FATAL: 0 };
	for (const finding of findings) {
		if (!finding.ignoredByRegion) count[finding.severity]++;
	}
	const { summary, timeSeries } = serializeSeries(
		analysis,
		observations,
		options.observedVideoTimeline,
	);
	return {
		verdict,
		findings,
		findingCounts: count,
		recommendedActions:
			recommendedActions.length > 0 ? recommendedActions : undefined,
		signalSummary:
			artifactConstraintResults.length > 0
				? { ...summary, artifactConstraintResults }
				: summary,
		timeSeries,
	};
}
