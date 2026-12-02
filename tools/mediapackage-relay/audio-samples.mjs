import { Transform } from "node:stream";
import { readBox } from "./epoch.mjs";

const metadataLimit = 1024 * 1024;
const sampleLimit = 65_536;
const preamble = new Set(["styp", "free", "skip", "emsg", "prft", "uuid"]);

function invalid(statusCode = 400) {
	return Object.assign(new Error("Invalid CMAF audio fragment metadata"), {
		statusCode,
	});
}

function children(data, parent, allowed) {
	const result = new Map();
	for (let pos = parent.payload; pos < parent.end; ) {
		const box = readBox(data, pos, parent.end);
		// Other configurations can carry their own data offsets (e.g. encrypted
		// samples or additional runs). Forward those configurations unchanged.
		if (!allowed.includes(box.type) || result.has(box.type)) return null;
		result.set(box.type, { ...box, start: pos });
		pos = box.end;
	}
	return result;
}

function compactRun(data, start, end) {
	const movie = { ...readBox(data, start, end), start };
	const traf = children(data, movie, ["mfhd", "traf"])?.get("traf");
	if (!traf) return null;
	const parts = children(data, traf, ["tfhd", "tfdt", "trun"]);
	const tfhd = parts?.get("tfhd");
	const run = parts?.get("trun");
	if (!tfhd || !run) return null;
	if (tfhd.end - tfhd.payload < 8 || run.end - run.payload < 8) throw invalid();
	const trackFlags = data.readUInt32BE(tfhd.payload);
	const versionFlags = data.readUInt32BE(run.payload);
	const flags = versionFlags & 0xffffff;
	// An explicit sample size, absent tfhd default, or different addressing
	// mode requires no conversion on this native encoder path.
	if (
		(trackFlags & 0x020010) !== 0x020010 ||
		(trackFlags & ~0x02003a) !== 0 ||
		flags & 0x200 ||
		!(flags & 1) ||
		(flags & ~0xf05) !== 0 ||
		versionFlags >>> 24 > 1
	)
		return null;
	const defaultPos =
		tfhd.payload + 8 + (trackFlags & 2 ? 4 : 0) + (trackFlags & 8 ? 4 : 0);
	if (defaultPos + 4 + (trackFlags & 0x20 ? 4 : 0) !== tfhd.end)
		throw invalid();
	const size = data.readUInt32BE(defaultPos);
	const count = data.readUInt32BE(run.payload + 4);
	if (!size || !count) return null;
	if (count > sampleLimit) throw invalid(413);
	const entries = run.payload + 12 + (flags & 4 ? 4 : 0);
	const durationBytes = flags & 0x100 ? 4 : 0;
	const trailingBytes = (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
	if (entries + count * (durationBytes + trailingBytes) !== run.end)
		throw invalid();
	const offset = data.readInt32BE(run.payload + 8);
	if (offset < movie.end - movie.start + 8) return null;
	return {
		movie,
		traf,
		run,
		flags: versionFlags,
		entries,
		offset,
		size,
		count,
		durationBytes,
		trailingBytes,
	};
}

function insertSampleSizes(input, layout) {
	const {
		movie,
		traf,
		run,
		flags,
		entries,
		offset,
		size,
		count,
		durationBytes,
		trailingBytes,
	} = layout;
	const growth = count * 4;
	if (input.length + growth > metadataLimit || offset + growth > 0x7fffffff)
		throw invalid(413);
	const output = Buffer.allocUnsafe(input.length + growth);
	input.copy(output, 0, 0, entries);
	let from = entries;
	let to = entries;
	for (let i = 0; i < count; i++) {
		to += input.copy(output, to, from, from + durationBytes);
		from += durationBytes;
		output.writeUInt32BE(size, to);
		to += 4;
		to += input.copy(output, to, from, from + trailingBytes);
		from += trailingBytes;
	}
	input.copy(output, to, from);
	for (const box of [movie, traf, run]) {
		const original = input.readUInt32BE(box.start);
		const length = box.end - box.start + growth;
		if (original === 1) output.writeBigUInt64BE(BigInt(length), box.start + 8);
		else if (original !== 0) output.writeUInt32BE(length, box.start);
	}
	output.writeUInt32BE(flags | 0x200, run.payload);
	output.writeInt32BE(offset + growth, run.payload + 8);
	return output;
}

// Buffer only the object preamble, one moof and the mdat header. A supported
// native audio segment then streams through without copying its AAC payload.
export class AudioSampleSizesTransform extends Transform {
	added = 0;
	#buffer = Buffer.allocUnsafe(64);
	#length = 0;
	#position = 0;
	#needed = 8;
	#layout;
	#remaining;
	#allowTrailing = false;
	#passing = false;
	#contentLength;
	#onGrowth;

	constructor(contentLength, onGrowth) {
		super();
		this.#contentLength =
			contentLength === undefined ? null : BigInt(contentLength);
		this.#onGrowth = onGrowth;
	}

	#pass() {
		this.#passing = true;
		this.push(this.#buffer.subarray(0, this.#length));
	}

	#inspect() {
		const pos = this.#position;
		const input = this.#buffer.subarray(0, this.#length);
		const type = input.toString("latin1", pos + 4, pos + 8);
		if (
			this.#layout ? type !== "mdat" : type !== "moof" && !preamble.has(type)
		) {
			this.#pass();
			return;
		}
		let size = BigInt(input.readUInt32BE(pos));
		const header = size === 1n ? 16 : 8;
		if (input.length < pos + header) {
			this.#needed = pos + header;
			return;
		}
		if (header === 16) {
			size = input.readBigUInt64BE(pos + 8);
			if (size < 16n) throw invalid();
		}
		if (size !== 0n && size < BigInt(header)) throw invalid();
		if (this.#layout) {
			const layout = this.#layout;
			const bytes = BigInt(layout.count) * BigInt(layout.size);
			// The native request contains exactly one mdat immediately after the
			// moof. Preserve other object layouts (including trailing boxes).
			if (
				layout.offset !== pos + header - layout.movie.start ||
				(size && size - BigInt(header) !== bytes) ||
				(this.#contentLength !== null &&
					this.#contentLength !== BigInt(pos + header) + bytes)
			) {
				this.#pass();
				return;
			}
			this.#remaining = bytes;
			// With a sized mdat and no request length, a later box could refer
			// to the original offsets. Stream the whole object transparently.
			// A zero-size mdat is terminal by definition, even over chunked HTTP.
			if (this.#contentLength === null && size !== 0n) {
				this.#allowTrailing = true;
				this.#pass();
				return;
			}
			const output = insertSampleSizes(input, layout);
			this.#onGrowth(4 * layout.count);
			this.added = layout.count;
			this.#passing = true;
			this.push(output);
			return;
		}
		if (size === 0n) {
			this.#pass();
			return;
		}
		if (BigInt(pos) + size > BigInt(metadataLimit)) throw invalid(413);
		const end = pos + Number(size);
		if (input.length < end) {
			this.#needed = end;
			return;
		}
		if (type === "moof") {
			this.#layout = compactRun(input, pos, end);
			if (!this.#layout) {
				this.#pass();
				return;
			}
		}
		this.#position = end;
		this.#needed = end + 8;
	}

	_transform(chunk, _encoding, callback) {
		try {
			while (chunk.length && !this.#passing) {
				if (this.#needed > metadataLimit) throw invalid(413);
				const take = Math.min(chunk.length, this.#needed - this.#length);
				if (this.#length + take > this.#buffer.length) {
					const capacity = Math.min(
						metadataLimit,
						Math.max(this.#length + take, 2 * this.#buffer.length),
					);
					const grown = Buffer.allocUnsafe(capacity);
					this.#buffer.copy(grown, 0, 0, this.#length);
					this.#buffer = grown;
				}
				chunk.copy(this.#buffer, this.#length, 0, take);
				this.#length += take;
				chunk = chunk.subarray(take);
				if (this.#length === this.#needed) this.#inspect();
			}
			if (this.#remaining !== undefined) {
				this.#remaining -= BigInt(chunk.length);
				if (this.#remaining < 0n) {
					if (!this.#allowTrailing) throw invalid();
					this.#remaining = undefined;
				}
			}
			callback(null, chunk.length ? chunk : undefined);
		} catch (error) {
			callback(error);
		}
	}

	_flush(callback) {
		if (
			this.#remaining > 0n ||
			(!this.#passing && this.#length !== this.#position)
		) {
			callback(invalid());
			return;
		}
		if (!this.#passing && this.#layout) {
			callback(invalid());
			return;
		}
		if (!this.#passing && this.#length) this.#pass();
		callback();
	}
}
