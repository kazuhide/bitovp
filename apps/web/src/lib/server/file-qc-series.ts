import "server-only";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { AppPrismaClient, FileQcJob } from "@bitovp/db";
import { z } from "zod";
import type { FileQcAudioSeries } from "@/app/qc/files/file-qc-series";

const decompress = promisify(gunzip);
// The worker retains one observation per occupied second, up to 14,400
// buckets per metric. JSON larger than 32 KiB is stored as gzip.
const sampleCount = z.int().min(0).max(14_400);
const maxJsonBytes = 64 * 1024; // allow PostgreSQL jsonb whitespace
const maxGzipBytes = 1024 * 1024;
const maxInflatedBytes = 3 * 1024 * 1024;
const summarySchema = z.object({
	audio: z.array(z.unknown()).max(128),
	durationMs: z.int().nonnegative().nullable(),
	completed: z.boolean(),
	progress: z.object({ ended: z.boolean() }).optional(),
	processErrors: z.object({ count: z.int().nonnegative() }).optional(),
	truncated: z.record(z.string(), z.int().nonnegative()),
});
const audioSchema = z.object({
	track: z.object({
		stream: z.int().nonnegative(),
		isDolbyE: z.literal(false),
	}),
	loudnessSampleCount: sampleCount,
	phaseSampleCount: sampleCount,
});
const atMs = z.int().nonnegative();
const loudnessSample = z.object({
	atMs,
	momentaryCentiLufs: z.int().nullable(),
	shortTermCentiLufs: z.int().nullable(),
	integratedCentiLufs: z.int().nullable(),
});
const phaseSample = z.object({
	atMs,
	correlationMilli: z.int().min(-1000).max(1000),
});

type StoredSeries = {
	metric: string;
	intervalMs: number;
	samplesJson: unknown;
	samplesGzip: Uint8Array | null;
};

function missingBuckets(points: { atMs: number }[]) {
	const first = points.at(0);
	const last = points.at(-1);
	if (!first || !last) return false;
	return (
		Math.floor(last.atMs / 1000) - Math.floor(first.atMs / 1000) + 1 >
		points.length
	);
}

async function observations<T extends { atMs: number }>(
	row: StoredSeries | undefined,
	count: number,
	schema: z.ZodType<T>,
): Promise<T[]> {
	if (row?.intervalMs !== 1000 || count === 0) return [];
	let samples = row.samplesJson;
	if (row.samplesGzip) {
		try {
			const bytes = await decompress(row.samplesGzip, {
				maxOutputLength: maxInflatedBytes,
			});
			samples = JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(bytes),
			);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(samples) || samples.length !== count) return [];
	const points: T[] = [];
	let previous = -1;
	for (const value of samples) {
		const point = schema.safeParse(value).data;
		if (!point) return [];
		const bucket = Math.floor(point.atMs / row.intervalMs);
		if (bucket <= previous) return [];
		previous = bucket;
		points.push(point);
	}
	return points;
}

/** The tag stores an audio ordinal, distinct from the input stream index.
 * Read at most two bounded rows from that report using the tenant client. */
export async function readFileQcAudioSeries(
	prisma: Pick<AppPrismaClient, "$queryRaw">,
	organizationId: string,
	job: Pick<FileQcJob, "id" | "signalSummary">,
	track: number,
): Promise<FileQcAudioSeries | null> {
	const summary = summarySchema.safeParse(job.signalSummary).data;
	const audio = audioSchema.safeParse(summary?.audio[track]).data;
	if (
		!summary ||
		!audio ||
		!(audio.loudnessSampleCount || audio.phaseSampleCount)
	)
		return null;
	const rows = await prisma.$queryRaw<StoredSeries[]>`
		SELECT "metric", "intervalMs", "samplesJson", "samplesGzip"
		FROM "FileQcTimeSeries"
		WHERE "organizationId" = ${organizationId}::uuid AND "qcJobId" = ${job.id}::uuid
		  AND "streamTag" = ${`a${track}`} AND "metric" IN ('LOUDNESS', 'STEREO_PHASE')
		  AND (octet_length("samplesGzip") <= ${maxGzipBytes}
		    OR octet_length("samplesJson"::text) <= ${maxJsonBytes})
		LIMIT 2
	`;
	const loudness = await observations(
		rows.find((row) => row.metric === "LOUDNESS"),
		audio.loudnessSampleCount,
		loudnessSample,
	);
	const phase = await observations(
		rows.find((row) => row.metric === "STEREO_PHASE"),
		audio.phaseSampleCount,
		phaseSample,
	);
	return {
		track,
		streamIndex: audio.track.stream,
		durationMs: summary.durationMs,
		partial:
			!summary.completed ||
			!summary.progress?.ended ||
			summary.processErrors?.count !== 0 ||
			Object.values(summary.truncated).some((total) => total > 0) ||
			missingBuckets(loudness) ||
			missingBuckets(phase) ||
			loudness.length !== audio.loudnessSampleCount ||
			phase.length !== audio.phaseSampleCount,
		loudness,
		phase,
	};
}
