import { posix } from "node:path";
import {
	type LiveCaptureTarget,
	type LiveChannelPlan,
	liveHlsEntryUris,
	selectLiveManifestMuxings,
} from "@bitovp/core";
import type { ObjectStorageBrowser } from "@bitovp/storage";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import type { CapturedClip } from "./live-capture";
import type { CaptureCoverage, CapturedObject } from "./live-capture-timing";
import { pinObject } from "./live-capture-version";

const manifestInstant = z.iso
	.datetime({ offset: true })
	// Date.parse truncates significant fractions beyond milliseconds.
	// Trailing zeroes in a high-precision representation are harmless.
	.refine((value) => !/\.\d{3}0*[1-9]/.test(value))
	.transform((value) => Date.parse(value))
	.pipe(z.number());
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

// Manifests are rolling snapshots. Read one named version, never a URL found
// in a playlist. A newer playlist must not invalidate already pinned media.
async function readSnapshot(
	browser: ObjectStorageBrowser,
	bucket: string,
	key: string,
) {
	const head = await browser.headObject?.({ bucket, key });
	const pin = head && pinObject(head);
	if (!pin || !browser.getObject || pin.expectSize > MAX_MANIFEST_BYTES)
		throw Error("Unavailable manifest version");
	const stream = await browser.getObject({ bucket, key, ...pin });
	let bytes = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		const data = Buffer.from(chunk);
		bytes += data.length;
		if (bytes > pin.expectSize) throw Error("Oversized manifest");
		chunks.push(data);
	}
	if (bytes !== pin.expectSize) throw Error("Incomplete manifest");
	return Buffer.concat(chunks).toString("utf8");
}

// These S3 GET flags request a subresource.
// Only match their wire forms so ordinary query values remain usable.
const s3SubresourceFlags = new Set([
	"acl",
	"annotation",
	"attributes",
	"legal-hold",
	"part",
	"retention",
	"tagging",
	"torrent",
]);

// Only an exact, single version selector can identify the bytes we read.
// Authentication parameters do not change the object. Never log the query.
function matchesObjectVersion(search: string, object: CapturedObject) {
	if (!search) return true;
	let selected = false;
	for (const [name, value] of new URLSearchParams(search)) {
		const key = name.toLowerCase();
		// A direct Azure Blob GET uses neither selector. Even the same
		// blob path may request account properties or a component instead
		// of bytes. SAS fields (including sr and sig) are independent.
		if (key === "comp" || key === "restype") return false;
		// A matching version cannot turn a snapshot, an individual part
		// or a multipart listing into the full object read by the worker.
		if (
			key === "snapshot" ||
			key === "partnumber" ||
			key === "uploadid" ||
			(value === "" && s3SubresourceFlags.has(key))
		)
			return false;
		if (key !== "versionid" && key !== "generation") continue;
		const pinned = key === "versionid" ? object.versionId : object.generation;
		if (selected || !pinned || value !== pinned) return false;
		selected = true;
	}
	return true;
}

