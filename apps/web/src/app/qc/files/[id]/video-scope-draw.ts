import type { ScopeAnalysis, ScopeSide } from "./video-scope-analysis";

// A fixed piecewise scale makes small differences visible without
// renormalizing an almost identical pair into a maximum difference.
export const stops = [0, 4, 16, 64, 255] as const;
const colors = [
	[9, 15, 24],
	[42, 99, 210],
	[52, 212, 211],
	[255, 165, 52],
	[255, 252, 226],
] as const;
export function heatColor(value: number) {
	const to = stops.findIndex((n) => n >= value);
	const a = colors[to - 1],
		b = colors[to],
		low = stops[to - 1],
		high = stops[to];
	if (!a || !b || low === undefined || high === undefined) return colors[0];
	const t = (value - low) / (high - low);
	return a.map((v, i) => Math.round(v + t * ((b[i] ?? v) - v)));
}
const palette = Array.from({ length: 256 }, (_, i) => heatColor(i));
const channels = ["#ff7777", "#53e497", "#69a9ff"];
function grid(canvas: HTMLCanvasElement, width: number) {
	canvas.width = width;
	canvas.height = 256;
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	ctx.fillStyle = "#090f18";
	ctx.fillRect(0, 0, width, 256);
	ctx.fillStyle = "#263344";
	for (let i = 1; i < 4; i++) {
		ctx.fillRect(0, i * 64, width, 2);
		ctx.fillRect(Math.floor((i * width) / 4), 0, 1, 256);
	}
	return ctx;
}

export function paintScopes(
	sample: ScopeAnalysis,
	side: ScopeSide,
	wave: HTMLCanvasElement | null,
	hist: HTMLCanvasElement | null,
	map: HTMLCanvasElement | null,
) {
	if (!wave || !hist || !map) return false;
	const { width, height, heat } = sample;
	const { waveform, histogram } = sample[side];
	const y = grid(wave, width);
	const rgb = grid(hist, 256);
	map.width = width;
	map.height = height;
	const diff = map.getContext("2d");
	if (!y || !rgb || !diff) return false;
	y.fillStyle = side === "input" ? "#7dd3fc" : "#6ee7b7";
	for (const [slot, n] of waveform.entries()) {
		if (!n) continue;
		y.globalAlpha = 0.45 + 0.55 * Math.sqrt(n / height);
		y.fillRect(Math.floor(slot / 256), Math.min(253, 255 - (slot % 256)), 1, 3);
	}
	// Log density with one shared vertical scale keeps rare colors visible.
	const ceiling = Math.log1p(
		Math.max(
			...sample.input.histogram.map((bins) => Math.max(...bins)),
			...sample.output.histogram.map((bins) => Math.max(...bins)),
		),
	);
	rgb.globalCompositeOperation = "lighter";
	for (const [channel, counts] of histogram.entries()) {
		rgb.fillStyle = channels[channel] ?? "white";
		for (const [level, n] of counts.entries()) {
			if (!n) continue;
			const rise = Math.ceil((256 * Math.log1p(n)) / ceiling);
			rgb.globalAlpha = 0.48;
			rgb.fillRect(level, 256 - rise, 1, rise);
			rgb.globalAlpha = 1;
			rgb.fillRect(level, 256 - rise, 1, 4);
		}
	}
	const image = diff.createImageData(width, height);
	for (const [index, value] of heat.entries()) {
		image.data.set(palette[value] ?? colors[0], 4 * index);
		image.data[index * 4 + 3] = 255;
	}
	diff.putImageData(image, 0, 0);
	return true;
}
