import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import {
	fileQcTargetIdentitySchema,
	fileQcVideoTimelineSchema,
	masterKeyFromEnv,
	verificationRequestSha256,
} from "@bitovp/core";
import {
	type FileQcJob,
	type Prisma,
	parseFileQcProfileSnapshot,
	parseFileQcSourceIdentity,
} from "@bitovp/db";
import { z } from "zod";
import {
	FILE_QC_DOWNLOAD_MAX_BYTES,
	fileQcComparisonBoundary,
	fileQcPlaybackRange,
	fileQcPlaybackStorage,
	fileQcPlaybackVideo,
} from "@/app/qc/files/file-qc-shared";
import { roleAtLeast } from "@/lib/auth/roles";
import type { AuthenticatedContext } from "@/lib/auth/tenancy";
import type { ServerContext } from "./context";
import { publicationStorageWithheld } from "./file-qc";
import {
	fileQcBrowserForCredentialId,
	fileQcPlaybackCredentialMatches,
} from "./storage";

// Full programmes can outlast a short finding grant. The scope is part of
// the signed, server-produced receipt. Neither grant survives its session.
function grantLifetime(receipt: string) {
	return (receipt.startsWith("program:") ? 30 : 5) * 60_000;
}
const proofSchema = z.object({ target: fileQcTargetIdentitySchema });
export const FILE_QC_PLAYBACK_SOURCE_SELECT = {
	credentialId: true,
	namespaceId: true,
	bucket: true,
	objectKey: true,
	sourceIdentity: true,
	targetSha256: true,
	targetBytes: true,
	profileSnapshot: true,
	provenance: true,
	structuralProbe: true,
} satisfies Prisma.FileQcJobSelect;

const selection = {
	startSec: true,
	endSec: true,
	streamIndex: true,
	qcJob: { select: FILE_QC_PLAYBACK_SOURCE_SELECT },
} satisfies Prisma.FileQcFindingSelect;

type PlaybackSourceRow = Prisma.FileQcJobGetPayload<{
	select: typeof FILE_QC_PLAYBACK_SOURCE_SELECT;
}>;

export function fileQcPlaybackViewer(tenant: AuthenticatedContext | undefined) {
	if (!tenant?.payload || tenant.isImpersonating) return null;
	const { payload, actor, organizationId } = tenant;
	return {
		organizationId,
		expiresAt: Math.min(payload.exp, payload.abs),
		session: [
			actor,
			payload.iat,
			payload.abs,
			payload.mode === "users" ? payload.sessionGeneration : null,
		],
	};
}

type PlaybackVideo = NonNullable<ReturnType<typeof fileQcPlaybackVideo>>;

function selectStream(
	video: PlaybackVideo,
	requested?: number | null,
	finding?: number | null,
) {
	if (requested === null) return null;
	const target =
		requested ??
		(finding != null && finding !== video.index ? finding : undefined);
	if (target !== undefined)
		return video.tracks.find((t) => t.index === target)?.index ?? null;
	return video.audioCount === 1 ? (video.tracks[0]?.index ?? null) : null;
}

// Stream numbers are local to each file. Multiple programmes can share a
// language, so require unique language evidence in both complete inventories.
function inputStream(
	input: PlaybackVideo,
	output: PlaybackVideo & { audioStream: number | null },
) {
	const selected = output.tracks.find((t) => t.index === output.audioStream);
	if (
		!selected ||
		input.tracks.length !== input.audioCount ||
		output.tracks.length !== output.audioCount
	)
		return null;
	if (input.audioCount === 1 && output.audioCount === 1) {
		const source = input.tracks[0];
		return source &&
			(!source.language ||
				!selected.language ||
				source.language === selected.language)
			? source.index
			: null;
	}
	const lang = selected.language;
	if (
		!lang ||
		!/^[a-z]{2,3}(-[a-z0-9]+)*$/u.test(lang) ||
		/^(und|mul|zxx|mis)(-|$)/u.test(lang)
	)
		return null;
	const matched = input.tracks.filter((t) => t.language === lang);
	return matched.length === 1 &&
		output.tracks.filter((t) => t.language === lang).length === 1
		? (matched[0]?.index ?? null)
		: null;
}

