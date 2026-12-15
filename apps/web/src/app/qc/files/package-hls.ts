import {
	type ByteRange,
	type HlsPlaylist,
	MAX_DURATION_US,
	MAX_PLAYLIST_BYTES,
	MAX_SEGMENTS,
	MAX_TRACKS,
	PackageFault,
	type Segment,
	type SegmentRef,
	type TrackKind,
} from "./package-types";

function invalid(): never {
	throw new PackageFault("invalid");
}

function integer(value: string | undefined, positive = false) {
	if (!value || !/^\d{1,20}$/u.test(value)) invalid();
	const n = Number(value);
	if (!Number.isSafeInteger(n)) throw new PackageFault("limit");
	if (positive && n === 0) invalid();
	return n;
}

function uri(value: string) {
	// The package resolver owns path normalization and containment. Do not
	// interpolate variables, open resources or expand key material here.
	if (
		!value ||
		value.length > 2048 ||
		/[\s"{}]/u.test(value) ||
		value.startsWith("#")
	)
		invalid();
	return value;
}

// Preserve quoting so that URI, GROUP-ID and CODECS cannot be interpreted as
// bare tokens. An attribute list may contain quoted commas, never duplicates.
function attributes(value: string) {
	const fields = new Map<string, string>();
	const token = /([A-Z0-9-]+)=("[^"]*"|[^,"\s]+)(,|$)/uy;
	let start = 0;
	while (start < value.length) {
		token.lastIndex = start;
		const item = token.exec(value);
		if (!item?.[1] || !item[2] || fields.has(item[1])) invalid();
		if (fields.size >= 64) throw new PackageFault("limit");
		fields.set(item[1], item[2]);
		start = token.lastIndex;
		if (item[3] && start === value.length) invalid();
	}
	if (!fields.size) invalid();
	return fields;
}
type Attributes = ReturnType<typeof attributes>;
function quoted(fields: Attributes, key: string) {
	const value = fields.get(key);
	if (!value || value.length < 3 || !value.startsWith('"')) invalid();
	return value.slice(1, -1);
}
function bool(fields: Attributes, key: string) {
	const value = fields.get(key);
	if (value && value !== "YES" && value !== "NO") invalid();
	return value === "YES";
}
function groupKey(type: string, group: string) {
	return `${type}/${group}`;
}

// CODECS describes the entire variant, including referenced rendition groups.
// Video attributes cannot add a picture track to an audio-only declaration.
function variantKind(fields: Attributes): TrackKind {
	const videoRequired =
		fields.has("RESOLUTION") ||
		fields.has("FRAME-RATE") ||
		fields.has("VIDEO") ||
		fields.has("VIDEO-RANGE") ||
		(fields.has("CLOSED-CAPTIONS") && fields.get("CLOSED-CAPTIONS") !== "NONE");
	if (!fields.has("CODECS")) return videoRequired ? "video" : "unspecified";
	let audio = false;
	let video = false;
	for (const item of quoted(fields, "CODECS").split(",")) {
		const codec = item.trim();
		if (!codec) invalid();
		if (
			/^(?:mp4a|ac-3|ec-3|opus|flac|alac|ac-4|mha1|mhm1|mha2|mhm2|dtsc|dtsh|dtsl|dtse|dtsx|dtsy|ipcm|fpcm)(?:\.|$)/iu.test(
				codec,
			)
		)
			audio = true;
		else if (
			/^(?:avc[1-4]|hvc1|hev1|dvhe|dvh1|dva1|dvav|dav1|av01|vp0?[89]|vvc1|vvi1|mp4v)(?:\.|$)/iu.test(
				codec,
			)
		)
			video = true;
		else if (!/^(?:wvtt|stpp|cea608|cea708|c608|c708)(?:\.|$)/iu.test(codec))
			throw new PackageFault("unsupported");
	}
	if ((videoRequired && !video) || (fields.has("AUDIO") && !audio)) invalid();
	if (video) return "video";
	if (audio) return "audio";
	throw new PackageFault("unsupported");
}

