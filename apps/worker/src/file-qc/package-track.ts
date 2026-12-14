import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_PARTS = 10_000;
const fail = (): never => {
	throw new Error(
		"Expected one closed, indexed AVC fragmented MP4 video track",
	);
};

type Box = { name: string; start: number; end: number; data: Buffer };
function boxes(bytes: Buffer): Box[] {
	const list: Box[] = [];
	for (let i = 0; i < bytes.length; ) {
		if (list.length >= 4096 || i + 8 > bytes.length) return fail();
		const length = bytes.readUInt32BE(i);
		const end = i + length;
		if (length < 8 || end > bytes.length) return fail();
		list.push({
			name: bytes.toString("latin1", i + 4, i + 8),
			start: i,
			end,
			data: bytes.subarray(i + 8, end),
		});
		i = end;
	}
	return list;
}

function one(bytes: Buffer, name: string) {
	const entries = boxes(bytes).filter((b) => b.name === name);
	if (entries.length !== 1 || !entries[0]) return fail();
	return entries[0].data;
}

// The same initialization bytes serve HLS and DASH. Require an ISO6+ file
// and an empty movie timeline before copying any header to the destination.
function requireCompatibleBrand(data: Buffer) {
	if (data.length < 12 || data.length % 4 !== 0) return fail();
	for (let i = 0; i < data.length; i += 4) {
		if (i !== 4 && /^iso[6-9]$/.test(data.toString("latin1", i, i + 4))) return;
	}
	return fail();
}
const IDENTITY_MATRIX = Buffer.from(
	"000100000000000000000000000000000001000000000000000000000000000040000000",
	"hex",
);

function requirePresentationHeader(header: Buffer, kind: "mvhd" | "tkhd") {
	const version = header[0];
	if (version !== 0 && version !== 1) return fail();
	const length = kind === "tkhd" ? 84 : 100;
	if (header.length !== length + 12 * version) return fail();
	// Movie and track transforms both affect the displayed orientation.
	// The matrix follows the version-dependent timestamp/duration fields.
	const matrixAt = (kind === "tkhd" ? 40 : 36) + 12 * version;
	if (
		!header
			.subarray(matrixAt, matrixAt + IDENTITY_MATRIX.length)
			.equals(IDENTITY_MATRIX)
	)
		return fail();
	const offset = (kind === "tkhd" ? 20 : 16) + 8 * version;
	if (
		version === 1
			? header.readBigUInt64BE(offset) !== 0n
			: header.readUInt32BE(offset) !== 0
	)
		return fail();
}

