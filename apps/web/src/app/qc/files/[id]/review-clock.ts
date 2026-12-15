import { z } from "zod";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";

// A missing or zero duration must not hide independent track measurements.
const duration = z.int().positive().nullish().catch(undefined);
const observations = z.object({
	durationMs: duration,
	audio: z.array(z.unknown()).max(128).optional(),
});
const audio = z.object({
	track: z.object({
		stream: z.int().nonnegative(),
		isDolbyE: z.literal(false),
	}),
	loudnessSampleCount: z.int().nonnegative(),
	phaseSampleCount: z.int().nonnegative(),
	loudness: z
		.object({
			integratedCentiLufs: z.int().nullable(),
			truePeakCentiDbTp: z.int().nullable(),
		})
		.nullish(),
});
const videoInfo = z.object({
	attachedPicture: z.literal(false),
	codec: z.string().nullish(),
	width: z.int().positive().nullish(),
	height: z.int().positive().nullish(),
	frameRate: z
		.object({ num: z.int().positive(), den: z.int().positive() })
		.nullish(),
	frameRateMode: z.string().nullish(),
});
const metadata = z.object({
	container: z.object({ durationMs: duration }),
	video: z.array(z.unknown()).optional(),
});

export function reviewMetadata(
	job: Pick<FileQcDetail, "signalSummary" | "structuralProbe">,
) {
	const analysis = observations.safeParse(job.signalSummary).data;
	const probe = metadata.safeParse(job.structuralProbe).data;
	const tracks = (analysis?.audio ?? []).flatMap((item, ordinal) => {
		const value = audio.safeParse(item).data;
		return value &&
			(value.loudnessSampleCount > 0 || value.phaseSampleCount > 0)
			? [{ ordinal, stream: value.track.stream, loudness: value.loudness }]
			: [];
	});
	const video = probe?.video
		?.map((item) => videoInfo.safeParse(item).data)
		.find(Boolean);
	const fps = video?.frameRate
		? video.frameRate.num / video.frameRate.den
		: null;
	const interval =
		fps &&
		fps >= 1 &&
		fps <= 240 &&
		video?.frameRateMode?.toUpperCase() === "CFR"
			? 1 / fps
			: undefined;
	return {
		durationMs: analysis?.durationMs ?? probe?.container.durationMs ?? null,
		tracks,
		video,
		fps,
		interval,
	};
}
export type ReviewTrack = ReturnType<typeof reviewMetadata>["tracks"][number];

export type Domain = { from: number; to: number };
export function intervalOf(
	finding: Pick<FileQcFindingItem, "startSec" | "endSec"> | undefined,
	total: number,
): Domain | null {
	const start = finding?.startSec,
		end = finding?.endSec;
	if (
		start == null ||
		end == null ||
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		start < 0 ||
		end <= start ||
		end * 1000 > total + 0.000001
	)
		return null;
	const from = Math.round(start * 1000),
		to = Math.round(end * 1000);
	return from < to ? { from, to } : null;
}
export function timeWindow(
	interval: Domain | null,
	durationMs: number,
	zoom: boolean,
	withContext = false,
) {
	if (!interval || !zoom) return { from: 0, to: durationMs };
	// Keep the complete playback window visible to the subtitle, audio and audition cursors.
	const padding = Math.max(
		withContext ? 5000 : 2000,
		Math.ceil((interval.to - interval.from) / 2),
	);
	return {
		from: Math.max(0, interval.from - padding),
		to: Math.min(durationMs, interval.to + padding),
	};
}
export function clock(ms: number, precise = true) {
	const n = Math.round(ms);
	const h = Math.floor(n / 3600000),
		m = Math.floor(n / 60000) % 60,
		s = Math.floor(n / 1000) % 60;
	const base = [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
	return precise ? `${base}.${String(n % 1000).padStart(3, "0")}` : base;
}
export function position(ms: number, domain: Domain) {
	return (100 * (ms - domain.from)) / (domain.to - domain.from);
}

// Show only the actual observation of this one-second bucket. A gap stays a gap.
export function observedAt<T extends { atMs: number }>(
	points: readonly T[],
	ms: number,
) {
	const bucket = Math.floor(ms / 1000);
	let lo = 0,
		hi = points.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const row = points[mid];
		if (!row) return;
		const at = Math.floor(row.atMs / 1000);
		if (at === bucket) return row;
		if (at < bucket) lo = mid + 1;
		else hi = mid;
	}
}

export type Reading = { atMs: number; value: number | null };
// In each pixel column keep both extrema in chronological order. Never bridge
// missing buckets, interpolate through null, or relabel samples with synthetic times.
export function plot(
	points: Reading[],
	domain: Domain,
	low: number,
	high: number,
) {
	let path = "",
		startRun = true,
		column = -1;
	let min: Reading | undefined, max: Reading | undefined;
	const draw = (point: Reading) => {
		if (point.value === null) return;
		const x = position(point.atMs, domain) * 10;
		const y = (100 * (high - point.value)) / (high - low);
		path += `${startRun ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`;
		if (startRun) path += "h0.1";
		startRun = false;
	};
	const flush = () => {
		if (!min || !max) return;
		if (min.atMs < max.atMs) {
			draw(min);
			draw(max);
		} else {
			draw(max);
			if (max !== min) draw(min);
		}
		min = undefined;
		max = undefined;
	};
	let previous = -2;
	for (const point of points) {
		if (point.atMs < domain.from || point.atMs > domain.to) continue;
		const bucket = Math.floor(point.atMs / 1000);
		const next = Math.floor(position(point.atMs, domain) * 10);
		if (next !== column || point.value === null || bucket > previous + 1) {
			flush();
			if (point.value === null || bucket > previous + 1) startRun = true;
			column = next;
		}
		previous = bucket;
		if (point.value === null) continue;
		if (!min || point.value < (min.value ?? Infinity)) min = point;
		if (!max || point.value > (max.value ?? -Infinity)) max = point;
	}
	flush();
	return path;
}

// The preview end is exclusive. A stopped frame cannot select the following
// measurement bucket, even when the browser seeks to a sub-millisecond offset.
export function playbackCursor(seconds: number, endSec?: number | null) {
	const ms = Math.floor(seconds * 1000 + 1e-7);
	return endSec == null
		? ms
		: Math.max(0, Math.min(ms, Math.ceil(endSec * 1000 - 1e-7) - 1));
}
