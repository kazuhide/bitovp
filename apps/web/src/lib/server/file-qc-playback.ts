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

const GRANT_TTL_MS = 5 * 60_000;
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

function fileQcPlaybackSource(job: PlaybackSourceRow, organizationId: string) {
	const video = fileQcPlaybackVideo(job.objectKey, job.structuralProbe);
	const proof = proofSchema.safeParse(job.provenance).data?.target;
	const storage = fileQcPlaybackStorage(job.namespaceId);
	if (!video || !proof || !storage) return null;

	try {
		const identity = parseFileQcSourceIdentity(job.sourceIdentity);
		const { profileDigest } = parseFileQcProfileSnapshot(job.profileSnapshot);
		if (
			!identity.versionId ||
			identity.versionId === "null" ||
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
			video,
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
) {
	const finding = await prisma.fileQcFinding.findFirst({
		where: {
			id: findingId,
			organizationId,
			qcJobId: jobId,
			qcJob: { organizationId, status: "FINISHED" },
		},
		select: selection,
	});
	if (!finding) return null;
	const source = fileQcPlaybackSource(finding.qcJob, organizationId);
	if (!source) return null;
	const { video, proof, storage, target } = source;
	const range = fileQcPlaybackRange(video, finding);
	if (!range) return null;
	return {
		range,
		storage,
		receipt: verificationRequestSha256({
			jobId,
			findingId,
			proof,
			range,
			size: target.size,
		}),
		target,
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
	findingId: string,
	referenceQcJobId: string,
	canReadPublicationStorage: boolean,
) {
	const finding = await prisma.fileQcFinding.findFirst({
		where: {
			id: findingId,
			organizationId,
			qcJobId: jobId,
			qcJob: {
				organizationId,
				direction: "OUTPUT",
				mode: "FULL",
				status: "FINISHED",
				referenceQcJobId,
			},
		},
		select: {
			...selection,
			qcJob: {
				select: {
					...comparisonReport,
					referenceQcJobId: true,
					referenceQcJob: { select: comparisonReport },
				},
			},
		},
	});
	if (!finding) return null;
	const outputReport = finding.qcJob;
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
	const input = fileQcPlaybackSource(intake, organizationId);
	const output = fileQcPlaybackSource(outputReport, organizationId);
	if (!input || !output) return null;
	const interval = fileQcPlaybackRange(output.video, finding);
	if (!interval || interval.endSeconds > input.video.durationSec) return null;
	const rangeEnd = Math.min(
		fileQcComparisonBoundary(interval.endSeconds, 2),
		input.video.durationSec,
		output.video.durationSec,
	);
	const measured = sharedFrameGrid(
		measuredPeriod(intake.structuralProbe, input.video.index),
		measuredPeriod(outputReport.structuralProbe, output.video.index),
		interval.endSeconds,
		rangeEnd,
	);
	const frameGrid = measured?.grid ?? null;
	const range = {
		startSeconds: fileQcComparisonBoundary(interval.startSeconds, -2),
		endSeconds: measured?.endSeconds ?? rangeEnd,
	};
	const receipt = verificationRequestSha256({
		jobId,
		referenceQcJobId,
		findingId,
		interval,
		range,
		frameGrid,
		input,
		output,
	});
	return {
		range,
		frameGrid,
		input: { ...input, receipt: `${receipt}:input` },
		output: { ...output, receipt: `${receipt}:output` },
	};
}

type PlaybackSource = NonNullable<ReturnType<typeof fileQcPlaybackSource>>;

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
	const expiresAt = Math.min(viewer.expiresAt, now + GRANT_TTL_MS);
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
		expiresAt <= now + GRANT_TTL_MS &&
		timingSafeEqual(
			Buffer.from(match[2], "hex"),
			playbackSignature(viewer, receipt, expiresAt),
		)
	);
}
