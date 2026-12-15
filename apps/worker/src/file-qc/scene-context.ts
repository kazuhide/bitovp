import {
	coversFileQcScene,
	type FileQcVideoTimeline,
	intakeBlackReview,
	intakeSceneDisposition,
	isStandardFileQcFrameRate,
	type QcProfileRules,
	standardIntakeSceneNote,
} from "@bitovp/core";
import { surroundPairs } from "./channel-meter";
import type { FileQcAnalysis, FileQcInterval } from "./parser";
import type { SceneMeter } from "./scene-meter";
import type { NormalizedStructuralProbe } from "./structure";

type Audio = FileQcAnalysis["audio"][number];

function overlap(a: FileQcInterval, b: FileQcInterval) {
	return Math.max(
		0,
		Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs),
	);
}

/** An ordinal series is usable only if its independent frame observations
 * agree with the complete, uniform presentation clock and the source rate.
 * A count-only rounded clock, dropped frame, or missing sample cannot qualify. */
export function measuredPicture(
	meter: SceneMeter | undefined,
	clock: FileQcVideoTimeline | undefined,
	stream: number,
	rate: { num: number; den: number } | null,
	motion?: SceneMeter,
) {
	if (
		!meter ||
		!clock ||
		clock.streamIndex !== stream ||
		clock.cadenceTicks === null ||
		clock.firstPts < 0 ||
		clock.frameCount !== meter.values.length ||
		meter.first !== clock.firstPts ||
		meter.step !== clock.cadenceTicks ||
		!rate ||
		!isStandardFileQcFrameRate(rate) ||
		BigInt(rate.num) *
			BigInt(clock.timeBase.num) *
			BigInt(clock.cadenceTicks) !==
			BigInt(clock.timeBase.den) * BigInt(rate.den)
	)
		return null;
	const period = (1000 * rate.den) / rate.num;
	const origin =
		(clock.firstPts * 1000 * clock.timeBase.num) / clock.timeBase.den;
	const at = (ms: number) => Math.round((ms - origin) / period);
	const frames = meter.values;
	const endMs = Math.round(origin + frames.length * period);
	const interior = (w: FileQcInterval) =>
		w.startMs > origin + 1 && w.endMs < endMs - period - 1;
	const aligned = (w: FileQcInterval) =>
		at(w.startMs) >= 0 &&
		at(w.endMs) <= frames.length &&
		[w.startMs, w.endMs].every(
			(ms) => Math.abs(origin + period * at(ms) - ms) <= 0.501,
		);
	function moving(w: FileQcInterval) {
		let lo = 255,
			hi = 0,
			changes = 0,
			shifted = 0;
		const first = at(w.startMs),
			end = at(w.endMs);
		if (first < 0 || end > frames.length || end - first < 5) return false;
		for (let i = first; i < end; i++) {
			const value = frames[i] ?? 0;
			lo = Math.min(lo, value);
			hi = Math.max(hi, value);
			if (i > first && Math.abs(value - (frames[i - 1] ?? 0)) >= 1) changes++;
			if (i > first && (motion?.values[i] ?? 0) >= 1) shifted++;
		}
		const valid =
			motion &&
			motion.first === clock?.firstPts &&
			motion.step === clock.cadenceTicks &&
			motion.values.length === frames.length;
		return (
			hi >= 42 &&
			((hi - lo >= 4 && changes >= 3) ||
				(valid && shifted >= Math.max(3, (end - first) / 20)) === true)
		);
	}
	return { frames, period, at, interior, endMs, moving, aligned };
}

type Picture = NonNullable<ReturnType<typeof measuredPicture>>;

/** Walk outwards from the black frame. Require a sustained rise over at least
 * 120 ms and four steps, with neither a hard cut nor oscillating picture. */
