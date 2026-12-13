import { Buffer, Blob as NodeBlob } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import * as waveform from "../review-delta";
import { admFixture } from "./fixture";
import { inspectAdm, inspectAdmSource } from "./inspect";
import {
	type PcmSource,
	pcmWindowFrames,
	readPcmInterval,
	readPcmWindow,
} from "./pcm";

const blob = (bytes: Uint8Array) => new NodeBlob([bytes]) as Blob;
const stereo = (bytes: Uint8Array, bitDepth: number): PcmSource => ({
	file: blob(bytes),
	dataStart: 0,
	frames: bytes.length / (bitDepth / 4),
	channels: 2,
	bitDepth,
	sampleRate: 48000,
});

describe("local PCM windows", () => {
	it.each([
		"RIFF",
		"RF64",
		"BW64",
	] as const)("keeps the %s report metadata only and reads a single explicit range", async (container) => {
		const bytes = admFixture({ container, dataBytes: 18 });
		const start = bytes.length - 18;
		bytes.set([0, 0, 128, 255, 255, 127, 255, 255, 255, 0, 0, 0], start + 6);
		const file = blob(bytes);
		const slices = vi.spyOn(file, "slice");
		const { report, pcm } = await inspectAdmSource(file);
		expect(report).toEqual(await inspectAdm(file));
		expect(report.status).toBe("matched");
		expect(report).not.toHaveProperty("file");
		expect(pcm).toEqual({
			file,
			dataStart: start,
			frames: 3,
			channels: 2,
			bitDepth: 24,
			sampleRate: 48000,
		});
		expect(
			slices.mock.calls.every(([, end]) => end !== undefined && end <= start),
		).toBe(true);
		slices.mockClear();
		if (!pcm) throw new Error("Missing PCM source");
		expect(pcmWindowFrames(pcm)).toBe(3);
		expect(await readPcmWindow(pcm, 1, 1)).toEqual({
			startFrame: 1,
			frameCount: 2,
			bytesRead: 12,
			rows: [
				{
					channel: 1,
					peak: 8388608,
					bins: [
						{ min: -8388608, max: -8388608 },
						{ min: -1, max: -1 },
					],
				},
				{
					channel: 2,
					peak: 8388607,
					bins: [
						{ min: 8388607, max: 8388607 },
						{ min: 0, max: 0 },
					],
				},
			],
		});
		expect(slices.mock.calls).toEqual([[start + 6, bytes.length]]);
		expect(report.bytesRead).toBe(start - 1);
	});

	it("uses physical channels when track references disagree and withholds an invalid source", async () => {
		const mismatch = await inspectAdmSource(
			blob(
				admFixture({
					xml: (xml) => xml.replace("AT_00010002_01", "AT_00010003_01"),
				}),
			),
		);
		expect(mismatch.report.status).toBe("mismatch");
		expect(mismatch.pcm?.channels).toBe(2);
		const invalid = await inspectAdmSource(blob(admFixture({ dataBytes: 5 })));
		expect(invalid.report.status).toBe("unavailable");
		expect(invalid.pcm).toBeUndefined();
	});

	it("keeps both signed 16-bit extrema and excludes synthetic zeros from uneven bins", async () => {
		const bytes = new Uint8Array(701 * 4);
		const view = new DataView(bytes.buffer);
		for (let f = 0; f < 701; f++) {
			view.setInt16(f * 4, 32767, true);
			view.setInt16(f * 4 + 2, -f - 1, true);
		}
		view.setInt16(6, -32768, true);
		const { rows } = await readPcmWindow(stereo(bytes, 16), 0, 2);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.channel).toBe(2);
		expect(rows[0]?.peak).toBe(32768);
		expect(rows[0]?.bins).toHaveLength(700);
		expect(rows[0]?.bins[0]).toEqual({ min: -32768, max: -1 });
		expect(rows[0]?.bins[1]).toEqual({ min: -3, max: -3 });
		expect(rows[0]?.bins.at(-1)).toEqual({ min: -701, max: -701 });
	});

	it("caps adjacent physical rows at eight and returns a short final 32-bit window", async () => {
		const bytes = new Uint8Array(10 * 4 * 4);
		const view = new DataView(bytes.buffer);
		view.setInt32(120 + 4, -2147483648, true);
		view.setInt32(120 + 36, 2147483647, true);
		const source = {
			...stereo(bytes, 32),
			channels: 10,
			frames: 4,
			sampleRate: 2,
		};
		expect(pcmWindowFrames(source)).toBe(2);
		const result = await readPcmWindow(source, 3, 2);
		expect(result.frameCount).toBe(1);
		expect(result.bytesRead).toBe(40);
		expect(result.rows.map((row) => row.channel)).toEqual([
			2, 3, 4, 5, 6, 7, 8, 9,
		]);
		expect(result.rows[0]).toEqual({
			channel: 2,
			peak: 2147483648,
			bins: [{ min: -2147483648, max: -2147483648 }],
		});
		expect((await readPcmWindow(source, 3, 10)).rows[0]?.peak).toBe(2147483647);
	});

	it("preserves 64-bit chunk offsets while enforcing both the frame and byte ceilings", async () => {
		const dataStart = 6 * 1024 ** 3 + 68;
		const frames = 200000;
		const stride = 32 * 3;
		const slice = vi.fn((from: number, to: number) =>
			blob(new Uint8Array(to - from)),
		);
		const file = {
			size: dataStart + frames * stride,
			slice,
		} as unknown as Blob;
		const source = {
			file,
			dataStart,
			frames,
			channels: 32,
			bitDepth: 24,
			sampleRate: 192000,
		};
		expect(pcmWindowFrames({ ...source, channels: 2 })).toBe(96000);
		const result = await readPcmWindow(source, 100000, 31);
		const count = Math.floor((2 * 1024 ** 2) / stride);
		expect(result.frameCount).toBe(count);
		expect(result.bytesRead).toBe(count * stride);
		expect(slice.mock.calls).toEqual([
			[dataStart + 100000 * stride, dataStart + (100000 + count) * stride],
		]);
		expect(result.rows.map((row) => row.channel)).toEqual([31, 32]);
	});

	it("rejects invalid coordinates and overflow before issuing any read", async () => {
		const source = stereo(new Uint8Array(6), 24);
		const slice = vi.spyOn(source.file, "slice");
		for (const [frame, channel] of [
			[0, 0],
			[0, 3],
			[0, 1.5],
			[-1, 1],
			[1, 1],
			[0.1, 1],
			[NaN, 1],
		] as const)
			await expect(readPcmWindow(source, frame, channel)).rejects.toThrow();
		for (const invalid of [
			{ bitDepth: 8 },
			{ sampleRate: 0 },
			{ dataStart: -1 },
			{ frames: Number.MAX_SAFE_INTEGER },
			{ frames: 2 },
			{ channels: 0 },
		])
			await expect(
				readPcmWindow({ ...source, ...invalid }, 0, 1),
			).rejects.toThrow();
		expect(slice).not.toHaveBeenCalled();
	});

	it("rejects short reads and observes cancellation before and after reading", async () => {
		const source = stereo(new Uint8Array(6), 24);
		const slice = vi.spyOn(source.file, "slice");
		const controller = new AbortController();
		controller.abort();
		await expect(
			readPcmWindow(source, 0, 1, controller.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(slice).not.toHaveBeenCalled();
		slice.mockReturnValueOnce(blob(new Uint8Array(5)));
		await expect(readPcmWindow(source, 0, 1)).rejects.toThrow();
		const pending = new AbortController();
		const read = readPcmWindow(source, 0, 1, pending.signal);
		pending.abort();
		await expect(read).rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("local PCM intervals", () => {
	it.each([
		16, 24, 32,
	])("keeps signed %i-bit peaks and their first offsets across channel pages in one read", async (bitDepth) => {
		const dataStart = 17;
		const channels = 10;
		const width = bitDepth / 8;
		const stride = channels * width;
		const bytes = Buffer.alloc(dataStart + 5 * stride);
		const min = -(2 ** (bitDepth - 1));
		const max = -min - 1;
		const set = (frame: number, channel: number, sample: number) =>
			bytes.writeIntLE(
				sample,
				dataStart + frame * stride + (channel - 1) * width,
				width,
			);
		// Frames 0 and 4 fall outside this three-frame interval.
		set(0, 10, min);
		set(4, 10, max);
		set(1, 1, -17);
		set(2, 1, 17);
		set(2, 2, max);
		set(3, 2, -max);
		set(3, 8, -1);
		set(2, 9, min);
		set(3, 9, max);
		const file = blob(bytes);
		const slice = vi.spyOn(file, "slice");
		const source = {
			file,
			dataStart,
			frames: 5,
			channels,
			sampleRate: 3,
			bitDepth,
		};
		const interval = await readPcmInterval(source, 1);
		const quiet = { sample: 0, offset: 0 };
		expect(interval).toMatchObject({
			startFrame: 1,
			frameCount: 3,
			bytesRead: 3 * stride,
			peaks: [
				{ sample: -17, offset: 0 },
				{ sample: max, offset: 1 },
				quiet,
				quiet,
				quiet,
				quiet,
				quiet,
				{ sample: -1, offset: 2 },
				{ sample: min, offset: 1 },
				quiet,
			],
		});
		const first = interval.rows(1);
		expect(first.map((row) => row.channel)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(first[0]?.peak).toBe(17);
		expect(interval.rows(9)).toEqual([
			{
				channel: 9,
				peak: -min,
				bins: [
					{ min: 0, max: 0 },
					{ min, max: min },
					{ min: max, max },
				],
			},
			{ channel: 10, peak: 0, bins: Array(3).fill({ min: 0, max: 0 }) },
		]);
		expect(interval.rows(1)).toEqual(first);
		expect(slice.mock.calls).toEqual([
			[dataStart + stride, dataStart + 4 * stride],
		]);
	});

	it("defers waveform bins even at the maximum 16-bit channel count", async () => {
		const channels = 32767;
		const bytes = Buffer.alloc(2 * channels);
		bytes.writeInt16LE(-1, bytes.length - 2);
		const file = blob(bytes);
		const block = file.slice();
		const read = vi.spyOn(block, "arrayBuffer");
		const slice = vi.spyOn(file, "slice").mockReturnValue(block);
		const source = {
			file,
			dataStart: 0,
			frames: 1,
			channels,
			sampleRate: 48000,
			bitDepth: 16,
		};
		const bin = vi.spyOn(waveform, "includeSample");
		try {
			const interval = await readPcmInterval(source, 0);
			expect(interval.peaks).toHaveLength(channels);
			expect(interval.peaks.at(-1)).toEqual({ sample: -1, offset: 0 });
			expect(bin).not.toHaveBeenCalled();
			expect(interval.rows(channels)).toEqual([
				{ channel: channels, peak: 1, bins: [{ min: -1, max: -1 }] },
			]);
			expect(bin).toHaveBeenCalledTimes(1);
			expect(interval.rows(1)).toHaveLength(8);
			expect(bin).toHaveBeenCalledTimes(9);
			expect(slice.mock.calls).toEqual([[0, bytes.length]]);
			expect(read).toHaveBeenCalledTimes(1);
		} finally {
			bin.mockRestore();
		}
	});

	it("bounds a full interval at 2 MiB, then isolates the short final read and its offsets", async () => {
		const channels = 16;
		const stride = channels * 2;
		const count = (2 * 1024 ** 2) / stride;
		const bytes = Buffer.alloc((count + 1) * stride);
		bytes.writeInt16LE(-32768, count * stride - 2);
		bytes.writeInt16LE(32767, bytes.length - 2);
		const file = blob(bytes);
		const slice = vi.spyOn(file, "slice");
		const source = {
			file,
			dataStart: 0,
			frames: count + 1,
			channels,
			sampleRate: 192000,
			bitDepth: 16,
		};
		const interval = await readPcmInterval(source, 0);
		const tail = await readPcmInterval(source, count);
		expect(interval.frameCount).toBe(count);
		expect(interval.bytesRead).toBe(2 * 1024 ** 2);
		expect(interval.peaks.at(-1)).toEqual({
			sample: -32768,
			offset: count - 1,
		});
		expect(tail.frameCount).toBe(1);
		expect(tail.bytesRead).toBe(stride);
		expect(tail.peaks.at(-1)).toEqual({ sample: 32767, offset: 0 });
		expect(tail.rows(16)[0]?.peak).toBe(32767);
		expect(interval.rows(16)[0]?.bins.at(-1)).toEqual({ min: -32768, max: 0 });
		expect(slice.mock.calls).toEqual([
			[0, count * stride],
			[count * stride, bytes.length],
		]);
	});

	it("rejects invalid ranges, incomplete reads and cancellation, and validates pages in memory", async () => {
		const source = stereo(new Uint8Array(6), 24);
		const slice = vi.spyOn(source.file, "slice");
		for (const start of [-1, 0.5, 1, Number.NaN])
			await expect(readPcmInterval(source, start)).rejects.toThrow(
				"Invalid PCM window",
			);
		await expect(readPcmInterval({ ...source, frames: 2 }, 0)).rejects.toThrow(
			"Invalid PCM source",
		);
		const canceled = new AbortController();
		canceled.abort();
		await expect(
			readPcmInterval(source, 0, canceled.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(slice).not.toHaveBeenCalled();
		slice.mockReturnValueOnce(blob(new Uint8Array(5)));
		await expect(readPcmInterval(source, 0)).rejects.toThrow(
			"Incomplete PCM window",
		);
		const pending = new AbortController();
		const read = readPcmInterval(source, 0, pending.signal);
		pending.abort();
		await expect(read).rejects.toMatchObject({ name: "AbortError" });
		const interval = await readPcmInterval(source, 0);
		slice.mockClear();
		for (const first of [0, 1.5, 3, Number.NaN])
			expect(() => interval.rows(first)).toThrow("Invalid PCM window");
		expect(interval.rows(2)).toHaveLength(1);
		expect(slice).not.toHaveBeenCalled();
	});
});
