import { z } from "zod";
import {
	compareFileQcVideoTimelines,
	type FileQcVideoTimeline,
	fileQcVideoTimelineSchema,
} from "./timeline";
/** Three ordered 8-bit signals. Bound the persisted comparison evidence to
 * about 8 KiB of base64 plus two characters per detected blackout and two
 * 32 KiB budgets for blackout audio and video frames inside silence. */
export const FILE_QC_LOCAL_BUDGET = 32_768;
export const FILE_QC_SCENE_SAMPLES = 2048;
const encoded = z
	.string()
	.min(1)
	.max(4 * Math.ceil(FILE_QC_SCENE_SAMPLES / 3));
const localEvidence = z
	.array(z.string().max(FILE_QC_LOCAL_BUDGET))
	.max(3200)
	.refine(
		(proof) =>
			proof.reduce((size, value) => size + value.length, 0) <=
			FILE_QC_LOCAL_BUDGET,
	)
	.optional();
export const sceneSignatureSchema = z.strictObject({
	version: z.literal(2),
	video: z.int().nonnegative(),
	audio: z.int().nonnegative(),
	firstPts: z.int(),
	cadenceTicks: z.int().positive(),
	frameCount: z.int().positive(),
	luma: encoded,
	motion: encoded,
	firstMs: z.int(),
	windows: z.int().positive(),
	sound: encoded,
	fades: z
		.string()
		.max(3200)
		.regex(/^[CO-]*$/u),
	silencePicture: localEvidence,
	blackLevels: localEvidence,
	blackSound: z
		.string()
		.max(3200)
		.regex(/^[AS?]*$/u),
});
type Signature = z.infer<typeof sceneSignatureSchema>;

export function matchingBlackLevels(
	a: string | undefined,
	b: string | undefined,
) {
	if (!a || !b) return false;
	const input = Buffer.from(a, "base64"),
		output = Buffer.from(b, "base64");
	if (
		!input.length ||
		input.length !== output.length ||
		input.toString("base64") !== a ||
		output.toString("base64") !== b
	)
		return false;
	let total = 0;
	for (let i = 0; i < input.length; i++) {
		const x = input[i],
			y = output[i];
		if (
			x === undefined ||
			y === undefined ||
			x > 78 !== y > 78 ||
			// Both LUFS values are rounded to the nearest whole unit. A
			// difference of three can mask an actual difference just below four.
			Math.abs(x - y) > 2 ||
			(x === 0) !== (y === 0)
		)
			return false;
		total += Math.abs(x - y);
	}
	return total <= input.length * 2;
}

export function matchingSilencePicture(
	a: string | undefined,
	b: string | undefined,
) {
	if (!a || !b) return false;
	const source = Buffer.from(a, "base64"),
		output = Buffer.from(b, "base64");
	if (
		!source.length ||
		source.length % 2 ||
		source.length !== output.length ||
		source.toString("base64") !== a ||
		output.toString("base64") !== b
	)
		return false;
	let total = 0;
	for (let i = 0; i < source.length; i++) {
		const x = source[i],
			y = output[i];
		if (x === undefined || y === undefined || Math.abs(x - y) > 5) return false;
		total += Math.abs(x - y);
	}
	return total <= source.length * 2;
}

function matchesClock(s: Signature, clock: FileQcVideoTimeline) {
	return (
		s.video === clock.streamIndex &&
		s.firstPts === clock.firstPts &&
		s.cadenceTicks === clock.cadenceTicks &&
		s.frameCount === clock.frameCount
	);
}

function comparable(
	a: string,
	b: string,
	count: number,
	metric: "luma" | "motion" | "sound",
) {
	const source = Buffer.from(a, "base64"),
		output = Buffer.from(b, "base64");
	if (
		source.toString("base64") !== a ||
		output.toString("base64") !== b ||
		source.length !== Math.min(FILE_QC_SCENE_SAMPLES, count) ||
		source.length !== output.length
	)
		return false;
	// Flat slates, short loops and silent programs are insufficient evidence of
	// shared content. Never grant a transfer on cadence or duration alone.
	if (metric === "luma" && new Set(source).size < 12) return false;
	let total = 0,
		active = 0;
	for (let i = 0; i < source.length; i++) {
		const x = source[i],
			y = output[i];
		if (x === undefined || y === undefined) return false;
		if (metric === "sound" && x > 78 !== y > 78) return false;
		if (x > (metric === "sound" ? 78 : 0)) active++;
		// Both sub-threshold windows can have different noise floors.
		const error = metric === "sound" && x <= 78 ? 0 : Math.abs(x - y);
		if (error > (metric === "sound" ? 3 : 5)) return false;
		total += error;
	}
	return active >= 8 && total <= source.length * 2;
}

/** The caller separately verifies the pinned input, decoded A/V clocks and
 * tool versions. Similarity alone never establishes an editorial decision. */
export function comparableSceneSignatures(
	a: Signature | undefined,
	b: Signature | undefined,
	input: FileQcVideoTimeline | undefined,
	output: FileQcVideoTimeline | undefined,
) {
	return (
		!!a &&
		!!b &&
		!!input &&
		!!output &&
		matchesClock(a, input) &&
		matchesClock(b, output) &&
		a.video === b.video &&
		a.audio === b.audio &&
		a.frameCount === b.frameCount &&
		a.firstMs === b.firstMs &&
		a.windows === b.windows &&
		comparable(a.luma, b.luma, a.frameCount, "luma") &&
		comparable(a.motion, b.motion, a.frameCount, "motion") &&
		comparable(a.sound, b.sound, a.windows, "sound")
	);
}