function hlsReference(manifestKey: string, uri: string) {
	if (!uri || /^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith("//"))
		throw Error("Unverified manifest origin");
	const path = uri.split(/[?#]/, 1)[0] ?? "";
	return {
		key: posix
			.resolve("/", posix.dirname(manifestKey), decodeURIComponent(path))
			.slice(1),
		search: uri.slice(path.length).split("#", 1)[0] ?? "",
	};
}

/**
 * Retain the latest consecutive run actually present in the playlist. A
 * publishing delay can leave the last media object outside it. A discontinuity
 * starts a new epoch even if the timestamps themselves continue increasing.
 */
function hlsBounds(text: string, manifestKey: string, clip: CapturedClip) {
	const lines = text
		.trim()
		.split(/\r?\n/)
		.map((s) => s.trim());
	if (lines.shift() !== "#EXTM3U") throw Error("Invalid HLS capture manifest");
	let epoch = 0;
	let gap = false;
	let dateTime: number | undefined;
	let media = false;
	let init: ReturnType<typeof hlsReference> | undefined;
	const entries = new Map<
		string,
		{
			epoch: number;
			order: number;
			init?: ReturnType<typeof hlsReference>;
			search: string;
			gap: boolean;
			dateTime?: number;
		}
	>();
	for (const line of lines) {
		// An HLS variable can expand to a different path or an entire
		// version selector. Do not interpret an unresolved URI as current.
		if (
			line.includes("{$") &&
			(!line.startsWith("#") || line.startsWith("#EXT-X-MAP:"))
		) {
			clip.selection.timing.reasons.push("capture-hls-unmapped");
			throw Error("Unresolved HLS object variable");
		}
		if (
			line.startsWith("#EXT-X-BYTERANGE:") ||
			(line.startsWith("#EXT-X-MAP:") && /[:,]\s*BYTERANGE\s*=/.test(line))
		) {
			// This reader downloads whole objects. No byte offset can be
			// mapped to the first decoded picture of a partial object.
			clip.selection.timing.reasons.push("capture-hls-unmapped");
			throw Error("Unsupported HLS byte range");
		}
		if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
			const value = line.slice("#EXT-X-DISCONTINUITY-SEQUENCE:".length);
			if (
				entries.size ||
				!/^\d+$/.test(value) ||
				!Number.isSafeInteger(Number(value))
			)
				throw Error("Invalid HLS epoch");
			epoch = Number(value);
		} else if (line === "#EXT-X-DISCONTINUITY") epoch++;
		else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
			// A bad date invalidates the clock, not the GAP flags, epoch or
			// membership. Another rendition or DASH timeline cannot waive these.
			const tag = manifestInstant.safeParse(
				// Some producers use ISO basic UTC offsets (+0900).
				line
					.slice("#EXT-X-PROGRAM-DATE-TIME:".length)
					.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"),
			);
			dateTime = dateTime === undefined && tag.success ? tag.data : Number.NaN;
		} else if (line.startsWith("#EXTINF:")) {
			const duration = Number(line.slice("#EXTINF:".length).split(",")[0]);
			if (!Number.isFinite(duration) || duration <= 0 || media)
				throw Error("Invalid HLS duration");
			media = true;
		} else if (line === "#EXT-X-GAP") gap = true;
		else if (line.startsWith("#EXT-X-MAP:"))
			init = hlsReference(
				manifestKey,
				/(?:[:,])URI="([^"]+)"/.exec(line)?.[1] ?? "",
			);
		else if (line && !line.startsWith("#")) {
			if (!media) throw Error("Not an HLS media playlist");
			media = false;
			const { key, search } = hlsReference(manifestKey, line);
			if (entries.has(key)) throw Error("Ambiguous HLS segment version");
			entries.set(key, {
				epoch,
				order: entries.size,
				init,
				search,
				gap,
				dateTime,
			});
			dateTime = undefined;
			gap = false;
		}
	}
	// A playlist can explicitly rule out every physical object. This is
	// stronger than an absent playlist, even if decoding yielded no PTS.
	const selected = clip.objects.filter((item) => item.number !== undefined);
	const published = selected.flatMap((item) => entries.get(item.key) ?? []);
	if (published.length && published.every((entry) => entry.gap)) return null;
	// A new epoch may legitimately restart PTS at zero. A nominal slice
	// cannot locate that boundary, a GAP or the end of the published run.
	if (
		clip.selection.timing.ptsStartSec === undefined &&
		published.length &&
		(published.length !== selected.length ||
			published.some(
				(entry) =>
					entry.gap ||
					entry.epoch !== published[0]?.epoch ||
					entry.init?.key !== published[0]?.init?.key,
			))
	) {
		clip.selection.timing.reasons.push("capture-hls-unmapped");
		throw Error("Cannot locate HLS exclusions on the decoded timeline");
	}
	let start: number | undefined;
	let end: number | undefined;
	let latest: number | undefined;
	let programOriginMs: number | undefined;
	let latestProgramOriginMs: number | undefined;
	let next: number | undefined;
	const initObject = clip.container === "FMP4" ? clip.objects[0] : undefined;
	// An EXT-X-MAP declaration can cover the entire playlist. Check its
	// query once per declaration, even if the same key is used again.
	let checkedInit: typeof init;
	for (const object of clip.objects.toReversed()) {
		if (object.number === undefined) continue;
		const entry = entries.get(object.key);
		if (!entry || entry.gap || entry.init?.key !== initObject?.key) {
			if (latest !== undefined) break;
			continue;
		}
		if (
			latest !== undefined &&
			(entry.epoch !== latest || entry.order + 1 !== next)
		)
			break;
		if (
			!matchesObjectVersion(entry.search, object) ||
			(entry.init &&
				entry.init !== checkedInit &&
				initObject &&
				!matchesObjectVersion(entry.init.search, initObject))
		) {
			clip.selection.timing.reasons.push("capture-hls-unmapped");
			throw Error("Unverified HLS object version");
		}
		checkedInit = entry.init;
		// Only extrapolate along the measured, contiguous run in this epoch.
		// Upload timestamps and playlist durations cannot anchor an airing.
		if (entry.dateTime !== undefined && object.ptsStartSec !== undefined) {
			const anchor = entry.dateTime - object.ptsStartSec * 1000;
			programOriginMs = Math.min(programOriginMs ?? Infinity, anchor);
			latestProgramOriginMs = Math.max(
				latestProgramOriginMs ?? -Infinity,
				anchor,
			);
		}
		latest = entry.epoch;
		next = entry.order;
		start = object.ptsStartSec;
		end ??= object.ptsEndSec;
	}
	if (start === undefined || end === undefined || latest === undefined)
		throw Error("Unknown HLS coverage");
	return {
		start,
		end,
		epoch: String(latest),
		programOriginMs,
		latestProgramOriginMs,
	};
}

