import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	LIVE_VERIFICATION_PATH,
	type LiveEvidenceLeg,
	type LiveExecution,
	type LiveVerificationTarget,
	liveVerificationTargetSchema,
	verificationRequestSha256,
} from "@bitovp/core";
import { type LiveJournal, readExecutionEvents } from "@bitovp/db";
import { z } from "zod";
import { MIN_SAMPLE_GAP_SEC } from "./engine-live";
import type { LiveRunnerDeps } from "./runner-live";

type Api = LiveRunnerDeps["api"];
type Attribution = "MATCH" | "UNATTRIBUTED" | "UNKNOWN";
const identity = z.object({
	liveChannelRunId: z.string().trim().min(1),
	attemptId: z.string().trim().min(1),
});

export function recordingAttribution(
	target: LiveVerificationTarget,
	accepted: unknown,
	terminal: unknown,
): Attribution {
	const a = identity.safeParse(accepted).data;
	const b = identity.safeParse(terminal).data;
	if (!a || !b) return "UNKNOWN";
	return a.liveChannelRunId === target.runId &&
		b.liveChannelRunId === target.runId &&
		a.attemptId === b.attemptId
		? "MATCH"
		: "UNATTRIBUTED";
}

export function airingAttribution(
	target: LiveVerificationTarget,
	value: unknown,
): Attribution {
	const row = value as {
		id?: string;
		bitmovinEncodingId?: string;
		currentRun?: { id?: string; bitmovinEncodingId?: string };
	} | null;
	if (
		!row?.id ||
		!row.bitmovinEncodingId ||
		!row.currentRun?.id ||
		!row.currentRun.bitmovinEncodingId
	)
		return "UNKNOWN";
	return row.id === target.channelId &&
		row.bitmovinEncodingId === target.encodingId &&
		row.currentRun.id === target.runId &&
		row.currentRun.bitmovinEncodingId === target.encodingId
		? "MATCH"
		: "UNATTRIBUTED";
}

/** A reason to verify a terminal snapshot, never itself proof of cleanup. */
export function isStoppedFeederConflict(body: unknown) {
	const details = (
		body as { details?: { code?: unknown; status?: unknown } } | null
	)?.details;
	return (
		details?.code === "FEEDER_STOP_NOT_NEEDED" && details.status === "STOPPED"
	);
}

const feeder = z.object({
	id: z.string().min(1),
	liveChannelId: z.string(),
	liveChannelRunId: z.string().nullable(),
	status: z.literal("STOPPED"),
	pid: z.null(),
	startedAt: z.iso.datetime().nullable(),
	processGoneAt: z.iso.datetime().nullable(),
	stoppedAt: z.iso.datetime().nullable().optional(),
	stoppedBeforeClaim: z.boolean().optional(),
	queued: z.literal(false),
});
const page = z.object({
	generation: z.string().trim().min(1),
	total: z.number().int().nonnegative(),
	items: z.array(feeder),
	nextCursor: z.string().min(1).optional(),
});

/** Presence, queue and process evidence are a single proof. Validate the
 * complete generation, including the read closing the cursor walk. */
export async function readVerifiedFeeders(
	api: Api,
	target: LiveVerificationTarget,
	acceptedId?: string,
	onComplete?: (proof: FeederScan) => void,
) {
	const path = `/api/feeder-sessions?liveChannelId=${encodeURIComponent(target.channelId)}&queue=1&snapshot=1`;
	const get = async (cursor?: string) => {
		const response = await api(
			cursor ? `${path}&cursor=${encodeURIComponent(cursor)}` : path,
		).catch(() => undefined);
		return response?.status === 200
			? page.safeParse(response.json).data
			: undefined;
	};
	const first = await get();
	if (!first) return;
	let current = first;
	const seen = new Set<string>();
	const cursors = new Set<string>();
	const items: z.infer<typeof feeder>[] = [];
	while (true) {
		if (
			first.generation !== current.generation ||
			current.total !== first.total
		)
			return;
		for (const row of current.items) {
			const retiredBeforeStart =
				row.stoppedBeforeClaim === true &&
				row.stoppedAt &&
				row.startedAt === null;
			if (
				seen.has(row.id) ||
				row.liveChannelId !== target.channelId ||
				(row.startedAt && !row.processGoneAt) ||
				(row.id === acceptedId &&
					(row.liveChannelRunId !== target.runId ||
						(!row.processGoneAt && !retiredBeforeStart)))
			)
				return;
			seen.add(row.id);
			items.push(row);
		}
		const next = current.nextCursor;
		if (!next) break;
		if (
			!current.items.length ||
			current.items.at(-1)?.id !== next ||
			cursors.has(next) ||
			seen.size >= first.total
		)
			return;
		cursors.add(next);
		const more = await get(next);
		if (!more) return;
		current = more;
	}
	if (seen.size !== first.total || (acceptedId && !seen.has(acceptedId)))
		return;
	const last = await get();
	if (
		!last ||
		first.generation !== last.generation ||
		first.total !== last.total ||
		!isDeepStrictEqual(
			first.items.map((r) => r.id),
			last.items.map((r) => r.id),
		)
	)
		return;
	onComplete?.({
		generation: first.generation,
		count: first.total,
		ids: [...seen],
	});
	return items;
}

