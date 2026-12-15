/** A byte range in a File selected by the operator. Never accept URLs from
 * package manifests or pass playlist bytes to a native media element. */
export type MediaSlice = { file: File; start: number; end: number };
type MeasuredRole = "video" | "audio";
type Inspection = MeasuredRole | "invalid" | "unsupported";
type Decode = "decoded" | "unavailable" | "failed";

import { transportRole } from "./package-transport";
import type { TrackKind } from "./package-types";

type Kind = "video/mp4" | "audio/mp4" | "video/mp2t";
type Segment = { kind: Kind; measured: MeasuredRole; parts: Blob[] };

const mib = 1024 * 1024;
const metadataLimit = 8 * mib;
const mediaLimit = 128 * mib;
const maxBoxes = 4096;
const packetSize = 188;

class Invalid extends Error {}
class Unsupported extends Error {}
function check(value: unknown): asserts value {
	if (!value) throw new Invalid();
}
function slice({ file, start, end }: MediaSlice, limit: number) {
	check(
		[file.size, start, end].every(Number.isSafeInteger) &&
			start >= 0 &&
			start < end &&
			end <= file.size,
	);
	if (end - start > limit) throw new Unsupported();
	const part = file.slice(start, end);
	check(part.size === end - start);
	return part;
}
async function read(part: Blob, signal: AbortSignal) {
	signal.throwIfAborted();
	const bytes = await part.arrayBuffer();
	signal.throwIfAborted();
	check(bytes.byteLength === part.size);
	return new DataView(bytes);
}

type Box = { type: string; start: number; end: number };
function header(
	data: DataView,
	offset: number,
	limit: number,
	tail = false,
): Box {
	const remaining = limit - offset;
	check(remaining >= 8);
	const type = String.fromCharCode(
		data.getUint8(offset + 4),
		data.getUint8(offset + 5),
		data.getUint8(offset + 6),
		data.getUint8(offset + 7),
	);
	const word = data.getUint32(offset);
	let size = word;
	if (word === 1) {
		check(remaining >= 16);
		const large = data.getBigUint64(offset + 8);
		check(large <= BigInt(remaining));
		size = Number(large);
	} else if (word === 0) {
		check(tail && type === "mdat");
		size = remaining;
	}
	const n = word === 1 ? 16 : 8;
	check(size >= n && size <= remaining);
	return { type, start: offset + n, end: offset + size };
}

// Traverse only the relevant container levels. Budget both the number of
// boxes and the amount of metadata, independently of media payload size.
function reader(data: DataView, budget: { boxes: number }) {
	function boxes(
		parent: Box = { type: "file", start: 0, end: data.byteLength },
		skip = 0,
	) {
		const children: Box[] = [];
		for (let at = parent.start + skip; at < parent.end; ) {
			if (++budget.boxes > maxBoxes) throw new Unsupported();
			const box = header(data, at, parent.end);
			if (
				["pssh", "senc", "enca", "encv", "rmra", "rdrf", "sinf"].includes(
					box.type,
				)
			)
				throw new Unsupported();
			children.push(box);
			at = box.end;
		}
		return children;
	}
	function word(box: Box, n = 0) {
		check(box.start + n + 4 <= box.end);
		return data.getUint32(box.start + n);
	}
	return { boxes, word };
}

function one(boxes: Box[], name: string) {
	const matches = boxes.filter((b) => b.type === name);
	check(matches.length === 1 && matches[0]);
	return matches[0];
}