class Master {
	children: { uri: string; kind: TrackKind }[] = [];
	private next?: TrackKind;
	private groups = new Map<
		string,
		{ names: Set<string>; hasDefault: boolean }
	>();
	private required = new Set<string>();
	private alternates = 0;
	private variants = 0;
	private captionNone = 0;
	private readonly included = new Map<
		string,
		{ uri: string; kind: TrackKind }
	>();
	get expectsUri() {
		return !!this.next;
	}

	add(tag: string, value: string) {
		if (this.next) invalid();
		const fields = attributes(value);
		if (tag === "EXT-X-MEDIA") {
			if (++this.alternates > MAX_TRACKS) throw new PackageFault("limit");
			const type = fields.get("TYPE");
			if (
				!type ||
				!["AUDIO", "VIDEO", "SUBTITLES", "CLOSED-CAPTIONS"].includes(type)
			)
				invalid();
			const group = groupKey(type, quoted(fields, "GROUP-ID"));
			const name = quoted(fields, "NAME");
			const rendition = this.groups.get(group) ?? {
				names: new Set<string>(),
				hasDefault: false,
			};
			const isDefault = bool(fields, "DEFAULT");
			const auto = bool(fields, "AUTOSELECT");
			if (
				rendition.names.has(name) ||
				(isDefault &&
					(rendition.hasDefault || (fields.has("AUTOSELECT") && !auto)))
			)
				invalid();
			rendition.hasDefault ||= isDefault;
			rendition.names.add(name);
			this.groups.set(group, rendition);
			for (const key of [
				"LANGUAGE",
				"ASSOC-LANGUAGE",
				"CHANNELS",
				"CHARACTERISTICS",
			])
				if (fields.has(key)) quoted(fields, key);
			if (fields.has("FORCED")) {
				if (type !== "SUBTITLES") invalid();
				bool(fields, "FORCED");
			}
			if (type === "CLOSED-CAPTIONS") {
				if (
					fields.has("URI") ||
					!/^(?:CC[1-4]|SERVICE(?:[1-9]|[1-5]\d|6[0-3]))$/u.test(
						quoted(fields, "INSTREAM-ID"),
					)
				)
					invalid();
				return;
			}
			if (fields.has("INSTREAM-ID")) invalid();
			// AUDIO and VIDEO may be carried in-band. SUBTITLES need a playlist.
			if (type === "SUBTITLES" || fields.has("URI"))
				this.include(
					quoted(fields, "URI"),
					type === "SUBTITLES" ? "text" : type === "AUDIO" ? "audio" : "video",
				);
			return;
		}
		if (tag === "EXT-X-SESSION-KEY") throw new PackageFault("encrypted");
		if (tag !== "EXT-X-STREAM-INF") throw new PackageFault("unsupported");
		if (fields.has("URI")) invalid();
		if (fields.get("CLOSED-CAPTIONS") === "NONE") this.captionNone++;
		integer(fields.get("BANDWIDTH"), true);
		if (fields.has("AVERAGE-BANDWIDTH"))
			integer(fields.get("AVERAGE-BANDWIDTH"), true);
		if (
			fields.has("RESOLUTION") &&
			!/^[1-9]\d{0,8}x[1-9]\d{0,8}$/u.test(fields.get("RESOLUTION") ?? "")
		)
			invalid();
		if (fields.has("FRAME-RATE")) {
			const rate = fields.get("FRAME-RATE") ?? "";
			if (!/^\d{1,6}(?:\.\d{1,3})?$/u.test(rate) || Number(rate) <= 0)
				invalid();
		}
		for (const type of ["AUDIO", "VIDEO", "SUBTITLES", "CLOSED-CAPTIONS"]) {
			if (
				!fields.has(type) ||
				(type === "CLOSED-CAPTIONS" && fields.get(type) === "NONE")
			)
				continue;
			this.required.add(groupKey(type, quoted(fields, type)));
		}
		this.next = variantKind(fields);
	}