export type OnceProof = {
	source: LiveEvidenceLeg["source"];
	first: number;
	second: number;
	end: number;
	deadline: number;
};
type FeederScan = { generation: string; count: number; ids: string[] };
export type ExecutionProof = LiveExecution & {
	scan?: FeederScan;
	once?: OnceProof;
	terminal?: z.infer<typeof identity>;
};
type Observed = {
	scenario: string;
	channelId: string;
	liveChannelRunId?: string;
	providerEncodingId?: string;
	source: LiveEvidenceLeg["source"];
};

export function validateExecutionProof(
	raw: unknown,
	observed: Observed,
): Attribution {
	const p = raw as ExecutionProof | undefined;
	const target = liveVerificationTargetSchema.safeParse(p?.target).data;
	if (
		!p?.verificationId ||
		!p.organizationId ||
		!p.scenario ||
		!target ||
		!observed.channelId ||
		!observed.liveChannelRunId ||
		!observed.providerEncodingId
	)
		return "UNKNOWN";
	if (
		p.scenario !== observed.scenario ||
		target.channelId !== observed.channelId ||
		target.runId !== observed.liveChannelRunId ||
		target.encodingId !== observed.providerEncodingId
	)
		return "UNATTRIBUTED";
	if (p.feed && (!p.feed.issuedId || !p.feed.requestId)) return "UNKNOWN";
	if (p.once) {
		const { first, second, end, deadline, source } = p.once;
		if (
			!p.feed ||
			!source?.sha256 ||
			![first, second, end, deadline].every(Number.isFinite)
		)
			return "UNKNOWN";
		if (
			first + MIN_SAMPLE_GAP_SEC * 1000 > second ||
			second > end ||
			second > deadline ||
			end > deadline + 5000 ||
			!isDeepStrictEqual(source, observed.source)
		)
			return "UNATTRIBUTED";
	}
	if (p.record || p.terminal) {
		if (!p.record?.requestId) return "UNKNOWN";
		return recordingAttribution(
			target,
			{ liveChannelRunId: target.runId, attemptId: p.record.issuedId },
			p.terminal,
		);
	}
	return "MATCH";
}

/** No retries of a create. The shared journal is the authoritative lookup
 * even when the HTTP response is missing, late, or served by an old node. */