function initTracks(data: DataView, budget: { boxes: number }) {
	const { boxes, word } = reader(data, budget);
	const top = boxes();
	const ftyp = one(top, "ftyp");
	const moov = one(top, "moov");
	check(
		ftyp.end - ftyp.start >= 8 &&
			ftyp.end <= moov.start &&
			!top.some((b) => b.type === "moof" || b.type === "mdat"),
	);
	const movie = boxes(moov);
	word(one(movie, "mvhd"), 4);
	const tracks = new Map<number, Kind>();
	for (const track of movie.filter((b) => b.type === "trak")) {
		const fields = boxes(track);
		const tkhd = one(fields, "tkhd");
		const version = word(tkhd) >>> 24;
		check(version <= 1);
		const id = word(tkhd, version === 1 ? 20 : 12);
		check(id > 0 && !tracks.has(id));
		const mdia = boxes(one(fields, "mdia"));
		const kind = word(one(mdia, "hdlr"), 8);
		// Only local video (vide) and audio (soun) sample entries are accepted.
		if (kind !== 0x76696465 && kind !== 0x736f756e) throw new Unsupported();
		const minf = boxes(one(mdia, "minf"));
		const dref = one(boxes(one(minf, "dinf")), "dref");
		const refs = boxes(dref, 8);
		check(refs.length > 0 && refs.length === word(dref, 4));
		for (const ref of refs) {
			if (ref.type !== "url " || ref.end - ref.start !== 4 || word(ref) !== 1)
				throw new Unsupported();
		}
		const stsd = one(boxes(one(minf, "stbl")), "stsd");
		const entries = boxes(stsd, 8);
		check(entries.length > 0 && word(stsd, 4) === entries.length);
		for (const entry of entries) {
			const index = word(entry, 4) & 0xffff;
			check(index > 0 && index <= refs.length);
		}
		tracks.set(id, kind === 0x76696465 ? "video/mp4" : "audio/mp4");
	}
	check(tracks.size);
	const defaults = new Map<number, number>();
	for (const trex of boxes(one(movie, "mvex")).filter(
		(b) => b.type === "trex",
	)) {
		const id = word(trex, 4);
		check(tracks.has(id) && !defaults.has(id));
		check(trex.end - trex.start === 24);
		defaults.set(id, word(trex, 16));
	}
	check(defaults.size === tracks.size);
	return { tracks, defaults };
}

type Tracks = ReturnType<typeof initTracks>;
function fragment(
	data: DataView,
	init: Tracks,
	budget: { boxes: number },
	moofOffset: number,
) {
	const { boxes, word } = reader(data, budget);
	const parts = boxes();
	word(one(parts, "mfhd"), 4);
	const spans: { start: number; end: number }[] = [];
	let priorEnd = moofOffset,
		video = false,
		count = 0;
	for (const traf of parts.filter((b) => b.type === "traf")) {
		const fields = boxes(traf);
		const tfhd = one(fields, "tfhd");
		const flags = word(tfhd) & 0xffffff;
		const id = word(tfhd, 4);
		check(init.tracks.has(id));
		video ||= init.tracks.get(id) === "video/mp4";
		// Only offsets interpretable within the locally assembled init+media blob.
		let base = flags & 0x020000 ? moofOffset : priorEnd;
		if (flags & 1) {
			check(tfhd.end - tfhd.start >= 16);
			const absolute = data.getBigUint64(tfhd.start + 8);
			if (absolute > BigInt(mediaLimit + metadataLimit))
				throw new Unsupported();
			base = Number(absolute);
		}
		let cursor = base;
		let n = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0) + (flags & 8 ? 4 : 0);
		const defaultSize = flags & 16 ? word(tfhd, n) : init.defaults.get(id);
		n += (flags & 16 ? 4 : 0) + (flags & 32 ? 4 : 0);
		check(n === tfhd.end - tfhd.start);
		const runs = fields.filter((b) => b.type === "trun");
		check(runs.length);
		for (const run of runs) {
			const mask = word(run) & 0xffffff;
			const samples = word(run, 4);
			count += samples;
			if (count > 100_000) throw new Unsupported();
			const prefix = 8 + (mask & 1 ? 4 : 0) + (mask & 4 ? 4 : 0);
			const stride =
				(mask & 256 ? 4 : 0) +
				(mask & 512 ? 4 : 0) +
				(mask & 1024 ? 4 : 0) +
				(mask & 2048 ? 4 : 0);
			check(prefix + samples * stride === run.end - run.start);
			if (mask & 1) cursor = base + data.getInt32(run.start + 8);
			let length = 0;
			if (mask & 512) {
				for (let i = 0; i < samples; i++)
					length += word(run, prefix + i * stride + (mask & 256 ? 4 : 0));
			} else {
				check(defaultSize);
				length += samples * defaultSize;
			}
			check(length > 0);
			spans.push({ start: cursor, end: cursor + length });
			cursor += length;
		}
		priorEnd = cursor;
	}
	check(spans.length);
	return { spans: spans.sort((a, b) => a.start - b.start), video };
}

