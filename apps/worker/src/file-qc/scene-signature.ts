import { z } from "zod";
import type { FileQcAnalysis, FileQcInterval } from "./parser";
import type { SceneMeter } from "./scene-meter";
import type { FileQcVideoTimeline } from "./timeline";

/** Three ordered 8-bit signals. Bound the persisted comparison evidence to
 * about 8 KiB of base64 plus two characters per detected blackout and two
 * 32 KiB budgets for blackout audio and video frames inside silence. */
const localBudget = 32_768;
const samples = 2048;
const encoded = z
	.string()
	.min(1)
	.max(4 * Math.ceil(samples / 3));
const localEvidence = z
	.array(z.string().max(localBudget))
	.max(3200)
	.refine(
		(proof) =>
			proof.reduce((size, value) => size + value.length, 0) <= localBudget,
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

function encode(values: Uint8Array) {
	const length = Math.min(samples, values.length);
	const result = Buffer.alloc(length);
	for (let i = 0; i < length; i++)
		result[i] =
			values[Math.round((i * (values.length - 1)) / (length - 1))] ?? 0;
	return result.toString("base64");
}

function blackSound(meter: SceneMeter, w: FileQcInterval) {
	const first = Math.ceil((w.startMs + 400 - meter.first) / 100);
	const last = Math.floor((w.endMs - meter.first) / 100);
	if (first > last || first < 0 || last >= meter.values.length) return "?";
	const levels = meter.values.subarray(first, last + 1);
	return levels.every((level) => level > 78)
		? "A"
		: levels.every((level) => level <= 78)
			? "S"
			: "?";
}

// Include every 400 ms momentary window that overlaps the blackout, including
// its edges. A short, local edit can be invisible in the programme signature.
function blackLevels(meter: SceneMeter, windows: FileQcInterval[]) {
	let budget = localBudget;
	return windows.map(({ startMs, endMs }) => {
		const first = Math.floor((startMs - meter.first) / 100) + 1;
		const end = Math.min(
			meter.values.length,
			Math.ceil((endMs + 400 - meter.first) / 100),
		);
		const cost = 4 * Math.ceil((end - first) / 3);
		if (
			first < 0 ||
			end <= first ||
			meter.first + 100 * (end - 1) < endMs ||
			cost > budget
		)
			return "";
		budget -= cost;
		return Buffer.from(meter.values.subarray(first, end)).toString("base64");
	});
}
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
			Math.abs(x - y) > 3
		)
			return false;
		total += Math.abs(x - y);
	}
	return total <= input.length * 2;
}

// Each silence needs independent picture evidence, including frames between
// the program-wide samples. Never truncate a window to fit the report budget.
function silencePicture(
	luma: SceneMeter,
	motion: SceneMeter,
	windows: FileQcInterval[],
	clock: FileQcVideoTimeline | null | undefined,
) {
	if (
		!clock ||
		luma.first !== clock.firstPts ||
		luma.step !== clock.cadenceTicks ||
		luma.values.length !== clock.frameCount
	)
		return undefined;
	const origin =
		(clock.firstPts * clock.timeBase.num * 1000) / clock.timeBase.den;
	const period = (luma.step * clock.timeBase.num * 1000) / clock.timeBase.den;
	if (!Number.isFinite(origin) || !Number.isFinite(period) || period <= 0)
		return undefined;
	let budget = localBudget;
	return windows.map(({ startMs, endMs }) => {
		const first = Math.max(0, Math.floor((startMs - origin) / period));
		const end = Math.min(
			clock.frameCount,
			Math.ceil((endMs - origin) / period),
		);
		const length = end - first;
		const cost = 4 * Math.ceil((2 * length) / 3);
		if (
			startMs < origin - 1 ||
			endMs > origin + period * clock.frameCount + 1 ||
			length < 1 ||
			cost > budget
		)
			return "";
		budget -= cost;
		return Buffer.concat([
			luma.values.subarray(first, end),
			motion.values.subarray(first, end),
		]).toString("base64");
	});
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

export function fileQcSceneSignature(
	analysis: FileQcAnalysis,
	scenes?: ReadonlyMap<FileQcInterval, { sceneReview?: string }>,
	clock?: FileQcVideoTimeline | null,
) {
	const v = analysis.video[0],
		a = analysis.audio[0];
	if (
		!v ||
		!a ||
		analysis.video.length !== 1 ||
		analysis.audio.length !== 1 ||
		!analysis.completed ||
		!analysis.progress.ended ||
		analysis.processErrors.count ||
		analysis.decodeErrors.count ||
		Object.values(analysis.truncated).some((n) => n !== 0) ||
		v.openFreezeAtMs !== null ||
		a.openSilenceAtMs !== null ||
		a.track.isDolbyE
	)
		return undefined;
	const y = v.lumaMeter,
		m = v.motionMeter,
		s = a.soundMeter;
	if (
		!y ||
		!m ||
		!s ||
		s.step !== 100 ||
		y.step !== m.step ||
		y.first !== m.first ||
		y.values.length !== m.values.length ||
		y.values.length < 24 ||
		s.values.length < 10
	)
		return undefined;
	return sceneSignatureSchema.safeParse({
		version: 2,
		video: v.stream,
		audio: a.track.stream,
		firstPts: y.first,
		cadenceTicks: y.step,
		frameCount: y.values.length,
		luma: encode(y.values),
		motion: encode(m.values),
		firstMs: s.first,
		windows: s.values.length,
		sound: encode(s.values),
		fades: v.black
			.map((w) => {
				const scene = scenes?.get(w)?.sceneReview;
				return scene === "CINEMATIC_FADE"
					? "C"
					: scene === "OPENING_FADE"
						? "O"
						: "-";
			})
			.join(""),
		silencePicture: silencePicture(y, m, a.silence, clock),
		blackLevels: blackLevels(s, v.black),
		blackSound: v.black.map((w) => blackSound(s, w)).join(""),
	}).data;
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
		source.length !== Math.min(samples, count) ||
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