function videoMetadata(moov: Buffer) {
	const movie = boxes(moov);
	if (
		movie.findIndex((b) => b.name === "mvex") <=
		movie.findIndex((b) => b.name === "trak")
	)
		return fail();
	const mvhd = one(moov, "mvhd");
	requirePresentationHeader(mvhd, "mvhd");
	if (!mvhd.readUInt32BE(mvhd[0] === 1 ? 20 : 12)) return fail();

	const trak = one(moov, "trak");
	// Preserve a zero-origin decode and presentation clock on every player.
	if (boxes(trak).some((entry) => entry.name === "edts")) return fail();
	const tkhd = one(trak, "tkhd");
	requirePresentationHeader(tkhd, "tkhd");
	const trackId = tkhd.readUInt32BE(tkhd[0] === 1 ? 20 : 12);
	const trex = one(one(moov, "mvex"), "trex");
	if (
		!trackId ||
		trex.length !== 24 ||
		trex.readUInt32BE(0) !== 0 ||
		trex.readUInt32BE(4) !== trackId ||
		trex.readUInt32BE(8) !== 1
	)
		return fail();
	const defaults = {
		trackId,
		duration: trex.readUInt32BE(12),
		size: trex.readUInt32BE(16),
		flags: trex.readUInt32BE(20),
	};
	const mdia = one(trak, "mdia");
	if (one(mdia, "hdlr").toString("latin1", 8, 12) !== "vide") return fail();
	const mdhd = one(mdia, "mdhd");
	const timescale = mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12);
	if (mdhd[0] !== 0 && mdhd[0] !== 1) return fail();
	const minf = one(mdia, "minf");
	// This profile accepts only self-contained media with one data reference.
	const dref = one(one(minf, "dinf"), "dref");
	if (
		dref.length !== 20 ||
		dref.readUInt32BE(4) !== 1 ||
		one(dref.subarray(8), "url ").readUInt32BE(0) !== 1
	)
		return fail();
	const stbl = one(minf, "stbl");
	const stsz = one(stbl, "stsz");
	if (
		stsz.length !== 12 ||
		stsz.readUInt32BE(8) !== 0 ||
		boxes(stbl).some((b) => b.name === "stz2")
	)
		return fail();
	for (const name of ["stts", "stsc"]) {
		const table = one(stbl, name);
		if (table.length !== 8 || table.readUInt32BE(4) !== 0) return fail();
	}
	const offsets = boxes(stbl).filter(
		(b) => b.name === "stco" || b.name === "co64",
	);
	if (
		offsets.length !== 1 ||
		offsets[0]?.data.length !== 8 ||
		offsets[0].data.readUInt32BE(4) !== 0
	)
		return fail();
	const stsd = one(stbl, "stsd");
	if (stsd.readUInt32BE(4) !== 1) return fail();
	const avc = one(stsd.subarray(8), "avc1");
	if (avc.readUInt16BE(6) !== 1) return fail();
	const width = avc.readUInt16BE(24);
	const height = avc.readUInt16BE(26);
	// Do not advertise a scaled or rotated display track as the coded picture.
	if (
		tkhd.readUInt32BE(tkhd.length - 8) !== width * 65536 ||
		tkhd.readUInt32BE(tkhd.length - 4) !== height * 65536
	)
		return fail();
	const config = one(avc.subarray(78), "avcC");
	requireParameterSets(config);
	if (
		!width ||
		!height ||
		!timescale ||
		config[0] !== 1 ||
		config.length < 7 ||
		(config.readUInt8(4) & 3) !== 3
	)
		return fail();
	return {
		defaults,
		width,
		height,
		timescale,
		codec: `avc1.${config.toString("hex", 1, 4)}`,
	};
}

async function readAt(file: FileHandle, offset: number, length: number) {
	if (length < 1 || length > MAX_BYTES) return fail();
	const data = Buffer.alloc(length);
	for (let done = 0; done < length; ) {
		const { bytesRead } = await file.read(
			data,
			done,
			length - done,
			offset + done,
		);
		if (!bytesRead) return fail();
		done += bytesRead;
	}
	return data;
}

function segmentIndex(index: Buffer, timescale: number) {
	const v = index.readUInt8(0);
	if (v > 1 || index.readUInt32BE(8) !== timescale) return fail();
	const end = v === 1 ? 28 : 20;
	// Zero presentation origin, and the first moof immediately follows sidx.
	if (index.subarray(12, end).some((n) => n !== 0)) return fail();
	const count = index.readUInt16BE(end + 2);
	if (!count || count > MAX_PARTS || index.length !== end + 4 + 12 * count)
		return fail();
	return Array.from({ length: count }, (_, i) => {
		const pos = end + 4 + i * 12;
		const size = index.readUInt32BE(pos);
		const duration = index.readUInt32BE(pos + 4);
		const sap = index.readUInt32BE(pos + 8);
		if (
			size < 16 ||
			size > MAX_BYTES ||
			!duration ||
			duration > timescale * 60 ||
			(sap !== 0x80000000 && sap !== 0x90000000)
		)
			return fail();
		return { size, duration };
	});
}

type Defaults = {
	trackId: number;
	duration: number;
	size: number;
	flags: number;
};

function fragmentDefaults(tfhd: Buffer, defaults: Defaults) {
	const flags = tfhd.readUInt32BE(0);
	// Only relative addressing with an explicit default-base-is-moof.
	if ((flags & ~0x3a) !== 0x20000 || tfhd.readUInt32BE(4) !== defaults.trackId)
		return fail();
	let offset = 8;
	function field(mask: number, fallback: number) {
		if (!(flags & mask)) return fallback;
		const value = tfhd.readUInt32BE(offset);
		offset += 4;
		return value;
	}
	if (field(2, 1) !== 1) return fail();
	const duration = field(8, defaults.duration);
	const size = field(16, defaults.size);
	const sampleFlags = field(32, defaults.flags);
	if (offset !== tfhd.length) return fail();
	return { duration, size, flags: sampleFlags };
}

