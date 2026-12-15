import {
	type FileQcInterval,
	isPositiveFileQcInterval,
} from "./ignore-regions";

export function sceneOverlap({
	aStart,
	aEnd,
	bStart,
	bEnd,
}: {
	aStart: number;
	aEnd: number;
	bStart: number;
	bEnd: number;
}) {
	if (
		!isPositiveFileQcInterval({ startMs: aStart, endMs: aEnd }) ||
		!isPositiveFileQcInterval({ startMs: bStart, endMs: bEnd })
	)
		return null;
	const common = Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
	return {
		common,
		onlyA: aEnd - aStart - common,
		onlyB: bEnd - bStart - common,
	};
}

export function coversFileQcScene(a: FileQcInterval, b: FileQcInterval) {
	return (
		sceneOverlap({
			aStart: a.startMs,
			aEnd: a.endMs,
			bStart: b.startMs,
			bEnd: b.endMs,
		})?.onlyB === 0
	);
}

/** Two finite rules for the voluntary full signal profile. A short, sounded
 * blackout requires a review. Neither detection is dropped or auto-approved. */
export function intakeBlackReview(input: {
	window: FileQcInterval;
	durationMs: number | null;
	cleanScan: boolean;
	audio: readonly {
		observedEndMs?: number;
		openSilenceAtMs: number | null;
		silence: readonly FileQcInterval[];
		loudnessSamples: readonly {
			atMs: number;
			momentaryCentiLufs: number | null;
		}[];
	}[];
}) {
	const { window: w, durationMs, cleanScan, audio } = input;
	if (
		!cleanScan ||
		!isPositiveFileQcInterval(w) ||
		durationMs === null ||
		!Number.isSafeInteger(durationMs) ||
		w.startMs === 0 ||
		w.endMs >= durationMs ||
		w.endMs - w.startMs > 5000 ||
		!audio.length
	)
		return false;
	return audio.every((track) => {
		if (
			track.openSilenceAtMs !== null ||
			!Number.isSafeInteger(track.observedEndMs) ||
			(track.observedEndMs ?? 0) < w.endMs ||
			track.silence.some(
				(s) =>
					!isPositiveFileQcInterval(s) ||
					(s.startMs < w.endMs && s.endMs > w.startMs),
			)
		)
			return false;
		// The momentary meter integrates the preceding 400 ms. Require at least
		// one internal observation, coverage throughout, and no silent observations.
		let last = w.startMs,
			seen = false;
		for (const sample of track.loudnessSamples) {
			if (sample.atMs < w.startMs + 400 || sample.atMs > w.endMs) continue;
			if (
				!Number.isSafeInteger(sample.atMs) ||
				sample.atMs <= last ||
				sample.atMs - last > 1400 ||
				sample.momentaryCentiLufs === null ||
				!Number.isSafeInteger(sample.momentaryCentiLufs) ||
				sample.momentaryCentiLufs <= -5000
			)
				return false;
			last = sample.atMs;
			seen = true;
		}
		return seen && w.endMs - last <= 1000;
	});
}

/** Decide only the disposition of a measured intake event. The adapter
 * supplies evidence from the same file. No rule changes the original interval. */
export function intakeSceneDisposition(input: {
	eligible: boolean;
	continuousPts: boolean;
	interior: boolean;
	fadeOut: boolean;
	fadeIn: boolean;
	audible: boolean;
	soundFade: boolean;
	silence: boolean;
	boundedQuiet: boolean;
	movingPicture: boolean;
	durationMs: number;
}) {
	if (
		!input.eligible ||
		!input.continuousPts ||
		!Number.isSafeInteger(input.durationMs) ||
		input.durationMs < 1 ||
		input.durationMs > 5000
	)
		return null;
	const fade = input.fadeOut && input.fadeIn;
	if (input.silence) {
		if (!input.interior || !input.boundedQuiet || input.audible) return null;
		if (fade) return input.soundFade ? "CINEMATIC_FADE" : "FADE_SILENCE";
		return input.movingPicture ? "PICTURE_SILENCE" : null;
	}
	if (input.soundFade) {
		if (input.interior && fade) return "CINEMATIC_FADE";
		if (
			!input.interior &&
			input.fadeIn &&
			!input.fadeOut &&
			input.durationMs <= 1000
		)
			return "OPENING_FADE";
	}
	if (!input.audible) return null;
	if (!input.interior)
		return input.durationMs <= 1000 && (input.fadeIn || input.fadeOut)
			? "EDGE_FADE"
			: null;
	return fade ? "CINEMATIC_FADE" : "SOUNDED_BLACK";
}

/** Additional evidence for a standard intake review. The floor is the
 * minimum L/R true peak across every 100 ms block. Missing blocks (-32768)
 * cannot support a note. Null preserves the existing review. */
export function standardIntakeSceneNote(input: {
	standardIntake: boolean;
	continuousPts: boolean;
	interior: boolean;
	sceneReview: string;
	durationMs: number;
	stereoFloorCentiDbTp: number;
	levelSpanLu: number;
	pairedFade: boolean;
	visualRamp: boolean;
	audioAccent: boolean;
}): "LOW_LEVEL_AUDIO" | "SOUNDED_TRANSITION" | null {
	const { durationMs, stereoFloorCentiDbTp, levelSpanLu } = input;
	if (
		!input.standardIntake ||
		!input.continuousPts ||
		!input.interior ||
		!Number.isSafeInteger(durationMs) ||
		durationMs < 1 ||
		durationMs > 5000 ||
		!Number.isSafeInteger(stereoFloorCentiDbTp) ||
		stereoFloorCentiDbTp < -12000 ||
		stereoFloorCentiDbTp > 2000 ||
		!Number.isSafeInteger(levelSpanLu) ||
		levelSpanLu < 0 ||
		levelSpanLu > 128
	)
		return null;

	if (input.sceneReview === "SOUNDED_BLACK")
		return durationMs >= 500 &&
			durationMs <= 1000 &&
			input.pairedFade === false &&
			input.visualRamp &&
			input.audioAccent &&
			stereoFloorCentiDbTp >= -3500
			? "SOUNDED_TRANSITION"
			: null;

	if (durationMs < 2000 || levelSpanLu < 3) return null;
	if (
		(input.sceneReview === "PICTURE_SILENCE" &&
			input.pairedFade === false &&
			stereoFloorCentiDbTp >= -7500) ||
		(input.sceneReview === "FADE_SILENCE" &&
			input.pairedFade === true &&
			stereoFloorCentiDbTp >= -8500)
	)
		return "LOW_LEVEL_AUDIO";
	return null;
}

/** Only the original, operator-approved observation can be inherited.
 * Increased coverage never transfers even by a single millisecond. */
export function fileQcSceneTransfer(input: {
	aligned: boolean;
	overlap: boolean;
	contained: boolean;
	exact: boolean;
	comparable: boolean;
	approved: boolean;
	matchingFade: boolean;
}) {
	if (!input.aligned) return "UNVERIFIED";
	if (!input.overlap) return "NEW";
	if (!input.contained) return "EXTENDED";
	if (!input.exact || !input.comparable) return "UNVERIFIED";
	if (input.approved) return "MATCHED";
	return input.matchingFade ? "CINEMATIC_MATCH" : "UNAPPROVED";
}
