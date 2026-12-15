import { compareLine } from "./burnin-analysis";
import type { Reading } from "./burnin-ocr";
import {
	type Box,
	type Detection,
	type Grid,
	type Line,
	signature,
	similarity,
} from "./burnin-pixels";

export type Sample = { ptsMs: number; detection: Detection | null };
export type Moment = { before?: Sample; center: Sample; after?: Sample };
export type Flag =
	| "edge"
	| "crop"
	| "crowded"
	| "soft"
	| "flat"
	| "flicker"
	| "gap"
	| "wider"
	| "narrower"
	| "blurred"
	| "faded";
export type Metrics = Box & {
	contrast: number;
	edge: number;
	shade: number;
	glyphs: number;
};
export type Observation = {
	grid: Grid;
	times: (number | null)[];
	line: Metrics | null;
	count: number | null;
	temporal: { before: number; center: number | null; after: number } | null;
	flags: Flag[];
	reading: Reading | null;
};
function overlap(a: Line, b: Line) {
	if (
		Math.min(a.glyphs.length, b.glyphs.length) <
		Math.max(a.glyphs.length, b.glyphs.length) * 0.8
	)
		return 0;
	return similarity(
		signature(a.mask, a.width, a.height),
		signature(b.mask, b.width, b.height),
	);
}

function follows(a: Line, b: Line) {
	const d = Math.max(2, Math.min(a.width, a.height) * 0.12);
	return (
		!a.cropped &&
		!b.cropped &&
		Math.abs(a.x - b.x) <= d &&
		Math.abs(a.y - b.y) <= d &&
		Math.abs(a.width - b.width) <= 2 * d &&
		Math.abs(a.height - b.height) <= d &&
		overlap(a, b) >= 0.75
	);
}

// Require two distinct, corresponding flanks. A single disappearance or a
// change of scene at a cue boundary cannot establish a temporal dip.
function temporal(
	{ before, center, after }: Moment,
	flags: Flag[],
	index: number,
) {
	if (
		!before ||
		!after ||
		!(before.ptsMs < center.ptsMs && center.ptsMs < after.ptsMs) ||
		!center.detection
	)
		return null;
	const m = center.detection.lines[index];
	const locate = (frame: Sample) =>
		m
			? frame.detection?.lines.find((l) => follows(m, l))
			: frame.detection?.lines[index];
	const a = locate(before),
		b = locate(after);
	if (!a || !b || !follows(a, b)) return null;
	if (!m) flags.push("gap");
	else {
		if (!follows(a, m) || !follows(m, b)) return null;
		const mean = (a.contrast + b.contrast) / 2;
		if (
			Math.abs(a.contrast - b.contrast) < 24 &&
			Math.abs(mean - m.contrast) >= 45
		)
			flags.push("flicker");
	}
	return { before: a.contrast, center: m?.contrast ?? null, after: b.contrast };
}

export function inspect(moment: Moment, grid: Grid, index = 0): Observation {
	const d = moment.center.detection,
		line = d?.lines[index];
	const flags: Flag[] = [];
	if (line?.clipped) flags.push("edge");
	if (line?.cropped) flags.push("crop");
	if (d?.close) flags.push("crowded");
	if (line && line.edge < 35) flags.push("soft");
	if (line && line.contrast < 75) flags.push("flat");
	const change = temporal(moment, flags, index);
	return {
		grid,
		times: [
			moment.before?.ptsMs ?? null,
			moment.center.ptsMs,
			moment.after?.ptsMs ?? null,
		],
		count: d?.lines.length ?? null,
		line: line
			? {
					x: line.x,
					y: line.y,
					width: line.width,
					height: line.height,
					contrast: line.contrast,
					edge: line.edge,
					shade: line.shade,
					glyphs: line.glyphs.length,
				}
			: null,
		flags,
		temporal: change,
		reading: null,
	};
}

export function difference(a: Sample, b: Sample, aligned: boolean, index = 0) {
	const input = a.detection?.lines[index],
		output = b.detection?.lines[index];
	if (!input || !output) return null;
	const score = overlap(input, output);
	const shape = compareLine({
		widthA: input.width,
		heightA: input.height,
		widthB: output.width,
		heightB: output.height,
		matched: score >= 0.75,
		aligned: aligned && Math.abs(a.ptsMs - b.ptsMs) <= 2,
		cropped: input.clipped || input.cropped || output.clipped || output.cropped,
	});
	if (!shape) return null;
	const flags: Flag[] = [];
	if (shape.wider) flags.push("wider");
	if (shape.narrower) flags.push("narrower");
	const edge = output.edge - input.edge;
	const contrast = output.contrast - input.contrast;
	if (edge <= -18) flags.push("blurred");
	if (contrast <= -35) flags.push("faded");
	return {
		flags,
		edge,
		contrast,
		score: Math.round(100 * score),
		aspect: Math.round(
			100 * ((output.width * input.height) / (input.width * output.height) - 1),
		),
		height: output.height - input.height,
	};
}