// Only a single out-of-band SPS/PPS pair with ids 0 is supported. An avc1
// segment must decode from the initialization bytes after an arbitrary seek.
function requireParameterSets(config: Buffer) {
	if (config.readUInt8(4) !== 0xff || config.readUInt8(5) !== 0xe1)
		return fail();
	const size = config.readUInt16BE(6);
	const p = 8 + size;
	if (
		size < 5 ||
		config.readUInt8(8) !== 0x67 ||
		!config.subarray(9, 12).equals(config.subarray(1, 4)) ||
		// ue(v) == 0 is a single set bit.
		!(config.readUInt8(12) & 0x80) ||
		config.readUInt8(p) !== 1
	)
		return fail();
	const ppsSize = config.readUInt16BE(p + 1);
	const end = p + 3 + ppsSize;
	if (
		ppsSize < 2 ||
		end > config.length ||
		config.readUInt8(p + 3) !== 0x68 ||
		(config.readUInt8(p + 4) & 0xc0) !== 0xc0
	)
		return fail();
	// Allow only the high-profile extension with no additional parameter sets.
	if (
		end !== config.length &&
		(end + 4 !== config.length || config.readUInt8(end + 3) !== 0)
	)
		return fail();
}

function sliceHeader(data: Buffer, start: number, end: number) {
	let byte = 0,
		bits = 0,
		zeros = 0;
	function bit() {
		if (!bits) {
			if (start >= end) return fail();
			byte = data.readUInt8(start++);
			if (zeros === 2 && byte === 3) {
				if (start >= end) return fail();
				byte = data.readUInt8(start++);
				if (byte > 3) return fail();
				zeros = 0;
			}
			zeros = byte === 0 ? zeros + 1 : 0;
			bits = 8;
		}
		return (byte >> --bits) & 1;
	}
	function unsignedGolomb() {
		let prefix = 0;
		while (!bit()) if (++prefix > 24) return fail();
		let n = 1;
		for (let i = 0; i < prefix; i++) n = n * 2 + bit();
		return n - 1;
	}
	const firstMb = unsignedGolomb();
	const sliceType = unsignedGolomb();
	if (sliceType > 9 || unsignedGolomb() !== 0) return fail();
	return { firstMb, sliceType };
}

function checkAccessUnit(sample: Buffer, first: boolean) {
	let hasSlice = false;
	for (let offset = 0; offset < sample.length; ) {
		const length = sample.readUInt32BE(offset);
		offset += 4;
		const end = offset + length;
		if (length < 1 || end > sample.length) return fail();
		const header = sample.readUInt8(offset);
		const type = header & 31;
		if (header & 128) return fail();
		if (type === 1 || type === 5) {
			if (first && type !== 5) return fail();
			const { firstMb, sliceType } = sliceHeader(sample, offset + 1, end);
			if (!hasSlice && firstMb !== 0) return fail();
			if (type === 5 && (!(header & 96) || sliceType % 5 !== 2)) return fail();
			hasSlice = true;
		} else if (type !== 6 && type !== 9 && type !== 12) {
			// Reject in-band SPS/PPS updates everywhere, including non-IDR frames.
			return fail();
		}
		offset = end;
	}
	if (!hasSlice) return fail();
}

