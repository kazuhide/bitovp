import { expect, it } from "vitest";
import { rowEvidence, verifiedGrid } from "./row-evidence";

const stream = {
	codec_type: "video",
	width: 3840,
	height: 2160,
	r_frame_rate: "30000/1001",
	avg_frame_rate: "30000/1001",
	nb_frames: "6",
	color_transfer: "bt709",
	color_primaries: "bt709",
	color_space: "bt709",
	color_range: "tv",
};
const params = {
	verifiedFrameCount: 6,
	geometry: { width: 3840, height: 2160, fps: 30000 / 1001 },
	model: "vmaf",
	scoringVersion: 3,
	stride: 2,
	frames: [{ frameNum: 0 }, { frameNum: 4 }],
	referenceProbe: JSON.stringify({ streams: [stream] }),
	distortedProbe: JSON.stringify({ streams: [stream] }),
};
it("persists the actual comparison grid including holes, without floating-point PTS", () => {
	expect(rowEvidence(params)).toMatchObject({
		version: 2,
		width: 3840,
		height: 2160,
		clock: {
			num: 1001,
			den: 30000,
			origin: 0,
			start: 0,
			end: 6,
			stride: 2,
			runs: [
				{ first: 0, count: 1 },
				{ first: 4, count: 1 },
			],
		},
	});
});
it("does not guess a VFR clock or repair invalid ordered score positions", () => {
	expect(
		rowEvidence({
			...params,
			referenceProbe: JSON.stringify({
				streams: [{ ...stream, avg_frame_rate: "24/1" }],
			}),
		}).clock,
	).toBeNull();
	expect(
		rowEvidence({ ...params, frames: [{ frameNum: 0 }, { frameNum: 0 }] })
			.clock,
	).toBeNull();
});

it("checks presentation timestamps, allowing reordered packets but no hidden VFR, holes or duplicates", async () => {
	const probe = JSON.stringify({
		streams: [{ ...stream, time_base: "1/30000", start_pts: 0 }],
	});
	const packets = [0, 2002, 1001, 3003, 5005, 4004];
	const check = (pts: number[]) =>
		verifiedGrid(probe, async (onLine) => {
			for (const value of pts) onLine(String(value) + ",1001");
			return true;
		});
	expect(await check(packets)).toBe(6);
	expect(await check([...packets.slice(0, 5), 4005])).toBeUndefined();
	expect(await check([...packets.slice(0, 5), 1001])).toBeUndefined();
	expect(await check(packets.slice(0, 5))).toBeUndefined();
	expect(
		rowEvidence({ ...params, verifiedFrameCount: undefined }).clock,
	).toBeNull();
	expect(
		rowEvidence({
			...params,
			distortedProbe: JSON.stringify({
				streams: [{ ...stream, avg_frame_rate: "24/1", r_frame_rate: "24/1" }],
			}),
		}).clock,
	).toBeNull();
});
