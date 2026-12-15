type Role = "audio" | "video" | "unspecified";
type Track = {
	video: boolean;
	counter?: number;
	remaining: number;
	observed: boolean;
	avc: "prefix" | "header" | "other" | "slice" | "escape" | "identified";
	zeros: number;
	searchBudget: number;
};

// Support one current program with one complete section per PSI packet.
// Compare repeats byte-for-byte, retaining only the first bounded sections.
function section(
	data: DataView,
	at: number,
	end: number,
	id: number,
	previous?: DataView,
) {
	const pointer = data.getUint8(at++);
	if (at + pointer + 12 > end) return;
	for (let i = 0; i < pointer; i++) if (data.getUint8(at++) !== 255) return;
	const size = 3 + (data.getUint16(at + 1) & 0xfff);
	if (
		size < 12 ||
		at + size > end ||
		data.getUint8(at) !== id ||
		(data.getUint8(at + 1) & 0xf0) !== 0xb0 ||
		(data.getUint8(at + 5) & 0xc1) !== 0xc1 ||
		data.getUint16(at + 6) !== 0
	)
		return;
	for (let i = at + size; i < end; i++) if (data.getUint8(i) !== 255) return;
	if (previous) {
		if (size !== previous.byteLength) return;
		for (let i = 0; i < size; i++)
			if (data.getUint8(at + i) !== previous.getUint8(i)) return;
		return previous;
	}
	// CRC-32/MPEG-2 is zero over a complete section including its checksum.
	let crc = 0xffffffff;
	for (let i = at; i < at + size; i++) {
		crc ^= data.getUint8(i) << 24;
		for (let bit = 0; bit < 8; bit++)
			crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
	}
	if (crc !== 0) return;
	return new DataView(
		new Uint8Array(data.buffer, data.byteOffset + at, size).slice().buffer,
	);
}

function descriptors(map: DataView, at: number, end: number) {
	if (at + 2 > end || (map.getUint8(at) & 0xf0) !== 0xf0) return -1;
	const limit = at + 2 + (map.getUint16(at) & 0xfff);
	if (limit > end) return -1;
	for (at += 2; at < limit; ) {
		if (at + 2 > limit) return -1;
		at += 2 + map.getUint8(at + 1);
	}
	return at === limit ? limit : -1;
}

function streams(map: DataView, pid: number, tracks: Map<number, Track>) {
	const end = map.byteLength - 4;
	if (end < 17 || (map.getUint8(8) & 0xe0) !== 0xe0) return false;
	let at = descriptors(map, 10, end);
	while (at >= 0 && at < end) {
		if (at + 5 > end) return false;
		const type = map.getUint8(at);
		const id = map.getUint16(at + 1) & 0x1fff;
		if (
			(type !== 0x1b && type !== 0x0f) ||
			(map.getUint8(at + 1) & 0xe0) !== 0xe0 ||
			id < 0x20 ||
			id === 0x1fff ||
			id === pid ||
			tracks.has(id)
		)
			return false;
		tracks.set(id, {
			video: type === 0x1b,
			remaining: 0,
			observed: false,
			avc: "identified",
			zeros: 0,
			searchBudget: 64 * 1024,
		});
		at = descriptors(map, at + 3, end);
	}
	const clock = map.getUint16(8) & 0x1fff;
	return (
		at === end && tracks.size > 0 && (clock === 0x1fff || tracks.has(clock))
	);
}

function incompletePes(track: Track) {
	return (
		track.remaining > 0 || (track.avc !== "identified" && track.avc !== "other")
	);
}

// Inspect the first coded slice of each AVC PES. A run of zeros can be
// payload, trailing padding, or the beginning of the next Annex B prefix.
// Keep it undecided across TS packets until a nonzero payload byte arrives.
function inspectAvc(track: Track, data: DataView, at: number, end: number) {
	if (track.avc === "identified") return true;
	for (let i = at; i < end; i++) {
		if (--track.searchBudget < 0) return false;
		const byte = data.getUint8(i);
		if (track.avc === "header") {
			const type = byte & 31;
			if (byte & 128 || !type || (type === 5 && !(byte & 0x60))) return false;
			track.avc = type === 1 || type === 5 ? "slice" : "other";
			continue;
		}
		if (track.avc === "escape") {
			if (byte > 3) return false;
			track.avc = "slice";
		}
		if (byte === 0) {
			track.zeros++;
			continue;
		}
		const zeros = track.zeros;
		track.zeros = 0;
		if (zeros >= 2 && byte === 1) {
			if (track.avc === "slice") return false;
			track.avc = "header";
		} else if (track.avc === "prefix") {
			return false;
		} else if (track.avc === "slice") {
			if (zeros >= 2) {
				// An emulation-prevention byte is not payload either.
				if (zeros !== 2 || byte !== 3) return false;
				track.avc = "escape";
				continue;
			}
			track.observed = true;
			track.avc = "identified";
			break;
		}
	}
	return true;
}