function fileQcPlaybackSource(
	job: PlaybackSourceRow,
	organizationId: string,
	requested?: number | null,
	finding?: number | null,
) {
	const video = fileQcPlaybackVideo(job.objectKey, job.structuralProbe);
	const proof = proofSchema.safeParse(job.provenance).data?.target;
	const storage = fileQcPlaybackStorage(job.namespaceId);
	if (!video || !proof || !storage) return null;
	// Timed audio findings pin the audible programme. Full-file and video-only
	// requests may choose another programme for review.
	if (
		finding != null &&
		finding !== video.index &&
		requested !== undefined &&
		requested !== finding
	)
		return null;

	try {
		const identity = parseFileQcSourceIdentity(job.sourceIdentity);
		const { profileDigest } = parseFileQcProfileSnapshot(job.profileSnapshot);
		// A version-pinned browser-ready AVC file can use direct range requests.
		// Every other preview must verify the complete source before playing.
		const audioStream = selectStream(video, requested, finding);
		const proxy =
			(video.audioCount > 0 && audioStream === null) ||
			!video.direct ||
			!identity.versionId ||
			identity.versionId === "null";
		if (
			(proxy && identity.size > FILE_QC_DOWNLOAD_MAX_BYTES) ||
			identity.generation !== undefined ||
			identity.size <= 0 ||
			job.targetBytes !== BigInt(identity.size) ||
			proof.orgId !== organizationId ||
			proof.credentialId !== job.credentialId ||
			proof.namespaceId !== job.namespaceId ||
			proof.bucket !== job.bucket ||
			proof.key !== job.objectKey ||
			proof.objectVersion !== verificationRequestSha256(identity) ||
			proof.sha256 !== job.targetSha256 ||
			proof.profileDigest !== profileDigest
		)
			return null;
		const object = { bucket: job.bucket, key: job.objectKey };
		return {
			video: { ...video, audioStream },
			proxy,
			proof,
			storage: { ...storage, ...object },
			target: {
				credentialId: job.credentialId,
				...object,
				size: identity.size,
				expect: identity,
				contentType: "video/mp4",
			},
		};
	} catch {
		return null;
	}
}

export async function canPreviewFileQcFindings(
	ctx: ServerContext,
	job: PlaybackSourceRow & Pick<FileQcJob, "status" | "mode">,
) {
	const tenant = ctx.tenant;
	if (
		job.status !== "FINISHED" ||
		job.mode !== "FULL" ||
		!tenant ||
		!roleAtLeast(tenant.role, "OPERATOR") ||
		!fileQcPlaybackViewer(tenant)
	)
		return false;

	const source = fileQcPlaybackSource(job, tenant.organizationId);
	return source
		? fileQcPlaybackCredentialMatches(
				ctx,
				source.target.credentialId,
				source.storage,
			)
		: false;
}

export async function readFileQcPlayback(
	prisma: ServerContext["prisma"],
	organizationId: string,
	jobId: string,
	findingId: string,
	audioStream?: number,
) {
	const finding = await prisma.fileQcFinding.findFirst({
		where: {
			id: findingId,
			organizationId,
			qcJobId: jobId,
			qcJob: { organizationId, status: "FINISHED", mode: "FULL" },
		},
		select: selection,
	});
	if (!finding) return null;
	const source = fileQcPlaybackSource(
		finding.qcJob,
		organizationId,
		audioStream,
		finding.streamIndex,
	);
	if (!source) return null;
	const { video, proof, target } = source;
	const range = fileQcPlaybackRange(video, finding);
	if (!range) return null;
	return {
		...source,
		range,
		context: contextOf(range, video.durationSec),
		receipt: verificationRequestSha256({
			jobId,
			findingId,
			proof,
			range,
			size: target.size,
			video,
			proxy: source.proxy,
		}),
	};
}

const contextOf = (
	range: { startSeconds: number; endSeconds: number },
	duration: number,
) => ({
	startSeconds: fileQcComparisonBoundary(range.startSeconds, -5),
	endSeconds: Math.min(fileQcComparisonBoundary(range.endSeconds, 5), duration),
});

