import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

const master = "channel.m3u8";
const maxPlaylist = 256 * 1024;
const maxSegments = 256;
const maxVariants = 16;
const playlistType = "application/vnd.apple.mpegurl";

function requireHls(valid) {
	if (!valid) throw new Error("Invalid or unsupported v1 HLS");
}

function digest(data) {
	return createHash("sha256").update(data).digest("hex");
}

function lines(body) {
	requireHls(Buffer.isBuffer(body) && body.length <= maxPlaylist);
	const text = new TextDecoder("utf-8", {
		fatal: true,
		ignoreBOM: true,
	}).decode(body);
	const rows = text.split(/\r?\n/);
	requireHls(rows.shift() === "#EXTM3U");
	return rows.filter((line) => {
		requireHls(line.length <= 4096 && !/\p{Cc}/u.test(line));
		return line && (!line.startsWith("#") || line.startsWith("#EXT"));
	});
}

function common(line) {
	return (
		line === "#EXT-X-INDEPENDENT-SEGMENTS" ||
		/^#EXT-X-VERSION:[1-9]\d*$/.test(line)
	);
}

// Muxed video + audio only. Other HLS extensions can hide additional dependencies.
function variants(body) {
	const names = new Set();
	let pending = false;
	for (const line of lines(body)) {
		if (pending) {
			requireHls(
				/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,175}\.m3u8$/.test(line) &&
					line !== master &&
					!names.has(line) &&
					names.size < maxVariants,
			);
			names.add(line);
			pending = false;
		} else if (!common(line)) {
			requireHls(line.startsWith("#EXT-X-STREAM-INF:"));
			const attrs = new Map();
			let rest = line.slice("#EXT-X-STREAM-INF:".length);
			while (rest) {
				const field = /^([A-Z-]+)=("[^"]+"|[A-Za-z0-9.]+)(,|$)/.exec(rest);
				requireHls(
					field &&
						!attrs.has(field[1]) &&
						/^(BANDWIDTH|AVERAGE-BANDWIDTH|RESOLUTION|CODECS|FRAME-RATE|CLOSED-CAPTIONS|VIDEO-RANGE|PROGRAM-ID|HDCP-LEVEL)$/.test(
							field[1],
						),
				);
				attrs.set(field[1], field[2]);
				rest = rest.slice(field[0].length);
				requireHls(!field[3] || rest);
			}
			requireHls(
				/^[1-9]\d*$/.test(attrs.get("BANDWIDTH")) &&
					(!attrs.has("CLOSED-CAPTIONS") ||
						attrs.get("CLOSED-CAPTIONS") === "NONE") &&
					(!attrs.has("CODECS") ||
						/[",] *(avc[13]|hvc1|hev1)\./i.test(attrs.get("CODECS"))),
			);
			pending = true;
		}
	}
	requireHls(!pending && names.size);
	return [...names];
}

function media(body) {
	let first, target, duration, prefix, offset, timestamp;
	let discontinuity = 0;
	let sequenceSet = false;
	let closed = false;
	const segments = [];
	for (const line of lines(body)) {
		requireHls(!closed);
		if (common(line) || /^#EXT-X-ALLOW-CACHE:(YES|NO)$/.test(line)) continue;
		if (/^#EXT-X-PROGRAM-DATE-TIME:\S+$/.test(line)) {
			requireHls(timestamp === undefined);
			timestamp = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length));
			requireHls(Number.isSafeInteger(timestamp));
		} else if (line === "#EXT-X-DISCONTINUITY") {
			discontinuity++;
			requireHls(Number.isSafeInteger(discontinuity));
		} else if (/^#EXT-X-DISCONTINUITY-SEQUENCE:\d+$/.test(line)) {
			requireHls(
				!sequenceSet && !discontinuity && !duration && !segments.length,
			);
			sequenceSet = true;
			discontinuity = Number(line.split(":")[1]);
			requireHls(Number.isSafeInteger(discontinuity));
		} else if (line === "#EXT-X-ENDLIST") {
			closed = true;
		} else if (/^#EXT-X-MEDIA-SEQUENCE:\d+$/.test(line)) {
			requireHls(first === undefined && !duration && !segments.length);
			first = Number(line.split(":")[1]);
		} else if (/^#EXT-X-TARGETDURATION:[1-9]\d*$/.test(line)) {
			requireHls(target === undefined && !segments.length);
			target = Number(line.split(":")[1]);
			requireHls(Number.isSafeInteger(target));
		} else if (/^#EXTINF:\d+(\.\d+)?,/.test(line)) {
			requireHls(!duration);
			duration = Number(line.slice(8).split(",")[0]);
			requireHls(duration > 0 && Math.round(duration) <= target);
		} else {
			const match = /^([a-zA-Z0-9_-][a-zA-Z0-9._-]*?)(\d+)\.ts$/.exec(line);
			const sequence = first + segments.length;
			requireHls(
				duration &&
					match &&
					line.length <= 179 &&
					segments.length < maxSegments &&
					Number.isSafeInteger(sequence) &&
					Number.isSafeInteger(Number(match[2])),
			);
			prefix ??= match[1];
			offset ??= Number(match[2]) - sequence;
			requireHls(match[1] === prefix && Number(match[2]) - sequence === offset);
			segments.push({ name: line, duration, discontinuity, timestamp });
			timestamp = undefined;
			duration = undefined;
		}
	}
	requireHls(!duration && timestamp === undefined && segments.length);
	return {
		first,
		last: first + segments.length - 1,
		closed,
		prefix,
		offset,
		segments,
		hash: digest(body),
	};
}