export class LiveExecutionSession {
	proof: ExecutionProof;
	private constructor(
		private readonly api: Api,
		private readonly journal: LiveJournal,
		reservation: LiveExecution,
		readonly actor?: string,
	) {
		this.proof = reservation;
	}
	static async open(
		api: Api,
		journal: LiveJournal | undefined,
		scenario: string,
	) {
		if (!journal)
			throw new Error("UNKNOWN: no durable Live verification journal");
		const reservation = await journal.load();
		if (!reservation.verificationId || !reservation.organizationId || !scenario)
			throw new Error("UNKNOWN: incomplete Live verification reservation");
		const res = await api(
			LIVE_VERIFICATION_PATH +
				"?verificationId=" +
				encodeURIComponent(reservation.verificationId),
		);
		const cap = res.json as {
			version?: number;
			verificationId?: string;
			organizationId?: string;
			actor?: string;
			scenario?: string;
		} | null;
		if (
			res.status !== 200 ||
			cap?.version !== 1 ||
			reservation.scenario !== scenario ||
			cap.scenario !== scenario ||
			cap.verificationId !== reservation.verificationId ||
			cap.organizationId !== reservation.organizationId ||
			reservation.target
		)
			throw new Error(
				"UNKNOWN: Live verification v1 reservation unavailable or already in use",
			);
		// The authenticated actor is transient. Never persist it in the journal
		// or recover an acknowledgement from a prior execution.
		return new LiveExecutionSession(
			api,
			journal,
			reservation,
			typeof cap.actor === "string" && cap.actor.trim() ? cap.actor : undefined,
		);
	}
	static async recover(
		api: Api,
		journal: LiveJournal | undefined,
		channelId: string,
	) {
		if (!journal) return;
		const snapshot = await journal.load();
		if (snapshot.target?.channelId !== channelId) return;
		return new LiveExecutionSession(api, journal, snapshot);
	}
	async bind(target: LiveVerificationTarget) {
		await this.journal.bind(target);
		this.proof.target = target;
	}
	async refresh() {
		const current = await this.journal.load();
		if (
			current.verificationId !== this.proof.verificationId ||
			current.organizationId !== this.proof.organizationId ||
			current.scenario !== this.proof.scenario ||
			!isDeepStrictEqual(current.target, this.proof.target)
		)
			throw new Error("UNATTRIBUTED: verification target changed");
		for (const key of ["feed", "record"] as const) {
			const expected = this.proof[key];
			const actual = current[key];
			if (
				expected &&
				(!actual ||
					expected.requestId !== actual.requestId ||
					expected.bodySha256 !== actual.bodySha256 ||
					(expected.issuedId && actual.issuedId !== expected.issuedId))
			)
				throw new Error("UNATTRIBUTED: receipt changed");
		}
		Object.assign(this.proof, current);
		return (
			(!current.feed || !!current.feed.issuedId) &&
			(!current.record || !!current.record.issuedId)
		);
	}
	// LIVE_ACCEPTED is committed with the feeder row, before enqueue.
	// A lost reply needs positive delivery evidence for the same request.
	private async confirmFeedDispatch(signal?: AbortSignal) {
		const { verificationId, target, feed } = this.proof;
		if (!feed?.issuedId || !target)
			throw new Error("UNKNOWN: missing feed receipt");
		signal?.throwIfAborted();
		const params = new URLSearchParams({
			verificationId,
			requestId: feed.requestId,
		});
		const read = await this.api(
			`${LIVE_VERIFICATION_PATH}?${params}`,
			signal ? { signal } : undefined,
		).catch(() => undefined);
		const receipt = read?.json as {
			version?: number;
			verificationId?: string;
			target?: unknown;
			request?: unknown;
			dispatch?: string;
		} | null;
		if (
			read?.status !== 200 ||
			receipt?.version !== 1 ||
			!receipt.target ||
			!receipt.request
		)
			throw new Error("UNKNOWN: no Live feed dispatch evidence");
		if (
			receipt.verificationId !== verificationId ||
			!isDeepStrictEqual(receipt.target, target) ||
			!isDeepStrictEqual(receipt.request, feed)
		)
			throw new Error("UNATTRIBUTED: Live feed dispatch changed identity");
		if (receipt.dispatch !== "QUEUED" && receipt.dispatch !== "CLAIMED")
			throw new Error("UNKNOWN: Live feed dispatch is unconfirmed");
	}
	async submit(
		operation: "feed" | "record",
		body: unknown,
		signal?: AbortSignal,
	) {
		const { target, verificationId } = this.proof;
		if (!target || this.proof[operation])
			throw new Error("UNKNOWN: no target or operation already prepared");
		const request = {
			operation,
			requestId: randomUUID(),
			bodySha256: verificationRequestSha256(body),
		};
		this.proof[operation] = request;
		await this.journal.prepare(target, request);
		signal?.throwIfAborted();
		let failure: unknown;
		const response = await this.api(LIVE_VERIFICATION_PATH, {
			method: "POST",
			body: { target, verificationId, request, body },
			...(signal ? { signal } : {}),
		}).catch((error: unknown) => {
			failure = error;
			return undefined;
		});
		await this.refresh();
		const issuedId = this.proof[operation]?.issuedId;
		if (!response || response.status >= 500 || response.status === 408) {
			if (issuedId) {
				if (operation === "feed") await this.confirmFeedDispatch(signal);
				return {
					status: 200,
					json:
						operation === "feed"
							? { id: issuedId }
							: { liveChannelRunId: target.runId, attemptId: issuedId },
				};
			}
			if (!response)
				throw new Error(
					(failure instanceof Error ? `${failure.message} — ` : "") +
						"UNKNOWN: lost Live " +
						operation +
						" response, receipt unavailable",
				);
		}
		if (response.status < 300) {
			const receipt = response.json as {
				replayed?: boolean;
				id?: string;
				attemptId?: string;
				liveChannelRunId?: string;
			} | null;
			const received = operation === "feed" ? receipt?.id : receipt?.attemptId;
			if (
				!received ||
				!issuedId ||
				(operation === "record" && !receipt?.liveChannelRunId)
			)
				throw new Error(`UNKNOWN: missing ${operation} receipt`);
			if (
				issuedId !== received ||
				(operation === "record" && receipt?.liveChannelRunId !== target.runId)
			)
				throw new Error(`UNATTRIBUTED: ${operation} receipt changed identity`);
			if (operation === "feed" && receipt?.replayed)
				await this.confirmFeedDispatch(signal);
		}
		return response;
	}
	stop(feederId?: string) {
		const { target, verificationId, feed } = this.proof;
		if (!target || (feederId && feederId !== feed?.issuedId))
			throw new Error("UNKNOWN: no verified stop target");
		return {
			action: feederId ? "stop-feeder" : "stop",
			verificationId,
			target,
			...(feederId ? { feederId } : {}),
		};
	}
}