export async function readFileQcFullPlayback(
	prisma: ServerContext["prisma"],
	organizationId: string,
	jobId: string,
	canReadPublicationStorage: boolean,
	audioStream?: number,
) {
	const row = await prisma.fileQcJob.findFirst({
		where: { id: jobId, organizationId, status: "FINISHED", mode: "FULL" },
		select: comparisonReport,
	});
	if (
		!row ||
		row.id !== jobId.toLowerCase() ||
		row.organizationId !== organizationId ||
		row.status !== "FINISHED" ||
		row.mode !== "FULL" ||
		publicationStorageWithheld(row, canReadPublicationStorage)
	)
		return null;
	const source = fileQcPlaybackSource(row, organizationId, audioStream);
	if (!source) return null;
	const range = { startSeconds: 0, endSeconds: source.video.durationSec };
	return {
		...source,
		range,
		context: undefined,
		receipt: `program:${verificationRequestSha256({ jobId, range, source })}`,
	};
}

const comparisonReport = {
	...FILE_QC_PLAYBACK_SOURCE_SELECT,
	id: true,
	organizationId: true,
	direction: true,
	mode: true,
	status: true,
	triggerKey: true,
} satisfies Prisma.FileQcJobSelect;

const timelineProbe = z.object({
	observedVideoTimeline: fileQcVideoTimelineSchema,
	video: z.array(z.object({ frameRateMode: z.string().nullish() })),
});

function measuredPeriod(probe: unknown, streamIndex: number) {
	const data = timelineProbe.safeParse(probe).data;
	const timeline = data?.observedVideoTimeline;
	if (
		!timeline ||
		data?.video[0]?.frameRateMode?.toUpperCase() === "VFR" ||
		timeline.streamIndex !== streamIndex ||
		timeline.firstPts !== 0 ||
		timeline.cadenceTicks === null
	)
		return null;

	// Reduce before converting to numbers. The product can exceed the safe
	// integer limit, but both terms are bounded by the denominator at >=1 fps.
	const num = BigInt(timeline.timeBase.num) * BigInt(timeline.cadenceTicks);
	const den = BigInt(timeline.timeBase.den);
	if (num > den || num * 240n < den) return null;
	let a = num;
	let b = den;
	while (b !== 0n) [a, b] = [b, a % b];
	return {
		num: Number(num / a),
		den: Number(den / a),
		count: timeline.frameCount,
	};
}

function sharedFrameGrid(
	input: ReturnType<typeof measuredPeriod>,
	output: ReturnType<typeof measuredPeriod>,
	findingEnd: number,
	rangeEnd: number,
) {
	if (!input || !output || input.num !== output.num || input.den !== output.den)
		return null;
	const { num, den } = input;
	const count = Math.min(input.count, output.count);
	const observedEnd = Number(BigInt(count) * BigInt(num)) / den;
	// The probe rounds durations to milliseconds. Only the trailing context
	// can absorb that rounding. Never shorten the finding or invent frames.
	if (observedEnd < findingEnd || observedEnd + 0.0005 < rangeEnd) return null;
	return {
		grid: { num, den, count },
		endSeconds: Math.min(rangeEnd, observedEnd),
	};
}

/** The comparison ID asserts the retained link. Only the output finding's
 * tenant-scoped relation can supply the input, which need not have findings. */