	private include(path: string, kind: TrackKind) {
		// Several variants can share a rendition playlist, for example the
		// same video with different audio groups. Inspect its bytes just once.
		const previous = this.included.get(path);
		if (previous) {
			if (previous.kind !== kind) {
				if (kind === "text" || previous.kind === "text") invalid();
				if (previous.kind === "unspecified") previous.kind = kind;
				else if (kind !== "unspecified") invalid();
			}
			return;
		}
		if (this.children.length >= MAX_TRACKS) throw new PackageFault("limit");
		const child = { uri: uri(path), kind };
		this.included.set(path, child);
		this.children.push(child);
	}
	path(value: string) {
		if (!this.next) invalid();
		this.include(value, this.next);
		this.next = undefined;
		if (++this.variants > MAX_TRACKS) throw new PackageFault("limit");
	}
	finish(): HlsPlaylist {
		if (
			this.next ||
			!this.variants ||
			(this.captionNone && this.captionNone !== this.variants)
		)
			invalid();
		for (const group of this.required) if (!this.groups.has(group)) invalid();
		return { kind: "master", children: this.children };
	}
}

function byteRange(
	spec: string,
	path: string,
	previous?: SegmentRef,
): ByteRange {
	const match = /^(\d{1,20})(?:@(\d{1,20}))?$/u.exec(spec);
	if (!match) invalid();
	const length = integer(match[1], true);
	const start =
		match[2] !== undefined
			? integer(match[2])
			: previous?.uri === path
				? previous.range?.end
				: undefined;
	if (start === undefined) invalid();
	if (!Number.isSafeInteger(start + length)) throw new PackageFault("limit");
	return { start, end: start + length };
}

function segmentRef(
	path: string,
	range?: string,
	previous?: SegmentRef,
): SegmentRef {
	const ref = { uri: uri(path) };
	return range === undefined
		? ref
		: { ...ref, range: byteRange(range, path, previous) };
}

const billion = 1_000_000_000n;
function durationNs(value: string) {
	const match = /^(\d{1,12})(?:\.(\d{1,9}))?,/u.exec(value);
	if (!match?.[1]) invalid();
	const total =
		BigInt(match[1]) * billion + BigInt((match[2] ?? "").padEnd(9, "0"));
	if (total < 1000n) throw new PackageFault("duration");
	return total;
}
const micros = (ns: bigint) => Number((ns + 500n) / 1000n);

function encrypted(fields: Attributes) {
	const method = fields.get("METHOD");
	if (!method) invalid();
	if (method === "NONE") {
		if (fields.size !== 1) invalid();
		return false;
	}
	if (!["AES-128", "SAMPLE-AES", "SAMPLE-AES-CTR"].includes(method))
		throw new PackageFault("encrypted");
	// Validate the declaration only. Never retain even an inline key URI.
	quoted(fields, "URI");
	if (
		fields.has("IV") &&
		!/^0[xX][0-9a-fA-F]{1,32}$/u.test(fields.get("IV") ?? "")
	)
		invalid();
	if (fields.has("KEYFORMAT")) quoted(fields, "KEYFORMAT");
	if (
		fields.has("KEYFORMATVERSIONS") &&
		!/^[1-9]\d*(?:\/[1-9]\d*)*$/u.test(quoted(fields, "KEYFORMATVERSIONS"))
	)
		invalid();
	return true;
}

class Media {
	private segments: Segment[] = [];
	private target?: number;
	private longest = 0n;
	private position = 0n;
	private duration?: bigint;
	private range?: string;
	private init?: SegmentRef;
	private changed = false;
	private mapPending = false;
	private discontinuity = false;
	private encrypted = false;
	ended = false;
	private program?: number;
	private anchor?: number;
	private seen = new Set<string>();

