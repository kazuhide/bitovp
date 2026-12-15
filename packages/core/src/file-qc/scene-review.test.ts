import fc from "fast-check";
import { expect, it } from "vitest";
import { matchingBlackLevels } from "./scene-evidence";
import {
	coversFileQcScene,
	fileQcSceneTransfer,
	intakeBlackReview,
	intakeSceneDisposition,
	sceneOverlap,
	standardIntakeSceneNote,
} from "./scene-review";

it("keeps every finite, unrounded blackout level inside 3 LU when matching a re-encode", () => {
	const encoded = (level: number) =>
		Buffer.from([
			94,
			94,
			94,
			Math.round(128 + level / 100),
			94,
			94,
			94,
		]).toString("base64");
	fc.assert(
		fc.property(
			fc.integer({ min: -12000, max: 0 }),
			fc.integer({ min: -550, max: 550 }),
			(level, delta) => {
				const a = encoded(level),
					b = encoded(level + delta);
				const matched = matchingBlackLevels(a, b);
				expect(matched).toBe(matchingBlackLevels(b, a));
				expect(matchingBlackLevels(a, a)).toBe(true);
				if (matched) expect(Math.abs(delta)).toBeLessThan(300);
			},
		),
		{ numRuns: 1000 },
	);
});

it("conserves every measured millisecond in both directions and merges only full containment", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 0, max: 10000000 }), {
				minLength: 4,
				maxLength: 4,
			}),
			(xs) => {
				const [aStart = 0, aEnd = 0, bStart = 0, bEnd = 0] = xs;
				const result = sceneOverlap({ aStart, aEnd, bStart, bEnd });
				if (aStart >= aEnd || bStart >= bEnd) {
					expect(result).toBeNull();
					return;
				}
				expect(result?.onlyA).toBe(aEnd - aStart - (result?.common ?? -1));
				expect(result?.onlyB).toBe(bEnd - bStart - (result?.common ?? -1));
				expect(
					coversFileQcScene(
						{ startMs: aStart, endMs: aEnd },
						{ startMs: bStart, endMs: bEnd },
					),
				).toBe(aStart <= bStart && bEnd <= aEnd);
			},
		),
		{ numRuns: 2000, seed: 3901 },
	);
});
const audio = {
	observedEndMs: 16000,
	openSilenceAtMs: null,
	silence: [],
	loudnessSamples: [1, 2, 3, 4, 5, 6, 7].map((i) => ({
		atMs: i * 1000,
		momentaryCentiLufs: -2500,
	})),
};
const sample = {
	durationMs: 16000,
	window: { startMs: 1000, endMs: 6000 },
	cleanScan: true,
	audio: [audio],
};
it("requires complete coverage with sound and never treats programme edges, silence or an unmeasured track as a transition", () => {
	expect(intakeBlackReview(sample)).toBe(true);
	for (const evidence of [
		{ durationMs: null },
		{ cleanScan: false },
		{ durationMs: 6000 },
		{ window: { startMs: 0, endMs: 5000 } },
		{ window: { startMs: 1000, endMs: 6001 } },
		{ audio: [] },
		{ audio: [{ ...audio, observedEndMs: 5999 }] },
		{ audio: [audio, { ...audio, loudnessSamples: [] }] },
		{ audio: [{ ...audio, loudnessSamples: audio.loudnessSamples.slice(3) }] },
		{ audio: [{ ...audio, openSilenceAtMs: 5000 }] },
	]) {
		expect(intakeBlackReview({ ...sample, ...evidence })).toBe(false);
	}
});
it("even a single millisecond of overlapping detected silence retains the original severity", () => {
	fc.assert(
		fc.property(fc.integer({ min: 1000, max: 5999 }), (ms) => {
			expect(
				intakeBlackReview({
					...sample,
					audio: [
						audio,
						{ ...audio, silence: [{ startMs: ms, endMs: ms + 1 }] },
					],
				}),
			).toBe(false);
		}),
	);
});

it("never treats PTS alone, a silent track, an edge or an abrupt cut as a cinematic fade", () => {
	fc.assert(
		fc.property(
			fc.record({
				eligible: fc.boolean(),
				continuousPts: fc.boolean(),
				interior: fc.boolean(),
				fadeOut: fc.boolean(),
				fadeIn: fc.boolean(),
				audible: fc.boolean(),
				soundFade: fc.boolean(),
				silence: fc.boolean(),
				boundedQuiet: fc.boolean(),
				movingPicture: fc.boolean(),
				durationMs: fc.oneof(
					fc.integer({ min: -1000, max: 8000 }),
					fc.constantFrom(0, 1, 1000, 1001, 5000, 5001, Infinity, NaN, 0.5),
				),
			}),
			(d) => {
				const decision = intakeSceneDisposition(d);
				const valid =
					d.eligible &&
					d.continuousPts &&
					Number.isSafeInteger(d.durationMs) &&
					d.durationMs > 0 &&
					d.durationMs <= 5000;
				expect(decision === "CINEMATIC_FADE").toBe(
					valid &&
						d.interior &&
						d.fadeIn &&
						d.fadeOut &&
						(d.silence
							? d.boundedQuiet && !d.audible && d.soundFade
							: d.audible || d.soundFade),
				);
				if (
					!valid ||
					(d.audible && d.silence) ||
					(!d.audible && !d.soundFade && !d.silence) ||
					(d.silence && (!d.boundedQuiet || !d.interior))
				)
					expect(decision).toBeNull();
			},
		),
		{ seed: 58052, numRuns: 2000 },
	);
});