const windowSchema = z.object({
	startMs: z.int().nonnegative(),
	endMs: z.int().positive(),
});
const report = z.object({
	structuralProbe: z.object({
		observedVideoTimeline: fileQcVideoTimelineSchema,
	}),
	signalSummary: z.object({
		sceneSignature: sceneSignatureSchema,
		video: z.tuple([
			z.object({
				stream: z.int(),
				black: z.array(windowSchema).max(3200),
				freeze: z.array(windowSchema).max(3200),
			}),
		]),
		audio: z.tuple([
			z.object({
				track: z.object({ stream: z.int() }),
				silence: z.array(windowSchema).max(3200),
			}),
		]),
	}),
});
type Evidence = z.infer<typeof report>;
type Window = z.infer<typeof windowSchema>;

function localEvent(
	row: Evidence,
	event: Window,
	kind: "black" | "silence" | "freeze",
	stream: number,
) {
	const {
		sceneSignature: s,
		video: [v],
		audio: [a],
	} = row.signalSummary;
	const timeline = row.structuralProbe.observedVideoTimeline;
	if (
		v.stream !== s.video ||
		a.track.stream !== s.audio ||
		event.startMs >= event.endMs
	)
		return null;
	const exact = (w: Window) =>
		w.startMs === event.startMs && w.endMs === event.endMs;
	if (kind === "silence") {
		if (stream !== s.audio) return null;
		const i = a.silence.findIndex(exact);
		const proof = s.silencePicture?.[i];
		if (!proof) return null;
		const origin =
			(s.firstPts * timeline.timeBase.num * 1000) / timeline.timeBase.den;
		const period =
			(s.cadenceTicks * timeline.timeBase.num * 1000) / timeline.timeBase.den;
		const first = Math.max(0, Math.floor((event.startMs - origin) / period));
		const end = Math.min(
			s.frameCount,
			Math.ceil((event.endMs - origin) / period),
		);
		if (
			event.startMs < origin - 1 ||
			event.endMs > origin + s.frameCount * period + 1 ||
			end <= first ||
			Buffer.from(proof, "base64").length !== 2 * (end - first)
		)
			return null;
		return { proof, window: event };
	}
	if (stream !== s.video || (kind === "freeze" && !v.freeze.some(exact)))
		return null;
	const i = v.black.findIndex((w) =>
		kind === "freeze"
			? w.startMs <= event.startMs && w.endMs >= event.endMs
			: exact(w),
	);
	const window = v.black[i],
		proof = s.blackLevels?.[i];
	if (!proof || !window) return null;
	const first = Math.floor((window.startMs - s.firstMs) / 100) + 1;
	const end = Math.min(
		s.windows,
		Math.ceil((window.endMs + 400 - s.firstMs) / 100),
	);
	const levels = Buffer.from(proof, "base64");
	if (
		first < 0 ||
		end <= first ||
		end - first !== levels.length ||
		s.firstMs + (end - 1) * 100 < window.endMs
	)
		return null;
	const insideStart = Math.ceil((window.startMs + 400 - s.firstMs) / 100);
	const insideEnd = Math.floor((window.endMs - s.firstMs) / 100);
	if (insideStart > insideEnd || insideStart < first || insideEnd >= end)
		return null;
	const inside = levels.subarray(insideStart - first, insideEnd - first + 1);
	const sound = s.blackSound[i];
	if (
		(sound !== "A" && sound !== "S") ||
		!inside.every((level) => level > 78 === (sound === "A"))
	)
		return null;
	return { proof, window, sound, fade: s.fades[i] };
}

/** Validate the retained measurement once per report pair, then check the
 * exact event behind each transferred finding. Same-byte matches are separate. */
export function createFileQcTransferProof(left: unknown, right: unknown) {
	const a = report.safeParse(left).data,
		b = report.safeParse(right).data;
	if (!a || !b) return null;
	const input = a.structuralProbe.observedVideoTimeline,
		output = b.structuralProbe.observedVideoTimeline;
	if (
		!comparableSceneSignatures(
			a.signalSummary.sceneSignature,
			b.signalSummary.sceneSignature,
			input,
			output,
		) ||
		compareFileQcVideoTimelines({
			expected: input,
			output,
			outputToExpectedOffsetSeconds: { num: 0, den: 1 },
		}).status !== "MATCH"
	)
		return null;
	return (
		event: Window,
		kind: "silence" | "black" | "freeze",
		stream: number,
		cinematic: boolean,
	) => {
		const x = localEvent(a, event, kind, stream),
			y = localEvent(b, event, kind, stream);
		if (
			!x ||
			!y ||
			x.window.startMs !== y.window.startMs ||
			x.window.endMs !== y.window.endMs
		)
			return null;
		if (kind === "silence")
			return !cinematic && matchingSilencePicture(x.proof, y.proof)
				? x.window
				: null;
		if (
			!x.sound ||
			x.sound !== y.sound ||
			!matchingBlackLevels(x.proof, y.proof)
		)
			return null;
		if (cinematic && (x.fade !== y.fade || (x.fade !== "C" && x.fade !== "O")))
			return null;
		return x.window;
	};
}
