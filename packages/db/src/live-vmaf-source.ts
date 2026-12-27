import {
	canonicalJson,
	FEEDER_LEASE_TAKEOVER_MS,
	loopProfileSchema,
	synchronousSha256,
} from "@bitovp/core";
import type { Prisma } from "../generated/client";
import type { AppTransactionClient } from "./client";

export const LIVE_VMAF_RUN_SELECT = {
	id: true,
	organizationId: true,
	liveChannelId: true,
	seq: true,
	status: true,
	bitmovinEncodingId: true,
	outputPrefix: true,
	createdAt: true,
} as const;
const feederSelect = {
	id: true,
	organizationId: true,
	liveChannelId: true,
	liveChannelRunId: true,
	status: true,
	playbackMode: true,
	protocol: true,
	sourceCredentialId: true,
	sourceBucket: true,
	sourceKey: true,
	sourceEtag: true,
	sourceVersionId: true,
	sourceGeneration: true,
	sourceSize: true,
	sourceSha256: true,
	loopProfile: true,
	ownerGeneration: true,
	ownerId: true,
	ownerLeaseAt: true,
	pid: true,
	publisherGeneration: true,
	publisherClaimedAt: true,
	publisherReleasedAt: true,
	startedAt: true,
	stoppedAt: true,
	processGoneAt: true,
	commitAt: true,
	committedAt: true,
} as const;
const attemptSelect = {
	id: true,
	organizationId: true,
	liveChannelRunId: true,
	feederSessionId: true,
	ownerGeneration: true,
	publisherGeneration: true,
	attemptNo: true,
	pid: true,
	startedAt: true,
	processSpawnedAt: true,
	evidenceNotBefore: true,
	endedAt: true,
	providerStatus: true,
	providerAcceptedAt: true,
	providerSampleAt: true,
	sourceSha256: true,
	codecDecision: true,
} as const;

type Run = Prisma.LiveChannelRunGetPayload<{
	select: typeof LIVE_VMAF_RUN_SELECT;
}>;
type Feeder = Prisma.FeederSessionGetPayload<{ select: typeof feederSelect }>;
type Attempt = Prisma.FeederPushAttemptGetPayload<{
	select: typeof attemptSelect;
}>;
type Airing = { run: Run; plan: unknown };

function selector(feeder: Feeder) {
	const {
		sourceEtag: etag,
		sourceVersionId: versionId,
		sourceGeneration: generation,
		sourceSize,
	} = feeder;
	const size = Number(sourceSize);
	if (
		!Number.isSafeInteger(size) ||
		size <= 0 ||
		(!etag && !versionId && !generation) ||
		(etag !== null && (!etag.trim() || etag.trim() === "*")) ||
		(versionId !== null && (!versionId.trim() || versionId === "null")) ||
		(generation !== null &&
			(versionId !== null ||
				!/^[1-9][0-9]*$/.test(generation) ||
				!Number.isSafeInteger(Number(generation))))
	)
		return null;
	return {
		size,
		...(etag ? { etag } : {}),
		...(versionId ? { versionId } : {}),
		...(generation ? { generation } : {}),
	};
}

/**
 * No object coordinates, target URL, stream key or credential references in
 * job params. The receipt names the immutable rows and binds the provider
 * version, full loop definition and run paths even if those rows are edited.
 * Exclude renewable lease and terminal fields so A can finish after a re-air.
 */
export function liveVmafSourceReceipt(
	{ run, plan }: Airing,
	feeder: Feeder,
	attempt: Attempt,
) {
	const {
		id,
		organizationId,
		liveChannelId,
		seq,
		bitmovinEncodingId,
		outputPrefix,
		createdAt,
	} = run;
	const { endedAt: _endedAt, ...spawn } = attempt;
	const profile = loopProfileSchema.safeParse(feeder.loopProfile);
	return {
		version: 1,
		feederSessionId: feeder.id,
		feederPushAttemptId: attempt.id,
		sourceSha256: feeder.sourceSha256,
		loopSha256:
			profile.success && profile.data.normalizer.version === 2
				? profile.data.normalizer.loopSha256
				: null,
		proofSha256: synchronousSha256(
			canonicalJson({
				run: {
					id,
					organizationId,
					liveChannelId,
					seq,
					bitmovinEncodingId,
					outputPrefix,
					createdAt,
				},
				plan,
				feeder: {
					id: feeder.id,
					playbackMode: feeder.playbackMode,
					protocol: feeder.protocol,
					startedAt: feeder.startedAt,
					publisherClaimedAt: feeder.publisherClaimedAt,
					commitAt: feeder.commitAt,
					committedAt: feeder.committedAt,
					sourceCredentialId: feeder.sourceCredentialId,
					sourceBucket: feeder.sourceBucket,
					sourceKey: feeder.sourceKey,
					identity: selector(feeder),
					sourceSha256: feeder.sourceSha256,
					loopProfile: feeder.loopProfile,
				},
				spawn,
			}),
		),
	};
}

function validLifetime(
	feeder: Feeder,
	attempt: Attempt,
	now: number,
	admittedAt?: Date,
) {
	if (feeder.status === "PUSHING") {
		return (
			attempt.endedAt === null &&
			feeder.stoppedAt === null &&
			feeder.processGoneAt === null &&
			feeder.publisherReleasedAt === null &&
			feeder.pid === attempt.pid &&
			!!feeder.ownerId &&
			!!feeder.ownerLeaseAt &&
			now - feeder.ownerLeaseAt.getTime() <= FEEDER_LEASE_TAKEOVER_MS
		);
	}
	// Admission requires a live publisher. A queued job may finish after a
	// *proved* clean stop of the same attempt, never against a successor.
	return (
		feeder.status === "STOPPED" &&
		!!admittedAt &&
		!!attempt.endedAt &&
		attempt.endedAt >= admittedAt &&
		attempt.endedAt.getTime() <= now &&
		!!feeder.processGoneAt &&
		feeder.processGoneAt >= attempt.endedAt &&
		!!feeder.publisherReleasedAt &&
		feeder.publisherReleasedAt >= feeder.processGoneAt &&
		!!feeder.stoppedAt &&
		feeder.stoppedAt >= attempt.endedAt &&
		feeder.pid === null
	);
}