export function gradualEdge(
	p: Pick<Picture, "frames" | "period">,
	edge: number,
	dir: 1 | -1,
) {
	const first = p.frames[edge];
	if (first === undefined || first > 41) return false;
	let last = first,
		steepest = 0,
		reversals = 0,
		steps = 0,
		firstStep = 0;
	for (let i = 1; i * p.period <= 1200; i++) {
		const value = p.frames[edge + dir * i];
		if (value === undefined) break;
		const delta = value - last;
		if (delta < 0) reversals -= delta;
		if (delta > 0) {
			if (!steps) firstStep = i;
			steps++;
		}
		steepest = Math.max(steepest, delta);
		if (reversals > 4 || steepest > 32) return false;
		const rise = value - first;
		// Both endpoints are changing frames. Flat shoulders cannot lengthen a short ramp.
		if (
			delta > 0 &&
			steps >= 4 &&
			(i - firstStep + 1) * p.period >= 120 &&
			rise >= 18 &&
			steepest * 3 <= rise
		)
			return true;
		last = value;
	}
	return false;
}

function meterRange(
	meter: SceneMeter | undefined,
	startMs: number,
	endMs: number,
) {
	if (meter?.step !== 100 || endMs < startMs) return null;
	const start = Math.ceil((startMs - meter.first) / 100),
		end = Math.floor((endMs - meter.first) / 100);
	if (start > end || start < 0 || end >= meter.values.length) return null;
	return meter.values.subarray(start, end + 1);
}

function measuredSound(track: Audio) {
	const { observedClock: clock, soundMeter: meter } = track;
	if (
		!clock ||
		!meter ||
		meter.step !== 100 ||
		clock.sampleRate <= 0 ||
		clock.endPts <= clock.firstPts
	)
		return false;
	const firstMs = (clock.firstPts * 1000) / clock.sampleRate;
	const endMs = (clock.endPts * 1000) / clock.sampleRate;
	// ebur128 writes t for the last sample of each complete 100 ms window.
	const tail = endMs - (meter.first + (meter.values.length - 1) * meter.step);
	return (
		Math.abs(meter.first - 100 - firstMs) <= 1 && tail >= -1 && tail <= 101
	);
}

function sounded(track: Audio, window: FileQcInterval) {
	// Only complete 400 ms integration windows internal to this blackout.
	const levels = meterRange(
		track.soundMeter,
		window.startMs + 400,
		window.endMs,
	);
	return !!levels && levels.every((level) => level > 78);
}

/** A digital mute or a single step near the threshold is not a fade. Require
 * several successive changes in the 100 ms EBU envelope, in both directions
 * around an interior dip or upwards from an opening. Reject the meter floor. */
function gradualSound(
	levels: Uint8Array,
	index: number,
	dir: -1 | 1,
	opening = false,
) {
	const first = levels[index];
	if (first === undefined || first <= 33) return false;
	let last = first,
		reversals = 0,
		steps = 0,
		steepest = 0;
	for (let i = 1; i <= 14; i++) {
		const level = levels[index + i * dir];
		if (level === undefined || level <= 33) return false;
		const delta = level - last;
		if (delta > 0) steps++;
		else reversals -= delta;
		steepest = Math.max(steepest, delta);
		if (reversals > 3 || steepest > 15) return false;
		const rise = level - first;
		if (
			steps >= (opening ? 3 : 4) &&
			rise >= (opening ? 4 : 6) &&
			steepest * 2 <= rise &&
			(!opening || level > 78)
		)
			return true;
		last = level;
	}
	return false;
}

function acousticFade(track: Audio, w: FileQcInterval, opening: boolean) {
	const meter = track.soundMeter;
	if (!meter) return false;
	// The first three momentary windows do not yet contain 400 ms.
	const levels = meterRange(
		meter,
		w.startMs + (opening ? 400 : 0),
		w.endMs + (opening ? 1200 : 300),
	);
	if (!levels?.length) return false;
	if (opening) return gradualSound(levels, 0, 1, true);
	const trough = levels.indexOf(Math.min(...levels));
	const at = Math.ceil((w.startMs - meter.first) / 100) + trough;
	const time = meter.first + at * 100;
	return (
		time >= w.startMs + 200 &&
		time <= w.endMs + 300 &&
		gradualSound(meter.values, at, -1) &&
		gradualSound(meter.values, at, 1)
	);
}