const sceneNoteCases = [
	["PICTURE_SILENCE", false, 2000, 5000, -7500, 3, "LOW_LEVEL_AUDIO"],
	["FADE_SILENCE", true, 2000, 5000, -8500, 3, "LOW_LEVEL_AUDIO"],
	["SOUNDED_BLACK", false, 500, 1000, -3500, 0, "SOUNDED_TRANSITION"],
] as const;

for (const [
	sceneReview,
	pairedFade,
	minMs,
	maxMs,
	minPeak,
	minSpan,
	note,
] of sceneNoteCases) {
	it(`keeps ${sceneReview} under review outside the measured note boundaries`, () => {
		const input = {
			standardIntake: true,
			continuousPts: true,
			interior: true,
			sceneReview,
			pairedFade,
			durationMs: minMs,
			stereoFloorCentiDbTp: minPeak,
			levelSpanLu: minSpan,
			visualRamp: true,
			audioAccent: true,
		};
		expect(standardIntakeSceneNote(input)).toBe(note);
		expect(
			standardIntakeSceneNote({
				...input,
				durationMs: maxMs,
				stereoFloorCentiDbTp: 2000,
				levelSpanLu: 128,
			}),
		).toBe(note);
		for (const invalid of [
			{ durationMs: minMs - 1 },
			{ durationMs: maxMs + 1 },
			{ stereoFloorCentiDbTp: minPeak - 1 },
			{ stereoFloorCentiDbTp: -32768 },
			{ stereoFloorCentiDbTp: 2001 },
			{ levelSpanLu: minSpan - 1 },
			{ levelSpanLu: 129 },
			{ durationMs: minMs + 0.5 },
			{ stereoFloorCentiDbTp: minPeak + 0.5 },
			{ levelSpanLu: minSpan + 0.5 },
			{ durationMs: NaN },
			{ stereoFloorCentiDbTp: NaN },
			{ levelSpanLu: Infinity },
		]) {
			expect(standardIntakeSceneNote({ ...input, ...invalid })).toBeNull();
		}
	});

	it(`requires each independent source of evidence for ${sceneReview}`, () => {
		const transition = note === "SOUNDED_TRANSITION";
		fc.assert(
			fc.property(
				fc.record({
					durationMs: fc.integer({ min: minMs, max: maxMs }),
					stereoFloorCentiDbTp: fc.integer({ min: minPeak, max: 2000 }),
					levelSpanLu: fc.integer({ min: minSpan, max: 128 }),
					visualRamp: transition ? fc.constant(true) : fc.boolean(),
					audioAccent: transition ? fc.constant(true) : fc.boolean(),
				}),
				(evidence) => {
					const input = {
						standardIntake: true,
						continuousPts: true,
						interior: true,
						sceneReview,
						pairedFade,
						...evidence,
					};
					expect(standardIntakeSceneNote(input)).toBe(note);
					for (const missing of [
						{ standardIntake: false },
						{ continuousPts: false },
						{ interior: false },
						{ pairedFade: !pairedFade },
						{ sceneReview: "UNKNOWN" },
						...(transition
							? [{ visualRamp: false }, { audioAccent: false }]
							: []),
					]) {
						expect(
							standardIntakeSceneNote({ ...input, ...missing }),
						).toBeNull();
					}
				},
			),
			{ seed: 58054, numRuns: 500 },
		);
	});
}

it("no observation transfers across an extension, missing evidence or revoked decision", () => {
	fc.assert(
		fc.property(
			fc.record({
				aligned: fc.boolean(),
				overlap: fc.boolean(),
				contained: fc.boolean(),
				exact: fc.boolean(),
				comparable: fc.boolean(),
				approved: fc.boolean(),
				matchingFade: fc.boolean(),
			}),
			(d) => {
				const result = fileQcSceneTransfer(d);
				const comparable =
					d.aligned && d.overlap && d.contained && d.exact && d.comparable;
				expect(result === "MATCHED").toBe(comparable && d.approved);
				expect(result === "CINEMATIC_MATCH").toBe(
					comparable && !d.approved && d.matchingFade,
				);
				if (d.aligned && d.overlap && !d.contained)
					expect(result).toBe("EXTENDED");
				if (d.aligned && !d.overlap) expect(result).toBe("NEW");
			},
		),
		{ seed: 58053, numRuns: 500 },
	);
});
