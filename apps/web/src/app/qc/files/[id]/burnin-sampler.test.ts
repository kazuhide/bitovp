import { afterEach, expect, it, vi } from "vitest";
import {
	batchSize,
	type LocalScope,
	type Result,
	scanBurnin,
} from "./burnin-sampler";

const scope: LocalScope = {
	videos: [
		{ side: "input", url: "blob:input", sha256: "a".repeat(64) },
		{ side: "output", url: "blob:output", sha256: "b".repeat(64) },
	],
	timed: true,
	endMs: 2000,
};
const band = { start: 0, end: 1 };
const cue = { from: 100, to: 1100, number: 1, text: "Do not echo this" };
const point = { at: 600, cue };
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function decode({
	hold = false,
	shift = 0,
	replaced = false,
	unknownPts = false,
	failed = false,
} = {}) {
	const close = vi.fn();
	vi.stubGlobal(
		"VideoFrame",
		class {
			timestamp: number;
			close = close;
			constructor(video: HTMLVideoElement) {
				this.timestamp = unknownPts
					? NaN
					: Math.floor(video.currentTime * 20) * 50000;
				if (video.src === "blob:output" && video.currentTime)
					this.timestamp -= shift;
			}
		},
	);
	const channels = new Set<HTMLVideoElement>();
	const seeks: number[] = [];
	vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
		this: HTMLVideoElement,
	) {
		if (!this.getAttribute("src")) return;

		channels.add(this);
		let current = 0;
		Object.defineProperties(this, {
			duration: { value: 2 },
			videoWidth: { value: 160 },
			videoHeight: { value: 90 },
			readyState: { value: 4 },
			paused: { value: true },
			currentSrc: {
				get: () => (replaced && current ? "blob:replaced" : this.src),
			},
			currentTime: {
				get: () => current,
				set: (value: number) => {
					current = value;
					seeks.push(value);
					this.dispatchEvent(new Event("seeked"));
				},
			},
		});
		if (!hold) this.dispatchEvent(new Event(failed ? "error" : "loadeddata"));
	});
	const drawImage = vi.fn();
	const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => {
		const data = new Uint8ClampedArray(w * h * 4);
		for (let i = 0; i < w * h; i++) {
			const x = i % w,
				y = Math.floor(i / w);
			const code =
				x >= 30 &&
				x < 110 &&
				y >= 30 &&
				y < 48 &&
				((x - 30) % 16 < 3 ||
					((x - 30) % 16 >= 9 && (x - 30) % 16 < 12) ||
					(y === 38 && (x - 30) % 16 < 12))
					? 210
					: 30;
			data.set([code, code, code, 255], i * 4);
		}
		return { width: w, height: h, data };
	});
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		drawImage,
		getImageData,
	} as unknown as CanvasRenderingContext2D);
	return { close, channels, seeks, drawImage };
}

it("uses real decoded frame timestamps, withholds unavailable OCR and releases both paused videos", async () => {
	const { channels, seeks, close } = decode();
	const rows: Result[] = [];
	await scanBurnin(scope, [point], band, new AbortController().signal, (r) =>
		rows.push(r),
	);
	expect(seeks).toEqual([0.475, 0.475, 0.6, 0.6, 0.725, 0.725]);
	expect(channels.size).toBe(2);
	for (const video of channels) expect(video.hasAttribute("src")).toBe(false);
	expect(close).toHaveBeenCalledTimes(8);
	expect(rows[0]?.observations[0]?.metrics).toMatchObject({
		reading: null,
		times: [450, 600, 700],
		line: { height: 18, contrast: 180 },
	});
	expect(rows[0]?.comparison).toMatchObject({
		edge: 0,
		contrast: 0,
		flags: [],
	});
});

it("retains visual samples but withholds comparison when decoded timestamps disagree", async () => {
	decode({ shift: 6000 });
	const rows: Result[] = [];
	await scanBurnin(scope, [point], band, new AbortController().signal, (r) =>
		rows.push(r),
	);
	expect(rows[0]?.observations[1]?.metrics.times).toEqual([444, 594, 694]);
	expect(rows[0]?.comparison).toBeNull();
});

it("does not attribute a stale frame or an overrun cue to an adjacent sample", async () => {
	const { drawImage } = decode();
	const rows: Result[] = [];
	await scanBurnin(
		scope,
		[
			{ at: 619, cue: { ...cue, from: 618, to: 620 } },
			{ at: 2000, cue: { ...cue, from: 1900, to: 2100 } },
		],
		band,
		new AbortController().signal,
		(r) => rows.push(r),
	);
	expect(drawImage).not.toHaveBeenCalled();
	expect(rows.map((row) => row.observations)).toEqual([
		[null, null],
		[null, null],
	]);
});

it.each([
	{ replaced: true },
	{ unknownPts: true },
	{ failed: true },
])("withholds samples on unsupported or replaced frames %o", async (o) => {
	const { channels } = decode(o);
	const result = vi.fn();
	await expect(
		scanBurnin(scope, [point], band, new AbortController().signal, result),
	).rejects.toThrow();
	expect(result).not.toHaveBeenCalled();
	for (const video of channels) expect(video.hasAttribute("src")).toBe(false);
});

it("cancels a pending load without polling or retaining video URLs", async () => {
	const { channels } = decode({ hold: true });
	const controller = new AbortController();
	const result = vi.fn();
	const scan = scanBurnin(scope, [point], band, controller.signal, result);
	controller.abort();
	await expect(scan).rejects.toThrow();
	expect(result).not.toHaveBeenCalled();
	for (const video of channels) expect(video.hasAttribute("src")).toBe(false);
});

it("rejects non-blob input, wrong clocks and oversized batches before decoding", async () => {
	const { channels } = decode();
	const result = vi.fn();
	const signal = new AbortController().signal;
	const remote = {
		...scope,
		videos: [
			{
				side: "input" as const,
				url: "https://example.invalid/clip",
				sha256: "x",
			},
		],
	};
	await expect(
		scanBurnin(remote, [point], band, signal, result),
	).rejects.toThrow();
	await expect(
		scanBurnin({ ...scope, timed: false }, [point], band, signal, result),
	).rejects.toThrow();
	await expect(
		scanBurnin(scope, Array(batchSize + 1).fill(point), band, signal, result),
	).rejects.toThrow();
	expect(channels.size).toBe(0);
	expect(result).not.toHaveBeenCalled();
});