function boundedQuiet(track: Audio, w: FileQcInterval) {
	const meter = track.soundMeter;
	if (
		!meter ||
		track.openSilenceAtMs !== null ||
		w.endMs - w.startMs > 5000 ||
		(track.observedEndMs ?? 0) < w.endMs + 500
	)
		return false;
	const before = meterRange(
		meter,
		Math.max(meter.first, w.startMs - 1200),
		w.startMs,
	);
	const after = meterRange(
		meter,
		w.endMs,
		Math.min(meter.first + (meter.values.length - 1) * 100, w.endMs + 1600),
	);
	const quiet = meterRange(meter, w.startMs + 400, w.endMs);
	return (
		!!before &&
		// A low-level, changing sound bed is evidence of continuous audio
		// even when it never crosses the configured silence threshold.
		(before.some((level) => level > 78) ||
			(before.length >= 6 &&
				before.every((level) => level > 58) &&
				new Set(before).size >= 3)) &&
		!!after &&
		after.filter((level) => level > 78).length >= 2 &&
		!!quiet &&
		quiet.every((level) => level <= 78)
	);
}

// A fast iris or dip can have a larger step than a slow fade. Require
// consecutive changes at the black boundary, never a jump then flat frames.
function compactEdge(p: Picture, edge: number, dir: 1 | -1) {
	const first = p.frames[edge];
	if (first === undefined || first > 41) return false;
	let last = first,
		steepest = 0;
	for (let i = 1; i * p.period <= 320; i++) {
		const value = p.frames[edge + dir * i];
		if (value === undefined || value - last < 2) return false;
		steepest = Math.max(steepest, value - last);
		const rise = value - first;
		if (i >= 4 && i * p.period >= 120 && rise >= 60 && steepest * 5 <= rise * 2)
			return true;
		last = value;
	}
	return false;
}

// Compare only complete 400 ms windows. A local accent must stand out
// against both sides, with no abrupt interruption between them.
function measuredAccent(meter: SceneMeter, w: FileQcInterval, crest: number) {
	const before = meterRange(meter, w.startMs - 1000, w.startMs - 600);
	const after = meterRange(meter, w.endMs + 1000, w.endMs + 1400);
	const span = meterRange(meter, w.startMs - 1000, w.endMs + 1400);
	if (
		crest < 98 ||
		!before ||
		!after ||
		!span ||
		!span.every(
			(level, i) =>
				level > 78 && Math.abs(level - (span[i - 1] ?? level)) <= 10,
		)
	)
		return false;
	return [before, after].every(
		(side) => side.reduce((sum, n) => sum + n, 0) <= (crest - 4) * side.length,
	);
}

function measuredBed(track: Audio, w: FileQcInterval, black: boolean) {
	const { stereoBed: bed, soundMeter: meter } = track;
	if (
		!bed ||
		!meter ||
		bed.firstEndMs !== meter.first ||
		bed.values.length !== meter.values.length ||
		w.endMs - w.startMs > 5000 ||
		w.endMs <= w.startMs
	)
		return null;
	// Cover all 100 ms peak blocks touching the interval, including partial edges.
	const origin = bed.firstEndMs - 100;
	const start = Math.floor((w.startMs - origin) / 100),
		stop = Math.ceil((w.endMs - origin) / 100);
	if (start < 0 || stop > bed.values.length || start >= stop) return null;
	const levels = meterRange(meter, w.startMs + 400, w.endMs);
	if (
		!levels ||
		levels.some((v) => v <= 33) ||
		(!black && new Set(levels).size < 3)
	)
		return null;
	const crest = Math.max(...levels);
	return {
		stereoFloorCentiDbTp: Math.min(...bed.values.subarray(start, stop)),
		levelSpanLu: crest - Math.min(...levels),
		audioAccent: black && measuredAccent(meter, w, crest),
	};
}

