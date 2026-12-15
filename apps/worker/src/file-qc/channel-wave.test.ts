import fc from "fast-check";
import { expect, it } from "vitest";
import { channelWave } from "./channel-wave";

const mono = { tag: "p3000", stream: 1, channels: 1, sampleRate: 48000 };
const minimum = (v: number) =>
	`lavfi.astats.1.Min_level=${(v / 1_000_000).toFixed(6)}`;
const maximum = (v: number) =>
	`lavfi.astats.1.Max_level=${(v / 1_000_000).toFixed(6)}`;

it("preserves signed extrema in each bounded display column, including partial final bins", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 1800 }),
			fc.integer({ min: -800000, max: 800000 }),
			(count, dc) => {
				const wave = channelWave(mono);
				for (let i = 0; i < count; i++) {
					wave.frame("input", i, 48000 * i);
					wave.observe("input", minimum(dc - i));
					wave.observe("input", maximum(dc + i * 2));
				}
				const result = wave.finish(48000 * count - 24000, count * 1000 - 500);
				const row = result?.columns[0];
				if (!row || !result) throw new Error("Missing waveform");
				expect(row.length).toBeLessThanOrEqual(256);
				const stride = result.stepMs / 1000;
				expect(row).toEqual(
					Array.from({ length: Math.ceil(count / stride) }, (_, i) => {
						const last = Math.min((i + 1) * stride, count) - 1;
						return [dc - last, dc + 2 * last];
					}),
				);
			},
		),
		{ numRuns: 50 },
	);
});

it("withholds incomplete, duplicate, misordered or clock-inconsistent columns", () => {
	for (const values of [
		[minimum(0)],
		[maximum(1), minimum(-1)],
		[minimum(1), maximum(-1)],
		[minimum(0), maximum(1), maximum(1)],
		[minimum(2), "lavfi.astats.1.Max_level=nan"],
	]) {
		const wave = channelWave(mono);
		wave.frame("tap", 0, 0);
		for (const value of values) wave.observe("tap", value);
		expect(wave.finish(48000, 1000)).toBeUndefined();
	}
	const wave = channelWave(mono);
	wave.frame("tap", 0, 0);
	wave.observe("tap", minimum(-1));
	wave.observe("tap", maximum(1));
	expect(wave.finish(48000, 900)).toBeUndefined();
	expect(wave.finish(48001, 1000)).toBeUndefined();
	wave.frame("tap", 1, 90000);
	expect(wave.finish(96000, 2000)).toBeUndefined();
});
