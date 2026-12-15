import {
	frameMs,
	maxSeconds,
	type VoiceActivity,
	VoiceDetector,
} from "./subtitle-voice";

export type LocalAudio = VoiceActivity & {
	digest: string;
	channels: number;
	sampleRate: number;
	decoder: "pcm" | "browser";
};
const MiB = 1024 * 1024;
const decoderRate = 8000;

async function read(
	file: Blob,
	at: number,
	length: number,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const buffer = await file.slice(at, at + length).arrayBuffer();
	signal.throwIfAborted();
	if (buffer.byteLength !== length) throw new Error("Truncated audio");
	return new Uint8Array(buffer);
}

const name = (data: Uint8Array, at = 0) =>
	String.fromCharCode(...data.subarray(at, at + 4));
const view = (data: Uint8Array) =>
	new DataView(data.buffer, data.byteOffset, data.byteLength);

type PcmFormat = {
	sampleRate: number;
	channelCount: number;
	bytes: number;
	floating: boolean;
};

function format(data: Uint8Array): PcmFormat {
	const header = view(data);
	const tag = header.getUint16(0, true);
	const channelCount = header.getUint16(2, true);
	const sampleRate = header.getUint32(4, true);
	const bytes = header.getUint16(14, true) / 8;
	if (
		!(tag === 1 || (tag === 3 && bytes === 4)) ||
		channelCount < 1 ||
		channelCount > 8 ||
		![1, 2, 3, 4].includes(bytes) ||
		sampleRate < 8000 ||
		sampleRate > 192000 ||
		header.getUint16(12, true) !== channelCount * bytes ||
		header.getUint32(8, true) !== channelCount * bytes * sampleRate
	)
		throw new Error("Unsupported WAV format");
	return { sampleRate, channelCount, bytes, floating: tag === 3 };
}

function sample(data: DataView, at: number, fmt: PcmFormat) {
	if (fmt.floating) return data.getFloat32(at, true);
	if (fmt.bytes === 1) return (data.getUint8(at) - 128) / 128;
	if (fmt.bytes === 2) return data.getInt16(at, true) / 32768;
	if (fmt.bytes === 3)
		return ((data.getInt8(at + 2) << 16) | data.getUint16(at, true)) / 8388608;
	return data.getInt32(at, true) / 2147483648;
}

// Average each downsampling bin on the loudest channel. Summing signed
// channel samples would erase dialogue in phase-inverted stereo.
function downsample(
	data: Uint8Array,
	fmt: PcmFormat,
	first: number,
	count: number,
) {
	const { sampleRate, channelCount, bytes } = fmt;
	const input = view(data);
	const output = new Float32Array(count);
	const base = Math.floor((first * sampleRate) / decoderRate);
	for (let i = 0; i < count; i++) {
		const start = Math.floor(((first + i) * sampleRate) / decoderRate) - base;
		const end = Math.floor(((first + i + 1) * sampleRate) / decoderRate) - base;
		let selected = 0;
		for (let c = 0; c < channelCount; c++) {
			let total = 0;
			for (let n = start; n < end; n++)
				total += sample(input, (n * channelCount + c) * bytes, fmt);
			if (!Number.isFinite(total)) throw new Error("Invalid PCM value");
			if (Math.abs(total) > Math.abs(selected)) selected = total;
		}
		output[i] = selected / (end - start);
	}
	return output;
}

type Progress = (percent: number) => void;

// RIFF PCM can be inspected for hours at a time without decoding an entire
// feature film into memory. Hash every byte, including ancillary chunks.
async function wave(
	file: File,
	head: Uint8Array,
	signal: AbortSignal,
	progress: Progress,
): Promise<LocalAudio> {
	const { sha256 } = await import("@noble/hashes/sha2.js");
	const hash = sha256.create().update(head);
	if (view(head).getUint32(4, true) + 8 !== file.size)
		throw new Error("Incomplete RIFF");
	let fmt: PcmFormat | undefined, detector: VoiceDetector | undefined;
	let at = 12,
		chunks = 0;
	while (at < file.size) {
		if (++chunks > 2048) throw new Error("Too many WAV chunks");
		const header = await read(file, at, 8, signal);
		hash.update(header);
		at += 8;
		const size = view(header).getUint32(4, true);
		const end = at + size;
		if (end > file.size) throw new Error("Truncated RIFF chunk");
		if (name(header) === "fmt ") {
			if (fmt || size < 16 || size > 4096) throw new Error("Invalid format");
			const data = await read(file, at, size, signal);
			hash.update(data);
			fmt = format(data);
			at = end;
		} else if (name(header) === "data") {
			if (!fmt || detector) throw new Error("Missing or duplicate WAV track");
			const stride = fmt.channelCount * fmt.bytes;
			if (size % stride) throw new Error("Incomplete sample");
			const frames = Math.floor(
				((size / stride) * 1000) / (fmt.sampleRate * frameMs),
			);
			detector = new VoiceDetector(frames);
			const batch = Math.max(
				1,
				Math.floor((2 * MiB * 50) / (stride * fmt.sampleRate)),
			);
			const base = at;
			for (let frame = 0; frame < frames; frame += batch) {
				const stop = Math.min(frame + batch, frames);
				const next = base + Math.floor((stop * fmt.sampleRate) / 50) * stride;
				const bytes = await read(file, at, next - at, signal);
				hash.update(bytes);
				detector.push(
					downsample(bytes, fmt, frame * 160, (stop - frame) * 160),
				);
				at = next;
				progress(Math.floor((at / file.size) * 100));
			}
		}
		// Include any fractional 20 ms tail in identity, never in coverage.
		while (at < end + (size % 2)) {
			const data = await read(
				file,
				at,
				Math.min(2 * MiB, end + (size % 2) - at),
				signal,
			);
			hash.update(data);
			at += data.length;
		}
	}
	if (!fmt || !detector) throw new Error("No audio samples");
	return {
		...detector.finish(),
		channels: fmt.channelCount,
		sampleRate: fmt.sampleRate,
		digest: hex(hash.digest()),
		decoder: "pcm",
	};
}

