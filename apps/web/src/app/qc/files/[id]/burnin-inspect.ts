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

type Slot = {
	anchor: Line;
	index?: number;
	before?: Line;
	after?: Line;
};

function intersects(a: Box, b: Box) {
	return (
		a.x < b.x + b.width &&
		b.x < a.x + a.width &&
		a.y < b.y + b.height &&
		b.y < a.y + a.height
	);
}

// A disappearing first row changes every later array index. Keep the original
// center indices for OCR and comparison, inserting a gap only when two
// distinct flanks agree and no center candidate occupies that area.
export function lineSlots(
	{ before, center, after }: Moment,
	grid: Grid,
): Slot[] {
	const lines = center.detection?.lines;
	if (!lines) return [];
	const slots: Slot[] = lines.map((anchor, index) => ({ anchor, index }));
	if (
		!before?.detection ||
		!after?.detection ||
		!(before.ptsMs < center.ptsMs && center.ptsMs < after.ptsMs)
	)
		return slots;
	const left = before.detection.lines,
		right = after.detection.lines;
	for (const a of left) {
		const matches = right.filter((b) => follows(a, b));
		const b = matches[0];
		if (
			matches.length !== 1 ||
			!b ||
			left.some((other) => other !== a && follows(other, b))
		)
			continue;
		const occupied = slots.filter(
			(s) => intersects(s.anchor, a) || intersects(s.anchor, b),
		);
		if (occupied.length === 0) {
			slots.push({ anchor: a, before: a, after: b });
			continue;
		}
		const slot = occupied[0];
		if (
			occupied.length !== 1 ||
			!slot ||
			slot.index === undefined ||
			!follows(a, slot.anchor) ||
			!follows(slot.anchor, b)
		)
			continue;
		slot.before = a;
		slot.after = b;
	}
	return slots.sort((a, b) => readingOrder(a.anchor, b.anchor, grid.vertical));
}

function readingOrder(a: Box, b: Box, vertical = false) {
	return vertical ? b.x - a.x || a.y - b.y : a.y - b.y || a.x - b.x;
}

type Side = { moment: Moment; grid: Grid } | null | undefined;

function positioned(side: Side) {
	if (!side) return [];
	const { moment, grid } = side;
	return lineSlots(moment, grid).map((slot) => {
		// Coordinates already include the search band's offset in the full frame.
		const { x, y, width, height } = slot.anchor;
		return {
			slot,
			box: {
				x: x / grid.width,
				y: y / grid.height,
				width: width / grid.width,
				height: height / grid.height,
			},
		};
	});
}

// Each center must fall inside the other box on both axes. A repeated glyph
// mask alone cannot identify which subtitle row or column it belongs to.
function sameLocation(a: Box, b: Box) {
	return (
		Math.abs(2 * (a.x - b.x) + a.width - b.width) <=
			Math.min(a.width, b.width) &&
		Math.abs(2 * (a.y - b.y) + a.height - b.height) <=
			Math.min(a.height, b.height)
	);
}

// Join only mutually unique locations. Preserve unmatched slots and temporal
// gaps on their own side, including the original indices for OCR and deltas.
export function pairedSlots(input: Side, output: Side) {
	const left = positioned(input),
		right = positioned(output);
	const rows: { box: Box; input?: Slot; output?: Slot }[] = [];
	const paired = new Set<Slot>();
	for (const a of left) {
		const matches = right.filter((b) => sameLocation(a.box, b.box));
		const match = matches[0];
		if (
			match &&
			matches.length === 1 &&
			!left.some((other) => other !== a && sameLocation(other.box, match.box))
		) {
			paired.add(match.slot);
			rows.push({ box: a.box, input: a.slot, output: match.slot });
		} else rows.push({ box: a.box, input: a.slot });
	}
	for (const b of right)
		if (!paired.has(b.slot)) rows.push({ box: b.box, output: b.slot });
	const vertical = (input ?? output)?.grid.vertical;
	rows.sort((a, b) => readingOrder(a.box, b.box, vertical));
	return [rows.map((r) => r.input), rows.map((r) => r.output)] as const;
}

function temporal(slot: Slot | undefined, flags: Flag[]) {
	const a = slot?.before,
		b = slot?.after;
	if (!slot || !a || !b) return null;
	const m = slot.index === undefined ? undefined : slot.anchor;
	if (!m) flags.push("gap");
	else {
		const mean = (a.contrast + b.contrast) / 2;
		if (
			Math.abs(a.contrast - b.contrast) < 24 &&
			Math.abs(mean - m.contrast) >= 45
		)
			flags.push("flicker");
	}
	return { before: a.contrast, center: m?.contrast ?? null, after: b.contrast };
}

export function inspect(
	moment: Moment,
	grid: Grid,
	index = 0,
	slots: readonly (Slot | undefined)[] = lineSlots(moment, grid),
): Observation {
	const d = moment.center.detection,
		slot = slots[index],
		line = slot?.index === undefined ? undefined : d?.lines[slot.index];
	const flags: Flag[] = [];
	if (line?.clipped) flags.push("edge");
	if (line?.cropped) flags.push("crop");
	if (line && d?.close) flags.push("crowded");
	if (line && line.edge < 35) flags.push("soft");
	if (line && line.contrast < 75) flags.push("flat");
	const change = temporal(slot, flags);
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

export function difference(
	a: Sample,
	b: Sample,
	aligned: boolean,
	index = 0,
	outputIndex = index,
) {
	const input = a.detection?.lines[index],
		output = b.detection?.lines[outputIndex];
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
