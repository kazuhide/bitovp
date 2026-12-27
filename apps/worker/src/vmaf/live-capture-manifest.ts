import { posix } from "node:path";
import {
	type LiveCaptureTarget,
	type LiveChannelPlan,
	liveHlsEntryUris,
	selectLiveManifestMuxings,
} from "@bitovp/core";
import type { ObjectStorageBrowser } from "@bitovp/storage";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { CapturedClip } from "./live-capture";
import type { CaptureCoverage } from "./live-capture-timing";
import { pinObject } from "./live-capture-version";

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

function mediaKey(manifestKey: string, uri: string) {
	if (!uri || /^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith("//"))
		throw Error("Unverified manifest origin");
	const relative = decodeURIComponent(uri.split(/[?#]/)[0] ?? "");
	return posix.resolve("/", posix.dirname(manifestKey), relative).slice(1);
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
	let media = false;
	let init: string | undefined;
	const entries = new Map<
		string,
		{ epoch: number; order: number; init?: string; gap: boolean }
	>();
	for (const line of lines) {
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
		else if (line.startsWith("#EXTINF:")) {
			const duration = Number(line.slice("#EXTINF:".length).split(",")[0]);
			if (!Number.isFinite(duration) || duration <= 0 || media)
				throw Error("Invalid HLS duration");
			media = true;
		} else if (line === "#EXT-X-GAP") gap = true;
		else if (line.startsWith("#EXT-X-MAP:"))
			init = mediaKey(
				manifestKey,
				/(?:[:,])URI="([^"]+)"/.exec(line)?.[1] ?? "",
			);
		else if (line && !line.startsWith("#")) {
			if (!media) throw Error("Not an HLS media playlist");
			media = false;
			const key = mediaKey(manifestKey, line);
			if (entries.has(key)) throw Error("Ambiguous HLS segment version");
			entries.set(key, { epoch, order: entries.size, init, gap });
			gap = false;
		}
	}
	let start: number | undefined;
	let end: number | undefined;
	let latest: number | undefined;
	let next: number | undefined;
	const initKey = clip.container === "FMP4" ? clip.objects[0]?.key : undefined;
	for (const object of clip.objects.toReversed()) {
		if (object.number === undefined) continue;
		const entry = entries.get(object.key);
		if (!entry || entry.gap || entry.init !== initKey) {
			if (latest !== undefined) break;
			continue;
		}
		if (
			latest !== undefined &&
			(entry.epoch !== latest || entry.order + 1 !== next)
		)
			break;
		latest = entry.epoch;
		next = entry.order;
		start = object.ptsStartSec;
		end ??= object.ptsEndSec;
	}
	if (start === undefined || end === undefined || latest === undefined)
		throw Error("Unknown HLS coverage");
	return { start, end, epoch: String(latest) };
}

async function dashEpoch(text: string, key: string, clip: CapturedClip) {
	if (/<!DOCTYPE/i.test(text) || XMLValidator.validate(text) !== true)
		throw Error("Invalid MPD");
	const { MPD } = new XMLParser({
		ignoreAttributes: false,
		processEntities: false,
		removeNSPrefix: true,
	}).parse(text);
	// Without a proven mapping of object keys to Periods, never combine them.
	const period = MPD?.Period;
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
	const matching = representationInfo.filter(({ attributes, segmentInfo }) => {
		const template = segmentInfo?.template as
			| {
					media?: string;
					initialization?: { sourceURL?: string };
					startNumber?: number;
			  }
			| undefined;
		if (
			!template?.media ||
			!template.initialization?.sourceURL ||
			!attributes.baseUrl
		)
			return false;
		return clip.objects.every((object) => {
			const number = object.number;
			if (number !== undefined && number < (template.startNumber ?? 1))
				return false;
			const uri =
				number === undefined
					? template.initialization?.sourceURL
					: template.media;
			if (!uri) return false;
			const path = uri
				.replaceAll("$RepresentationID$", () => attributes.id ?? "")
				.replaceAll("$Bandwidth$", () => String(attributes.bandwidth))
				.replace(/\$Number(?:%0(\d{1,2})d)?\$/g, (_match, width?: string) =>
					String(number).padStart(Number(width ?? 0), "0"),
				);
			const url = new URL(path, attributes.baseUrl);
			return (
				url.origin === origin &&
				decodeURIComponent(url.pathname.slice(1)) === object.key
			);
		});
	});
	if (matching.length !== 1)
		throw Error("Unverified DASH capture representation");
	return JSON.stringify([
		MPD["@_availabilityStartTime"],
		period["@_id"],
		period["@_start"],
	]);
}

export async function captureManifestBounds(
	plan: LiveChannelPlan,
	target: LiveCaptureTarget,
	clip: CapturedClip,
	browser: ObjectStorageBrowser,
) {
	const bounds: CaptureCoverage = { epochs: new Map() };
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
		if (!mirror && manifest.destination.outputKey !== target.outputKey)
			throw Error("Unverified manifest destination");
		const name =
			manifest.kind === "HLS"
				? liveHlsEntryUris(plan).get(target.renditionKey)
				: manifest.manifestName;
		if (!name) throw Error("Unknown manifest key");
		const key = posix.join(manifest.destination.path, name).replace(/^\/+/, "");
		const text = await readSnapshot(browser, clip.bucket, key);
		if (manifest.kind === "DASH")
			bounds.epochs.set(manifest.key, await dashEpoch(text, key, clip));
		else {
			const hls = hlsBounds(text, key, clip);
			bounds.epochs.set(manifest.key, hls.epoch);
			bounds.start = Math.max(bounds.start ?? -Infinity, hls.start);
			bounds.end = Math.min(bounds.end ?? Infinity, hls.end);
		}
	}
	if (!bounds.epochs.size) throw Error("Unknown capture manifest");
	return bounds;
}