// mpd-parser resolves inherited URLs but uses permissive parseInt for timing.
// Read the original attributes of that same representation for clock/range proof.
type DashElement = {
	[attribute: `@_${string}`]: string | undefined;
	BaseURL?: DashElement[];
	AdaptationSet?: DashElement[];
	Representation?: DashElement[];
	SegmentTemplate?: DashElement;
	SegmentTimeline?: DashElement;
	S?: DashElement[];
};

function inheritedTemplate(
	mpd: DashElement,
	period: DashElement,
	id: string | undefined,
) {
	const matches = (period.AdaptationSet ?? []).flatMap((set) =>
		(set.Representation ?? [])
			.filter((rep) => rep["@_id"] === id)
			.map((rep) => [period, set, rep]),
	);
	const [scope] = matches;
	if (!scope || matches.length !== 1)
		throw Error("Ambiguous DASH representation");
	const templates = scope.map((item) => item.SegmentTemplate);
	if (templates.some(Array.isArray)) throw Error("Ambiguous DASH template");
	const template: DashElement = {
		...templates[0],
		...templates[1],
		...templates[2],
	};
	if (mpd["@_type"] === "dynamic") {
		// BaseURL availability offsets accumulate across the hierarchy. Do
		// not claim a complete interval for unsupported delivery schedules.
		const bases = [mpd, ...scope].flatMap((item) => item.BaseURL ?? []);
		for (const node of [template, ...bases]) {
			if (
				!/^[+-]?0+(?:\.0+)?$/.test(node["@_availabilityTimeOffset"] ?? "0") ||
				!["true", "1"].includes(node["@_availabilityTimeComplete"] ?? "true")
			)
				throw Error("Unverified DASH availability timing");
		}
	}
	return template;
}

function ticks(value: string | undefined) {
	if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
		throw Error("Invalid DASH integer");
	return Number(value);
}

function seconds(value: string) {
	const m =
		/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
			value,
		);
	if (!m || value === "P" || value.endsWith("T"))
		throw Error("Invalid DASH duration");
	const result =
		Number(m[1] ?? 0) * 86400 +
		Number(m[2] ?? 0) * 3600 +
		Number(m[3] ?? 0) * 60 +
		Number(m[4] ?? 0);
	if (!Number.isFinite(result)) throw Error("Invalid DASH duration");
	return result;
}

