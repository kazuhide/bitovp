import {
	type DashTrack,
	MAX_DURATION_US,
	MAX_PLAYLIST_BYTES,
	MAX_SEGMENTS,
	MAX_TRACKS,
	PackageFault,
	resolveRelative,
	type Segment,
	type SegmentRef,
	type TrackKind,
} from "./package-types";

function children(node: Element, name: string) {
	return Array.from(node.children).filter((x) => x.localName === name);
}
function one(node: Element, name: string) {
	const result = children(node, name);
	if (result.length > 1) throw new PackageFault("ambiguous");
	return result[0];
}
function inherited(nodes: Element[], name: string) {
	for (const node of nodes) {
		const value = node.getAttribute(name);
		if (value !== null) return value;
	}
	return null;
}
function numberOf(raw: string | null, fallback?: number): number {
	if (raw === null && fallback !== undefined) return fallback;
	if (!raw || !/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw)))
		throw new PackageFault("invalid");
	return Number(raw);
}
function duration(raw: string | null) {
	if (raw === null) return null;
	const parts = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(raw);
	if (!parts || raw === "PT") throw new PackageFault("duration");
	const us = Math.round(
		1e6 *
			(Number(parts[1] ?? 0) * 3600 +
				Number(parts[2] ?? 0) * 60 +
				Number(parts[3] ?? 0)),
	);
	if (!Number.isSafeInteger(us) || us > MAX_DURATION_US)
		throw new PackageFault("limit");
	return us;
}

function childBase(parent: string, node: Element) {
	const base = one(node, "BaseURL");
	if (!base) return parent;
	const raw = base.textContent?.trim();
	if (!raw || base.children.length) throw new PackageFault("invalid");
	return resolveRelative(parent, raw.endsWith("/") ? `${raw}__index__` : raw);
}

type Clock = { scale: number; offset: number; durationUs: number };
function timeline(nodes: Element[], clock: Clock, limit: number) {
	const { scale, offset, durationUs } = clock;
	const points: { time: number; startUs: number; durationUs: number }[] = [];
	const endTicks =
		Number((BigInt(durationUs) * BigInt(scale) + 999999n) / 1000000n) + offset;
	if (!scale || !Number.isSafeInteger(endTicks))
		throw new PackageFault("limit");
	const stamp = (t: number) => {
		const us = Number(
			(BigInt(t - offset) * 1000000n + BigInt(Math.floor(scale / 2))) /
				BigInt(scale),
		);
		if (!Number.isSafeInteger(us)) throw new PackageFault("limit");
		return us;
	};
	let next = offset;
	function append(t: number, d: number, count: number) {
		if (!Number.isSafeInteger(count) || count < 1 || !d)
			throw new PackageFault("duration");
		if (count > limit - points.length) throw new PackageFault("limit");
		if (points.length && t !== next) throw new PackageFault("timeline");
		if (!points.length && (t > offset || t + d <= offset))
			throw new PackageFault("timeline");
		for (let i = 0; i < count; i++) {
			const startUs = Math.max(stamp(t), 0);
			next = t + d;
			if (!Number.isSafeInteger(next) || startUs >= durationUs)
				throw new PackageFault("timeline");
			const length = Math.min(durationUs, stamp(next)) - startUs;
			if (length <= 0) throw new PackageFault("duration");
			points.push({ time: t, startUs, durationUs: length });
			t = next;
		}
	}
	const schedule = nodes.map((n) => one(n, "SegmentTimeline")).find(Boolean);
	if (schedule) {
		const rows = children(schedule, "S");
		if (!rows.length || rows.length !== schedule.children.length)
			throw new PackageFault("unsupported");
		next = 0;
		for (const [i, row] of rows.entries()) {
			if (row.hasAttribute("k") || row.hasAttribute("n"))
				throw new PackageFault("unsupported");
			const t = numberOf(row.getAttribute("t"), next),
				d = numberOf(row.getAttribute("d"));
			const repeat = row.getAttribute("r");
			if (repeat === "-1") {
				const following = rows[i + 1];
				const stop = following
					? numberOf(following.getAttribute("t"))
					: endTicks;
				append(t, d, Math.ceil((stop - t) / d));
			} else append(t, d, numberOf(repeat, 0) + 1);
		}
	} else {
		const d = numberOf(inherited(nodes, "duration"));
		if (offset) throw new PackageFault("unsupported");
		append(0, d, Math.ceil(endTicks / d));
	}
	if (stamp(next) + 1 < durationUs) throw new PackageFault("duration");
	return points;
}

