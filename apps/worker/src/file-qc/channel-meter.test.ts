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
