import { type Line, signature, similarity } from "./burnin-pixels";

type Template = { text: string; aspect: number; cells: Uint8Array };
export type Reading = {
	text: string | null;
	assisted: boolean;
	score: number | null;
	cueScore: number | null;
};

const alphabet =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function draw(
	ctx: CanvasRenderingContext2D,
	text: string,
	bold: boolean,
	vertical = false,
) {
	ctx.font = `${bold ? "bold " : ""}36px Arial, sans-serif`;
	// Bound the canvas before allocating or rasterising a subtitle line.
	const w = vertical ? 64 : Math.ceil(ctx.measureText(text).width) + 16;
	const h = vertical ? Array.from(text).length * 36 + 24 : 64;
	if (!Number.isFinite(w) || w < 16 || w > 4096) return null;
	ctx.canvas.width = w;
	ctx.canvas.height = h;
	ctx.font = `${bold ? "bold " : ""}36px Arial, sans-serif`;
	if (vertical) {
		ctx.textAlign = "center";
		for (const [i, glyph] of Array.from(text).entries())
			ctx.fillText(glyph, 32, 40 + i * 36);
	} else ctx.fillText(text, 8, 44);
	const rgba = ctx.getImageData(0, 0, w, h).data;
	let x = w,
		y = h,
		u = -1,
		b = -1;
	for (let i = 0; i < rgba.length; i += 4) {
		if ((rgba[i + 3] ?? 0) < 128) continue;
		const col = (i / 4) % w,
			row = Math.floor(i / (4 * w));
		x = Math.min(x, col);
		u = Math.max(u, col);
		y = Math.min(y, row);
		b = Math.max(b, row);
	}
	if (u < x || b < y) return null;
	const width = u - x + 1,
		height = b - y + 1;
	const mask = new Uint8Array(width * height);
	for (let j = y; j <= b; j++)
		for (let i = x; i <= u; i++)
			if ((rgba[(j * w + i) * 4 + 3] ?? 0) >= 128)
				mask[(j - y) * width + i - x] = 1;
	return { width, height, mask };
}

function templates(ctx: CanvasRenderingContext2D, letters: string) {
	const list: Template[] = [];
	for (const text of letters)
		for (const bold of [false, true]) {
			const image = draw(ctx, text, bold);
			if (image)
				list.push({
					text,
					aspect: image.width / image.height,
					cells: signature(image.mask, image.width, image.height, 16, 20),
				});
		}
	return list;
}

function recognize(line: Line, letters: Template[]) {
	const result: string[] = [];
	let total = 0,
		hits = 0;
	let previous = line.x;
	for (const g of line.glyphs) {
		const mask = new Uint8Array(g.width * g.height);
		for (let y = 0; y < g.height; y++) {
			const index = (y + g.y - line.y) * line.width + g.x - line.x;
			mask.set(line.mask.subarray(index, index + g.width), y * g.width);
		}
		const cells = signature(mask, g.width, g.height, 16, 20);
		let first = "",
			best = 0,
			runner = 0;
		for (const t of letters) {
			const ratio = g.width / g.height / t.aspect;
			if (ratio < 0.6 || ratio > 1.7) continue;
			const score =
				similarity(cells, t.cells) - Math.abs(Math.log(ratio)) * 0.2;
			if (score > best) {
				if (t.text !== first) runner = best;
				best = score;
				first = t.text;
			} else if (first !== t.text && score > runner) runner = score;
		}
		if (
			line.width > line.height &&
			g.x - previous > line.height * 0.32 &&
			alphabet.includes(first)
		)
			result.push(" ");
		previous = g.x + g.width;
		if (best >= 0.78 && best - runner > 0.018) {
			result.push(first);
			total += best;
			hits++;
		} else result.push("?");
	}
	return hits >= 3 && hits >= line.glyphs.length * 0.65
		? {
				text: result.join(""),
				score: Math.round((100 * total) / line.glyphs.length),
			}
		: { text: null, score: null };
}

/** No model, font download or remote OCR service. The Latin alphabet is
 * independent. Other letters are a bounded inventory from the local cue.
 * Whole-line template overlap is separate evidence, never a transcription. */
export function localReader() {
	const ctx = document
		.createElement("canvas")
		.getContext("2d", { willReadFrequently: true });
	if (!ctx) throw new Error("No local canvas");
	const latin = templates(ctx, alphabet);
	return (line: Line, cue = ""): Reading => {
		const extra = [
			...new Set(
				Array.from(cue).filter(
					(c) => /\p{L}/u.test(c) && !alphabet.includes(c),
				),
			),
		]
			.slice(0, 64)
			.join("");
		const letters = extra ? latin.concat(templates(ctx, extra)) : latin;
		const ink = signature(line.mask, line.width, line.height);
		let cueScore: number | null = null;
		for (const text of cue.trim().split("\n").slice(0, 4)) {
			if (!text.trim() || text.length > 100) continue;
			for (const bold of [false, true]) {
				const image = draw(ctx, text, bold, line.height > line.width);
				if (!image) continue;
				const score = similarity(
					ink,
					signature(image.mask, image.width, image.height),
				);
				cueScore = Math.max(cueScore ?? 0, Math.round(100 * score));
			}
		}
		return { ...recognize(line, letters), assisted: !!extra, cueScore };
	};
}