	add(tag: string, value: string) {
		if (this.ended) invalid();
		if (
			[
				"EXT-X-TARGETDURATION",
				"EXT-X-MEDIA-SEQUENCE",
				"EXT-X-DISCONTINUITY-SEQUENCE",
				"EXT-X-PLAYLIST-TYPE",
			].includes(tag)
		) {
			if (
				this.seen.has(tag) ||
				this.segments.length ||
				this.duration !== undefined
			)
				invalid();
			this.seen.add(tag);
		}
		switch (tag) {
			case "EXT-X-PLAYLIST-TYPE":
				if (value === "EVENT") throw new PackageFault("live");
				if (value !== "VOD") invalid();
				break;
			case "EXT-X-TARGETDURATION":
				this.target = integer(value, true);
				break;
			case "EXT-X-DISCONTINUITY-SEQUENCE":
				if (this.discontinuity) invalid();
				integer(value);
				break;
			case "EXT-X-MEDIA-SEQUENCE":
				integer(value);
				break;
			case "EXTINF":
				if (this.duration !== undefined) invalid();
				this.duration = durationNs(value);
				break;
			case "EXT-X-BYTERANGE":
				if (this.range !== undefined) invalid();
				this.range = value;
				break;
			case "EXT-X-MAP": {
				if (this.mapPending) invalid();
				this.mapPending = true;
				const fields = attributes(value);
				this.init = segmentRef(
					quoted(fields, "URI"),
					fields.has("BYTERANGE") ? quoted(fields, "BYTERANGE") : undefined,
					this.segments.at(-1)?.media,
				);
				this.changed = true;
				break;
			}
			case "EXT-X-KEY":
				if (encrypted(attributes(value))) this.encrypted = true;
				this.changed = true;
				break;
			case "EXT-X-DISCONTINUITY":
				if (this.discontinuity || value) invalid();
				this.discontinuity = true;
				this.anchor = undefined;
				break;
			case "EXT-X-PROGRAM-DATE-TIME": {
				if (
					this.program !== undefined ||
					!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/u.test(
						value,
					)
				)
					invalid();
				// Date.parse silently rolls February 30 into March on some engines.
				const date = value.slice(0, 10);
				const midnight = new Date(`${date}T00:00:00Z`);
				if (
					!Number.isFinite(midnight.getTime()) ||
					midnight.toISOString().slice(0, 10) !== date ||
					Number(value.slice(11, 13)) >= 24
				)
					invalid();
				this.program = Date.parse(value);
				if (!Number.isFinite(this.program)) invalid();
				break;
			}
			case "EXT-X-GAP":
				throw new PackageFault("timeline");
			case "EXT-X-ENDLIST":
				if (
					value ||
					this.duration !== undefined ||
					this.range !== undefined ||
					this.changed ||
					this.discontinuity ||
					this.program !== undefined
				)
					invalid();
				this.ended = true;
				break;
			default:
				throw new PackageFault("unsupported");
		}
	}

	path(value: string) {
		if (this.ended || !this.duration || !this.target) invalid();
		if (this.segments.length >= MAX_SEGMENTS) throw new PackageFault("limit");
		const next = this.position + this.duration;
		if (next > BigInt(MAX_DURATION_US) * 1000n) throw new PackageFault("limit");
		// Round cumulative boundaries, not each advertised duration separately.
		const startUs = micros(this.position);
		if (this.program !== undefined) {
			const origin = this.program - startUs / 1000;
			if (this.anchor !== undefined && Math.abs(this.anchor - origin) > 1)
				throw new PackageFault("timeline");
			this.anchor ??= origin;
		}
		const segment: Segment = {
			media: segmentRef(value, this.range, this.segments.at(-1)?.media),
			startUs,
			durationUs: micros(next) - startUs,
		};
		if (this.init) segment.init = this.init;
		if (this.discontinuity) segment.discontinuity = true;
		this.segments.push(segment);
		if (this.duration > this.longest) this.longest = this.duration;
		this.position = next;
		this.duration = undefined;
		this.discontinuity = false;
		this.program = undefined;
		this.range = undefined;
		this.changed = false;
		this.mapPending = false;
	}
	finish(): HlsPlaylist {
		if (!this.ended) throw new PackageFault("live");
		if (!this.segments.length || !this.target) invalid();
		// The target bounds each EXTINF rounded to the nearest whole second.
		if ((this.longest + billion / 2n) / billion > BigInt(this.target))
			throw new PackageFault("duration");
		return {
			kind: "media",
			segments: this.segments,
			encrypted: this.encrypted,
		};
	}
}