async function fragmented(
	init: Blob,
	media: Blob,
	tail: boolean,
	signal: AbortSignal,
): Promise<Kind> {
	const budget = { boxes: 0 };
	const tracks = initTracks(await read(init, signal), budget);
	let metadata = 0,
		expected: ReturnType<typeof fragment>["spans"] = [],
		found = false,
		video = false;
	for (let pos = 0; pos < media.size; ) {
		if (++budget.boxes > maxBoxes) throw new Unsupported();
		const data = await read(media.slice(pos, pos + 16), signal);
		const box = header(data, 0, media.size - pos, tail);
		const bytes = box.end - box.start;
		if (box.type === "moof") {
			check(!expected.length);
			metadata += bytes;
			if (metadata > metadataLimit) throw new Unsupported();
			const info = fragment(
				await read(media.slice(pos + box.start, pos + box.end), signal),
				tracks,
				budget,
				init.size + pos,
			);
			expected = info.spans;
			video ||= info.video;
		} else if (box.type === "mdat") {
			check(expected.length > 0);
			let first = init.size + pos + box.start;
			for (const span of expected) {
				check(span.start >= first && span.end <= init.size + pos + box.end);
				first = span.end;
			}
			found = true;
			expected = [];
		} else if (
			![
				"styp",
				"sidx",
				"emsg",
				"prft",
				"free",
				"skip",
				"mfra",
				"ssix",
			].includes(box.type)
		) {
			if (box.type === "moov" || box.type === "ftyp") throw new Invalid();
			throw new Unsupported();
		}
		pos += box.end;
	}
	check(found && !expected.length);
	return video ? "video/mp4" : "audio/mp4";
}

async function transport(media: Blob, name: string, signal: AbortSignal) {
	// Inspect every packet, not just the sync byte at the head of a large file.
	const chunk = packetSize * 2048;
	const evidence = transportRole();
	for (let at = 0; at < media.size; at += chunk) {
		const data = await read(media.slice(at, at + chunk), signal);
		if (!at && data.getUint8(0) !== 0x47 && !/\.(?:ts|m2ts)$/iu.test(name))
			throw new Unsupported();
		check(data.byteLength % packetSize === 0);
		for (let i = 0; i < data.byteLength; i += packetSize) {
			check(data.getUint8(i) === 0x47 && !(data.getUint8(i + 1) & 0x80));
			if (data.getUint8(i + 3) & 0xc0) throw new Unsupported();
			const mode = (data.getUint8(i + 3) >>> 4) & 3;
			check(mode);
			if (mode === 2) check(data.getUint8(i + 4) === 183);
			if (mode === 3) check(data.getUint8(i + 4) <= 182);
			evidence.packet(data, i);
		}
	}
	const role = evidence.result();
	if (role === "unspecified") throw new Unsupported();
	return role;
}

async function examine(
	init: MediaSlice | null,
	media: MediaSlice,
	signal: AbortSignal,
	role: TrackKind,
): Promise<Segment> {
	signal.throwIfAborted();
	if (role === "text") throw new Unsupported();
	const part = slice(media, mediaLimit);
	if (!init) {
		const measured = await transport(part, media.file.name, signal);
		check(role === "unspecified" || role === measured);
		return { kind: "video/mp2t", measured, parts: [part] };
	}
	if (init.file === media.file)
		check(init.end <= media.start || media.end <= init.start);
	const first = slice(init, metadataLimit);
	const kind = await fragmented(
		first,
		part,
		media.end === media.file.size,
		signal,
	);
	if (role === "video") check(kind === "video/mp4");
	if (role === "audio") check(kind === "audio/mp4");
	return {
		kind,
		measured: kind === "audio/mp4" ? "audio" : "video",
		parts: [first, part],
	};
}

