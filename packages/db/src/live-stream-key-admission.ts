import {
	deriveProviderLifecycle,
	isRuntimeRecordKind,
	LiveStreamKeyError,
	type LiveStreamKeyMetadata,
	liveStreamKeyIds,
	requireLiveStreamKeys,
	restoreLiveProvisionEvidence,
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
function unsent(entry: StepLogEntry) {
	return (
		entry.status === "PENDING" &&
		!entry.startedAt &&
		!entry.finishedAt &&
		!entry.resourceId &&
		!entry.response &&
		!entry.request &&
		!entry.error
	);
}

function noDispatch(log: unknown) {
	const entries = stepLogSchema.safeParse(log);
	return (
		entries.success && entries.data.length > 0 && entries.data.every(unsent)
	);
}

function inputReservationIds(input: StepLogEntry) {
	return liveStreamKeyIds({
		liveInput: { ...input.payload, kind: "REDUNDANT_RTMP" },
	});
}

// Status recovery for an already accepted START is a read. Check both
// journals before deciding whether to look up reservations, then repeat
// under the channel lock with the actual graph being handed to the worker.
export function pollingLiveStreamEncoding(
	channel: {
		status: string;
		plan: unknown;
		stepLog: unknown;
		bitmovinEncodingId: string | null;
	} | null,
	run:
		| ({
				status: string;
				stepLog: unknown;
				bitmovinEncodingId: string | null;
		  } & NonNullable<Parameters<typeof deriveProviderLifecycle>[0]>)
		| undefined
		| null,
	nowMs: number,
	projected?: unknown,
) {
	if (
		channel?.status !== "ERROR" ||
		run?.status !== "ERROR" ||
		!run.bitmovinEncodingId ||
		(channel.bitmovinEncodingId &&
			channel.bitmovinEncodingId !== run.bitmovinEncodingId) ||
		deriveProviderLifecycle(run, nowMs) === "TERMINAL"
	)
		return;
	const ids = liveStreamKeyIds(channel.plan);
	if (!ids.length) return;
	const encodingId = run.bitmovinEncodingId;
	const saved = restoreLiveProvisionEvidence(
		channel.stepLog,
		run.stepLog,
		encodingId,
		true,
	);
	if (!saved) return;
	function polling(entries: StepLogEntry[]) {
		const steps = entries.filter((e) => !isRuntimeRecordKind(e.kind));
		function unique(kind: StepLogEntry["kind"]) {
			const matches = steps.filter((step) => step.kind === kind);
			return matches.length === 1 ? matches[0] : undefined;
		}
		const encoding = unique("CREATE_ENCODING");
		const input = unique("CREATE_INPUT_REDUNDANT_RTMP");
		const start = unique("START_LIVE_ENCODING");
		const awaitLive = unique("AWAIT_LIVE_RUNNING");
		return (
			!!input?.resourceId &&
			JSON.stringify(inputReservationIds(input)) === JSON.stringify(ids) &&
			encoding?.resourceId === encodingId &&
			start?.refs.encodingId === encoding.step &&
			awaitLive?.refs.encodingId === encoding.step &&
			steps.every((e) => e === awaitLive || e.status === "DONE")
		);
	}
	if (!polling(saved)) return;
	if (projected !== undefined) {
		const parsed = stepLogSchema.safeParse(projected);
		if (!parsed.success || !polling(parsed.data)) return;
	}
	return encodingId;
}

// A canceled airing can be STOPPED before it ever had an encoder. Retirement
// of encoders cannot settle a prior input POST. Either mirror can retain the
// only evidence of dispatch, including a reseeded PENDING step with timing.
function requireSettledInput(ids: readonly string[], ...logs: unknown[]) {
	let witnessed = false;
	let receipt: string | undefined;
	for (const log of logs) {
		const parsed = stepLogSchema.safeParse(log);
		if (!parsed.success) throw pending();
		const inputs = parsed.data.filter(
			(e) => e.kind === "CREATE_INPUT_REDUNDANT_RTMP",
		);
		if (!inputs.length) continue;
		const [input] = inputs;
		if (!input || inputs.length !== 1) throw pending();
		let assigned: string[];
		try {
			assigned = inputReservationIds(input);
		} catch {
			throw pending();
		}
		if (!assigned.some((id) => ids.includes(id))) throw pending();
		witnessed = true;
		if (unsent(input)) continue;
		if (
			input.status !== "DONE" ||
			!input.resourceId?.trim() ||
			(receipt && receipt !== input.resourceId)
		)
			throw pending();
		receipt = input.resourceId;
	}
	if (!witnessed) throw pending();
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
			JSON.stringify(inputReservationIds(input)) !== JSON.stringify(ids)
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
			if (!latest && !first) requireSettledInput(ids, peer.stepLog);
			for (const run of peer.runs) {
				if (continuing && run.id === latest.id) continue;
				if (run.status !== "STOPPED" && run.status !== "ERROR") throw inUse();
				const current = run.id === latest?.id;
				if (current) requireSettledInput(ids, run.stepLog, peer.stepLog);
				else requireSettledInput(ids, run.stepLog);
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
