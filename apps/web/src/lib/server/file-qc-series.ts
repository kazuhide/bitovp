import "server-only";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { AppPrismaClient, FileQcJob } from "@bitovp/db";
import { z } from "zod";
import type {
	FileQcAudioReference,
	FileQcAudioSeries,
} from "@/app/qc/files/file-qc-series";
import { publicationStorageWithheld } from "./file-qc";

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
		isDolbyE: z.boolean(),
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
		audio.track.isDolbyE ||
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

const reportFields = {
	organizationId: true,
	direction: true,
	mode: true,
	status: true,
	triggerKey: true,
} as const;

/** Resolve the intake through the output's composite tenant foreign key.
 * A stream number is local to its file. Never infer a mapping between files. */
export async function readFileQcAudioReference(
	prisma: Pick<AppPrismaClient, "fileQcJob" | "$queryRaw">,
	organizationId: string,
	id: string,
	canReadPublicationStorage: boolean,
	track?: number,
): Promise<FileQcAudioReference | null> {
	const output = await prisma.fileQcJob.findUnique({
		where: { id, organizationId },
		select: {
			...reportFields,
			referenceQcJobId: true,
			referenceQcJob: {
				select: { ...reportFields, id: true, signalSummary: true },
			},
		},
	});
	const intake = output?.referenceQcJob;
	if (
		!output ||
		!intake ||
		output.direction !== "OUTPUT" ||
		intake.direction !== "INTAKE" ||
		output.referenceQcJobId !== intake.id ||
		[output, intake].some(
			(report) =>
				report.organizationId !== organizationId ||
				report.mode !== "FULL" ||
				report.status !== "FINISHED" ||
				publicationStorageWithheld(report, canReadPublicationStorage),
		)
	)
		return null;

	const summary = summarySchema.safeParse(intake.signalSummary).data;
	if (!summary) return null;
	const streams = new Set<number>();
	const tracks: FileQcAudioReference["tracks"] = [];
	for (const [ordinal, value] of summary.audio.entries()) {
		const entry = audioSchema.safeParse(value).data;
		if (!entry || streams.has(entry.track.stream)) return null;
		streams.add(entry.track.stream);
		if (
			entry.track.isDolbyE ||
			!(entry.loudnessSampleCount || entry.phaseSampleCount)
		)
			continue;
		tracks.push({ ordinal, stream: entry.track.stream });
	}
	if (!tracks.length) return null;
	const inventory = { referenceQcJobId: intake.id, tracks };
	if (track === undefined && tracks.length > 1)
		return { ...inventory, audio: null };
	const selected =
		track === undefined ? tracks[0] : tracks.find((t) => t.ordinal === track);
	if (!selected) return null;
	const audio = await readFileQcAudioSeries(
		prisma,
		organizationId,
		intake,
		selected.ordinal,
	);
	if (
		!audio ||
		!(
			audio.phase.length ||
			audio.loudness.some(
				(sample) =>
					sample.momentaryCentiLufs !== null ||
					sample.shortTermCentiLufs !== null ||
					sample.integratedCentiLufs !== null,
			)
		)
	)
		return null;
	return { ...inventory, audio };
}
