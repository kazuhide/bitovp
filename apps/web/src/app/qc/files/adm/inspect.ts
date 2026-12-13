import { type AdmAssignment, checkAdmCoverage } from "./coverage";
import {
	ascii,
	parseAssignments,
	parseAxml,
	parseFormat,
	Unavailable,
} from "./metadata";
import type { PcmSource } from "./pcm";

export type AdmIssue =
	| Unavailable["issue"]
	| "uids"
	| "references"
	| "channels";
export type AdmReport = {
	container: "RIFF" | "RF64" | "BW64" | null;
	channels: number | null;
	sampleRate: number | null;
	bitDepth: number | null;
	dataBytes: number | null;
	bytesRead: number;
	tracks: (AdmAssignment & { matched: boolean })[];
	issues: AdmIssue[];
	status: "matched" | "mismatch" | "unavailable";
};

const maxBytes = 2 * 1024 * 1024;
const maxChunks = 256;
const sentinel = 0xffffffff;

function safeSize(bytes: DataView, offset: number) {
	const size = Number(bytes.getBigUint64(offset, true));
	if (!Number.isSafeInteger(size)) throw new Unavailable("limit");
	return size;
}

type Chunk = { start: number; size: number };

/** Read only chunk headers and the PCM + ADM metadata selected below.
 * A matched report is an assignment cross-check, never an audio or ADM conformance verdict.
 * The initial scope excludes compressed XML and ds64 extension tables. */
export async function inspectAdm(
	file: Blob,
	signal?: AbortSignal,
): Promise<AdmReport> {
	return (await inspectAdmSource(file, signal)).report;
}

/** Keep the file handle and its validated offsets separate from the report.
 * Only a subsequent explicit waveform request reads any PCM bytes. */
export async function inspectAdmSource(
	file: Blob,
	signal?: AbortSignal,
): Promise<{ report: AdmReport; pcm?: PcmSource }> {
	const report: AdmReport = {
		container: null,
		channels: null,
		sampleRate: null,
		bitDepth: null,
		dataBytes: null,
		bytesRead: 0,
		tracks: [],
		issues: [],
		status: "unavailable",
	};
	async function read({ start, size }: Chunk) {
		signal?.throwIfAborted();
		if (size > file.size - start) throw new Unavailable("truncated");
		if (size > maxBytes - report.bytesRead) throw new Unavailable("limit");
		const bytes = await file.slice(start, start + size).arrayBuffer();
		signal?.throwIfAborted();
		report.bytesRead += bytes.byteLength;
		if (bytes.byteLength !== size) throw new Unavailable("truncated");
		return new DataView(bytes);
	}
	try {
		signal?.throwIfAborted();
		if (!Number.isSafeInteger(file.size)) throw new Unavailable("limit");
		const header = await read({ start: 0, size: 12 });
		const container = ascii(header, 0, 4);
		if (
			(container !== "RIFF" && container !== "RF64" && container !== "BW64") ||
			ascii(header, 8, 4) !== "WAVE"
		)
			throw new Unavailable("container");
		report.container = container;
		const extended = container !== "RIFF";
		const declaredSize = header.getUint32(4, true);
		if (
			declaredSize !== file.size - 8 &&
			!(extended && declaredSize === sentinel)
		)
			throw new Unavailable("truncated");
		let cursor = 12;
		let ds64: DataView | undefined;
		const chunks = new Map<string, Chunk>();
		let count = 0;
		while (cursor < file.size) {
			if (++count > maxChunks) throw new Unavailable("limit");
			const chunk = await read({ start: cursor, size: 8 });
			const key = ascii(chunk, 0, 4);
			if (count === 1 && extended && key !== "ds64")
				throw new Unavailable("container");
			let size = chunk.getUint32(4, true);
			if (size === sentinel) {
				if (key !== "data" || ds64 === undefined)
					throw new Unavailable("container");
				size = safeSize(ds64, 8);
			}
			const start = cursor + 8;
			if (size + (size % 2) > file.size - start)
				throw new Unavailable("truncated");
			cursor = start + size + (size % 2);
			if (key === "ds64") {
				if (!extended || count !== 1 || size !== 28)
					throw new Unavailable("container");
				const ds = await read({ start, size });
				if (ds.getUint32(24, true) !== 0) throw new Unavailable("container");
				if (declaredSize === sentinel && safeSize(ds, 0) !== file.size - 8)
					throw new Unavailable("truncated");
				ds64 = ds;
			} else if (key === "bxml" || key === "sxml") {
				throw new Unavailable("container");
			} else if (["fmt ", "data", "chna", "axml"].includes(key)) {
				if (chunks.has(key)) throw new Unavailable("duplicate");
				chunks.set(key, { start, size });
			}
		}
		if (extended && ds64 === undefined) throw new Unavailable("container");
		const fmt = chunks.get("fmt ");
		if (!fmt || fmt.size > 40) throw new Unavailable("format");
		const pcm = parseFormat(await read(fmt));
		Object.assign(report, pcm);
		const data = chunks.get("data");
		if (
			!data?.size ||
			data.start < fmt.start ||
			data.size % (pcm.channels * (pcm.bitDepth / 8))
		)
			throw new Unavailable("data");
		report.dataBytes = data.size;
		const chna = chunks.get("chna");
		const axml = chunks.get("axml");
		if (!chna) throw new Unavailable("chna");
		if (!axml) throw new Unavailable("axml");
		const assignments = parseAssignments(await read(chna));
		const xml = parseAxml(await read(axml), pcm);
		const result = checkAdmCoverage({
			channels: pcm.channels,
			...assignments,
			axml: xml,
		});
		return {
			report: {
				...report,
				...result,
				status: result.issues.length ? "mismatch" : "matched",
			},
			pcm: {
				...pcm,
				file,
				dataStart: data.start,
				frames: data.size / (pcm.channels * (pcm.bitDepth / 8)),
			},
		};
	} catch (error) {
		signal?.throwIfAborted();
		report.issues.push(error instanceof Unavailable ? error.issue : "read");
		return { report };
	}
}
