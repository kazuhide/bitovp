import type { StandardFileQcProfile } from "@bitovp/core";
import type {
	FileQcFastStructuralAcquisition,
	FileQcFinding,
	FileQcJob,
	FileQcSourceIdentity,
	FileQcStatus,
	Prisma,
	QcProfile,
} from "@bitovp/db";
import { z } from "zod";

export const FILE_QC_DOWNLOAD_MAX_BYTES = 4 * 1024 ** 3;

export type FileQcProfileItem = Pick<
	QcProfile,
	| "id"
	| "slug"
	| "name"
	| "description"
	| "direction"
	| "revision"
	| "isBuiltIn"
	| "rules"
>;
export type FileQcProfileList = {
	standards: StandardFileQcProfile[];
	items: FileQcProfileItem[];
};

export type FileQcListItem = Pick<
	FileQcJob,
	| "id"
	| "direction"
	| "status"
	| "verdict"
	| "progressPct"
	| "encodingJobId"
	| "referenceQcJobId"
> & {
	// Publication staging coordinates are available to Operators only.
	bucket: string | null;
	objectKey: string | null;
	createdAt: string;
	finishedAt: string | null;
	cancelRequestedAt: string | null;
	mode?: "FAST_STRUCTURAL";
	acquisition?: FileQcFastStructuralAcquisition | null;
	queueSummary?: Pick<
		FileQcFinding,
		| "severity"
		| "ruleId"
		| "category"
		| "startSec"
		| "reviewStatus"
		| "confirmedIntentional"
	> & { count: number; unmeasured: boolean };
};

export type FileQcFindingItem = Pick<
	FileQcFinding,
	| "id"
	| "ruleId"
	| "category"
	| "severity"
	| "ignoredByRegion"
	| "streamIndex"
	| "startSec"
	| "endSec"
	| "durationSec"
	| "startFrame"
	| "endFrame"
	| "timecodeStart"
	| "timecodeEnd"
	| "message"
	| "measured"
	| "expected"
	| "reviewStatus"
	| "reviewNote"
> & {
	hasEvidenceThumbnail: boolean;
	confirmedIntentional?: boolean;
	reviewedAt: string | null;
};

export type FileQcDetail = FileQcListItem & {
	stageGate?: import("@bitovp/core").FileQcReportGate;
	fullRemediationScan?: true;
	profileSnapshot: Prisma.JsonValue;
	provenance: Prisma.JsonValue;
	sourceIdentity: FileQcSourceIdentity | null;
	structuralProbe: Prisma.JsonValue;
	signalSummary: Prisma.JsonValue;
	recommendedActions: Prisma.JsonValue;
	findingCounts: Prisma.JsonValue;
	error: string | null;
	targetBytes: string | null;
	findings: FileQcFindingItem[];
	canPreviewFindings?: true;
	nextFindingCursor?: string;
	intentionalIntake?: { hasConfirmedFindings: boolean };
};

const audioIndex = z.object({ index: z.int().nonnegative() });
const playbackTrack = z.object({
	language: z.string().nullish(),
	index: z.int().nonnegative(),
	startMs: z.literal(0),
	channels: z.int().positive().max(64),
	skipAudioAnalysis: z.literal(false),
	isDolbyE: z.literal(false),
});

const playbackProbe = z.object({
	audio: z.array(z.unknown()).max(128).optional(),
	container: z.object({
		formats: z.array(z.string()),
		startMs: z.literal(0),
		durationMs: z.number().positive(),
	}),
	video: z
		.array(
			z.object({
				index: z.number().int().nonnegative(),
				codec: z.string().min(1),
				width: z.int().positive().nullish(),
				height: z.int().positive().nullish(),
				pixelFormat: z.string().nullish(),
				attachedPicture: z.literal(false),
				startMs: z.literal(0),
				durationMs: z.number().positive(),
			}),
		)
		.length(1),
});

export function fileQcPlaybackStorage(namespaceId: string | undefined) {
	if (namespaceId?.startsWith("s3:"))
		return { provider: "AWS_S3" as const, namespaceId };
	if (!namespaceId) return null;
	try {
		const { origin, protocol } = new URL(namespaceId);
		if (
			origin === namespaceId &&
			(protocol === "https:" || protocol === "http:")
		)
			return { provider: "GENERIC_S3" as const, namespaceId };
	} catch {
		return null;
	}
	return null;
}

export type FileQcPlaybackStorage = NonNullable<
	ReturnType<typeof fileQcPlaybackStorage>
