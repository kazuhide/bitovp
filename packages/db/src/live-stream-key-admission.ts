import {
	deriveProviderLifecycle,
	LiveStreamKeyError,
	type LiveStreamKeyMetadata,
	liveStreamKeyIds,
	requireLiveStreamKeys,
	type StepLogEntry,
	stepLogSchema,
} from "@bitovp/core";
import type { AppPrismaClient, AppTransactionClient } from "./client";
import {
	liveChannelAccountId,
	pendingAiringRetirement,
} from "./live-effect-claim";

export type LiveStreamKeyReader = (accountId: string) => Promise<{
	version: string | undefined;
	get: (id: string) => Promise<LiveStreamKeyMetadata>;
} | null>;
type Observation = {
	organizationId: string;
	accountId: string;
	version: string;
	ids: string[];
	rows: LiveStreamKeyMetadata[];
};
export const liveStreamKeyTransaction = {
	isolationLevel: "ReadCommitted",
	statementTimeoutMs: 4500,
	lockTimeoutMs: 2500,
} as const;
const pending = () => new LiveStreamKeyError("LIVE_STREAM_KEY_CHECK_PENDING");
const reselect = () => new LiveStreamKeyError("LIVE_STREAM_KEY_RESELECT");

/** Only fresh metadata crosses the transaction boundary. Do not pass the SDK,
 * decrypted binding or an SDK error into a transaction, queue or step log. */
export async function observeLiveStreamKeys(
	db: Pick<AppPrismaClient, "bitmovinAccount">,
	channel: { plan: unknown; bitmovinAccountId?: string | null },
	reader?: LiveStreamKeyReader,
): Promise<Observation | null> {
	const ids = liveStreamKeyIds(channel.plan);
	if (!ids.length) return null;
	const accountId = liveChannelAccountId(channel)?.toLowerCase();
	if (
		!accountId ||
		(liveChannelAccountId({ plan: channel.plan })?.toLowerCase() ??
			accountId) !== accountId
	)
		throw reselect();
	if (!reader) throw pending();
	try {
		const before = await db.bitmovinAccount.findUnique({
			where: { id: accountId },
			select: { organizationId: true, resourceScopeVersion: true },
		});
		if (!before) throw reselect();
		const binding = await reader(accountId);
		if (!binding?.version || binding.version !== before.resourceScopeVersion)
			throw reselect();
		const rows: LiveStreamKeyMetadata[] = [];
		for (const id of ids) rows.push(await binding.get(id));
		const after = await db.bitmovinAccount.findUnique({
			where: { id: accountId },
			select: { organizationId: true, resourceScopeVersion: true },
		});
		if (
			after?.organizationId !== before.organizationId ||
			after.resourceScopeVersion !== binding.version
		)
			throw reselect();
		return {
			organizationId: before.organizationId,
			accountId,
			version: binding.version,
			ids,
			rows,
		};
	} catch (error) {
		throw error instanceof LiveStreamKeyError ? error : pending();
	}
}

type OwnAiring = {
	channelId: string;
	/** Exact locked run. Absent for creation or a confirmed re-air. */
	resumeRunId?: string;
	/** A channel accepted but still waiting for its first run. */
	firstClaim?: boolean;
	/** Worker must match its saved operation to the latest durable primary. */
	dispatchEncodingId?: string | null;
};

/** Keep only identity pairs from a provider input receipt. Neither display
 * names nor array order establish assignment to a particular ingest point. */
function knownPoints(input: StepLogEntry, ids: readonly string[]) {
	const response = input.response;
	if (
		!response ||
		typeof response !== "object" ||
		!("assignedPoints" in response)
	)
		return;
	const { assignedPoints } = response;
	if (
		!assignedPoints ||
		typeof assignedPoints !== "object" ||
		Array.isArray(assignedPoints)
	)
		throw pending();
	const result = new Map<string, string>();
	for (const [id, point] of Object.entries(assignedPoints)) {
		if (
			!ids.includes(id) ||
			!point ||
			typeof point !== "string" ||
			[...result.values()].includes(point)
		)
			throw pending();
		result.set(id, point);
	}
	return result;
}
function noDispatch(log: unknown) {
	const entries = stepLogSchema.safeParse(log);
	return (
		entries.success &&
		entries.data.length > 0 &&
		entries.data.every(
			(e) =>
				e.status === "PENDING" &&
				!e.startedAt &&
				!e.finishedAt &&
				!e.resourceId &&
				!e.response,
		)
	);
}

