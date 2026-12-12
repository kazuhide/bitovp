import "server-only";

import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

const safeId = z.uuid();
const MAX_THUMBNAIL_BYTES = 512 * 1024;

function evidenceRoot() {
	return (
		process.env.VOD_INPUT_PREVIEW_DIR ??
		join(tmpdir(), "bitovp-vod-input-previews")
	);
}

function jpegDimensions(bytes: Buffer): Omit<FileQcThumbnail, "bytes"> | null {
	if (
		bytes.length < 8 ||
		bytes.readUInt16BE(0) !== 0xffd8 ||
		bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
	)
		return null;
	let cursor = 2;
	while (cursor + 4 <= bytes.length) {
		if (bytes[cursor] !== 0xff) return null;
		const marker = bytes[cursor + 1];
		if (marker === 0xff) {
			cursor++;
			continue;
		}
		if (marker === 0xda || marker === 0xd9) return null;
		const length = bytes.readUInt16BE(cursor + 2);
		if (length < 2 || cursor + 2 + length > bytes.length) return null;
		if (marker === 0xc0 || marker === 0xc2) {
			if (length < 8 || bytes[cursor + 4] !== 8) return null;
			const height = bytes.readUInt16BE(cursor + 5);
			const width = bytes.readUInt16BE(cursor + 7);
			const channels = bytes[cursor + 9];
			return width > 0 &&
				width <= 640 &&
				height > 0 &&
				height <= 8192 &&
				(channels === 1 || channels === 3)
				? { width, height, channels }
				: null;
		}
		cursor += 2 + length;
	}
	return null;
}

export type FileQcThumbnail = {
	bytes: Buffer;
	width: number;
	height: number;
	channels: 1 | 3;
};

/** The caller first resolves a finding through the organization-scoped database. */
export async function readFileQcThumbnail(
	organizationId: string,
	jobId: string,
	findingId: string,
	evidenceThumbnailKey: string,
): Promise<FileQcThumbnail | null> {
	const [leaseToken, basename, extra] = evidenceThumbnailKey.split("/");
	if (
		!leaseToken ||
		!safeId.safeParse(leaseToken).success ||
		basename !== `${findingId}.jpg` ||
		extra !== undefined ||
		![organizationId, jobId, findingId].every(
			(id) => safeId.safeParse(id).success,
		)
	)
		return null;
	const configured = evidenceRoot();
	if (!isAbsolute(configured)) return null;
	try {
		// The configured root may be a mounted volume. Every child path must be
		// the exact lease directory and file that the worker recorded.
		const root = await realpath(/* turbopackIgnore: true */ configured);
		const path = join(
			root,
			"file-qc",
			organizationId,
			jobId,
			leaseToken,
			basename,
		);
		const directory = dirname(path);
		if ((await realpath(/* turbopackIgnore: true */ directory)) !== directory)
			return null;
		const file = await open(
			/* turbopackIgnore: true */ path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const stat = await file.stat();
			if (
				!stat.isFile() ||
				stat.nlink !== 1 ||
				(process.getuid && stat.uid !== process.getuid()) ||
				stat.size < 8 ||
				stat.size > MAX_THUMBNAIL_BYTES ||
				(await realpath(/* turbopackIgnore: true */ path)) !== path
			)
				return null;
			const bytes = Buffer.alloc(stat.size);
			let offset = 0;
			while (offset < bytes.length) {
				const read = await file.read(
					bytes,
					offset,
					bytes.length - offset,
					offset,
				);
				if (read.bytesRead === 0) return null;
				offset += read.bytesRead;
			}
			if ((await file.stat()).size !== bytes.length) return null;
			const dimensions = jpegDimensions(bytes);
			return dimensions ? { bytes, ...dimensions } : null;
		} finally {
			await file.close();
		}
	} catch {
		return null;
	}
}