/** Walk encoded runs, never expand the MPD's untrusted repeat counts. */
function publishedDashRange(
	clip: CapturedClip,
	template: DashElement,
	scale: number,
	periodEnd: number,
	periodDuration: number,
) {
	const captured = clip.objects.filter(
		(o): o is typeof o & { number: number } => o.number !== undefined,
	);
	let number = ticks(template["@_startNumber"] ?? "1");
	const endNumber =
		template["@_endNumber"] === undefined
			? Infinity
			: ticks(template["@_endNumber"]);
	if (
		endNumber < number ||
		captured.some((o) => !Number.isSafeInteger(o.number))
	)
		throw Error("Invalid DASH segment range");
	const media = captured.filter(
		(o) => o.number >= number && o.number <= endNumber,
	);
	// The ordered selection is contiguous. Number bounds can trim either
	// end, and a finite timeline or Period can only shorten the suffix.
	function retained(count: number) {
		if (count !== captured.length)
			clip.selection.timing.reasons.push("capture-manifest-unknown");
		if (!count) return { start: 0, end: 0 };
		const start = media[0]?.ptsStartSec;
		const end = media[count - 1]?.ptsEndSec;
		if (start === undefined || end === undefined)
			throw Error("Unknown DASH segment interval");
		return { start, end };
	}
	if (template.SegmentTimeline === undefined) {
		const duration = ticks(template["@_duration"]);
		if (!duration) throw Error("Invalid DASH segment duration");
		const outside = media.findIndex((o) => {
			const start = (o.number - number) * duration;
			if (!Number.isSafeInteger(start))
				throw Error("Invalid DASH segment start");
			return start >= periodDuration * scale;
		});
		return retained(outside === -1 ? media.length : outside);
	}
	const runs = template.SegmentTimeline.S ?? [];
	if (!runs.length) throw Error("Missing DASH timeline");
	let time = 0;
	let selected = 0;
	for (const [i, run] of runs.entries()) {
		const start = run["@_t"] === undefined ? time : ticks(run["@_t"]);
		const d = ticks(run["@_d"]);
		if (
			!d ||
			start < time ||
			(run["@_n"] !== undefined && ticks(run["@_n"]) !== number)
		)
			throw Error("Invalid DASH timeline");
		let count: number;
		if (run["@_r"] === "-1") {
			const next = runs[i + 1];
			const limit = next ? ticks(next["@_t"]) : periodEnd;
			count = Number.isFinite(limit)
				? Math.ceil((limit - start) / d)
				: endNumber - number + 1;
		} else {
			count = 1 + ticks(run["@_r"] ?? "0");
		}
		time = start + count * d;
		const nextNumber = number + count;
		if (
			count <= 0 ||
			!Number.isSafeInteger(time) ||
			!Number.isSafeInteger(nextNumber)
		)
			throw Error("Unbounded DASH timeline");
		while (selected < media.length) {
			const object = media[selected];
			if (!object || object.number >= nextNumber) break;
			const tick = start + (object.number - number) * d;
			// Match the pinned object's video interval, not merely its name.
			if (
				object.number < number ||
				object.ptsStartSec === undefined ||
				object.ptsEndSec === undefined ||
				Math.abs(object.ptsStartSec - tick / scale) > 0.00002 ||
				Math.abs(object.ptsEndSec - (tick + d) / scale) > 0.00002
			)
				throw Error("Unverified DASH timeline interval");
			selected++;
		}
		number = nextNumber;
	}
	return retained(selected);
}

/** An open numbered template names future segments too. Use the admitted
 * upper bound and the live DVR floor at the time this MPD was actually read.
 * Both clocks are Period-relative until translated back to measured media PTS. */
function dynamicDashWindow(
	mpd: DashElement,
	template: DashElement,
	clip: CapturedClip,
	periodStart: number,
	periodDuration: number,
	scale: number,
	offsetSec: number,
) {
	const ast = manifestInstant.parse(mpd["@_availabilityStartTime"]);
	const admitted = manifestInstant.parse(clip.selection.to);
	const now = Date.now();
	const expiry = mpd["@_availabilityEndTime"];
	if (expiry !== undefined && now >= manifestInstant.parse(expiry))
		return { start: 0, end: 0 };
	const depth = Math.min(
		...[mpd, template].map((item) =>
			item["@_timeShiftBufferDepth"] === undefined
				? Infinity
				: seconds(item["@_timeShiftBufferDepth"]),
		),
	);
	const floor = Math.max(0, (now - ast) / 1000 - periodStart - depth);
	const edge = Math.min(
		periodDuration,
		(Math.min(now, admitted) - ast) / 1000 - periodStart,
	);
	let start = floor + offsetSec;
	let end = edge + offsetSec;
	const first = ticks(template["@_startNumber"] ?? "1");
	const duration =
		template.SegmentTimeline === undefined
			? ticks(template["@_duration"]) / scale
			: undefined;
	for (const object of clip.objects) {
		if (object.number === undefined) continue;
		if (object.ptsStartSec === undefined || object.ptsEndSec === undefined)
			throw Error("Unknown DASH segment clock");
		// The timeline was checked against the measured PTS. For duration-only
		// addressing, also require the URL number to be in the published range.
		const measuredEnd = Math.min(periodDuration, object.ptsEndSec - offsetSec);
		const expectedEnd =
			duration === undefined
				? measuredEnd
				: Math.min(periodDuration, (object.number - first + 1) * duration);
		if (expectedEnd <= floor) start = Math.max(start, object.ptsEndSec);
		// A partially published next segment has no complete sample proof.
		if (expectedEnd > edge + 0.000002 || measuredEnd > edge + 0.000002)
			end = Math.min(end, object.ptsStartSec);
	}
	return { start, end };
}