type CheckedOutcome = {
	scenario: string;
	liveCleanup?: unknown;
	liveFeed?: unknown;
};
type JournalEntry = {
	id: string;
	kind: string;
	scenario: string;
	localId: string | null;
	providerId: string | null;
	readback: unknown;
	events: readonly { eventType: string; details: unknown }[];
};
/** This same check runs before the verdict, before SEALED, and against the
 * child rows when resuming. Older evidence lacks a v1 receipt and is unknown. */
export function liveExecutionGate(
	outcome: CheckedOutcome,
	tuples: readonly unknown[],
	intents?: readonly JournalEntry[],
): Attribution {
	const seal = outcome.liveCleanup as
		| {
				execution?: ExecutionProof;
				clean?: boolean;
				channelId?: string;
				liveChannelRunId?: string;
				providerEncodingId?: string;
		  }
		| undefined;
	const feed = outcome.liveFeed as
		| { playbackMode?: string; status?: string }
		| undefined;
	const proof = seal?.execution;
	const scan = proof?.scan;
	if (
		!seal?.clean ||
		!proof?.target ||
		!scan?.generation ||
		!Array.isArray(scan.ids) ||
		scan.ids.length !== scan.count ||
		new Set(scan.ids).size !== scan.count ||
		!tuples.length
	)
		return "UNKNOWN";
	const target = proof.target;
	if (
		target.channelId !== seal.channelId ||
		target.runId !== seal.liveChannelRunId ||
		target.encodingId !== seal.providerEncodingId ||
		proof.scenario !== outcome.scenario
	)
		return "UNATTRIBUTED";
	if (
		(feed && feed.status !== "ACCEPTED" && feed.status !== "NOT_REQUESTED") ||
		(feed?.status === "ACCEPTED") !== !!proof.feed ||
		(feed?.playbackMode === "ONCE") !== !!proof.once ||
		(proof.feed &&
			(!proof.feed.issuedId || !scan.ids.includes(proof.feed.issuedId)))
	)
		return "UNKNOWN";
	for (const raw of tuples) {
		const leg = raw as LiveEvidenceLeg;
		if (
			!leg?.channel ||
			!leg.source ||
			!leg.complete ||
			!leg.cleanup?.clean ||
			!leg.cleanup.queueDrained ||
			!leg.cleanup.processGone
		)
			return "UNKNOWN";
		if (
			leg.scenario !== outcome.scenario ||
			leg.providerTerminal?.encodingId !== target.encodingId
		)
			return "UNATTRIBUTED";
		const result = validateExecutionProof(proof, {
			...leg.channel,
			scenario: leg.scenario,
			source: leg.source,
		});
		if (result !== "MATCH") return result;
	}
	if (intents) {
		const matching = intents.filter(
			(i) => i.kind === "LIVE_CHANNEL" && i.scenario === outcome.scenario,
		);
		const intent = matching[0];
		if (matching.length !== 1 || !intent) return "UNKNOWN";
		if (
			intent.id !== proof.verificationId ||
			intent.localId !== target.channelId ||
			intent.providerId !== target.encodingId
		)
			return "UNATTRIBUTED";
		// The closure is recorded by EV-01 independently of the scenario export.
		// Re-signing both files cannot substitute another org, scan or EOF proof.
		const receipt = (
			intent.readback as { cleanup?: { execution?: unknown } } | null
		)?.cleanup?.execution;
		if (!receipt) return "UNKNOWN";
		if (!isDeepStrictEqual(receipt, proof)) return "UNATTRIBUTED";
		try {
			const stored = readExecutionEvents(intent.events);
			if (
				!isDeepStrictEqual(stored.target, target) ||
				!isDeepStrictEqual(stored.feed, proof.feed) ||
				!isDeepStrictEqual(stored.record, proof.record)
			)
				return "UNATTRIBUTED";
		} catch {
			return "UNKNOWN";
		}
	}
	return "MATCH";
}