/** Structural sample-bound and transport checks only. A valid result
 * establishes neither decoding success nor playback continuity. */
export async function inspectSegment(
	init: MediaSlice | null,
	media: MediaSlice,
	signal: AbortSignal,
	role: TrackKind = "unspecified",
): Promise<Inspection> {
	try {
		return (await examine(init, media, signal, role)).measured;
	} catch (error) {
		signal.throwIfAborted();
		return error instanceof Invalid ? "invalid" : "unsupported";
	}
}

function firstFrame(video: HTMLVideoElement): Decode {
	if (!video.videoWidth || !video.videoHeight || video.readyState < 2)
		return "failed";
	if (typeof VideoFrame === "function") {
		const frame = new VideoFrame(video);
		try {
			return Number.isFinite(frame.timestamp) &&
				frame.displayWidth > 0 &&
				frame.displayHeight > 0
				? "decoded"
				: "failed";
		} finally {
			frame.close();
		}
	}
	const ctx = document.createElement("canvas").getContext("2d");
	if (!ctx) return "unavailable";
	ctx.drawImage(video, 0, 0, 1, 1);
	return ctx.getImageData(0, 0, 1, 1).data[3] === 255 ? "decoded" : "failed";
}

export async function decodeSegment(
	init: MediaSlice | null,
	media: MediaSlice,
	signal: AbortSignal,
	role: TrackKind = "unspecified",
): Promise<Decode> {
	let segment: Segment;
	try {
		segment = await examine(init, media, signal, role);
	} catch (error) {
		signal.throwIfAborted();
		return error instanceof Unsupported ? "unavailable" : "failed";
	}
	signal.throwIfAborted();
	const { kind, parts } = segment;
	if (
		typeof document === "undefined" ||
		typeof URL.createObjectURL !== "function"
	)
		return "unavailable";
	const video = document.createElement("video");
	if (!video.canPlayType(kind)) return "unavailable";
	let url: string;
	try {
		url = URL.createObjectURL(new Blob(parts, { type: kind }));
	} catch {
		return "unavailable";
	}
	const listeners = new AbortController();
	try {
		return await new Promise<Decode>((resolve, reject) => {
			const timeout = window.setTimeout(() => finish("failed"), 8000);
			function finish(value: Decode) {
				window.clearTimeout(timeout);
				if (signal.aborted) reject(signal.reason);
				else resolve(value);
			}
			function ready(event: Event) {
				if (
					signal.aborted ||
					video.error ||
					video.currentSrc !== url ||
					video.src !== url ||
					video.srcObject
				)
					return finish("failed");
				if (video.readyState < 2) return;
				if (video.videoWidth && video.videoHeight) {
					if (segment.measured !== "video") return finish("failed");
					try {
						finish(firstFrame(video));
					} catch {
						finish("failed");
					}
				} else if (
					event.type === "canplay" &&
					video.readyState >= 3 &&
					segment.measured === "audio" &&
					(kind === "audio/mp4" ||
						(kind === "video/mp2t" &&
							((
								video as HTMLVideoElement & { audioTracks?: { length: number } }
							).audioTracks?.length ?? 0) > 0))
				)
					finish("decoded");
			}
			const options = { signal: listeners.signal };
			signal.addEventListener("abort", () => finish("failed"), options);
			video.addEventListener(
				"error",
				() => finish(video.error?.code === 4 ? "unavailable" : "failed"),
				options,
			);
			video.addEventListener("encrypted", () => finish("unavailable"), options);
			video.addEventListener("loadeddata", ready, options);
			video.addEventListener("canplay", ready, options);
			try {
				video.muted = true;
				video.preload = "auto";
				video.playsInline = true;
				video.src = url;
				video.load();
			} catch {
				finish("failed");
			}
		});
	} finally {
		listeners.abort();
		try {
			video.removeAttribute("src");
			video.load();
		} finally {
			URL.revokeObjectURL(url);
		}
	}
}
