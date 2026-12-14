import { includeSample } from "../review-delta";
import type { PcmFormat } from "./metadata";
import { includePeak, type PcmPeak } from "./pcm-peak";

export type PcmSource = PcmFormat & {
	file: Blob;
	dataStart: number;
	frames: number;
};

export type PcmWindow = {
	startFrame: number;
	frameCount: number;
	bytesRead: number;
	rows: {
		channel: number;
		peak: number;
		bins: { min: number; max: number }[];
	}[];
};

export type PcmInterval = {
	startFrame: number;
	frameCount: number;
	bytesRead: number;
	/** Index by physical channel minus one. Offsets start at the interval's first frame. */
	peaks: PcmPeak[];
	rows: (firstChannel: number) => PcmWindow["rows"];
};

const maxBytes = 2 * 1024 * 1024;
const maxFrames = 96000;
const maxBins = 700;
const maxChannels = 8;

/** Bound an interleaved read to one second and whole sample frames. */
export function pcmWindowFrames(source: PcmSource): number {
	const { file, dataStart, frames, channels, sampleRate, bitDepth } = source;
	const stride = channels * (bitDepth / 8);
	const size = frames * stride;
	if (
		![file.size, dataStart, frames, channels, sampleRate, size].every(
			Number.isSafeInteger,
		) ||
		![16, 24, 32].includes(bitDepth) ||
		dataStart < 0 ||
		frames < 1 ||
		channels < 1 ||
		sampleRate < 1 ||
		stride > 65535 ||
		size > file.size - dataStart
	)
		throw new RangeError("Invalid PCM source");
	return Math.min(frames, sampleRate, maxFrames, Math.floor(maxBytes / stride));
}

function signedSample(data: DataView, offset: number, width: number) {
	if (width === 2) return data.getInt16(offset, true);
	if (width === 4) return data.getInt32(offset, true);
	// Sign-extend the most significant byte of a packed 24-bit sample.
	return (data.getInt8(offset + 2) << 16) | data.getUint16(offset, true);
}

function checkChannel(channel: number, channels: number) {
	if (!Number.isSafeInteger(channel) || channel < 1 || channel > channels)
		throw new RangeError("Invalid PCM window");
}

async function readSamples(
	source: PcmSource,
	startFrame: number,
	requestedChannel: number,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	const { file, dataStart, frames, channels, bitDepth } = source;
	const windowFrames = pcmWindowFrames(source);
	if (
		!Number.isSafeInteger(startFrame) ||
		startFrame < 0 ||
		startFrame >= frames
	)
		throw new RangeError("Invalid PCM window");
	checkChannel(requestedChannel, channels);

	const width = bitDepth / 8;
	const stride = width * channels;
	const frameCount = Math.min(windowFrames, frames - startFrame);
	const start = dataStart + startFrame * stride;
	const bytesRead = frameCount * stride;
	const bytes = await file.slice(start, start + bytesRead).arrayBuffer();
	signal?.throwIfAborted();
	if (bytes.byteLength !== bytesRead)
		throw new RangeError("Incomplete PCM window");

	const data = new DataView(bytes);
	const sampleAt = (frame: number, channelIndex: number) =>
		signedSample(data, frame * stride + channelIndex * width, width);

	function rows(firstChannel: number): PcmWindow["rows"] {
		checkChannel(firstChannel, channels);
		const result: PcmWindow["rows"] = [];
		const binCount = Math.min(frameCount, maxBins);
		const lastChannel = Math.min(channels, firstChannel + maxChannels - 1);
		for (let channel = firstChannel; channel <= lastChannel; channel++) {
			let peak = 0;
			const bins: PcmWindow["rows"][number]["bins"] = [];
			for (let frame = 0; frame < frameCount; frame++) {
				const sample = sampleAt(frame, channel - 1);
				peak = Math.max(peak, Math.abs(sample));
				const index = Math.floor((frame * binCount) / frameCount);
				bins[index] = includeSample(bins[index], sample);
			}
			result.push({ channel, peak, bins });
		}
		return result;
	}
	return { frameCount, bytesRead, channels, sampleAt, rows };
}

/** Scan the interleaved samples once for signed peaks. Retain only the bounded
 * block for later waveform pages, independent of the file or its position. */
export async function readPcmInterval(
	source: PcmSource,
	startFrame: number,
	signal?: AbortSignal,
): Promise<PcmInterval> {
	const { frameCount, bytesRead, channels, sampleAt, rows } = await readSamples(
		source,
		startFrame,
		1,
		signal,
	);
	const peaks: PcmPeak[] = [];
	for (let frame = 0; frame < frameCount; frame++) {
		for (let i = 0; i < channels; i++) {
			peaks[i] = includePeak(peaks[i], sampleAt(frame, i), frame);
		}
	}
	return { startFrame, frameCount, bytesRead, peaks, rows };
}

/** Read a single page without measuring the other channels. */
export async function readPcmWindow(
	source: PcmSource,
	startFrame: number,
	firstChannel: number,
	signal?: AbortSignal,
): Promise<PcmWindow> {
	const { frameCount, bytesRead, rows } = await readSamples(
		source,
		startFrame,
		firstChannel,
		signal,
	);
	return { startFrame, frameCount, bytesRead, rows: rows(firstChannel) };
}
