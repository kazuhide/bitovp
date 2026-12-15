import {
	FILE_QC_LOCAL_BUDGET as localBudget,
	FILE_QC_SCENE_SAMPLES as samples,
	sceneSignatureSchema,
} from "@bitovp/core";
import type { FileQcAnalysis, FileQcInterval } from "./parser";
import type { SceneMeter } from "./scene-meter";
import type { FileQcVideoTimeline } from "./timeline";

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
