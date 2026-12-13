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
			name: bytes.toString("ascii", i + 4, i + 8),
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

function videoMetadata(moov: Buffer) {
	const trak = one(moov, "trak");
	const mdia = one(trak, "mdia");
	if (one(mdia, "hdlr").toString("ascii", 8, 12) !== "vide") return fail();
	const mdhd = one(mdia, "mdhd");
	const timescale = mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12);
	const stsd = one(one(one(mdia, "minf"), "stbl"), "stsd");
	if (stsd.readUInt32BE(4) !== 1) return fail();
	const avc = one(stsd.subarray(8), "avc1");
	const width = avc.readUInt16BE(24);
	const height = avc.readUInt16BE(26);
	const config = one(avc.subarray(78), "avcC");
	if (!width || !height || !timescale || config[0] !== 1 || config.length < 7)
		return fail();
	return {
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

function validatePart(bytes: Buffer, start: number) {
	const list = boxes(bytes);
	if (
		list.length !== 2 ||
		list[0]?.name !== "moof" ||
		list[1]?.name !== "mdat" ||
		!list[1].data.length
	)
		return fail();
	const traf = one(list[0].data, "traf");
	const tfhd = one(traf, "tfhd");
	// Relocatable fragment, no absolute base-data-offset.
	if ((tfhd.readUInt32BE(0) & 0x20001) !== 0x20000) return fail();
	const tfdt = one(traf, "tfdt");
	if (tfdt[0] !== 0 && tfdt[0] !== 1) return fail();
	const time =
		tfdt[0] === 1 ? tfdt.readBigUInt64BE(4) : BigInt(tfdt.readUInt32BE(4));
	if (time !== BigInt(start) || !one(traf, "trun").readUInt32BE(4))
		return fail();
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
				header.toString("ascii", 4, 8) !== name ||
				offset + size > MAX_BYTES
			)
				return fail();
			offset += size;
		}
		const initialization = await readAt(file, 0, offset);
		const metadata = videoMetadata(one(initialization, "moov"));
		const parts: PackagePart[] = [];
		const hash = createHash("sha256").update(initialization);
		let duration = 0,
			bandwidth = 0;
		for (const item of segmentIndex(
			one(initialization, "sidx"),
			metadata.timescale,
		)) {
			const bytes = await readAt(file, offset, item.size);
			validatePart(bytes, duration);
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