function listFile(base: string, node: Element, key: string): SegmentRef {
	const uri = node.getAttribute(key);
	if (!uri || node.hasAttribute("index") || node.hasAttribute("indexRange"))
		throw new PackageFault("unsupported");
	const attr = node.getAttribute(key === "media" ? "mediaRange" : "range");
	const file = { uri: resolveRelative(base, uri) };
	if (attr === null) return file;
	const pair = /^(\d+)-(\d+)$/.exec(attr);
	if (!pair) throw new PackageFault("range");
	const start = numberOf(pair[1] ?? null),
		end = numberOf(pair[2] ?? null) + 1;
	if (!Number.isSafeInteger(end) || end <= start)
		throw new PackageFault("range");
	return { ...file, range: { start, end } };
}
function expand(
	raw: string,
	id: string,
	bandwidth: string | null,
	ordinal: number,
	t: number,
) {
	if (!raw || raw.length > 2048 || id.length > 128)
		throw new PackageFault("limit");
	let out = "";
	for (let i = 0; i < raw.length; ) {
		if (raw[i] !== "$") {
			out += raw[i++];
			continue;
		}
		const end = raw.indexOf("$", i + 1);
		if (end === -1) throw new PackageFault("invalid");
		const field = raw.slice(i + 1, end);
		if (field === "") out += "$";
		else if (field === "RepresentationID") out += id;
		else {
			const spec = /^(Number|Time|Bandwidth)(?:%0([1-9]|1\d)d)?$/.exec(field);
			if (!spec) throw new PackageFault("unsupported");
			const value =
				spec[1] === "Number"
					? ordinal
					: spec[1] === "Time"
						? t
						: numberOf(bandwidth);
			if (!Number.isSafeInteger(value)) throw new PackageFault("limit");
			out += String(value).padStart(Number(spec[2] ?? 0), "0");
		}
		if (out.length > 2048) throw new PackageFault("limit");
		i = end + 1;
	}
	return out;
}

