import { parseMediaPlaylist } from "@bitovp/core";

const MAX_MANIFEST_BYTES = 512 * 1024;

export type OriginTarget = "hls" | "variant" | "audio" | "dash";
export type OriginReading = {
	target: OriginTarget;
	/** Comparable only between samples of the same resource. Never rendered or persisted. */
	resource: string;
	position: number | null;
	ended?: boolean;
	hasRepresentations?: boolean;
	failure?: number | "unreadable";
};

class HttpFailure extends Error {
	constructor(readonly status: number) {
		super();
	}
}

async function manifestText(
	url: URL,
	signal: AbortSignal,
	requireQueryless: boolean,
) {
	// Fetch's credentials mode does not remove credentials in the URL itself.
	if (requireQueryless && url.href.split("#", 1)[0]?.includes("?")) {
		throw new Error();
	}
	const response = await fetch(url.href, {
		signal,
		mode: "cors",
		credentials: "omit",
		referrerPolicy: "no-referrer",
		redirect: "error",
		cache: "no-store",
	});
	if (
		!response.ok ||
		!response.body ||
		Number(response.headers.get("content-length")) > MAX_MANIFEST_BYTES
	) {
		void response.body?.cancel().catch(() => {});
		if (!response.ok) throw new HttpFailure(response.status);
		throw new Error();
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let size = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			size += value.byteLength;
			if (size > MAX_MANIFEST_BYTES) {
				void reader.cancel().catch(() => {});
				throw new Error();
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

function failure(
	target: OriginTarget,
	resource: string,
	error: unknown,
): OriginReading {
	return {
		target,
		resource,
		position: null,
		failure: error instanceof HttpFailure ? error.status : "unreadable",
	};
}

function hlsReading(
	target: OriginTarget,
	resource: string,
	text: string,
): OriginReading {
	if (!/^#EXTM3U(?:\r?\n|$)/.test(text)) throw new Error();
	const parsed = parseMediaPlaylist(text);
	// A DVR window may grow without rolling off a single segment. The most
	// recent sequence includes the number of complete segments in the window.
	const last = (parsed.mediaSequence ?? 0) + parsed.segmentCount - 1;
	return {
		target,
		resource,
		position:
			parsed.segmentCount > 0 && Number.isSafeInteger(last) && last >= 0
				? last
				: null,
		ended: parsed.hasEndlist,
	};
}

function attribute(line: string, key: string) {
	// Keep quoted CODECS/display names containing commas intact.
	for (const item of line
		.slice(line.indexOf(":") + 1)
		.matchAll(/(?:^|,)([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
		if (item[1] === key) return item[2]?.replace(/^"|"$/g, "");
	}
	return undefined;
}

async function readVariant(
	target: OriginTarget,
	value: string,
	base: URL,
	signal: AbortSignal,
	requireQueryless: boolean,
): Promise<OriginReading> {
	try {
		const url = new URL(value, base);
		if (
			url.origin !== base.origin ||
			url.username ||
			url.password ||
			value.includes("{$")
		)
			throw new Error();
		return hlsReading(
			target,
			url.href,
			await manifestText(url, signal, requireQueryless),
		);
	} catch (error) {
		return failure(target, value, error);
	}
}

/** Browser-only. Follow at most the first HLS variant and its matching audio
 * rendition, both on the registered host. Never fetch segments, keys or MPD links. */
export async function readLiveOrigin(
	url: string,
	kind: "HLS" | "DASH",
	signal: AbortSignal,
	{ requireQueryless = false }: { requireQueryless?: boolean } = {},
): Promise<OriginReading[]> {
	const root = kind === "HLS" ? "hls" : "dash";
	try {
		const base = new URL(url);
		if (base.protocol !== "https:" || base.username || base.password)
			throw new Error();
		const text = await manifestText(base, signal, requireQueryless);
		if (kind === "DASH") {
			if (/<!DOCTYPE/i.test(text)) throw new Error();
			const document = new DOMParser().parseFromString(text, "application/xml");
			const mpd = document.documentElement;
			if (
				mpd.localName !== "MPD" ||
				mpd.namespaceURI !== "urn:mpeg:dash:schema:mpd:2011"
			)
				throw new Error();
			const time = Date.parse(mpd.getAttribute("publishTime") ?? "");
			return [
				{
					target: "dash",
					resource: url,
					position: Number.isFinite(time) ? time : null,
					ended: mpd.getAttribute("type") !== "dynamic",
					hasRepresentations:
						mpd.getElementsByTagNameNS(mpd.namespaceURI, "Representation")
							.length > 0,
				},
			];
		}
		const lines = text
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		if (lines[0] !== "#EXTM3U") throw new Error();
		const variantIndex = lines.findIndex((line) =>
			line.startsWith("#EXT-X-STREAM-INF:"),
		);
		if (variantIndex === -1) return [hlsReading("hls", url, text)];
		const variant = lines[variantIndex];
		const uri = lines[variantIndex + 1];
		if (!variant || !uri || uri.startsWith("#")) throw new Error();
		const requests = [
			readVariant("variant", uri, base, signal, requireQueryless),
		];
		const group = attribute(variant, "AUDIO");
		const renditions = group
			? lines.filter(
					(line) =>
						line.startsWith("#EXT-X-MEDIA:") &&
						attribute(line, "TYPE") === "AUDIO" &&
						attribute(line, "GROUP-ID") === group,
				)
			: [];
		const audio =
			renditions.find((line) => attribute(line, "DEFAULT") === "YES") ??
			renditions[0];
		const audioUri = audio && attribute(audio, "URI");
		if (audioUri)
			requests.push(
				readVariant("audio", audioUri, base, signal, requireQueryless),
			);
		return await Promise.all(requests);
	} catch (error) {
		return [failure(root, url, error)];
	}
}

export type TimedOriginReading = OriginReading & {
	observedAt: number;
	advancedAt: number | null;
	unchangedSince: number | null;
};

export function updateOriginReadings(
	previous: TimedOriginReading[],
	readings: OriginReading[],
	now: number,
): TimedOriginReading[] {
	return readings.map((reading) => {
		const prior = previous.find(
			(p) => p.target === reading.target && p.resource === reading.resource,
		);
		let advancedAt: number | null = null;
		let unchangedSince: number | null = null;
		if (
			prior?.position != null &&
			!prior.ended &&
			reading.position !== null &&
			!reading.ended
		) {
			if (reading.position > prior.position) advancedAt = now;
			else if (reading.position === prior.position) {
				advancedAt = prior.advancedAt;
				unchangedSince = prior.unchangedSince ?? prior.observedAt;
			}
		}
		return { ...reading, observedAt: now, advancedAt, unchangedSince };
	});
}