/** Called after the target channel lock (if any) and before writing a claim.
 * Other channels are never row-locked. READ COMMITTED gives the peer read
 * following the lock statement a new snapshot, including the last winner. */
export async function admitLiveStreamKeys(
	tx: AppTransactionClient,
	observed: Observation | null,
	entries: StepLogEntry[],
	own?: OwnAiring,
) {
	if (!observed) return;
	const { organizationId, accountId, version, ids, rows } = observed;
	try {
		const inputs = entries.filter(
			(e) => e.kind === "CREATE_INPUT_REDUNDANT_RTMP",
		);
		const input = inputs[0];
		if (
			!input ||
			inputs.length !== 1 ||
			JSON.stringify(
				liveStreamKeyIds({
					liveInput: { ...input.payload, kind: "REDUNDANT_RTMP" },
				}),
			) !== JSON.stringify(ids)
		)
			throw pending();
		if (
			input.resourceAccount &&
			(input.resourceAccount.id.toLowerCase() !== accountId ||
				input.resourceAccount.version !== version)
		)
			throw reselect();
		const [scope] = await tx.$queryRaw<{ id: string }[]>`
   SELECT id FROM "BitmovinAccount" WHERE id=${accountId}::uuid AND "organizationId"=${organizationId}::uuid
     AND "resourceScopeVersion"=${version}::uuid AND current_setting('transaction_isolation')='read committed'
   FOR SHARE`;
		if (!scope) throw reselect();
		await tx.$queryRaw`
   SELECT pg_advisory_xact_lock(n)::text FROM (
    SELECT DISTINCT hashtextextended('bitovp:live-stream-key:' || ${organizationId}::text || ':' || key_id,0) AS n
    FROM unnest(${ids}::text[]) AS k(key_id) ORDER BY n
   ) AS ordered_keys`;
		const matches = await tx.$queryRaw<{ id: string }[]>`
   SELECT id FROM "LiveChannel"
    WHERE "organizationId"=${organizationId}::uuid AND origin='MANAGED'
    AND plan #>> '{liveInput,kind}' = 'REDUNDANT_RTMP'
    AND EXISTS (
     SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(plan #> '{liveInput,staticIngestPoints}')='array'
     THEN plan #> '{liveInput,staticIngestPoints}' ELSE '[]'::jsonb END) AS points(p)
      WHERE p #>> '{streamKeyConfiguration,type}'='ASSIGN'
      AND lower(p #>> '{streamKeyConfiguration,streamKeyId}') = ANY(${ids}::text[])
    )`;
		if (own && !matches.some((m) => m.id === own.channelId)) throw pending();
		const peers = matches.length
			? await tx.liveChannel.findMany({
					where: { organizationId, id: { in: matches.map((m) => m.id) } },
					select: {
						id: true,
						status: true,
						bitmovinAccountId: true,
						bitmovinEncodingId: true,
						error: true,
						stepLog: true,
						provisionClaimedAt: true,
						effectClaims: {
							select: {
								action: true,
								liveChannelRunId: true,
								state: true,
								providerEncodingId: true,
								failure: true,
								stopProtocolVersion: true,
								stopSendEncodingIds: true,
								legacyUnsentStopIds: true,
								stopOutcomeEvidence: true,
							},
						},
						runs: {
							orderBy: { seq: "desc" },
							select: {
								id: true,
								status: true,
								error: true,
								stepLog: true,
								bitmovinEncodingId: true,
								providerStatus: true,
								providerTerminalAt: true,
								providerStatusObservedAt: true,
								providerUnknownSince: true,
								encoderStoppedConfirmedFor: true,
								previousProviderEncodingIds: true,
								archivedRtmpAttempt: true,
								rtmpRetirementEvidence: true,
							},
						},
					},
				})
			: [];
		let resume = false;
		let encodingId: string | null | undefined;
		for (const peer of peers) {
			const same = peer.id === own?.channelId;
			const latest = peer.runs[0];
			if (same && own.resumeRunId && latest?.id !== own.resumeRunId)
				throw pending();
			const first =
				same &&
				own.firstClaim &&
				!latest &&
				!peer.bitmovinEncodingId &&
				noDispatch(peer.stepLog);
			const continuing = same && latest && latest.id === own.resumeRunId;
			if (continuing) {
				encodingId = latest.bitmovinEncodingId ?? null;
				if (peer.bitmovinAccountId && peer.bitmovinAccountId !== accountId)
					throw reselect();
				if (
					own.dispatchEncodingId !== undefined &&
					own.dispatchEncodingId !== encodingId
				)
					throw pending();
				if (input.status === "DONE" && !input.resourceId) throw pending();
				const saved = stepLogSchema.safeParse(latest.stepLog ?? []);
				if (!saved.success) throw pending();
				const recorded = saved.data.find(
					(e) => e.kind === "CREATE_INPUT_REDUNDANT_RTMP",
				);
				// A fresh graph cannot erase the run mirror's interrupted POST.
				if (
					recorded &&
					(recorded.startedAt ||
						recorded.resourceId ||
						recorded.status !== "PENDING") &&
					(input.status !== "DONE" ||
						(recorded.resourceId && input.resourceId !== recorded.resourceId))
				)
					throw pending();
				for (const entry of [
					input,
					recorded,
					entries.find((e) => e.kind === "CREATE_ENCODING"),
				]) {
					const binding = entry?.resourceAccount;
					if (
						binding &&
						(binding.id.toLowerCase() !== accountId ||
							binding.version !== version)
					)
						throw reselect();
				}
				resume = input.status === "DONE" && !!input.resourceId;
				if (peer.bitmovinEncodingId && peer.bitmovinEncodingId !== encodingId)
					throw pending();
			}
			const inUse = () => new LiveStreamKeyError("LIVE_STREAM_KEY_IN_USE");
			if (
				!first &&
				!continuing &&
				((peer.status !== "STOPPED" && peer.status !== "ERROR") ||
					peer.provisionClaimedAt)
			)
				throw inUse();
			if (
				!latest &&
				!first &&
				(peer.status !== "STOPPED" || peer.error || peer.bitmovinEncodingId)
			)
				throw inUse();
			if (
				peer.effectClaims.some((c) =>
					["CLAIMED", "DISPATCHING", "AMBIGUOUS"].includes(c.state),
				)
			)
				throw inUse();
			for (const run of peer.runs) {
				if (continuing && run.id === latest.id) continue;
				if (run.status !== "STOPPED" && run.status !== "ERROR") throw inUse();
				const current = run.id === latest?.id;
				const history = peer.effectClaims.filter(
					(c) => c.liveChannelRunId === run.id,
				);
				if (
					pendingAiringRetirement(
						run,
						current ? peer : { stepLog: [] },
						history,
						peer.bitmovinAccountId,
					)?.length !== 0
				)
					throw inUse();
				if (
					current &&
					peer.bitmovinEncodingId &&
					peer.bitmovinEncodingId !== run.bitmovinEncodingId
				)
					throw inUse();
				if (run.status === "STOPPED" && !run.error && (!current || !peer.error))
					continue;
				if (
					run.bitmovinEncodingId &&
					(run.encoderStoppedConfirmedFor === run.bitmovinEncodingId ||
						deriveProviderLifecycle(run, Date.now()) === "TERMINAL")
				)
					continue;
				if (
					run.bitmovinEncodingId ||
					!noDispatch(run.stepLog) ||
					(current && !noDispatch(peer.stepLog))
				)
					throw inUse();
			}
		}
		if (own?.resumeRunId && encodingId === undefined) throw pending();
		requireLiveStreamKeys(
			ids,
			rows,
			resume ? "resume" : "fresh",
			encodingId,
			knownPoints(input, ids),
		);
		// Retain the scope of the successful lookup on the input step, even if
		// queue delivery is delayed across an account change. Never modify the plan.
		input.resourceAccount = { id: accountId, version };
	} catch (error) {
		throw error instanceof LiveStreamKeyError ? error : pending();
	}
}