function validatePart(
	bytes: Buffer,
	start: number,
	duration: number,
	defaults: Defaults,
	sequence: number,
) {
	const list = boxes(bytes);
	if (list.length !== 2 || list[0]?.name !== "moof" || list[1]?.name !== "mdat")
		return fail();
	// Closed inputs start at sequence one. Each segment carries exactly
	// one movie fragment. Never accept missing, replayed or reordered headers.
	const fragment = list[0].data;
	const mfhd = one(fragment, "mfhd");
	if (
		boxes(fragment)[0]?.name !== "mfhd" ||
		mfhd.length !== 8 ||
		mfhd.readUInt32BE(0) !== 0 ||
		mfhd.readUInt32BE(4) !== sequence
	)
		return fail();
	const traf = one(fragment, "traf");
	const data = list[1].data;
	const base = fragmentDefaults(one(traf, "tfhd"), defaults);
	const tfdt = one(traf, "tfdt");
	if (
		(tfdt[0] !== 0 && tfdt[0] !== 1) ||
		tfdt.length !== 8 + 4 * tfdt[0] ||
		tfdt.readUIntBE(1, 3) !== 0
	)
		return fail();
	const time =
		tfdt[0] === 1 ? tfdt.readBigUInt64BE(4) : BigInt(tfdt.readUInt32BE(4));
	if (time !== BigInt(start)) return fail();

	const run = one(traf, "trun");
	const flags = run.readUInt32BE(0);
	const count = run.readUInt32BE(4);
	if (
		(flags & ~0x01000f04) !== 1 ||
		(flags & 4 && flags & 0x400) ||
		run.readInt32BE(8) !== list[1].start + 8 ||
		!count ||
		count > data.length / 5 ||
		count > duration
	)
		return fail();
	let pos = 12;
	function field(mask: number, fallback: number) {
		if (!(flags & mask)) return fallback;
		const value = run.readUInt32BE(pos);
		pos += 4;
		return value;
	}
	const firstFlags = field(4, base.flags);
	let offset = 0;
	let ticks = 0;
	for (let i = 0; i < count; i++) {
		const delta = field(0x100, base.duration);
		const size = field(0x200, base.size);
		const sampleFlags = field(0x400, i === 0 ? firstFlags : base.flags);
		if (
			field(0x800, 0) !== 0 ||
			!delta ||
			delta * count !== duration ||
			size < 5 ||
			offset + size > data.length
		)
			return fail();
		if (i === 0 && (sampleFlags & 0x03010000) !== 0x02000000) return fail();
		checkAccessUnit(data.subarray(offset, offset + size), i === 0);
		offset += size;
		ticks += delta;
	}
	if (pos !== run.length || offset !== data.length || ticks !== duration)
		return fail();
	return count;
}

export type PackagePart = {
	offset: number;
	size: number;
	sha256: string;
	duration: number;
};
const digest = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

/** Each leaf is an exact slice of the inspected source. No remux or URL resolution. */
export async function inspectPackageTrack(path: string) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const info = await file.stat();
		if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 24)
			return fail();
		let offset = 0;
		for (const name of ["ftyp", "moov", "sidx"]) {
			const header = await readAt(file, offset, 8);
			const size = header.readUInt32BE(0);
			if (
				size < 8 ||
				header.toString("latin1", 4, 8) !== name ||
				offset + size > MAX_BYTES
			)
				return fail();
			offset += size;
		}
		const initialization = await readAt(file, 0, offset);
		requireCompatibleBrand(one(initialization, "ftyp"));
		const { defaults, ...metadata } = videoMetadata(
			one(initialization, "moov"),
		);
		const sidx = one(initialization, "sidx");
		if (sidx.readUInt32BE(4) !== defaults.trackId) return fail();
		const parts: PackagePart[] = [];
		const hash = createHash("sha256").update(initialization);
		let frameCount = 0;
		let duration = 0,
			bandwidth = 0;
		for (const item of segmentIndex(sidx, metadata.timescale)) {
			const bytes = await readAt(file, offset, item.size);
			const count = validatePart(
				bytes,
				duration,
				item.duration,
				defaults,
				parts.length + 1,
			);
			if (
				frameCount &&
				BigInt(item.duration) * BigInt(frameCount) !==
					BigInt(duration) * BigInt(count)
			)
				return fail();
			frameCount += count;
			hash.update(bytes);
			parts.push({ ...item, offset, sha256: digest(bytes) });
			duration += item.duration;
			offset += item.size;
			bandwidth = Math.max(
				bandwidth,
				Math.ceil((item.size * 8 * metadata.timescale) / item.duration),
			);
		}
		if (offset !== info.size || !Number.isSafeInteger(bandwidth)) return fail();
		return {
			...metadata,
			path,
			parts,
			frameCount,
			duration,
			bandwidth,
			bytes: offset,
			sha256: hash.digest("hex"),
			init: {
				offset: 0,
				size: initialization.length,
				sha256: digest(initialization),
				duration: 0,
			},
		};
	} finally {
		await file.close();
	}
}

export type PackageTrack = Awaited<ReturnType<typeof inspectPackageTrack>>;
export async function readPackagePart(path: string, part: PackagePart) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		if (!(await file.stat()).isFile()) return fail();
		const bytes = await readAt(file, part.offset, part.size);
		if (digest(bytes) !== part.sha256)
			throw new Error("Package file changed after QC");
		return bytes;
	} finally {
		await file.close();
	}
}
