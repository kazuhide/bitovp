import {
	type CredentialProviderId,
	canonicalJson,
	deriveFeederRtmpTarget,
	enumerateLiveCaptureTargets,
	FEEDER_LEASE_TAKEOVER_MS,
	feederRtmpTargetSchema,
	feederSrtTargetSchema,
	historicalLiveChannelPlanSchema,
	type LiveChannelPlan,
	liveOutputFingerprint,
	loopProfileSchema,
	providersForIoKind,
	type SourceIdentity,
	synchronousSha256,
	vmafSourceFor,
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
	encoderIp: true,
	streamKey: true,
	outputPrefix: true,
	originObservation: true,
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
	target: true,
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
type Output = {
	outputKey: string;
	credentialId: string;
	bucket: string;
	fingerprint: string;
	provider: CredentialProviderId;
	updatedAt: Date;
};
type Airing = {
	run: Run;
	plan: unknown;
	outputs: readonly Pick<Output, "outputKey" | "fingerprint">[];
};

/** Read only the destinations the capture will use (including a unique mirror).
 * Before the first successful origin read the credential must predate the run.
 * A matching origin pin permits key rotation only for a known bucket namespace.
 * A mutable observation is never itself part of the immutable receipt. */
export async function readLiveVmafOutputs(
	db: Pick<AppTransactionClient, "credential">,
	run: Run,
	plan: LiveChannelPlan,
): Promise<Output[] | null> {
	const selected = new Set(
		enumerateLiveCaptureTargets(plan).map((t) => t.outputKey),
	);
	const locations = plan.outputs.flatMap((output) => {
		if (!selected.has(output.key)) return [];
		const source = vmafSourceFor(output);
		if (!source.streamable) return [];
		return [
			{
				outputKey: output.key,
				kind: output.kind,
				credentialId: source.credentialId,
				bucket: source.bucket,
			},
		];
	});
	const ids = [...new Set(locations.map((o) => o.credentialId))];
	if (!ids.length) return [];
	const rows = await db.credential.findMany({
		where: { organizationId: run.organizationId, id: { in: ids } },
		select: {
			id: true,
			organizationId: true,
			provider: true,
			config: true,
			updatedAt: true,
		},
	});
	const observation = run.originObservation;
	const pins =
		observation &&
		typeof observation === "object" &&
		!Array.isArray(observation)
			? observation.outputDestinations
			: undefined;
	if (
		pins !== undefined &&
		(!pins || typeof pins !== "object" || Array.isArray(pins))
	)
		return null;
	const outputs: Output[] = [];
	for (const location of locations) {
		const { outputKey, credentialId, bucket, kind } = location;
		const row = rows.find(
			(r) => r.id === credentialId && r.organizationId === run.organizationId,
		);
		if (
			!row ||
			!providersForIoKind(kind)?.includes(row.provider) ||
			!(row.updatedAt instanceof Date) ||
			!Number.isFinite(row.updatedAt.getTime()) ||
			!row.config ||
			typeof row.config !== "object" ||
			Array.isArray(row.config)
		)
			return null;
		const fingerprint = liveOutputFingerprint(
			{ provider: row.provider, config: row.config },
			credentialId,
			bucket,
		);
		const pinned =
			pins && Object.hasOwn(pins, outputKey) ? pins[outputKey] : undefined;
		if (!fingerprint || (pinned !== undefined && pinned !== fingerprint))
			return null;
		// A Generic S3 service can select a different tenant by access key
		// alone. Host, bucket and credential id can all stay unchanged. The
		// stored pin does not attest to that tenant, even after a successful
		// observer read. Check the credential provider since OCI also uses
		// the GENERIC_S3 plan kind but embeds its namespace in the host.
		if (
			(pinned === undefined || row.provider === "GENERIC_S3") &&
			!(row.updatedAt < run.createdAt)
		)
			return null;
		outputs.push({
			outputKey,
			credentialId,
			bucket,
			fingerprint,
			provider: row.provider,
			updatedAt: row.updatedAt,
		});
	}
	return outputs;
}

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

/** Persist only this digest inside codecDecision, never a copy of a stream key
 * or a resolved passphrase. Written when a verified GET leads to an actual
 * push attempt, before the provider observation. Do not mint for legacy data. */
export function liveVmafPushProof(
	feeder: {
		id: string;
		liveChannelId: string;
		liveChannelRunId: string | null;
		protocol: string;
		target: unknown;
		sourceCredentialId: string;
		sourceBucket: string;
		sourceKey: string;
	},
	encodingId: string,
	identity: SourceIdentity,
	sourceSha256: string,
	loopSha256: string | null,
) {
	return synchronousSha256(
		canonicalJson({
			version: 1,
			encodingId,
			feederSessionId: feeder.id,
			liveChannelId: feeder.liveChannelId,
			liveChannelRunId: feeder.liveChannelRunId,
			protocol: feeder.protocol,
			target: feeder.target,
			source: {
				credentialId: feeder.sourceCredentialId,
				bucket: feeder.sourceBucket,
				key: feeder.sourceKey,
				identity,
				sourceSha256,
				loopSha256,
			},
		}),
	);
}

/** A channel-wide heartbeat cannot identify an arbitrary listener or say
 * which of several failover routes supplied the broadcast. Always use this
 * airing's coordinates, including when another airing is already current. */
function targetsAiring(feeder: Feeder, { run, plan }: Airing) {
	if (!run.encoderIp) return false;
	const parsed = historicalLiveChannelPlanSchema.safeParse(plan);
	if (!parsed.success) return false;
	const input = parsed.data.liveInput;
	if (feeder.protocol === "RTMP") {
		if (input.kind === "REDUNDANT_RTMP" && input.ingestPoints?.length !== 1)
			return false;
		const actual = feederRtmpTargetSchema.safeParse(feeder.target);
		if (!actual.success) return false;
		const base = actual.data.url.replace(/\/+$/, "");
		if (input.kind === "RTMP") {
			// The scheduler's /live default is not proof of the application
			// selected by the compiler for each video StreamInput.
			const ingest = new Map(
				parsed.data.ingest.map((row) => [row.key, row.inputPath]),
			);
			const videos = parsed.data.renditions.filter(
				(r) => r.codec === "H264" || r.codec === "H265",
			);
			return (
				videos.length > 0 &&
				actual.data.streamKey ===
					(run.streamKey ?? parsed.data.start.streamKey) &&
				videos.every((video) => {
					const path = ingest.get(video.ingestKey)?.replace(/\/+$/, "");
					return !!path && base === `rtmp://${run.encoderIp}/${path}`;
				})
			);
		}
		const expected = deriveFeederRtmpTarget(
			parsed.data,
			run.streamKey,
			run.encoderIp,
		);
		return (
			expected.ok === true &&
			base === expected.url.replace(/\/+$/, "") &&
			actual.data.streamKey === expected.streamKey
		);
	}
	const actual = feederSrtTargetSchema.safeParse(feeder.target);
	return (
		feeder.protocol === "SRT_CALLER" &&
		input.kind === "SRT" &&
		input.mode === "LISTENER" &&
		!input.backup &&
		actual.success &&
		actual.data.host === run.encoderIp &&
		actual.data.port === input.port &&
		actual.data.passphraseCredentialId === input.credentialId
	);
}

/**
 * No object coordinates, target URL, stream key or credential references in
 * job params. The receipt names the immutable rows and binds the provider
 * version, full loop definition and run paths even if those rows are edited.
 * Exclude renewable lease and terminal fields so A can finish after a re-air.
 */
export function liveVmafSourceReceipt(
	{ run, plan, outputs }: Airing,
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
					encoderIp: run.encoderIp,
					streamKey: run.streamKey,
					outputPrefix,
					createdAt,
				},
				plan,
				outputDestinations: outputs.map(({ outputKey, fingerprint }) => [
					outputKey,
					fingerprint,
				]),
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
		!feeder.sourceKey ||
		!targetsAiring(feeder, airing)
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
		decision.liveVmafPushV1 !==
			liveVmafPushProof(
				feeder,
				run.bitmovinEncodingId,
				identity,
				feeder.sourceSha256,
				profile?.normalizer.version === 2
					? profile.normalizer.loopSha256
					: null,
			) ||
		decision.normalise === undefined ||
		canonicalJson(decision.normalise) !==
			canonicalJson(profile?.normalise ?? null)
	)
		return null;
	return {
		feeder,
		identity,
		profile,
		providerAcceptedAt: attempt.providerAcceptedAt,
		receipt: liveVmafSourceReceipt(airing, feeder, attempt),
	};
}
export type LiveVmafSource = NonNullable<
	Awaited<ReturnType<typeof readLiveVmafSource>>
>;