export function classifyFileQcScenes(input: {
	profile: QcProfileRules;
	enabled: boolean;
	analysis: FileQcAnalysis | null;
	structure: NormalizedStructuralProbe;
	durationMs: number | null;
	clock?: FileQcVideoTimeline;
	remediation: boolean;
	standardIntake?: boolean;
}) {
	const { profile, analysis, structure, durationMs, clock } = input;
	const readings = new Map<
		FileQcInterval,
		{
			severity: "WARN" | "INFO" | "ERROR";
			sceneReview?: string;
			sceneEvidence: {
				continuousPts: boolean;
				fadeOut: boolean;
				fadeIn: boolean;
				sound: string;
				soundFade?: boolean;
				stereoFloorCentiDbTp?: number;
				levelSpanLu?: number;
				pairedFade?: boolean;
				visualRamp?: boolean;
				audioAccent?: boolean;
				lowLevelOverlap?: boolean;
				overlapMs: number;
			};
		}
	>();
	const video = analysis?.video[0];
	const declared = structure.video.find(
		(v) => !v.attachedPicture && v.index === video?.stream,
	);
	if (
		!input.enabled ||
		input.remediation ||
		!video ||
		!declared ||
		!analysis ||
		!durationMs ||
		!analysis.completed ||
		!analysis.progress.ended ||
		analysis.decodeErrors.count ||
		analysis.processErrors.count ||
		Object.values(analysis.truncated).some((n) => n !== 0) ||
		!structure.tools.mediaInfoAvailable ||
		declared.frameRateMode === "VFR" ||
		analysis.video.length !== 1 ||
		structure.video.filter((v) => !v.attachedPicture).length !== 1 ||
		video.openFreezeAtMs !== null ||
		!["STANDARD_FULL_GUARD", "FULL_SIGNAL_REVIEW"].includes(
			profile.standardProfile,
		) ||
		profile.rules.some((r) =>
			["VIDEO_BLACK", "VIDEO_FREEZE", "AUDIO_SILENCE"].includes(r.id),
		) ||
		profile.ignoreRegions.headSec ||
		profile.ignoreRegions.tailSec ||
		profile.ignoreRegions.explicitRanges.length ||
		!analysis.audio.length ||
		structure.audio.length !== analysis.audio.length ||
		!structure.audio.every(
			(a, i) =>
				!a.skipAudioAnalysis &&
				!a.isDolbyE &&
				a.index === analysis.audio[i]?.track.stream &&
				analysis.audio[i]?.openSilenceAtMs === null,
		)
	)
		return readings;
	const picture = measuredPicture(
		video.lumaMeter,
		clock,
		video.stream,
		declared.frameRate,
		video.motionMeter,
	);
	const audio = analysis.audio;
	const legacy =
		profile.standardProfile === "FULL_SIGNAL_REVIEW" && !("lumaMeter" in video);
	const soundMeasured = audio.every(measuredSound);
	// Expose uncertainty on failed observations as well. Missing evidence is
	// neither a silent track nor proof that a clock advanced.
	const silent = audio.flatMap((a) => a.silence);
	for (const w of video.black) {
		readings.set(w, {
			severity: "ERROR",
			sceneEvidence: {
				continuousPts: !!picture,
				fadeOut: false,
				fadeIn: false,
				sound:
					soundMeasured && audio.every((a) => sounded(a, w))
						? "PRESENT"
						: silent.some((s) => coversFileQcScene(s, w))
							? "SILENT"
							: "UNKNOWN",
				overlapMs: silent.reduce(
					(longest, s) => Math.max(longest, overlap(w, s)),
					0,
				),
			},
		});
	}
	for (const a of audio)
		for (const s of a.silence)
			readings.set(s, {
				severity: "ERROR",
				sceneEvidence: {
					continuousPts: !!picture,
					fadeOut: false,
					fadeIn: false,
					sound: "SILENT",
					overlapMs: video.black.reduce(
						(longest, b) => Math.max(longest, overlap(b, s)),
						0,
					),
				},
			});
	if (
		!clock ||
		clock.streamIndex !== video.stream ||
		(!picture && !legacy) ||
		(picture && !soundMeasured)
	)
		return readings;
	const quiet = new Set<FileQcInterval>();
	if (picture && audio.length === 1 && audio[0]) {
		const sound = audio[0];
		for (const s of sound.silence) {
			if (s.endMs < durationMs && picture.interior(s) && boundedQuiet(sound, s))
				quiet.add(s);
		}
	}
	const paired = new Map<FileQcInterval, FileQcInterval>();
	for (const w of video.black) {
		if (
			w.endMs > durationMs ||
			w.endMs - w.startMs > 5000 ||
			(picture && !picture.aligned(w))
		)
			continue;
		const overlaps = silent.filter((s) => overlap(s, w) > 0);
		const silence = overlaps.length === 1 ? overlaps[0] : undefined;
		const covered =
			!!silence &&
			quiet.has(silence) &&
			coversFileQcScene(silence, w) &&
			video.black.every((b) => b === w || !overlap(b, silence));
		const first = picture?.at(w.startMs) ?? -1;
		const last = (picture?.at(w.endMs) ?? 0) - 1;
		const interior =
			picture?.interior(w) ??
			(clock.cadenceTicks !== null &&
				BigInt(clock.firstPts) * BigInt(clock.timeBase.num) * 1000n <
					BigInt(w.startMs - 1) * BigInt(clock.timeBase.den) &&
				BigInt(clock.lastPts) * BigInt(clock.timeBase.num) * 1000n >
					BigInt(w.endMs + 1) * BigInt(clock.timeBase.den));
		const start = first === 0,
			end = !!picture && last === picture.frames.length - 1;
		if (!interior && !start && !end) continue;
		const fadeOut = !!picture && gradualEdge(picture, first, -1);
		const fadeIn = !!picture && gradualEdge(picture, last, 1);
		const soundFade =
			!!picture &&
			fadeIn &&
			(start || fadeOut) &&
			audio.every((track) => acousticFade(track, w, start));
		const failed = readings.get(w);
		if (failed) {
			failed.sceneEvidence.fadeOut = fadeOut;
			failed.sceneEvidence.fadeIn = fadeIn;
		}
		const audible =
			overlaps.length === 0 &&
			(picture
				? audio.every(
						(track) =>
							(track.observedEndMs ?? 0) >= w.endMs && sounded(track, w),
					)
				: intakeBlackReview({ window: w, durationMs, cleanScan: true, audio }));
		const sceneReview = intakeSceneDisposition({
			eligible: true,
			continuousPts: !!picture || (legacy && clock.cadenceTicks !== null),
			durationMs: w.endMs - w.startMs,
			interior,
			fadeIn,
			fadeOut,
			audible,
			soundFade,
			silence: overlaps.length > 0,
			boundedQuiet: covered,
			movingPicture: false,
		});
		if (!sceneReview) continue;
		const info =
			sceneReview === "CINEMATIC_FADE" || sceneReview === "OPENING_FADE";
		const sceneEvidence = {
			continuousPts: true,
			fadeOut,
			fadeIn,
			sound: audible || !silence ? "PRESENT" : "SILENT",
			soundFade,
			overlapMs: silence ? overlap(w, silence) : 0,
		};
		readings.set(w, {
			severity: info ? "INFO" : "WARN",
			sceneReview,
			sceneEvidence,
		});
		if (silence && covered) paired.set(silence, w);
		for (const f of video.freeze)
			if (coversFileQcScene(w, f))
				readings.set(f, {
					severity: info ? "INFO" : "WARN",
					sceneReview:
						sceneReview === "OPENING_FADE"
							? "FREEZE_INSIDE_OPENING_FADE"
							: info
								? "FREEZE_INSIDE_CINEMATIC_FADE"
								: sceneReview === "FADE_SILENCE"
									? "FREEZE_INSIDE_FADE_SILENCE"
									: "FREEZE_INSIDE_SOUNDED_BLACK",
					sceneEvidence: {
						...sceneEvidence,
						overlapMs: silence ? overlap(f, silence) : 0,
					},
				});
	}
	for (const s of quiet) {
		const w = paired.get(s);
		const moving =
			!!picture &&
			!video.black.some((b) => overlap(b, s) > 0) &&
			!video.freeze.some((f) => overlap(f, s) > 0) &&
			picture.moving(s);
		const sceneReview = intakeSceneDisposition({
			eligible: true,
			continuousPts: !!picture,
			interior: true,
			fadeIn: !!w,
			fadeOut: !!w,
			silence: true,
			boundedQuiet: true,
			audible: false,
			// Evaluate the quiet observation separately from the picture.
			soundFade: false,
			movingPicture: moving,
			durationMs: s.endMs - s.startMs,
		});
		if (sceneReview)
			readings.set(s, {
				severity: "WARN",
				sceneReview,
				sceneEvidence: {
					continuousPts: true,
					fadeOut: !!w,
					fadeIn: !!w,
					sound: "SILENT",
					overlapMs: w ? overlap(s, w) : 0,
				},
			});
	}
	const track = audio[0],
		stream = structure.audio[0];
	if (
		!input.standardIntake ||
		profile.standardProfile !== "STANDARD_FULL_GUARD" ||
		profile.rules.length ||
		!picture ||
		audio.length !== 1 ||
		!track ||
		!stream ||
		!track.observedClock ||
		stream.sampleRate !== track.observedClock.sampleRate ||
		!(
			(stream.channels === 2 && stream.channelLayout === "stereo") ||
			surroundPairs(stream.channelLayout ?? undefined, stream.channels ?? 0)
				.length
		)
	)
		return readings;

	// Refine warnings only. Neither errors nor separate delivery evidence can
	// inherit this standard-intake convenience decision.
	for (const [w, reading] of readings) {
		const { sceneReview, sceneEvidence } = reading;
		if (reading.severity !== "WARN" || !sceneReview) continue;
		const black = sceneReview === "SOUNDED_BLACK";
		if (
			!black &&
			sceneReview !== "PICTURE_SILENCE" &&
			sceneReview !== "FADE_SILENCE"
		)
			continue;
		const pair = paired.get(w);
		if (
			video.freeze.some(
				(f) => overlap(f, w) > 0 && (!pair || !coversFileQcScene(pair, f)),
			)
		)
			continue;
		const levels = measuredBed(track, w, black);
		if (!levels) continue;
		const pairedReading = pair && readings.get(pair);
		const pairedFade =
			pairedReading?.sceneReview === "CINEMATIC_FADE" &&
			pairedReading.sceneEvidence.soundFade === true;
		const visualRamp =
			black &&
			(sceneEvidence.fadeIn ||
				sceneEvidence.fadeOut ||
				compactEdge(picture, picture.at(w.startMs), -1) ||
				compactEdge(picture, picture.at(w.endMs) - 1, 1));
		const note = standardIntakeSceneNote({
			standardIntake: true,
			continuousPts: sceneEvidence.continuousPts,
			interior: picture.interior(w),
			sceneReview,
			durationMs: w.endMs - w.startMs,
			pairedFade,
			visualRamp,
			...levels,
		});
		if (!note) continue;
		reading.severity = "INFO";
		reading.sceneReview = note;
		Object.assign(sceneEvidence, {
			...levels,
			pairedFade,
			visualRamp,
			sound: "PRESENT",
		});
		if (pair && pairedReading && pairedFade) {
			Object.assign(pairedReading.sceneEvidence, {
				lowLevelOverlap: true,
				sound: "PRESENT",
			});
			for (const f of video.freeze) {
				const freeze = readings.get(f);
				if (freeze && coversFileQcScene(pair, f) && overlap(f, w) > 0)
					Object.assign(freeze.sceneEvidence, {
						lowLevelOverlap: true,
						sound: "PRESENT",
					});
			}
		}
	}
	return readings;
}