function hex(bytes: Uint8Array) {
	return Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join("");
}

// Bounded Web Audio fallback for compressed clips. Only inspect a local
// binary media container. Playlists and URLs are never opened.
function probe(file: File, signal: AbortSignal) {
	return new Promise<number>((resolve, reject) => {
		const el = document.createElement("audio");
		const url = URL.createObjectURL(file);
		const clear = () => {
			window.clearTimeout(timer);
			signal.removeEventListener("abort", fail);
			el.onloadedmetadata = null;
			el.onerror = null;
			el.removeAttribute("src");
			URL.revokeObjectURL(url);
		};
		const fail = () => {
			clear();
			reject(new Error("Audio metadata unavailable"));
		};
		const timer = window.setTimeout(fail, 15000);
		signal.addEventListener("abort", fail, { once: true });
		el.preload = "metadata";
		el.onloadedmetadata = () => {
			const duration = el.duration;
			clear();
			resolve(duration);
		};
		el.onerror = fail;
		el.src = url;
	});
}

export async function inspectSpeechAudio(
	file: File,
	signal: AbortSignal,
	progress: Progress,
): Promise<LocalAudio> {
	const head = await read(file, 0, 12, signal);
	if (name(head) === "RIFF" && name(head, 8) === "WAVE")
		return wave(file, head, signal, progress);
	if (
		file.size > 64 * MiB ||
		!(
			name(head, 4) === "ftyp" ||
			name(head).startsWith("ID3") ||
			name(head) === "OggS" ||
			name(head) === "fLaC" ||
			(head[0] === 255 && ((head[1] ?? 0) & 224) === 224) ||
			view(head).getUint32(0) === 0x1a45dfa3
		)
	)
		throw new Error("Unsupported media");
	const duration = await probe(file, signal);
	if (
		!Number.isFinite(duration) ||
		duration < 0.02 ||
		duration > Math.min(maxSeconds, 1200)
	)
		throw new Error("Clip duration");
	const { sha256 } = await import("@noble/hashes/sha2.js");
	const bytes = await read(file, 0, file.size, signal);
	const digest = hex(sha256(bytes));
	progress(10);
	const audio = await new OfflineAudioContext(
		1,
		1,
		decoderRate,
	).decodeAudioData(bytes.buffer);
	signal.throwIfAborted();
	if (
		audio.sampleRate !== decoderRate ||
		audio.numberOfChannels < 1 ||
		audio.numberOfChannels > 8 ||
		audio.duration > 1200
	)
		throw new Error("Invalid decode");
	const count = Math.floor(audio.length / 160);
	const detector = new VoiceDetector(count);
	const channels = Array.from({ length: audio.numberOfChannels }, (_, c) =>
		audio.getChannelData(c),
	);
	for (let start = 0; start < count; start += 1000) {
		signal.throwIfAborted();
		const size = Math.min(1000, count - start) * 160;
		const data = new Float32Array(size);
		for (const channel of channels) {
			for (let i = 0; i < size; i++) {
				const value = channel[160 * start + i] ?? NaN;
				if (!Number.isFinite(value)) throw new Error("Invalid sample");
				if (Math.abs(value) > Math.abs(data[i] ?? 0)) data[i] = value;
			}
		}
		detector.push(data);
		progress(20 + Math.floor((start / count) * 80));
		await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
	}
	return {
		...detector.finish(),
		channels: channels.length,
		sampleRate: audio.sampleRate,
		digest,
		decoder: "browser",
	};
}