const masterTags = new Set([
	"EXT-X-STREAM-INF",
	"EXT-X-MEDIA",
	"EXT-X-SESSION-KEY",
	"EXT-X-I-FRAME-STREAM-INF",
]);
const liveTags = new Set([
	"EXT-X-PART",
	"EXT-X-PART-INF",
	"EXT-X-PRELOAD-HINT",
	"EXT-X-RENDITION-REPORT",
	"EXT-X-SERVER-CONTROL",
	"EXT-X-SKIP",
]);

export function parseHls(text: string): HlsPlaylist {
	if (
		text.length > MAX_PLAYLIST_BYTES ||
		new TextEncoder().encode(text).byteLength > MAX_PLAYLIST_BYTES
	)
		throw new PackageFault("limit");
	if (
		!/^#EXTM3U(?:\r?\n|$)/u.test(text) ||
		/(?![\r\n])\p{Cc}|\r(?!\n)|\uFEFF|[\uD800-\uDFFF]/u.test(text)
	)
		invalid();
	let manifest: Media | Master | undefined;
	const once = new Set<string>();
	let version: number | undefined;
	let minimum = 1;
	let start = text.indexOf("\n") + 1;
	while (start < text.length) {
		const stop = text.indexOf("\n", start);
		const end = stop < 0 ? text.length : stop;
		if (end - start > 16384) throw new PackageFault("limit");
		const line = text.slice(start, text[end - 1] === "\r" ? end - 1 : end);
		start = end + 1;
		if (!line || (line.startsWith("#") && !line.startsWith("#EXT"))) continue;
		if (manifest instanceof Media && manifest.ended) invalid();
		if (!line.startsWith("#")) {
			if (!manifest) invalid();
			manifest.path(line);
			continue;
		}
		if (manifest instanceof Master && manifest.expectsUri) invalid();
		const colon = line.indexOf(":");
		const tag = colon < 0 ? line.slice(1) : line.slice(1, colon);
		const value = colon < 0 ? "" : line.slice(colon + 1);
		if (
			tag === "EXTM3U" ||
			(tag === "EXT-X-ENDLIST" && colon >= 0) ||
			(colon >= 0 && !value)
		)
			invalid();
		if (liveTags.has(tag)) throw new PackageFault("live");
		if (
			tag === "EXT-X-INDEPENDENT-SEGMENTS" ||
			tag === "EXT-X-VERSION" ||
			tag === "EXT-X-START"
		) {
			if (once.has(tag)) invalid();
			once.add(tag);
			if (tag === "EXT-X-VERSION") version = integer(value, true);
			else if (tag === "EXT-X-INDEPENDENT-SEGMENTS") {
				if (value) invalid();
			} else {
				const fields = attributes(value);
				if (
					!/^-?\d{1,12}(?:\.\d{1,9})?$/u.test(fields.get("TIME-OFFSET") ?? "")
				)
					invalid();
				bool(fields, "PRECISE");
			}
			continue;
		}
		if (tag === "EXT-X-MAP") minimum = Math.max(minimum, 6);
		if (tag === "EXT-X-BYTERANGE") minimum = Math.max(minimum, 4);
		if (tag === "EXTINF" && /^\d+\./u.test(value))
			minimum = Math.max(minimum, 3);
		const master = masterTags.has(tag);
		manifest ??= master ? new Master() : new Media();
		const isMaster = manifest instanceof Master;
		if (master !== isMaster) invalid();
		manifest.add(tag, value);
	}
	if (version !== undefined && version < minimum) invalid();
	return manifest?.finish() ?? invalid();
}