function pes(
	track: Track,
	data: DataView,
	at: number,
	end: number,
	start: boolean,
	counter: number,
) {
	if (track.counter !== undefined && counter !== ((track.counter + 1) & 15))
		return false;
	track.counter = counter;
	if (start) {
		if (
			incompletePes(track) ||
			at + 9 > end ||
			data.getUint32(at) >>> 8 !== 1 ||
			(data.getUint8(at + 6) & 0xf0) !== 0x80
		)
			return false;
		const id = data.getUint8(at + 3);
		if (track.video ? (id & 0xf0) !== 0xe0 : (id & 0xe0) !== 0xc0) return false;
		const length = data.getUint16(at + 4);
		const header = data.getUint8(at + 8);
		const pts = data.getUint8(at + 7) >>> 6;
		if (
			pts === 1 ||
			header < (pts === 3 ? 10 : pts === 2 ? 5 : 0) ||
			(!length && !track.video) ||
			(length && length <= 3 + header)
		)
			return false;
		track.remaining = length ? length - 3 - header : -1;
		if (track.video) {
			track.avc = "prefix";
			track.zeros = 0;
			if (track.observed) track.searchBudget = 64 * 1024;
		}
		at += 9 + header;
		if (at >= end) return false;
		if (!track.video) {
			// ADTS sync, layer, sampling frequency and frame length within this PES.
			if (
				at + 7 > end ||
				(data.getUint16(at) & 0xfff6) !== 0xfff0 ||
				((data.getUint8(at + 2) >> 2) & 15) > 12
			)
				return false;
			const frame = (data.getUint32(at + 2) >>> 5) & 0x1fff;
			if (
				frame <= (data.getUint8(at + 1) & 1 ? 7 : 9) ||
				frame > track.remaining
			)
				return false;
			track.observed = true;
		}
	}
	if (track.remaining >= 0) {
		if (end - at > track.remaining) return false;
		track.remaining -= end - at;
	}
	return !track.video || inspectAvc(track, data, at, end);
}

/** Conservative role evidence for the caller's already validated 188-byte
 * TS packets. This is a structural check, not an elementary stream decoder. */
export function transportRole() {
	let pat: DataView | undefined, pmt: DataView | undefined;
	let mapPid = -1;
	const tracks = new Map<number, Track>();
	let valid = true;
	function consume(data: DataView, offset: number) {
		const end = offset + 188;
		if (!Number.isSafeInteger(offset) || offset < 0 || end > data.byteLength)
			return false;
		const header = data.getUint32(offset);
		if (header >>> 23 !== 0x8e || header & 0xc0 || !(header & 0x30))
			return false;
		const pid = (header >>> 8) & 0x1fff;
		if (!(header & 0x10) || pid === 0x1fff) return true;
		const start = !!(header & 0x400000);
		const at = offset + 4 + (header & 0x20 ? 1 + data.getUint8(offset + 4) : 0);
		if (at >= end) return false;
		if (pid === 0) {
			if (!start) return false;
			const table = section(data, at, end, 0, pat);
			if (
				table?.byteLength !== 16 ||
				!table.getUint16(8) ||
				(table.getUint8(10) & 0xe0) !== 0xe0
			)
				return false;
			pat = table;
			mapPid = table.getUint16(10) & 0x1fff;
			return mapPid >= 0x20 && mapPid < 0x1fff;
		}
		if (pid === mapPid) {
			if (!start || !pat) return false;
			const table = section(data, at, end, 2, pmt);
			if (!table || table.getUint16(3) !== pat.getUint16(8)) return false;
			if (!pmt && !streams(table, mapPid, tracks)) return false;
			pmt = table;
			return true;
		}
		// System tables such as the SDT are not program tracks.
		if (pid < 0x20)
			return !start || at + 4 > end || data.getUint32(at) >>> 8 !== 1;
		const track = tracks.get(pid);
		return !!track && pes(track, data, at, end, start, header & 15);
	}
	return {
		packet(data: DataView, offset: number): void {
			valid &&= consume(data, offset);
		},
		result(): Role {
			if (!valid || !pmt) return "unspecified";
			let video = false;
			for (const track of tracks.values()) {
				if (!track.observed || incompletePes(track)) return "unspecified";
				video ||= track.video;
			}
			return video ? "video" : "audio";
		},
	};
}
