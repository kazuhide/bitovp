import fc from "fast-check";
import { expect, it } from "vitest";
import { channelMeter, surroundPairs } from "./channel-meter";
import { buildFileQcFilterGraph } from "./filter-graph";

const row = (peaks: string) => `FTPK: ${peaks} dBFS  TPK: ${peaks} dBFS`;
const receipt = {
	windows: 1,
	channels: 2,
	endMs: 100,
	truePeakCentiDbTp: -100,
	negativeInfinity: false,
	pairs: [],
};

it("bounds the envelope, preserves the first true peak block and never substitutes the cumulative TPK", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: -900, max: 20 }), {
				minLength: 1,
				maxLength: 1300,
			}),
			(values) => {
				const meter = channelMeter();
				let running = -Infinity;
				for (const [i, n] of values.entries()) {
					running = Math.max(running, n);
					meter.observe(
						(i + 1) * 100,
						`FTPK: ${(n / 10).toFixed(1)} -inf dBFS TPK: ${(running / 10).toFixed(1)} -inf dBFS`,
					);
				}
				const max = Math.max(...values);
				const data = meter.finish({
					...receipt,
					windows: values.length,
					endMs: values.length * 100,
					truePeakCentiDbTp: max * 10,
				});
				expect(data?.channels[0]?.peakEndMs).toBe(
					(values.indexOf(max) + 1) * 100,
				);
				expect(data?.channels[1]).toMatchObject({
					peakEndMs: null,
					quietMs: values.length * 100,
					peakCentiDbTp: null,
				});
				expect(data?.channels[0]?.envelope.length).toBeLessThanOrEqual(512);
				expect(
					Math.max(
						...(data?.channels[0]?.envelope.map((x) => x ?? -Infinity) ?? []),
					),
				).toBe(max * 10);
			},
		),
	);
});
it("compacts a feature length peak envelope without smearing the time of a tied maximum", () => {
	const meter = channelMeter();
	for (let i = 1; i <= 72000; i++)
		meter.observe(
			i * 100,
			i < 7777
				? row("-88.0 -inf")
				: `FTPK: ${i % 7777 === 0 ? "-1.0" : "-88.0"} -inf dBFS TPK: -1.0 -inf dBFS`,
		);
	const data = meter.finish({ ...receipt, windows: 72000, endMs: 7200000 });
	expect(data?.channels[0]).toMatchObject({
		peakEndMs: 777700,
		quietEndMs: 777600,
		quietMs: 777600,
	});
	expect(data?.channels[0]?.envelope).toHaveLength(282);
});
it("withholds channel evidence on receipt, layout, timeline, parse, or peak mismatch", () => {
	for (const data of [
		row("-1.0"),
		row("-1.0 nan"),
		row("-2.0 -3.0"),
		"FTPK: -1.0 -3.0 dBFS TPK: -1.0 nan dBFS",
		"FTPK: -1.0 -3.0 dBFS TPK: -1.0 -2.0 dBFS",
		"TPK: -1.0 -3.0 dBFS",
	]) {
		const m = channelMeter();
		m.observe(100, data);
		expect(m.finish(receipt)).toBeUndefined();
	}
	const m = channelMeter();
	m.observe(100, row("-1.0 -3.0"));
	expect(m.finish({ ...receipt, windows: 2 })).toBeUndefined();
	expect(m.finish({ ...receipt, endMs: 400 })).toBeUndefined();
	m.observe(300, row("-1.0 -3.0"));
	expect(m.finish({ ...receipt, windows: 2, endMs: 300 })).toBeUndefined();
});
it("restricts phase to explicitly identified pairs with coincident energy", () => {
	const m = channelMeter();
	for (let i = 1; i <= 10; i++)
		m.observe(i * 100, row("-1.0 -1.0 -inf -inf -2.0 -inf"));
	const data = m.finish({
		...receipt,
		channels: 6,
		windows: 10,
		endMs: 1000,
		pairs: [
			{ left: 0, right: 1, samples: [{ atMs: 0, correlationMilli: -998 }] },
			{ left: 4, right: 5, samples: [{ atMs: 0, correlationMilli: 1000 }] },
		],
	});
	expect(data?.phase).toEqual([
		{
			left: 0,
			right: 1,
			windows: 1,
			meanMilli: -998,
			minimumMilli: -998,
			minimumAtMs: 0,
		},
	]);
	expect(surroundPairs("5.1", 5)).toEqual([]);
	expect(surroundPairs("6 channels", 6)).toEqual([]);
	const graph = buildFileQcFilterGraph(
		{
			videoStreams: [],
			audioStreams: [
				{
					index: 5,
					isDolbyE: false,
					channels: 6,
					sampleRate: 48000,
					channelLayout: "5.1(side)",
				},
			],
		},
		{ loudnessTimeSeries: true, stereoPhase: true },
		"/tmp",
	);
	expect(graph.filterGraphs[0]).toContain("pan=stereo|c0=c4|c1=c5");
	expect(graph.reviewPairs).toHaveLength(2);
	expect(graph.phaseStreams).toHaveLength(0);
});