/**
 * Attempts survive feeder deletion. Without an output-to-attempt boundary
 * even a closed predecessor makes the DVR tail ambiguous. Look both ways:
 * a second publisher on this run, or a second attempt for this session
 * (including an unbound one), must not be filtered out as "not current".
 */
export async function readLiveVmafSource(
	db: Pick<AppTransactionClient, "feederSession" | "feederPushAttempt">,
	airing: Airing,
	admittedAt?: Date,
) {
	const { run } = airing;
	const { id: liveChannelRunId, liveChannelId, organizationId } = run;
	if (
		!organizationId ||
		!liveChannelId ||
		!liveChannelRunId ||
		!run.bitmovinEncodingId
	)
		return null;
	const feeders = await db.feederSession.findMany({
		where: {
			organizationId,
			liveChannelId,
			OR: [
				{ liveChannelRunId },
				{
					liveChannelRunId: null,
					OR: [{ stoppedAt: null }, { stoppedAt: { gte: run.createdAt } }],
				},
			],
			AND: [
				{
					OR: [
						{ startedAt: { not: null } },
						{ status: "PUSHING" },
						{ publisherClaimedAt: { not: null } },
					],
				},
			],
		},
		select: feederSelect,
		take: 2,
	});
	const [feeder] = feeders;
	if (
		feeders.length !== 1 ||
		!feeder ||
		feeder.organizationId !== organizationId ||
		feeder.liveChannelId !== liveChannelId ||
		feeder.liveChannelRunId !== liveChannelRunId ||
		feeder.playbackMode !== "LOOP" ||
		!feeder.publisherClaimedAt ||
		!feeder.startedAt ||
		feeder.ownerGeneration < 1 ||
		feeder.publisherGeneration < 1 ||
		(feeder.commitAt !== null && !feeder.committedAt) ||
		!feeder.sourceSha256 ||
		!/^[a-f0-9]{64}$/.test(feeder.sourceSha256) ||
		!feeder.sourceCredentialId ||
		!feeder.sourceBucket ||
		!feeder.sourceKey
	)
		return null;
	const identity = selector(feeder);
	if (!identity) return null;
	const parsed =
		feeder.loopProfile === null
			? null
			: loopProfileSchema.safeParse(feeder.loopProfile);
	if (parsed && !parsed.success) return null;
	const profile = parsed?.data ?? null;
	if (
		profile &&
		(profile.normalizer.version !== 2 ||
			profile.sourceSha256 !== feeder.sourceSha256 ||
			Math.abs(profile.frames - profile.loopSeconds * profile.fps) >= 0.5 ||
			(profile.normalise?.frameRate !== undefined &&
				profile.normalise.frameRate !== profile.fps))
	)
		return null;
	const attempts = await db.feederPushAttempt.findMany({
		where: {
			organizationId,
			OR: [{ liveChannelRunId }, { feederSessionId: feeder.id }],
		},
		select: attemptSelect,
		take: 2,
	});
	const [attempt] = attempts;
	const now = Date.now();
	if (
		attempts.length !== 1 ||
		!attempt ||
		attempt.organizationId !== organizationId ||
		attempt.liveChannelRunId !== liveChannelRunId ||
		attempt.feederSessionId !== feeder.id ||
		attempt.ownerGeneration !== feeder.ownerGeneration ||
		attempt.publisherGeneration !== feeder.publisherGeneration ||
		attempt.attemptNo !== 1 ||
		!attempt.pid ||
		attempt.pid < 1 ||
		!attempt.processSpawnedAt ||
		!attempt.evidenceNotBefore ||
		attempt.sourceSha256 !== feeder.sourceSha256 ||
		attempt.providerStatus !== "CONNECTED" ||
		!attempt.providerSampleAt ||
		!attempt.providerAcceptedAt ||
		attempt.startedAt < run.createdAt ||
		attempt.startedAt < feeder.publisherClaimedAt ||
		attempt.evidenceNotBefore < attempt.processSpawnedAt ||
		attempt.evidenceNotBefore < attempt.startedAt ||
		(feeder.committedAt && attempt.evidenceNotBefore < feeder.committedAt) ||
		attempt.providerAcceptedAt <= attempt.evidenceNotBefore ||
		attempt.providerAcceptedAt < feeder.startedAt ||
		!(attempt.providerAcceptedAt.getTime() <= (admittedAt?.getTime() ?? now)) ||
		!validLifetime(feeder, attempt, now, admittedAt)
	)
		return null;
	// providerSampleAt is on the provider clock, unlike providerAcceptedAt.
	const decision = attempt.codecDecision;
	if (
		!decision ||
		typeof decision !== "object" ||
		Array.isArray(decision) ||
		decision.mode !== "copy" ||
		decision.normalise === undefined ||
		canonicalJson(decision.normalise) !==
			canonicalJson(profile?.normalise ?? null)
	)
		return null;
	return {
		feeder,
		identity,
		profile,
		receipt: liveVmafSourceReceipt(airing, feeder, attempt),
	};
}
export type LiveVmafSource = NonNullable<
	Awaited<ReturnType<typeof readLiveVmafSource>>
>;