export async function readFileQcComparison(
	prisma: ServerContext["prisma"],
	organizationId: string,
	jobId: string,
	findingId: string | null,
	referenceQcJobId: string,
	canReadPublicationStorage: boolean,
	audioStream?: number,
) {
	const select = {
		...comparisonReport,
		referenceQcJobId: true,
		referenceQcJob: { select: comparisonReport },
	} satisfies Prisma.FileQcJobSelect;
	const where = {
		organizationId,
		direction: "OUTPUT",
		mode: "FULL",
		status: "FINISHED",
		referenceQcJobId,
	} as const;
	const finding =
		findingId === null
			? null
			: await prisma.fileQcFinding.findFirst({
					where: {
						id: findingId,
						organizationId,
						qcJobId: jobId,
						qcJob: where,
					},
					select: { ...selection, qcJob: { select } },
				});
	const outputReport =
		findingId === null
			? await prisma.fileQcJob.findFirst({
					where: { ...where, id: jobId },
					select,
				})
			: finding?.qcJob;
	if (!outputReport) return null;
	const intake = outputReport.referenceQcJob;
	if (
		!intake ||
		outputReport.id !== jobId.toLowerCase() ||
		outputReport.direction !== "OUTPUT" ||
		intake.direction !== "INTAKE" ||
		outputReport.referenceQcJobId !== intake.id ||
		intake.id !== referenceQcJobId ||
		[intake, outputReport].some(
			(report) =>
				report.organizationId !== organizationId ||
				report.mode !== "FULL" ||
				report.status !== "FINISHED" ||
				publicationStorageWithheld(report, canReadPublicationStorage),
		)
	)
		return null;
	const output = fileQcPlaybackSource(
		outputReport,
		organizationId,
		audioStream,
		finding?.streamIndex,
	);
	const inputVideo = fileQcPlaybackVideo(
		intake.objectKey,
		intake.structuralProbe,
	);
	if (!output || !inputVideo) return null;
	const input = fileQcPlaybackSource(
		intake,
		organizationId,
		inputStream(inputVideo, output.video),
	);
	if (!input) return null;
	const duration = Math.min(input.video.durationSec, output.video.durationSec);
	const interval = finding
		? fileQcPlaybackRange(output.video, finding)
		: { startSeconds: 0, endSeconds: duration };
	if (!interval || interval.endSeconds > input.video.durationSec) return null;
	const rangeEnd = Math.min(
		fileQcComparisonBoundary(interval.endSeconds, 2),
		input.video.durationSec,
		output.video.durationSec,
	);
	const measured = sharedFrameGrid(
		measuredPeriod(intake.structuralProbe, input.video.index),
		measuredPeriod(outputReport.structuralProbe, output.video.index),
		finding ? interval.endSeconds : 0,
		rangeEnd,
	);
	const frameGrid = measured?.grid ?? null;
	const contextRange = contextOf(interval, duration);
	const contextMeasured = sharedFrameGrid(
		measuredPeriod(intake.structuralProbe, input.video.index),
		measuredPeriod(outputReport.structuralProbe, output.video.index),
		finding ? interval.endSeconds : 0,
		contextRange.endSeconds,
	);
	const context = {
		range: {
			...contextRange,
			endSeconds: contextMeasured?.endSeconds ?? contextRange.endSeconds,
		},
		frameGrid: contextMeasured?.grid ?? null,
	};
	const range = {
		startSeconds: fileQcComparisonBoundary(interval.startSeconds, -2),
		endSeconds: measured?.endSeconds ?? rangeEnd,
	};
	const digest = verificationRequestSha256({
		jobId,
		referenceQcJobId,
		findingId,
		interval,
		range,
		frameGrid,
		context,
		input,
		output,
	});
	const receipt = finding ? digest : `program:${digest}`;
	return {
		range,
		frameGrid,
		context,
		input: { ...input, receipt: `${receipt}:input` },
		output: { ...output, receipt: `${receipt}:output` },
	};
}

export type PlaybackSource = NonNullable<
	ReturnType<typeof fileQcPlaybackSource>
>;

export async function canOpenFileQcPlayback(
	ctx: ServerContext,
	{ target, storage }: Pick<PlaybackSource, "target" | "storage">,
) {
	const resolved = await fileQcBrowserForCredentialId(
		ctx,
		target.credentialId,
		storage,
	);
	if (!resolved) return false;
	resolved.browser.dispose?.();
	return true;
}

type Viewer = NonNullable<ReturnType<typeof fileQcPlaybackViewer>>;
function playbackSignature(viewer: Viewer, receipt: string, expiresAt: number) {
	return createHmac("sha256", masterKeyFromEnv())
		.update("bitovp.file-qc-playback.v1\0")
		.update(
			JSON.stringify([
				viewer.organizationId,
				viewer.session,
				receipt,
				expiresAt,
			]),
		)
		.digest();
}

export function issueFileQcPlaybackGrant(
	viewer: Viewer,
	receipt: string,
	now = Date.now(),
) {
	const expiresAt = Math.min(viewer.expiresAt, now + grantLifetime(receipt));
	if (expiresAt <= now) return null;
	return `${expiresAt}.${playbackSignature(viewer, receipt, expiresAt).toString("hex")}`;
}

export function verifyFileQcPlaybackGrant(
	grant: string,
	viewer: Viewer,
	receipt: string,
	now = Date.now(),
) {
	const match = /^([1-9][0-9]{0,15})\.([a-f0-9]{64})$/u.exec(grant);
	if (!match?.[2]) return false;
	const expiresAt = Number(match[1]);
	return (
		Number.isSafeInteger(expiresAt) &&
		expiresAt > now &&
		expiresAt <= viewer.expiresAt &&
		expiresAt <= now + grantLifetime(receipt) &&
		timingSafeEqual(
			Buffer.from(match[2], "hex"),
			playbackSignature(viewer, receipt, expiresAt),
		)
	);
}