it("retains the weaker of the two simultaneous FTPK readings before display compression", () => {
	const peak = fc.integer({ min: -9999, max: 20 });
	const format = (n: number) => (n / 10).toFixed(1);
	fc.assert(
		fc.property(
			fc.array(fc.tuple(peak, peak), { minLength: 1, maxLength: 64 }),
			fc.integer({ min: 2, max: 8 }),
			fc.integer({ min: 0, max: 99 }),
			(blocks, channels, tail) => {
				const meter = channelMeter(true);
				const extra = " -inf".repeat(channels - 2);
				let l = -Infinity,
					r = -Infinity;
				for (const [i, [left, right]] of blocks.entries()) {
					l = Math.max(l, left);
					r = Math.max(r, right);
					meter.observe(
						(i + 1) * 100,
						`FTPK: ${format(left)} ${format(right)}${extra} dBFS TPK: ${format(l)} ${format(r)}${extra} dBFS`,
					);
				}
				const data = meter.finishWithScene({
					...receipt,
					channels,
					windows: blocks.length,
					endMs: blocks.length * 100 + tail,
					truePeakCentiDbTp: Math.max(l, r) * 10,
				});
				expect(data?.stereoBed).toEqual({
					firstEndMs: 100,
					values: Int16Array.from(blocks, ([a, b]) =>
						Math.max(-32768, Math.min(a, b) * 10),
					),
				});
				expect(data?.channelReview).not.toHaveProperty("stereoBed");
			},
		),
	);
});

it("keeps quiet blocks distinct from loud neighbors and never promotes silence or underflow", () => {
	const meter = channelMeter(true);
	meter.observe(100, row("-1.0 -2.0"));
	for (let i = 2; i <= 513; i++) {
		const peak = i === 2 ? "-inf" : i === 3 ? "-999.0" : "-3.0";
		meter.observe(i * 100, `FTPK: ${peak} -2.0 dBFS TPK: -1.0 -2.0 dBFS`);
	}
	const evidence = meter.finishWithScene({
		...receipt,
		windows: 513,
		endMs: 51300,
	});
	expect(evidence?.channelReview.stride).toBe(2);
	expect(evidence?.stereoBed?.values).toHaveLength(513);
	expect(evidence?.stereoBed?.values.slice(0, 4)).toEqual(
		new Int16Array([-200, -32768, -32768, -300]),
	);
});

it("requires opt-in, supported channel count, exact cadence and complete terminal coverage", () => {
	for (const [capture, channels, atMs, endMs] of [
		[false, 2, 200, 200],
		[true, 1, 200, 200],
		[true, 9, 200, 200],
		[true, 2, 201, 201],
		[true, 2, 200, 199],
		[true, 2, 200, 300],
	] as const) {
		const meter = channelMeter(capture);
		const line = row(Array(channels).fill("-1.0").join(" "));
		meter.observe(100, line);
		meter.observe(atMs, line);
		const terminal = { ...receipt, channels, windows: 2, endMs };
		const data = meter.finishWithScene(terminal);
		expect(data?.channelReview).toBeDefined();
		expect(data?.channelReview).toEqual(meter.finish(terminal));
		expect(data).not.toHaveProperty("stereoBed");
	}
});

it("rejects invalid stereo readings, incomplete receipts and excess windows", () => {
	for (const invalid of [
		row("-1.0 NaN"),
		row("-1.0 inf"),
		"FTPK: -1.0 -2.0 dBFS TPK: -1.0 -3.0 dBFS",
	]) {
		const meter = channelMeter(true);
		meter.observe(100, invalid);
		expect(meter.finishWithScene(receipt)).toBeUndefined();
	}
	const meter = channelMeter(true);
	const line = row("-1.0 -3.0");
	meter.observe(100, line);
	for (const mismatch of [
		{ windows: null },
		{ windows: 2 },
		{ truePeakCentiDbTp: -200 },
		{ endMs: null },
		{ channels: 3 },
	])
		expect(meter.finishWithScene({ ...receipt, ...mismatch })).toBeUndefined();
	for (let i = 2; i <= 144000; i++) meter.observe(i * 100, line);
	expect(
		meter.finishWithScene({ ...receipt, windows: 144000, endMs: 14400000 })
			?.stereoBed?.values,
	).toHaveLength(144000);
	meter.observe(14400100, line);
	expect(
		meter.finishWithScene({ ...receipt, windows: 144001, endMs: 14400100 }),
	).toBeUndefined();
});
