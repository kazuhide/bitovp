import { File as NodeFile } from "node:buffer";
import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { inspectSpeechAudio } from "./subtitle-media";
import {
	compareVoice,
	type VoiceActivity,
	VoiceDetector,
} from "./subtitle-voice";

const limits = { startMs: 200, endMs: 350 };

function speech(at: number) {
	const envelope = 0.15 + 0.13 * Math.sin(2 * Math.PI * 3 * at);
	return (
		envelope *
		(Math.sin(2 * Math.PI * 145 * at) + 0.75 * Math.sin(2 * Math.PI * 290 * at))
	);
}
function wav(rate = 16000) {
	const frames = rate * 4;
	const data = Buffer.alloc(44 + frames * 4);
	data.write("RIFF", 0);
	data.writeUInt32LE(data.length - 8, 4);
	data.write("WAVEfmt ", 8);
	data.writeUInt32LE(16, 16);
	data.writeUInt16LE(1, 20);
	data.writeUInt16LE(2, 22);
	data.writeUInt32LE(rate, 24);
	data.writeUInt32LE(rate * 4, 28);
	data.writeUInt16LE(4, 32);
	data.writeUInt16LE(16, 34);
	data.write("data", 36);
	data.writeUInt32LE(4 * frames, 40);
	for (let i = rate; i < 2 * rate; i++) {
		const v = Math.round(speech(i / rate) * 32767);
		data.writeInt16LE(v, 44 + i * 4);
		data.writeInt16LE(-v, 44 + i * 4 + 2);
	}
	return data;
}

function media(data: Buffer) {
	return new NodeFile([data], "private.wav") as unknown as File;
}
it.each([
	8000, 16000, 44100, 48000, 96000,
])("analyzes actual PCM bytes, including phase-inverted channels at %i Hz", async (rate) => {
	const bytes = wav(rate);
	const progress = vi.fn();
	const spy = vi.spyOn(globalThis, "fetch");
	try {
		const result = await inspectSpeechAudio(
			media(bytes),
			new AbortController().signal,
			progress,
		);
		expect(result).toMatchObject({
			durationMs: 4000,
			sampleRate: rate,
			channels: 2,
			digest: createHash("sha256").update(bytes).digest("hex"),
			decoder: "pcm",
		});
		expect(result.regions).toHaveLength(1);
		expect(result.regions[0]?.from).toBeGreaterThanOrEqual(1000);
		expect(result.regions[0]?.to).toBeGreaterThanOrEqual(1980);
		expect(result.regions[0]?.to).toBeLessThanOrEqual(2000);
		const row = compareVoice(
			[{ number: 1, from: 1500, to: 2500, text: "Speech" }],
			result,
			limits,
		);
		expect(row).toMatchObject([
			{
				relation: "isolated",
				delta: { startMs: 500, startOutside: true, endOutside: true },
			},
		]);
		expect(progress).toHaveBeenCalledWith(100);
		expect(spy).not.toHaveBeenCalled();
	} finally {
		spy.mockRestore();
	}
});

it("rejects truncated audio, unsupported local files and cancellation without falling back to silence", async () => {
	const bytes = wav();
	const ctrl = new AbortController();
	await expect(
		inspectSpeechAudio(media(bytes.subarray(0, -1)), ctrl.signal, vi.fn()),
	).rejects.toThrow();
	await expect(
		inspectSpeechAudio(
			media(Buffer.from("#EXTM3U\nunknown")),
			ctrl.signal,
			vi.fn(),
		),
	).rejects.toThrow();
	ctrl.abort();
	await expect(
		inspectSpeechAudio(media(bytes), ctrl.signal, vi.fn()),
	).rejects.toThrow();
	const detector = new VoiceDetector(20);
	detector.push(new Float32Array(160));
	expect(() => detector.finish()).toThrow();
	expect(() => detector.push(new Float32Array(160).fill(NaN))).toThrow();
});

it("suppresses silence, stationary tones and clicks, closes brief gaps and separates distinct regions", () => {
	for (const callback of [
		() => 0,
		(i: number) => Math.sin((2 * Math.PI * 200 * i) / 8000) * 0.8,
		(i: number) => (i === 100 ? 0.2 : 0),
	]) {
		const detector = new VoiceDetector(50);
		detector.push(Float32Array.from({ length: 8000 }, (_, i) => callback(i)));
		expect(detector.finish().regions).toEqual([]);
	}
	const detector = new VoiceDetector(200);
	detector.push(
		Float32Array.from({ length: 32000 }, (_, i) =>
			i < 800 || (i >= 8000 && i < 8800) || (i >= 16000 && i < 24000)
				? 0
				: speech(i / 8000),
		),
	);
	expect(detector.finish().regions).toHaveLength(2);
});

it("does not infer coverage beyond the measured track or assign speech times to a group of overlapping cues", () => {
	const audio: VoiceActivity = {
		regions: [
			{ from: 100, to: 800 },
			{ from: 2900, to: 3300 },
		],
		durationMs: 3700,
		levels: new Float32Array(),
		thresholdDb: -40,
	};
	const result = compareVoice(
		[
			[0, 300],
			[300, 1000],
			[1800, 2000],
			[3500, 4500],
		].map(([from = 0, to = 0], i) => ({
			number: i + 1,
			from,
			to,
			text: "word",
		})),
		audio,
		limits,
	);
	expect(result.map((row) => row.relation)).toEqual([
		"multiple",
		"noActivity",
		"noCaption",
		"unobserved",
	]);
	expect(result.some((row) => row.delta)).toBe(false);
});

it("PBT conserves cue and interval counts for irregular voice coverage without fabricating an offset", () => {
	const specs = fc.array(
		fc.tuple(fc.nat(7000), fc.integer({ min: 1, max: 3000 })),
		{ maxLength: 30 },
	);
	fc.assert(
		fc.property(specs, specs, (left, right) => {
			const cues = left
				.map(([from, duration], i) => ({
					number: i + 1,
					from,
					to: from + duration,
					text: "speech",
				}))
				.sort((a, b) => a.from - b.from);
			const regions = right
				.map(([from, duration]) => ({ from, to: from + duration }))
				.sort((a, b) => a.from - b.from);
			const result = compareVoice(
				cues,
				{
					regions,
					durationMs: 8000,
					levels: new Float32Array(),
					thresholdDb: -40,
				},
				limits,
			);
			expect(result.reduce((n, item) => n + item.cues.length, 0)).toBe(
				cues.length,
			);
			expect(result.flatMap((item) => item.voice)).toEqual(regions);
			for (const row of result)
				if (row.delta) {
					expect(row.cues).toHaveLength(1);
					expect(row.voice).toHaveLength(1);
					expect(row.window.to).toBeLessThanOrEqual(8000);
				}
		}),
	);
});