async function dashBounds(text: string, key: string, clip: CapturedClip) {
	if (/<!DOCTYPE/i.test(text) || XMLValidator.validate(text) !== true)
		throw Error("Invalid MPD");
	const { MPD } = new XMLParser({
		ignoreAttributes: false,
		processEntities: false,
		removeNSPrefix: true,
		isArray: (name) =>
			name === "BaseURL" ||
			name === "AdaptationSet" ||
			name === "Representation" ||
			name === "S",
	}).parse(text);
	// Without a proven mapping of object keys to Periods, never combine them.
	const period: DashElement | undefined = MPD?.Period;
	if (period === undefined || Array.isArray(period))
		throw Error("Ambiguous DASH period");
	// Resolve the compiler's numbered templates against the same storage
	// keys. Do not expand an untrusted MPD timeline or follow external URLs.
	const dash = await import("mpd-parser");
	const origin = "https://capture.invalid";
	const { representationInfo } = dash.inheritAttributes(
		dash.stringToMpdXml(text),
		{ manifestUri: `${origin}/${key}` },
	);
	const matching = representationInfo.flatMap(({ attributes, segmentInfo }) => {
		const template = segmentInfo?.template as
			| {
					media?: string;
					initialization?: { sourceURL?: string };
			  }
			| undefined;
		if (
			!template?.media ||
			!template.initialization?.sourceURL ||
			!attributes.baseUrl
		)
			return [];
		let versionsMatch = true;
		for (const object of clip.objects) {
			const number = object.number;
			const uri =
				number === undefined
					? template.initialization?.sourceURL
					: template.media;
			if (!uri) return [];
			const path = uri
				.replaceAll("$RepresentationID$", () => attributes.id ?? "")
				.replaceAll("$Bandwidth$", () => String(attributes.bandwidth))
				.replace(/\$Number(?:%0(\d{1,2})d)?\$/g, (_match, width?: string) =>
					String(number).padStart(Number(width ?? 0), "0"),
				);
			const url = new URL(path, attributes.baseUrl);
			if (
				url.origin !== origin ||
				decodeURIComponent(url.pathname.slice(1)) !== object.key
			)
				return [];
			if (!matchesObjectVersion(url.search, object)) versionsMatch = false;
		}
		return [{ attributes, versionsMatch }];
	});
	if (matching.some((candidate) => !candidate.versionsMatch)) {
		clip.selection.timing.reasons.push("capture-dash-unmapped");
		throw Error("Unverified DASH object version");
	}
	const [match] = matching;
	if (!match || matching.length !== 1)
		throw Error("Unverified DASH capture representation");
	const dynamic = MPD["@_type"] === "dynamic";
	if (!dynamic && (MPD["@_type"] ?? "static") !== "static")
		throw Error("Unknown DASH type");
	let template: DashElement | undefined;
	try {
		template = inheritedTemplate(MPD, period, match.attributes.id);
		if (dynamic && period["@_start"] === undefined)
			throw Error("Missing DASH Period start");
		if (clip.selection.timing.ptsStartSec === undefined)
			throw Error("Missing DASH presentation timestamps");
		const scale = ticks(template["@_timescale"] ?? "1");
		if (!scale) throw Error("Invalid DASH timescale");
		const offset = ticks(template["@_presentationTimeOffset"] ?? "0");
		const start = seconds(period["@_start"] ?? "PT0S");
		const duration = Math.min(
			period["@_duration"] === undefined
				? Infinity
				: seconds(period["@_duration"]),
			MPD["@_mediaPresentationDuration"] === undefined
				? Infinity
				: seconds(MPD["@_mediaPresentationDuration"]) - start,
		);
		if (duration <= 0) throw Error("Invalid DASH period");
		const published = publishedDashRange(
			clip,
			template,
			scale,
			offset + duration * scale,
			duration,
		);
		const available = dynamic
			? dynamicDashWindow(
					MPD,
					template,
					clip,
					start,
					duration,
					scale,
					offset / scale,
				)
			: { start: offset / scale, end: offset / scale + duration };
		const range = {
			start: Math.max(published.start, available.start),
			end: Math.min(published.end, available.end),
		};
		return {
			epoch: JSON.stringify([
				MPD["@_availabilityStartTime"],
				period["@_id"],
				start,
			]),
			...range,
			shift: start - offset / scale,
			programOriginMs: dynamic
				? manifestInstant.parse(MPD["@_availabilityStartTime"]) +
					(start - offset / scale) * 1000
				: undefined,
		};
	} catch (error) {
		// Uncertain timing may allow a local estimate, but never restore
		// full-clip alignment when an advertised cut cannot be projected.
		const first = Number(template?.["@_startNumber"] ?? 1);
		if (
			!template ||
			template.SegmentTimeline !== undefined ||
			template["@_endNumber"] !== undefined ||
			clip.objects.some((o) => o.number !== undefined && o.number < first) ||
			period["@_duration"] !== undefined ||
			MPD["@_mediaPresentationDuration"] !== undefined ||
			MPD["@_timeShiftBufferDepth"] !== undefined ||
			template["@_timeShiftBufferDepth"] !== undefined ||
			(dynamic && clip.selection.timing.ptsStartSec === undefined)
		)
			clip.selection.timing.reasons.push("capture-dash-unmapped");
		throw error;
	}
}