function representation(
	parents: Element[],
	base: string,
	group: string,
	durationUs: number,
	remaining: number,
): DashTrack {
	const rep = parents[0];
	const id = rep?.getAttribute("id"),
		bandwidth = rep?.getAttribute("bandwidth") ?? null;
	if (!rep || !id || id.length > 128 || /[\\/#?%]/.test(id))
		throw new PackageFault("invalid");
	const type =
		inherited(parents, "contentType") ??
		inherited(parents, "mimeType")?.split("/")[0];
	if (type !== "audio" && type !== "video" && type !== "text")
		throw new PackageFault("unsupported");
	const kind: TrackKind = type;
	const encrypted = parents.some(
		(parent) => children(parent, "ContentProtection").length > 0,
	);
	const nodes: Element[] = [];
	for (const parent of parents) {
		if (one(parent, "RepresentationIndex"))
			throw new PackageFault("unsupported");
		const child = one(parent, "SegmentTemplate"),
			list = one(parent, "SegmentList");
		if ((child && list) || one(parent, "SegmentBase"))
			throw new PackageFault("unsupported");
		if (child) nodes.push(child);
		if (list) nodes.push(list);
	}
	if (
		nodes.some(
			(n) =>
				n.hasAttribute("index") ||
				n.hasAttribute("indexRange") ||
				one(n, "RepresentationIndex") ||
				one(n, "BitstreamSwitching") ||
				n.hasAttribute("bitstreamSwitching"),
		)
	)
		throw new PackageFault("unsupported");
	const primary = nodes[0];
	if (!primary || nodes.some((n) => n.localName !== primary.localName))
		throw new PackageFault("unsupported");
	const scale = numberOf(inherited(nodes, "timescale"), 1),
		offset = numberOf(inherited(nodes, "presentationTimeOffset"), 0);
	const starts = timeline(nodes, { scale, offset, durationUs }, remaining);
	const first = numberOf(inherited(nodes, "startNumber"), 1);
	const last = inherited(nodes, "endNumber");
	if (last !== null && numberOf(last) !== first + starts.length - 1)
		throw new PackageFault("duration");
	let segments: Segment[];
	if (primary.localName === "SegmentList") {
		const initNode = nodes.map((n) => one(n, "Initialization")).find(Boolean);
		const init = initNode ? listFile(base, initNode, "sourceURL") : undefined;
		const urls = nodes
			.map((n) => children(n, "SegmentURL"))
			.find((arr) => arr.length);
		if (!urls || urls.length !== starts.length)
			throw new PackageFault("duration");
		segments = starts.map(({ startUs, durationUs }, i) => {
			const node = urls[i];
			if (!node) throw new PackageFault("missing");
			return {
				startUs,
				durationUs,
				media: listFile(base, node, "media"),
				init,
			};
		});
	} else {
		const media = inherited(nodes, "media"),
			initialization = inherited(nodes, "initialization");
		if (
			!media ||
			nodes.some((n) => one(n, "Initialization")) ||
			(initialization && /\$(Number|Time)/.test(initialization))
		)
			throw new PackageFault("unsupported");
		const init = initialization
			? {
					uri: resolveRelative(
						base,
						expand(initialization, id, bandwidth, 0, 0),
					),
				}
			: undefined;
		segments = starts.map(({ time, startUs, durationUs }, i) => ({
			startUs,
			durationUs,
			init,
			media: {
				uri: resolveRelative(
					base,
					expand(media, id, bandwidth, first + i, time),
				),
			},
		}));
	}
	return { id, kind, encrypted, group, segments };
}

/** Static MPDs only. Resolve paths inside the caller's folder index, never through DOM URLs. */
export function parseDash(path: string, xml: string): DashTrack[] {
	if (xml.length > MAX_PLAYLIST_BYTES) throw new PackageFault("limit");
	if (
		/<!\s*(?:DOCTYPE|ENTITY)|<\?(?!xml\s)|\bxlink:href\s*=|\bxml:base\s*=/i.test(
			xml,
		)
	)
		throw new PackageFault("unsupported");
	const doc = new DOMParser().parseFromString(xml, "application/xml");
	const root = doc.documentElement;
	if (
		root?.localName !== "MPD" ||
		doc.getElementsByTagName("parsererror").length ||
		doc.doctype
	)
		throw new PackageFault("invalid");
	if (
		root.getAttribute("type") !== null &&
		root.getAttribute("type") !== "static"
	)
		throw new PackageFault("live");
	const elements = doc.getElementsByTagName("*");
	if (elements.length > 35_000) throw new PackageFault("limit");
	for (const node of elements)
		if (node.hasAttributeNS("http://www.w3.org/1999/xlink", "href"))
			throw new PackageFault("outside");
	const mpd = childBase(path, root),
		total = duration(root.getAttribute("mediaPresentationDuration"));
	const periods = children(root, "Period");
	if (!periods.length || periods.length > MAX_TRACKS)
		throw new PackageFault("invalid");
	let elapsed = 0,
		remaining = MAX_SEGMENTS;
	const tracks: DashTrack[] = [];
	for (const [i, p] of periods.entries()) {
		const start = duration(p.getAttribute("start")) ?? elapsed;
		if (start !== elapsed) throw new PackageFault("timeline");
		const next = periods[i + 1],
			end = next ? duration(next.getAttribute("start")) : total;
		const length =
			duration(p.getAttribute("duration")) ?? (end === null ? 0 : end - start);
		if (length <= 0 || start + length > MAX_DURATION_US)
			throw new PackageFault("duration");
		if (end !== null && length + start !== end)
			throw new PackageFault(next ? "timeline" : "duration");
		elapsed += length;
		const base = childBase(mpd, p),
			adaptations = children(p, "AdaptationSet");
		if (!adaptations.length) throw new PackageFault("unsupported");
		const ids = new Set<string>();
		for (const [a, adaptation] of adaptations.entries()) {
			const refs = children(adaptation, "Representation"),
				folder = childBase(base, adaptation);
			if (!refs.length) throw new PackageFault("invalid");
			if (refs.length + tracks.length > MAX_TRACKS)
				throw new PackageFault("limit");
			for (const rep of refs) {
				const track = representation(
					[rep, adaptation, p],
					childBase(folder, rep),
					`${i}/${a}`,
					length,
					remaining,
				);
				if (ids.has(track.id)) throw new PackageFault("ambiguous");
				ids.add(track.id);
				remaining -= track.segments.length;
				tracks.push({ ...track, periodIndex: i, periodStartUs: start });
			}
		}
	}
	return tracks;
}