function validateTs(bytes) {
	requireHls(
		Buffer.isBuffer(bytes) &&
			bytes.length &&
			bytes.length <= 64 * 1024 * 1024 &&
			bytes.length % 188 === 0,
	);
	for (let i = 0; i < bytes.length; i += 188) requireHls(bytes[i] === 0x47);
}

function checkWindow(old, next) {
	if (
		old.first > next.first ||
		old.last > next.last ||
		(next.first > old.last &&
			next.segments[0].discontinuity < old.segments.at(-1).discontinuity) ||
		old.prefix !== next.prefix ||
		old.offset !== next.offset ||
		(old.closed && old.hash !== next.hash) ||
		(old.first === next.first &&
			old.last === next.last &&
			old.closed === next.closed &&
			old.hash !== next.hash)
	) {
		throw new Error("Conflicting v1 HLS window");
	}
	for (let i = next.first; i <= old.last; i++) {
		const a = old.segments[i - old.first];
		const b = next.segments[i - next.first];
		if (
			a.name !== b.name ||
			a.duration !== b.duration ||
			a.discontinuity !== b.discontinuity ||
			(a.timestamp !== undefined &&
				b.timestamp !== undefined &&
				a.timestamp !== b.timestamp)
		)
			throw new Error("Conflicting v1 segment");
	}
}

// A single worker owns this private directory. Persist a write-ahead watermark
// before any playlist PUT, since a timeout does not imply the PUT failed.
async function save(path, state) {
	const tmp = `${path}.${randomUUID()}`;
	const bytes = JSON.stringify({
		state,
		checksum: digest(JSON.stringify(state)),
	});
	const file = await open(tmp, "wx", 0o600);
	try {
		try {
			await file.writeFile(bytes);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(tmp, path);
		const directory = await open(dirname(path), "r");
		try {
			await directory.sync();
		} finally {
			await directory.close();
		}
	} finally {
		await rm(tmp, { force: true });
	}
}

async function existing(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw new Error("Cannot access v1 checkpoint");
	}
}

async function checkpoint(path, key, allowMissing) {
	const stats = await existing(path);
	const marker = await existing(`${path}.started`);
	if (allowMissing && !stats && !marker) return;
	if (!stats?.isFile() || !marker?.isFile() || stats.size > 2 * 1024 * 1024)
		throw new Error("Invalid v1 checkpoint");
	const { state, checksum } = JSON.parse(await readFile(path, "utf8"));
	if (state?.key !== key || checksum !== digest(JSON.stringify(state)))
		throw new Error("Invalid v1 checkpoint");
	return state;
}

export function createHlsPublisher({ read, put, stateFile, identity }) {
	if (!isAbsolute(stateFile) || typeof identity !== "string" || !identity)
		throw new Error("Missing v1 checkpoint configuration");
	const key = digest(`v1:${identity}`);
	let busy = false;
	let initialized = false;
	async function publish(signal) {
		signal?.throwIfAborted();
		const prior = await checkpoint(stateFile, key, !initialized);
		initialized ||= !!prior;
		const parent = await read(master);
		const children = variants(parent);
		const hash = digest(parent);
		if (prior && prior.hash !== hash) throw new Error("Changed v1 master");
		const tracks = [];
		const bodies = [];
		const prefixes = new Set();
		for (const [i, name] of children.entries()) {
			signal?.throwIfAborted();
			const body = await read(name);
			const track = media(body);
			requireHls(!prefixes.has(track.prefix));
			prefixes.add(track.prefix);
			if (prior) checkWindow(prior.tracks[i], track);
			tracks.push(track);
			bodies.push(body);
		}
		const result = {
			segments: 0,
			playlists: 0,
			...(tracks.every((t) => t.closed) && { ended: true }),
		};
		const changed = tracks.map(
			(track, i) => !prior?.confirmed || prior.tracks[i].hash !== track.hash,
		);
		if (!changed.some(Boolean)) return result;

		// The stored window only references successfully uploaded immutable TS.
		for (const [i, track] of tracks.entries()) {
			for (const [j, segment] of track.segments.entries()) {
				if (prior && track.first + j <= prior.tracks[i].last) continue;
				signal?.throwIfAborted();
				const body = await read(segment.name);
				validateTs(body);
				signal?.throwIfAborted();
				await put(segment.name, body, "video/mp2t");
				result.segments++;
			}
		}
		const state = { key, hash, tracks, confirmed: false };
		// Keep an independent marker so loss of a watermark does not silently
		// turn a restart into a fresh run. The directory belongs to one writer.
		if (!prior) {
			const marker = await open(`${stateFile}.started`, "wx", 0o600);
			await marker.close();
		}
		await save(stateFile, state);
		initialized = true;
		for (const [i, name] of children.entries()) {
			if (!changed[i]) continue;
			signal?.throwIfAborted();
			await put(name, bodies[i], playlistType);
			result.playlists++;
		}
		if (!prior?.confirmed) {
			signal?.throwIfAborted();
			await put(master, parent, playlistType);
			result.playlists++;
		}
		await save(stateFile, { ...state, confirmed: true });
		return result;
	}
	return {
		async sync({ signal } = {}) {
			if (busy) throw new Error("v1 sync in progress");
			busy = true;
			try {
				return await publish(signal);
			} finally {
				busy = false;
			}
		},
	};
}