export async function captureManifestBounds(
	plan: LiveChannelPlan,
	target: LiveCaptureTarget,
	clip: CapturedClip,
	browser: ObjectStorageBrowser,
) {
	const bounds: CaptureCoverage = { epochs: new Map() };
	let unresolved = false;
	const mirror = plan.deliveryMirrors?.some(
		(leg) => leg.outputKey === target.outputKey,
	);
	for (const manifest of plan.liveManifests) {
		if (
			!selectLiveManifestMuxings(plan, manifest).some(
				({ muxing }) =>
					muxing.streamKey === target.renditionKey &&
					muxing.destination?.path === target.segmentPrefix &&
					(muxing.kind === "CMAF" ? "FMP4" : muxing.kind) === target.kind,
			)
		)
			continue;
		try {
			if (!mirror && manifest.destination.outputKey !== target.outputKey)
				throw Error("Unverified manifest destination");
			const name =
				manifest.kind === "HLS"
					? liveHlsEntryUris(plan).get(target.renditionKey)
					: manifest.manifestName;
			if (!name) throw Error("Unknown manifest key");
			const key = posix
				.join(manifest.destination.path, name)
				.replace(/^\/+/, "");
			const text = await readSnapshot(browser, clip.bucket, key);
			const range: {
				epoch: string;
				start: number;
				end: number;
				shift?: number;
				programOriginMs?: number;
				latestProgramOriginMs?: number;
			} | null =
				manifest.kind === "DASH"
					? await dashBounds(text, key, clip)
					: hlsBounds(text, key, clip);
			if (!range) return { ...bounds, empty: true };
			if (range.shift !== undefined) {
				if (
					bounds.presentationShiftSec !== undefined &&
					bounds.presentationShiftSec !== range.shift
				) {
					clip.selection.timing.reasons.push("capture-dash-unmapped");
					throw Error("Conflicting DASH presentation clocks");
				}
				bounds.presentationShiftSec = range.shift;
			}
			const anchor = range.programOriginMs;
			if (anchor !== undefined) {
				// Compare the complete span, not consecutive differences. A
				// one-millisecond drift per fragment accumulates over a run.
				bounds.programOriginMs = Math.min(
					bounds.programOriginMs ?? Infinity,
					anchor,
				);
				bounds.latestProgramOriginMs = Math.max(
					bounds.latestProgramOriginMs ?? -Infinity,
					range.latestProgramOriginMs ?? anchor,
				);
			}
			bounds.epochs.set(manifest.key, range.epoch);
			bounds.start = Math.max(bounds.start ?? -Infinity, range.start);
			bounds.end = Math.min(bounds.end ?? Infinity, range.end);
		} catch {
			unresolved = true;
			clip.selection.timing.reasons.push("capture-manifest-unknown");
		}
	}
	// A verified clock from one protocol says nothing about exclusions
	// in an unresolved sibling. Keep proved trims but withhold its scores.
	if (unresolved && bounds.epochs.size)
		clip.selection.timing.reasons.push("capture-manifest-unmapped");
	if (!bounds.epochs.size && !unresolved)
		throw Error("Unknown capture manifest");
	return bounds;
}
