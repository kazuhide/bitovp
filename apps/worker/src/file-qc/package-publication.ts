import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { FileQcPackageRendition } from "@bitovp/db";
import { z } from "zod";
import { type PackageStore, packageStoreSchema } from "./package-store";
import {
	inspectPackageTrack,
	type PackageTrack,
	readPackagePart,
} from "./package-track";

export const packageRequestSchema = z.strictObject({
	organizationId: z.uuid(),
	referenceId: z.uuid(),
	format: z.enum(["HLS", "DASH"]),
	destination: packageStoreSchema,
	renditions: z
		.array(
			z.strictObject({
				file: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.mp4$/),
				reportId: z.uuid(),
				profileDigest: z.string().regex(/^[a-f0-9]{64}$/),
			}),
		)
		.min(2)
		.max(12),
});

type Request = z.infer<typeof packageRequestSchema>;
type Gate = (renditions: readonly FileQcPackageRendition[]) => Promise<void>;

type Segment = { duration: number; size: number };
function targetDuration(parts: readonly Segment[], timescale: number) {
	return Math.ceil(Math.max(...parts.map((p) => p.duration)) / timescale);
}

// RFC 8216 section 4.1. A short final fragment cannot by itself define the peak.
export function hlsPeakBandwidth(parts: readonly Segment[], timescale: number) {
	const target = targetDuration(parts, timescale) * timescale;
	let peak = 0;
	let windows = 0;
	for (let i = 0; i < parts.length; i++) {
		let ticks = 0,
			bytes = 0;
		for (let k = i; k < parts.length; k++) {
			const next = parts[k];
			if (!next || (ticks + next.duration) * 2 > 3 * target) break;
			// Reject pathological runs of tiny fragments rather than doing unbounded work.
			if (++windows > 1_000_000)
				throw new Error("Excessive HLS segment density");
			bytes += next.size;
			ticks += next.duration;
			if (ticks * 2 >= target) {
				const bits = BigInt(bytes) * 8n * BigInt(timescale);
				peak = Math.max(
					peak,
					Number((bits + BigInt(ticks) - 1n) / BigInt(ticks)),
				);
			}
		}
	}
	if (!peak || !Number.isSafeInteger(peak))
		throw new Error("No usable HLS bitrate window");
	return peak;
}
function hlsMedia(track: PackageTrack, name: string) {
	return [
		"#EXTM3U",
		"#EXT-X-VERSION:7",
		`#EXT-X-TARGETDURATION:${targetDuration(track.parts, track.timescale)}`,
		"#EXT-X-PLAYLIST-TYPE:VOD",
		`#EXT-X-MAP:URI="${name}-init.mp4"`,
		...track.parts.flatMap(({ duration }, index) => [
			`#EXTINF:${(duration / track.timescale).toFixed(9)},`,
			`${name}-${index}.m4s`,
		]),
		"#EXT-X-ENDLIST",
		"",
	].join("\n");
}

function master(tracks: PackageTrack[]) {
	return [
		"#EXTM3U",
		"#EXT-X-VERSION:7",
		...tracks.flatMap(({ parts, timescale, width, height, codec }, i) => [
			`#EXT-X-STREAM-INF:BANDWIDTH=${hlsPeakBandwidth(parts, timescale)},RESOLUTION=${width}x${height},CODECS="${codec}"`,
			`v${i}.m3u8`,
		]),
		"",
	].join("\n");
}

function dashManifest(tracks: PackageTrack[], first: PackageTrack) {
	// Representation@bandwidth is an unsignedInt in the MPD schema.
	if (tracks.some(({ bandwidth }) => bandwidth > 0xffff_ffff))
		throw new Error("DASH bandwidth exceeds the unsigned 32-bit range");
	const seconds = (first.duration / first.timescale).toFixed(9);
	const longest =
		Math.max(...first.parts.map((p) => p.duration)) / first.timescale;
	const template = first.parts.map((p) => `<S d="${p.duration}"/>`).join("");
	return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" profiles="urn:mpeg:dash:profile:isoff-live:2011" mediaPresentationDuration="PT${seconds}S" minBufferTime="PT${longest.toFixed(9)}S">
<Period start="PT0S"><AdaptationSet contentType="video" mimeType="video/mp4" segmentAlignment="true">
<SegmentTemplate timescale="${first.timescale}" initialization="$RepresentationID$-init.mp4" media="$RepresentationID$-$Number$.m4s" startNumber="0"><SegmentTimeline>${template}</SegmentTimeline></SegmentTemplate>
${tracks.map(({ width, height, bandwidth, codec }, i) => `<Representation id="v${i}" width="${width}" height="${height}" bandwidth="${bandwidth}" codecs="${codec}"/>`).join("\n")}
</AdaptationSet></Period>
</MPD>\n`;
}

/** One random private prefix per attempt. The root is the only handoff to the origin. */
export async function publishPackage(
	configFile: string,
	request: Request,
	authorize: Gate,
	openStore?: (destination: Request["destination"]) => Promise<PackageStore>,
) {
	const tracks: PackageTrack[] = [];
	const receipts: FileQcPackageRendition[] = [];
	for (const item of request.renditions) {
		const track = await inspectPackageTrack(
			join(dirname(configFile), item.file),
		);
		const first = tracks[0];
		if (
			tracks.some((t) => t.sha256 === track.sha256) ||
			(first &&
				(track.timescale !== first.timescale ||
					track.parts.length !== first.parts.length ||
					track.parts.some((p, i) => p.duration !== first.parts[i]?.duration)))
		)
			throw new Error("Renditions must be distinct and segment aligned");
		const { bytes, sha256, duration, timescale } = track;
		tracks.push(track);
		receipts.push({
			reportId: item.reportId,
			profileDigest: item.profileDigest,
			width: track.width,
			height: track.height,
			frameCount: track.frameCount,
			bytes,
			sha256,
			duration,
			timescale,
		});
	}
	const first = tracks[0];
	if (!first || tracks.length < 2) throw new Error("Expected an ABR ladder");
	const hls = request.format === "HLS";
	const manifest = Buffer.from(
		hls ? master(tracks) : dashManifest(tracks, first),
	);
	await authorize(receipts);
	if (!openStore)
		return { state: "VALIDATED" as const, renditions: tracks.length };
	const store = await openStore(request.destination);
	const prefix = `bitovp-packages/${randomUUID()}/`;
	for (const [i, track] of tracks.entries()) {
		const name = `v${i}`;
		await store.create(
			`${prefix}${name}-init.mp4`,
			await readPackagePart(track.path, track.init),
			"video/mp4",
		);
		for (const [index, part] of track.parts.entries()) {
			await store.create(
				`${prefix}${name}-${index}.m4s`,
				await readPackagePart(track.path, part),
				"video/iso.segment",
			);
		}
	}
	// No provider call is made under a database transaction. Inspect the whole
	// immutable set again after transfer, before handing out any playlists.
	await authorize(receipts);
	if (request.format === "HLS") {
		for (const [i, track] of tracks.entries()) {
			await store.create(
				`${prefix}v${i}.m3u8`,
				Buffer.from(hlsMedia(track, `v${i}`)),
				"application/vnd.apple.mpegurl",
			);
		}
		await authorize(receipts);
	}
	const key = prefix + (hls ? "master.m3u8" : "manifest.mpd");
	await store.create(
		key,
		manifest,
		hls ? "application/vnd.apple.mpegurl" : "application/dash+xml",
	);
	// Never release a key if the organization or inspected reports changed
	// during the final remote write and byte-for-byte readback.
	await authorize(receipts);
	return { state: "PUBLISHED" as const, key, renditions: receipts };
}
