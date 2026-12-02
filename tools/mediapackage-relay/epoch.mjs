import { Transform } from "node:stream";

// ISO BMFF counts seconds from 1904-01-01; this value represents 1970-01-01.
const unixEpoch = 2_082_844_800;
const maxInitBytes = 1024 * 1024;
const padding = new Set(["free", "skip", "wide", "uuid"]);

function invalidInit(statusCode = 400) {
	return Object.assign(new Error("Invalid CMAF initialization segment"), {
		statusCode,
	});
}

function readBox(data, start, end) {
	const remaining = end - start;
	if (remaining < 8) throw invalidInit();
	const type = data.toString("latin1", start + 4, start + 8);
	let size = data.readUInt32BE(start);
	let header = 8;
	if (size === 1) {
		header = 16;
		if (remaining < header) throw invalidInit();
		const extended = data.readBigUInt64BE(start + 8);
		if (extended > BigInt(remaining)) throw invalidInit();
		size = Number(extended);
	} else if (size === 0) {
		size = remaining;
	}
	if (size < header || size > remaining) throw invalidInit();
	return { type, payload: start + header, end: start + size };
}

function normalizeInit(data) {
	let movieSeen = false;
	let field;
	let version;
	for (let cursor = 0; cursor < data.length; ) {
		const box = readBox(data, cursor, data.length);
		cursor = box.end;
		if (box.type !== "moov") continue;
		if (movieSeen) throw invalidInit();
		movieSeen = true;
		for (let child = box.payload; child < box.end; ) {
			const entry = readBox(data, child, box.end);
			child = entry.end;
			if (entry.type !== "mvhd") continue;
			if (field !== undefined) throw invalidInit();
			version = data[entry.payload];
			// The fixed movie header payload is 100 bytes in v0 and 112 in v1.
			if (
				(version !== 0 && version !== 1) ||
				entry.end - entry.payload < (version === 1 ? 112 : 100)
			)
				throw invalidInit();
			field = entry.payload + 4;
		}
	}
	if (field === undefined) throw invalidInit();
	if (version === 1) {
		if (data.readBigUInt64BE(field) !== 0n) return false;
		data.writeBigUInt64BE(BigInt(unixEpoch), field);
	} else {
		if (data.readUInt32BE(field) !== 0) return false;
		data.writeUInt32BE(unixEpoch, field);
	}
	return true;
}

export class MovieCreationTimeTransform extends Transform {
	adjusted = false;
	#media = false;
	#init;
	#initBytes = 0;
	#header = Buffer.alloc(16);
	#headerBytes = 0;
	#paddingRemaining = 0n;

	#appendInit(chunk) {
		const total = this.#initBytes + chunk.length;
		if (total > maxInitBytes) throw invalidInit(413);
		if (total > this.#init.length) {
			const capacity = Math.min(
				maxInitBytes,
				Math.max(1024, this.#init.length * 2, total),
			);
			const buffer = Buffer.allocUnsafe(capacity);
			this.#init.copy(buffer, 0, 0, this.#initBytes);
			this.#init = buffer;
		}
		chunk.copy(this.#init, this.#initBytes);
		this.#initBytes = total;
	}

	_transform(chunk, _encoding, callback) {
		try {
			if (
				!this.#media &&
				!this.#init &&
				!this.#headerBytes &&
				!this.#paddingRemaining &&
				chunk.length >= 8
			) {
				const first = chunk.toString("latin1", 4, 8);
				this.#media =
					first !== "ftyp" && first !== "moov" && !padding.has(first);
			}
			if (this.#media) {
				callback(null, chunk);
				return;
			}
			while (chunk.length > 0) {
				if (this.#init) {
					this.#appendInit(chunk);
					break;
				}
				if (this.#paddingRemaining) {
					const take =
						this.#paddingRemaining < BigInt(chunk.length)
							? Number(this.#paddingRemaining)
							: chunk.length;
					this.push(chunk.subarray(0, take));
					this.#paddingRemaining -= BigInt(take);
					chunk = chunk.subarray(take);
					continue;
				}
				const needed = this.#headerBytes < 8 ? 8 : 16;
				const used = chunk.copy(
					this.#header,
					this.#headerBytes,
					0,
					needed - this.#headerBytes,
				);
				this.#headerBytes += used;
				chunk = chunk.subarray(used);
				if (this.#headerBytes < needed) break;
				const type = this.#header.toString("latin1", 4, 8);
				if (type === "ftyp" || type === "moov") {
					this.#init = Buffer.alloc(0);
					this.#appendInit(this.#header.subarray(0, this.#headerBytes));
					this.#headerBytes = 0;
					continue;
				}
				let size = BigInt(this.#header.readUInt32BE());
				if (padding.has(type) && size === 1n) {
					if (this.#headerBytes < 16) continue;
					size = this.#header.readBigUInt64BE(8);
					if (size < 16n) throw invalidInit();
				}
				if (padding.has(type) && size !== 0n) {
					this.#paddingRemaining = size - BigInt(this.#headerBytes);
					if (this.#paddingRemaining < 0n) throw invalidInit();
				} else {
					this.#media = true;
				}
				this.push(Buffer.from(this.#header.subarray(0, this.#headerBytes)));
				this.#headerBytes = 0;
				if (this.#media) {
					if (chunk.length) this.push(chunk);
					break;
				}
			}
			callback();
		} catch (error) {
			callback(error);
		}
	}

	_flush(callback) {
		try {
			if (this.#headerBytes || this.#paddingRemaining) throw invalidInit();
			if (this.#init) {
				const data = this.#init.subarray(0, this.#initBytes);
				this.adjusted = normalizeInit(data);
				this.push(data);
			}
			callback();
		} catch (error) {
			callback(error);
		}
	}
}