>;

export function fileQcPlaybackVideo(key: string, structuralProbe: unknown) {
	const suffix = /\.(mp4|mov|mxf)$/iu.exec(key)?.[1]?.toLowerCase();
	if (!suffix) return null;
	const probe = playbackProbe.safeParse(structuralProbe);
	const video = probe.data?.video[0];
	// The existing interval player addresses offsets from the first frame.
	// File QC timings are relative to the container, so the two must align.
	const formats = probe.data?.container.formats;
	if (!probe.success || !video || !formats?.includes(suffix)) return null;
	const avc =
		video.codec === "h264" &&
		(!video.pixelFormat || video.pixelFormat === "yuv420p");
	// A non-AVC preview must be transcoded. Never infer a valid source from
	// the extension alone or offer a direct range over an arbitrary codec.
	if (
		!avc &&
		(!video.width || !video.height || video.width > 8192 || video.height > 8192)
	)
		return null;
	const audio = probe.data.audio ?? [];
	const indices = audio.map((row) => audioIndex.safeParse(row).data?.index);
	const tracks = audio.flatMap((row) => {
		const track = playbackTrack.safeParse(row);
		if (!track.success) return [];
		const { index, language } = track.data;
		// An unsupported or duplicate row still counts when deciding whether
		// a default stream is unambiguous. Never play a different stream.
		if (
			index === video.index ||
			indices.indexOf(index) !== indices.lastIndexOf(index)
		)
			return [];
		return [
			{ ...track.data, language: language?.trim().toLowerCase() || null },
		];
	});
	return {
		index: video.index,
		tracks,
		audioCount: audio.length,
		// A browser can pick any default audio stream from an MP4. Only
		// expose a multitrack source through a single-track review proxy.
		direct: suffix === "mp4" && avc && audio.length <= 1,
		demuxer: suffix === "mxf" ? ("mxf" as const) : ("mov" as const),
		copyVideo: avc && suffix !== "mxf",
		durationSec:
			Math.min(video.durationMs, probe.data.container.durationMs) / 1000,
	};
}

export function fileQcPlaybackRange(
	video: NonNullable<ReturnType<typeof fileQcPlaybackVideo>>,
	finding: Pick<FileQcFindingItem, "streamIndex" | "startSec" | "endSec">,
) {
	const { streamIndex, startSec, endSec } = finding;
	if (
		(streamIndex !== video.index &&
			!video.tracks.some((track) => track.index === streamIndex)) ||
		startSec === null ||
		endSec === null ||
		!Number.isFinite(startSec) ||
		!Number.isFinite(endSec) ||
		startSec < 0 ||
		endSec <= startSec ||
		endSec > video.durationSec
	)
		return null;
	return { startSeconds: startSec, endSeconds: endSec };
}

/** Shift normalized times in integer ticks. Adding two seconds in binary
 * can otherwise expose a whole extra frame at an exclusive boundary. */
export function fileQcComparisonBoundary(
	seconds: number,
	offset: -2 | 2 | -5 | 5,
) {
	const us = Math.round(seconds * 1e6);
	const shifted = us + offset * 1e6;
	return Math.max(
		0,
		Number.isSafeInteger(us) &&
			Number.isSafeInteger(shifted) &&
			us / 1e6 === seconds
			? shifted / 1e6
			: seconds + offset,
	);
}

export function isActiveFileQcStatus(status: FileQcStatus) {
	return status !== "FINISHED" && status !== "ERROR" && status !== "CANCELED";
}

const location = z.object({
	orgId: z.uuid(),
	credentialId: z.uuid(),
	bucket: z.string().min(1),
	key: z.string().min(1),
});
const proof = z.object({
	source: location.optional(),
	target: location.optional(),
});

/** Navigation carries only the report ID. Derive storage coordinates again from
 * the authorized report, never an operator-supplied URL or another tenant. */
export function reportLocation(
	job: FileQcDetail,
	organizationId: string | undefined,
) {
	const parsed = proof.safeParse(job.provenance).data;
	const source =
		job.mode === "FAST_STRUCTURAL" ? parsed?.source : parsed?.target;
	if (
		!source ||
		source.orgId !== organizationId ||
		job.status !== "FINISHED" ||
		source.bucket !== job.bucket ||
		source.key !== job.objectKey
	)
		return null;
	return {
		credentialId: source.credentialId,
		bucket: source.bucket,
		objectKey: source.key,
	};
}
