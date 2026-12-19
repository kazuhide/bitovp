import { randomUUID } from "node:crypto";
import type {
	LiveChannelJob,
	LiveEffectAction,
	LiveEffectIntent,
	SlateSource,
	StepLogEntry,
} from "@bitovp/core";
import {
	compileLiveChannel,
	compileLiveRunStepLog,
	DEFAULT_SCHEDULE_START_GRACE_MINUTES,
	deriveProviderLifecycle,
	effectiveLivePlanForRun,
	feederErrorEnglish,
	hasAisaLiveBinding,
	ingestConnectedFresh,
	initStepLog,
	isLiveRunStatus,
	isStaleGeneration,
	LiveStreamKeyError,
	liveChannelPlanSchema,
	MIN_SLATE_FIRE_SECONDS,
	MslEncoderVersionError,
	PROVISION_LEASE_RELEASE,
	reseedFailedSteps,
	restoreCompiledLiveProvisionGraph,
	restoreLiveProvisionEvidence,
	scheduledStopJobId,
	sealedFeederSourceSchema,
	slateSourceSchema,
	stepLogSchema,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	admitLiveStreamKeys,
	bindArchivedStopTargetInTransaction,
	DB_NULL,
	type LiveStreamKeyReader,
	liveStopRunOwnsEncoding,
	liveStreamKeyTransaction,
	observeLiveStreamKeys,
	type Prisma,
	pollingLiveStreamEncoding,
	readLockedLiveStartState,
} from "@bitovp/db";
import { estimateStageLeadMs, STAGE_LEAD_MAX_MS } from "../feeder/stage-lead";
import {
	prepareScheduledStartDispatch,
	type ReadProvisionJob,
	recordRetainedScheduledStart,
} from "../live/provision-admission";
import { type EmitProductEvent, emitScheduleFired } from "../notify/emitter";
import { createRunMirror } from "../orchestrator/run-mirror";
import { DEFAULT_REGISTRATION_TIMEOUT_MS } from "../orchestrator/slate-register";
import { reconcileStartupSamples } from "../orchestrator/startup-sample";
import { admitInactiveOrganization } from "../tenant/admission";
import {
	CURRENT_SCHEDULE_OUTCOME_EVIDENCE_VERSION,
	recordScheduleOutcomeBestEffort,
	scheduledStartJobId,
	transitionScheduleToStale,
} from "./schedule-outcome";
import {
	MISSED_UNOWNED_STOP_REASON,
	recordScheduledStopHandoff,
	type ScheduledStopAdmission,
	writeScheduledStopNotification,
} from "./stop-handoff";

/**
 * Live schedule sweep . Fires
 * due LiveSchedule rows through the EXISTING
 * queue actions.
 *
 * REWRITTEN after review-190 (C1/C2/C3 + I1/I2/I4/I6 — root cause: the
 * first cut claimed its own row, fired an action WITHOUT claiming the
 * channel, and never reconciled, so wrong channel state, thrown actions,
 * failed enqueues and invalid params all rendered as success):
 *
 * - The sweep now makes the SAME channel claims the actions route makes
 *   (transition-is-the-lock): START claims CREATED|ERROR→PROVISIONING
 *   (re-seeding FAILED/RUNNING steps for ERROR — the route's resume
 *   pattern) and maps STOPPED→`restart` with its PROVISIONING claim;
 *   STOP claims RUNNING|ERROR→STOPPING. A channel already RUNNING makes a
 *   START row COMPLETED with a note (design §3.1) — success is never
 *   reported for work that did not happen.
 * - Transient states WAIT instead of failing: a STOP due while the
 *   channel is PROVISIONING/STOPPING stays ARMED and retries next tick
 *   (stop has no grace, so "fires no matter how late" now means
 *   EVENTUALLY, not "thrown into a mid-transition channel"). A START due
 *   while STOPPING stays ARMED the same way; its grace window still
 *   bounds the wait.
 * - Enqueue failure RELEASES: the row returns to ARMED (the grace
 *   machinery decides — STOP retries forever, START/SLATE retry until
 *   grace then MISSED) and the channel gets the route's ERROR mark so the
 *   claim is never left dangling.
 * - SLATE_IN rows are validated BEFORE any claim (missing content fields
 *   ⇒ ERROR + MISSED, never a doomed queue job), and only fire into a
 *   RUNNING channel — otherwise they wait out their grace.
 * - The cap reads LiveChannel.runningSince (an indexed column the worker
 *   writes at every RUNNING transition — restarts start a fresh epoch)
 *   and claims atomically: the channel claim RUNNING→STOPPING is the
 *   lock, the synthetic row's fireAt is the DETERMINISTIC epoch deadline
 *   under a partial unique index (P2002 = already recorded), and the
 *   outbox stores the same queue delivery identity for retries within the
 *   admission.
 * - runOnce is reentrancy-guarded: a tick that outruns the interval skips
 *   instead of overlapping itself.
 *
 *  (audit 2026-08-29 IMPORTANT-3): those WAITs are what made the
 * fixed `take: 100` due window a starvation hazard — a waiting row keeps
 * its place at the head of it forever. Both ARMED scans now page with a
 * resuming keyset cursor; `DUE_SCAN_BUDGET` below carries the mechanism and
 * the two designs it beat.
 */

/**
 * Re-exported from core, which owns the number so the WEB layer can reason
 * about overdue rows with the same value (review-234 I2). The runtime override
 * (`SCHEDULE_START_GRACE_MINUTES`) still lives in the worker.
 */
export const DEFAULT_START_GRACE_MINUTES = DEFAULT_SCHEDULE_START_GRACE_MINUTES;
/** Claims older than this are a dead job's leavings — re-claimable (F1). */
export const STALE_CLAIM_MS = DEFAULT_REGISTRATION_TIMEOUT_MS + 60_000;
const CAP_NOTE = "max-run-cap";
const ALREADY_RUNNING_NOTE = "channel already RUNNING at fire time";

/**
 * The sweep cadence. It lives HERE rather than at the interval in
 * `index.ts` because the outbox grace below is defined in ticks — a
 * cadence the worker could change without the sweep knowing would silently
 * re-dispatch healthy in-flight handoffs (or wait ten minutes to recover a
 * lost one).
 */
export const SCHEDULE_SWEEP_INTERVAL_MS = 30_000;

/**
 * How long a FIRED row may sit with no handoff stamp before the dispatcher
 * treats the handoff as LOST .
 *
 * TWO ticks, not one: the tick that claimed a row calls `queue.add`
 * microseconds later, so its own next tick would still find the stamp
 * missing only if the write is genuinely in flight — one tick of slack
 * keeps a healthy dispatch out of the recovery path, and the re-add is
 * idempotent anyway (same deterministic job id).
 */
export const DISPATCH_GRACE_MS = SCHEDULE_SWEEP_INTERVAL_MS * 2;

/**
 * The deterministic queue id for a scheduled action — DERIVED from the row,
 * so a re-dispatch after a crash lands on the same id and BullMQ dedupes
 * instead of running the action twice .
 *
 * Constant per ROW, not per firing, on purpose. BullMQ's jobId dedupe
 * consults the COMPLETED/FAILED sets too, so an epoch suffix is REQUIRED
 * wherever a row can legitimately be handed off more than once — which is
 * why `registerPendingSlates` carries its claim epoch (review-223 F1). An
 * ACTION row cannot: the only path back to ARMED is `rearm`, which runs
 * exclusively in the catch of a FAILED `enqueue`, and in the torn case
 * where the add did reach Redis, deduping on the constant id is exactly
 * the wanted outcome — one job for one row.
 */
/**
 * the pre-stage's own deterministic id. Distinct from the row's
 * fire id because a switch row is handed off TWICE — the stage at
 * fireAt − lead and the commit at fireAt — and BullMQ's dedupe would
 * otherwise read the second as a replay of the first.
 *
 * Suffixed with the CLAIM instant (rev367 I-2), because a constant id made
 * the dead-stage recovery a no-op: liveChannel jobs are added with
 * `removeOnFail: 1000`, BullMQ's jobId dedupe consults the FAILED set too,
 * and `releaseDeadStageClaim` puts the row back into the stage scan — whose
 * re-add under the same id returned the dead job and queued NOTHING, so at
 * fireAt the row was refused "the pre-stage job has not created a session
 * yet". A released claim is re-staged under a NEW instant and therefore a
 * new id; a LOST-HANDOFF re-add (`redispatchStrandedStages`) derives the
 * SAME instant from the row's own `stagedAt`, so a handoff that DID land
 * still dedupes instead of staging twice — and if a dead job's claim were
 * ever re-added rather than released, the row-#262 guard makes the second
 * run a no-op.
 */
export function scheduleStageJobId(scheduleId: string, stagedAt: Date): string {
	return `${scheduleJobId(scheduleId)}:stage:${stagedAt.getTime()}`;
}

/** : how many switch rows one tick examines for staging. */
export const STAGE_SCAN_BUDGET = 100;

export function scheduleJobId(scheduleId: string): string {
	return `sched-${scheduleId}`;
}

/**
 * How many due rows ONE tick may examine (audit 2026-08-29
 * IMPORTANT-3).
 *
 * The defect: the due scan was `orderBy fireAt asc, take 100` and nothing
 * else. A row that is due but CANNOT fire yet — a STOP against a
 * PROVISIONING channel, a slate waiting for a connected ingest, a feeder
 * waiting for RUNNING — stays ARMED by design (that is the whole "wait,
 * never fail into a mid-transition channel" contract of review-190). Those
 * rows keep the OLDEST fireAt, so they re-occupy the head of the window on
 * every tick: 100 of them on one channel and no other channel's row is ever
 * SEEN again, globally, forever. Nothing recovers it — the rows are ARMED,
 * so the #236 outbox dispatcher (which scans FIRED) cannot see them either.
 *
 * The mechanism: KEYSET-CURSOR PAGING. The tick pages through the due set
 * in `(fireAt, id)` order until the budget below is spent, then REMEMBERS
 * where it stopped; the next tick resumes there, and a tick that reaches
 * the tail resets to the head. Every due row is therefore examined within
 * ⌈due/budget⌉ ticks regardless of what the HEAD does — which is the whole
 * defect. That bound holds with NO exception for re-armed rows: they ride a
 * separate allowance (`pageScan`'s `replay`) rather than costing the forward
 * scan a tick, which is the correction review #356 v2 forced after the first
 * rework spent ticks on them and capped the tail at two windows. The honest
 * limit on the figure is the TAIL: a fixed budget per tick chases a receding
 * one, so it holds against a due set that is not growing faster than the
 * budget clears it. Sizing the budget is what buys that margin, and
 * `stats.waiting` staying high tick after tick is the signal that it no
 * longer does.
 *
 * Three properties this shape buys, which is why it beat the alternatives:
 *
 *  - Today's timing is UNCHANGED below the budget. With fewer than
 *    `DUE_SCAN_BUDGET` due rows the cursor never survives a tick (the tail
 *    is reached, it resets to null) and every due row is examined every
 *    tick — exactly what `take: 100` did for the first hundred, now for all
 *    of them. The ordinary case (one due row, channel RUNNING) still fires
 *    on the tick it comes due, in one query. (A due set landing EXACTLY on
 *    the budget is the one seam: see `pageScan`.)
 *  - KEYSET, not OFFSET. Rows LEAVE the result set as they fire (ARMED is
 *    in the where-clause), so `skip` would step over the rows that shifted
 *    down into the gap — silently skipping exactly the rows that were
 *    behind the ones that worked.
 *  - Nothing about the row changes. The claim → `dispatchedAt` → dispatcher
 *    contract  and every per-row decision are untouched; this
 *    is purely which rows the tick gets to LOOK at.
 *
 * Rejected — `deferredUntil` / `nextAttemptAt` stamped on a row that was
 * examined and could not fire, with the scan skipping stamped rows: it
 * clears the head, but it CHANGES WHEN A ROW FIRES. A STOP whose channel
 * finishes PROVISIONING two seconds into a 60s deferral no longer fires on
 * the next tick, and "a stop fires no matter how late" (review-190 C2)
 * becomes "no earlier than the backoff I guessed". It also costs a
 * migration, a write per blocked row per tick, and a fourth row state that
 * the outbox/CAS discipline does not know about — a stale stamp would sit
 * on a critical STOP with nothing to clear it.
 *
 * Rejected — per-channel fairness (at most N due rows per channel per
 * tick): it fixes the audit's example and not the defect. One hundred
 * channels holding one blocked due row each still fill any fixed window and
 * still starve everyone behind them, because the unfairness is between the
 * HEAD of a global ordering and its tail, not between channels. Expressing
 * "N per channel" in SQL also means over-fetching and filtering in memory,
 * which is the unbounded scan the window exists to prevent.
 */
export const DUE_SCAN_BUDGET = 500;

/** Rows per keyset page. The budget, not this, bounds a tick. */
const DUE_PAGE_SIZE = 100;
// Share a deadline across all reservation lookups. A slow provider must
// not multiply its per-request timeout by the entire due backlog.
const START_CONCURRENCY = 4;
const RESERVATION_WINDOW_MS = 12_000;

/**
 * The registration pass's budget . Same defect, same fix, smaller
 * numbers: `registerPendingSlates` scanned `take: 20` ARMED SLATE_IN rows
 * and skipped any whose channel was not RUNNING WITHOUT changing the row,
 * so twenty creation-time slates on one stuck channel would block slate
 * registration for every other channel in the deployment. A claim that
 * SUCCEEDS evicts itself from the scan (`contentClaimedAt` is in the
 * where-clause); only the blocked ones persist, which is precisely the
 * starving head.
 */
export const REGISTRATION_SCAN_BUDGET = 100;

/** Registration rows per keyset page. */
const REGISTRATION_PAGE_SIZE = 20;

/** Where a paged scan stopped: the last row it examined. */
type ScanCursor = { fireAt: Date; id: string } | null;

/**
 * The window ONE page reads: the keyset half ("strictly after `cursor` in
 * (fireAt, id) order") OR the re-examination set (review #356 v2).
 *
 * Composed as a single `AND` element holding a single `OR`, never as a bare
 * `OR:` key. `registerPendingSlates` already spends its object's top-level
 * `OR` on claim staleness, and a second `OR:` key on the same object literal
 * does not merge — it REPLACES, silently, and the staleness clause would
 * vanish with no error anywhere. One `AND` element keeps both scans on one
 * shape and leaves the other predicate untouched.
 *
 * A null cursor returns `{}`: at the head the base predicate already selects
 * every candidate, and the replay ids are a SUBSET of it — narrowing to
 * `OR id IN (...)` there would hide the forward scan behind the replay set.
 */
function scanWindow(
	cursor: ScanCursor,
	replay: readonly string[],
): Prisma.LiveScheduleWhereInput {
	if (cursor === null) {
		return {};
	}
	return {
		AND: [
			{
				OR: [
					{ fireAt: { gt: cursor.fireAt } },
					{ fireAt: cursor.fireAt, id: { gt: cursor.id } },
					...(replay.length > 0 ? [{ id: { in: [...replay] } }] : []),
				],
			},
		],
	};
}

/** `max(cursor, row)` in (fireAt, id) order — the cursor never rewinds. */
function advanceCursor(
	cursor: ScanCursor,
	row: { id: string; fireAt: Date },
): ScanCursor {
	if (cursor === null) {
		return { fireAt: row.fireAt, id: row.id };
	}
	const delta = row.fireAt.getTime() - cursor.fireAt.getTime();
	const ahead = delta > 0 || (delta === 0 && row.id > cursor.id);
	return ahead ? { fireAt: row.fireAt, id: row.id } : cursor;
}

/**
 * Page a scan from `start`, handling every row, and return where the NEXT
 * tick should resume: the last row reached, or `null` for the tail.
 *
 * A SHORT page proves the tail without a second round trip, and the reset it
 * triggers happens in the SAME tick, so the common case costs nothing extra.
 * The one case that does: a page that fills the allowance EXACTLY leaves the
 * cursor set, and the next tick spends one empty query discovering the tail
 * before resetting. Harmless — a query, not a missed firing.
 *
 * RE-EXAMINATION (review #356 v2 — the CRITICAL correction). A row that
 * re-arms goes back to ARMED at its own fireAt, which the cursor has already
 * passed; without help it waits for the cursor's next lap. The first fix
 * rewound the cursor for it, and that was wrong in a way worth recording,
 * because the shape recurs: rewinding spends TICKS, and ticks are the same
 * resource forward progress needs. Under sustained triggering — an ordinary
 * BullMQ outage, where EVERY row re-arms — the scan cycled between its first
 * two windows forever (measured: 1500 rows, 16 ticks, only 1000 ids ever
 * attempted), which is this row's own starvation defect rebuilt on the
 * billing-critical STOP path. Any scheme that pays ticks for re-examination
 * has that ceiling.
 *
 * `replay` decouples the two. The ids re-armed on the previous tick are
 * merged into the page QUERY, so they are re-examined without the cursor
 * moving back a single row, and the allowance is `budget + replay.size`: at
 * most `replay.size` of the rows examined can be replays, so a full budget
 * of FORWARD rows is still available every tick. That is why the set cannot
 * cost the forward scan a tick — it does not compete for the same allowance.
 * The tail bound therefore stays ceil(due/budget) ticks, with no exception
 * for re-arms, and a re-armed row is examined on the very next tick.
 *
 * Each fetched id leaves the set, so a replayed row cannot be served twice
 * inside one tick; re-arming again simply enrols it for the NEXT tick.
 */
async function pageScan<T extends { id: string; fireAt: Date }>(opts: {
	start: ScanCursor;
	/** Ids re-armed on the previous tick. Drained as they are served. */
	replay: Set<string>;
	budget: number;
	pageSize: number;
	fetch: (
		cursor: ScanCursor,
		replay: readonly string[],
		take: number,
	) => Promise<T[]>;
	handle: (row: T) => Promise<void>;
}): Promise<ScanCursor> {
	let cursor = opts.start;
	let examined = 0;
	// The replay set is drained below, so this is read ONCE: the allowance is
	// "a full budget of forward rows, plus however many replays were owed".
	const allowance = opts.budget + opts.replay.size;
	while (examined < allowance) {
		const take = Math.min(opts.pageSize, allowance - examined);
		const page = await opts.fetch(cursor, [...opts.replay], take);
		for (const row of page) {
			opts.replay.delete(row.id);
			// The cursor advances BEFORE the handler runs, and must: the
			// handler can move the row out of the scan entirely, so re-reading
			// its position afterwards would read a row that is no longer
			// there. MONOTONIC, so a replayed row from behind the cursor is
			// examined without costing the forward scan its place.
			cursor = advanceCursor(cursor, row);
			examined += 1;
			await opts.handle(row);
		}
		if (page.length < take) {
			// The tail. Next tick starts from the head again.
			return null;
		}
	}
	return cursor;
}

/**
 * How many re-armed ids one scan may carry into the next tick (* review #356 v2).
 *
 * The cap exists because the set is merged into a query and read back as
 * rows: unbounded, a deployment-wide outage would build an `IN (...)` list
 * as long as the due table and a tick would materialise all of it. At the
 * cap, a tick's worst case is `budget + cap` rows — bounded, and the same
 * order of work the budget already sanctions.
 *
 * Equal to the due budget on purpose: replays never displace forward rows
 * (they ride an allowance of their own — see `pageScan`), so the only thing
 * the cap trades away is how many re-arms get the fast path in one tick, and
 * a tick cannot produce more than `budget + cap` of them anyway.
 */
export const REARM_REPLAY_CAP = DUE_SCAN_BUDGET;

/**
 * The bounded, insertion-ordered set of ids owed a re-examination.
 *
 * OLDEST-WINS on overflow: the ids already queued have waited longest, and a
 * newcomer that is dropped is still ARMED and still due, so the cursor's lap
 * reaches it — the pre-replay behaviour, never worse. The alternative
 * (evicting the oldest for the newest) would starve exactly the row that has
 * been waiting the longest, which is the failure this whole row is about.
 */
function createReplayQueue(cap: number = REARM_REPLAY_CAP) {
	const ids = new Set<string>();
	let dropped = 0;
	return {
		add(id: string): void {
			if (ids.has(id)) {
				return;
			}
			if (ids.size >= cap) {
				dropped += 1;
				return;
			}
			ids.add(id);
		},
		/** Hand the whole set to the tick and start collecting afresh. */
		drain(): Set<string> {
			const owed = new Set(ids);
			ids.clear();
			return owed;
		},
		/** Read-and-reset, so a drop is reported by exactly one tick. */
		takeDropped(): number {
			const total = dropped;
			dropped = 0;
			return total;
		},
		get size(): number {
			return ids.size;
		},
	};
}

export type ScheduleSweepStats = {
	fired: number;
	missed: number;
	completed: number;
	waiting: number;
	capStops: number;
	errors: number;
	/** : FIRED rows whose lost queue handoff this tick recovered. */
	redispatched: number;
	/**
	 *  (review #356 v2): re-armed ids that did not fit the replay cap
	 * and so lost their fast path back. NOT lost work — they are examined on
	 * the cursor's next lap — but a non-zero count means re-arms are arriving
	 * faster than a tick can replay them, which in practice means the queue
	 * is refusing work.
	 */
	rearmsDropped: number;
	/** : rows refused because they were armed for a different airing. */
	skippedStale: number;
	/** : FEEDER_SWITCH rows whose pre-stage this tick dispatched. */
	staged: number;
};

/**
 * The sweep tick, with the outbox dispatcher exposed for the BOOT pass —
 * a worker that was killed mid-handoff must recover on restart, not 30s
 * later, and the boot pass is deliberately NOT a whole tick (booting must
 * not also fire every due row a beat earlier than the cadence says).
 */
export type ScheduleSweep = (() => Promise<ScheduleSweepStats>) & {
	dispatchPending(): Promise<number>;
};

type SweepDeps = {
	readLiveStreamKeys?: (
		accountId: string,
		window: AbortSignal,
	) => ReturnType<LiveStreamKeyReader>;
	recoverExhaustedDeliveries?: () => Promise<void>;
	readStartJob?: ReadProvisionJob;
	prisma: AppPrismaClient;
	allowNewWork?: () => Promise<boolean>;
	enqueue(job: LiveChannelJob, dedupeId: string): Promise<void>;
	emitEvent?: EmitProductEvent;
	now(): Date;
	startGraceMinutes?: number;
};

type ScheduleRow = {
	id: string;
	liveChannelId: string;
	/** : the airing this row was armed for (null = not yet bound). */
	liveChannelRunId: string | null;
	startAdmissionFenceVersion?: number | null;
	stopProviderEncodingId?: string | null;
	stopAdmissionFenceVersion?: number | null;
	stopDeliveryToken?: string | null;
	action: "START" | "STOP" | "SLATE_IN" | "FEEDER_START" | "FEEDER_SWITCH";
	fireAt: Date;
	insertableContentId: string | null;
	slateDurationSeconds: number | null;
	/** : creation-time rows carry a source + a fire-time bound. */
	slateSource: unknown;
	slateUntil: Date | null;
	contentClaimedAt: Date | null;
	/** : the file a FEEDER_START/FEEDER_SWITCH row pushes. */
	feederSource: unknown;
	/**  PR3: fireAt was derived (airAt − lead) at arm time. */
	autoLeadTime?: boolean;
	airAt?: Date | null;
	/**
	 * the session a FEEDER_SWITCH row's pre-stage created (stamped
	 * by the stage action), and the stage claim itself. Optional because the
	 * other actions never carry them.
	 */
	feederSessionId?: string | null;
	stagedAt?: Date | null;
};

function storedStopAdmission(row: ScheduleRow): ScheduledStopAdmission | null {
	if (
		!row.stopProviderEncodingId ||
		typeof row.stopAdmissionFenceVersion !== "number"
	)
		return null;
	return {
		providerEncodingId: row.stopProviderEncodingId,
		admissionFenceVersion: row.stopAdmissionFenceVersion,
		...(row.stopDeliveryToken && { stopDeliveryToken: row.stopDeliveryToken }),
	};
}

/**
 * (row 266): stamp WHICH airing a scheduled job is
 * FOR onto its payload, so the processor can refuse a job the queue delivered
 * after the channel re-aired onto a new run. Omitted when the row is not
 * bound to a run (a creation-time row with no run yet) — there is nothing to
 * fence against, and the processor fails open on an ABSENT id exactly as core
 * `isStaleGeneration` does on a null one. A bound row's id is written by the
 * arm route (eager) or by `refuseStaleGeneration`'s lazy bind, which mutates
 * the local row so this stamp sees the just-bound value.
 */
function plannedRunStamp(runId: string | null): {
	plannedLiveChannelRunId?: string;
} {
	return runId !== null ? { plannedLiveChannelRunId: runId } : {};
}

function scheduledProvision(row: ScheduleRow): LiveChannelJob {
	return {
		liveChannelId: row.liveChannelId,
		action: "provision",
		...plannedRunStamp(row.liveChannelRunId),
		...(typeof row.startAdmissionFenceVersion === "number"
			? { provisionFenceVersion: row.startAdmissionFenceVersion }
			: {}),
	};
}

class UnownedScheduledStop extends Error {}
class RecoveredScheduledStop extends Error {}

export function createScheduleSweep(deps: SweepDeps): ScheduleSweep {
	const runs = createRunMirror(deps.prisma);
	const grace =
		(deps.startGraceMinutes ?? DEFAULT_START_GRACE_MINUTES) * 60_000;
	let inFlight = false;
	let reservationWindow: AbortSignal | undefined;
	let resumeStartChannel: string | undefined;
	function startDeadline(row: ScheduleRow) {
		return (
			(row.autoLeadTime && row.airAt ? row.airAt : row.fireAt).getTime() + grace
		);
	}
	function requireStartWindow(row: ScheduleRow) {
		const at = deps.now();
		if (at.getTime() > startDeadline(row))
			throw new Error("Scheduled START expired");
		return at;
	}

	/**
	 * where each ARMED scan stopped last tick. Per-sweep state, not
	 * per-process global, so two sweeps in one process (tests) do not inherit
	 * each other's position — and deliberately in MEMORY, not in the row: a
	 * cursor lost to a restart costs one pass from the head, which is the
	 * safe direction. Losing it can only make the sweep MORE eager.
	 */
	let dueCursor: ScanCursor = null;
	let registrationCursor: ScanCursor = null;
	let dispatchCursor: ScanCursor = null;
	let stageDispatchCursor: ScanCursor = null;
	let dispatchInFlight: Promise<number> | null = null;
	/**
	 *  (review #356 v2): ids this tick put BACK into an ARMED scan's
	 * population — `rearm`'s successful CAS, and the registration pass
	 * releasing a claim it could not enqueue. The NEXT tick merges them into
	 * its page query (`scanWindow`) so the row is re-examined without the
	 * cursor rewinding; see `pageScan` for why rewinding was the wrong shape.
	 *
	 * Ordered, oldest first, and capped: on overflow the OLDEST are kept,
	 * because they have waited longest, and the newcomer is dropped. A
	 * dropped id is not lost — it is simply examined when the cursor's lap
	 * reaches it, which is exactly the behaviour before any replay existed,
	 * so overflow degrades to the baseline and never below it.
	 */
	const dueRearmed = createReplayQueue();
	const registrationRearmed = createReplayQueue();

	async function effectIntentFor(
		row: Pick<ScheduleRow, "id" | "liveChannelId" | "liveChannelRunId">,
		action: LiveEffectAction,
		targetId?: string,
		generationOffset = 0,
		store: AppTransactionClient | AppPrismaClient = deps.prisma,
	): Promise<LiveEffectIntent | null> {
		if (row.liveChannelRunId === null) {
			return null;
		}
		const [channel, currentRun] = await Promise.all([
			store.liveChannel.findUnique({
				where: { id: row.liveChannelId },
				select: {
					bitmovinEncodingId: true,
					liveEffectFenceVersion: true,
				},
			}),
			store.liveChannelRun.findFirst({
				where: { liveChannelId: row.liveChannelId },
				orderBy: { seq: "desc" },
				select: {
					id: true,
					bitmovinEncodingId: true,
					...(action === "STOP" ? { stepLog: true } : {}),
				},
			}),
		]);
		const providerEncodingId =
			currentRun?.bitmovinEncodingId ?? channel?.bitmovinEncodingId ?? null;
		if (
			!channel ||
			currentRun?.id !== row.liveChannelRunId ||
			providerEncodingId === null ||
			(action === "STOP" &&
				(providerEncodingId !== channel.bitmovinEncodingId ||
					!liveStopRunOwnsEncoding(currentRun, providerEncodingId)))
		) {
			return null;
		}
		return {
			idempotencyKey: `schedule:${row.id}:${action.toLowerCase()}`,
			liveChannelRunId: currentRun.id,
			providerEncodingId,
			admissionFenceVersion:
				(channel.liveEffectFenceVersion ?? 0) + generationOffset,
			action,
			scheduleId: row.id,
			...(targetId ? { targetId } : {}),
		};
	}

	/** Schedule-ROW terminal transition (guarded claim from ARMED). */
	async function rowTo(
		row: ScheduleRow,
		status:
			| "FIRED"
			| "MISSED"
			| "ERROR"
			| "COMPLETED"
			| "SKIPPED_STALE_GENERATION",
		extra: { note?: string; error?: string; firedAt?: Date } = {},
		store: Pick<AppPrismaClient, "liveSchedule"> = deps.prisma,
	): Promise<boolean> {
		const { count } = await store.liveSchedule.updateMany({
			where: { id: row.id, status: "ARMED" },
			data: {
				status,
				// : FIRED means CLAIMED, never "handed to the
				// queue" — the stamp comes only after `add` resolves. Set
				// here, in the ONE place the claim is written, so a fire path
				// cannot forget to open the outbox.
				...(status === "FIRED"
					? { dispatchedAt: null, dispatchJobId: null }
					: {}),
				...extra,
			},
		});
		return count === 1;
	}

	async function failUnfencedArmedEffect(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
		label: string,
	): Promise<void> {
		const at = deps.now();
		const reason = `${label} refused: no exact current live run/provider identity was available for a durable effect claim`;
		const { count } = await deps.prisma.liveSchedule.updateMany({
			where: {
				id: row.id,
				status: "ARMED",
				liveChannelRunId: row.liveChannelRunId,
			},
			data: {
				status: "ERROR",
				error: reason,
				outcome: "UNKNOWN",
				outcomeAt: at,
				outcomeNote: reason,
				outcomeEvidenceVersion: CURRENT_SCHEDULE_OUTCOME_EVIDENCE_VERSION,
				outcomeEvidenceKind: "JOB_TERMINAL_UNKNOWN",
				outcomeEvidenceAt: at,
			},
		});
		if (count === 1) {
			stats.errors += 1;
			await emitMissed(row, reason);
		}
	}

	/**
	 * record the handoff, AFTER `queue.add` resolved. The CAS on
	 * `dispatchedAt: null` keeps the stamp at exactly one — a dispatcher
	 * re-add that deduped against an already-running job stamps the row it
	 * found, and never overwrites an earlier truthful stamp.
	 */
	async function markDispatched(
		row: ScheduleRow,
		jobId: string,
	): Promise<boolean> {
		const at = deps.now();
		if (
			row.action === "START" &&
			row.liveChannelRunId &&
			typeof row.startAdmissionFenceVersion === "number"
		) {
			const recorded = await recordRetainedScheduledStart(
				deps.prisma,
				{
					id: row.id,
					liveChannelId: row.liveChannelId,
					liveChannelRunId: row.liveChannelRunId,
					startAdmissionFenceVersion: row.startAdmissionFenceVersion,
				},
				{ id: jobId, state: "waiting" },
				at,
			);
			return recorded === "handoff";
		}
		const { count } = await deps.prisma.liveSchedule.updateMany({
			where: {
				id: row.id,
				status: "FIRED",
				dispatchedAt: null,
				...(row.action === "START" && {
					action: "START",
					liveChannelId: row.liveChannelId,
					liveChannelRunId: row.liveChannelRunId,
					startAdmissionFenceVersion: row.startAdmissionFenceVersion ?? null,
					firstStartDispatchAt: null,
					OR: [{ dispatchJobId: null }, { dispatchJobId: jobId }],
				}),
			},
			data: {
				dispatchedAt: at,
				dispatchJobId: jobId,
				...(row.action === "START" && { firstStartDispatchAt: at }),
			},
		});
		return count === 1;
	}

	/** Release a FIRED claim back to ARMED (enqueue failed / channel moved). */
	async function rearm(row: ScheduleRow): Promise<void> {
		const { count } = await deps.prisma.liveSchedule.updateMany({
			where: {
				id: row.id,
				status: "FIRED",
				...(row.action === "STOP"
					? {
							liveChannelRunId: row.liveChannelRunId,
							dispatchedAt: null,
							outcome: { in: ["PENDING"] },
						}
					: {}),
			},
			data: {
				status: "ARMED",
				firedAt: null,
				// The outbox closes WITH the claim it belonged to: an ARMED
				// row is not a lost handoff, and leaving a stamp behind would
				// make the next firing look already-dispatched.
				dispatchedAt: null,
				dispatchJobId: null,
			},
		});
		if (count === 1) {
			//  (review #356 v2): the row is back in the due scan's
			// population at its OWN fireAt, which the cursor has already
			// passed. Enrol it for the next tick's query. The ACTUAL
			// transition, not the attempt — a CAS that matched nothing
			// released nothing and has no re-examination to owe.
			dueRearmed.add(row.id);
		}
	}

	async function emitFired(row: { id: string; liveChannelId: string }) {
		await emitScheduleFired(row, deps.emitEvent);
	}

	async function emitMissed(
		row: { id: string; liveChannelId: string },
		reason: string,
	) {
		await deps.emitEvent?.({
			kind: "SCHEDULE_MISSED",
			scheduleId: row.id,
			liveChannelId: row.liveChannelId,
			reason,
			path: `/live/${row.liveChannelId}`,
		});
	}

	/**
	 *  — WHICH AIRING was this row armed for? (audit 2026-08-29 HIGH-4)
	 *
	 * A `LiveSchedule` carried only `liveChannelId`, so it outlived the run it
	 * was meant for. After a re-air, a STOP armed for last night's programme
	 * could take today's off the air, a SLATE_IN could try to splice an
	 * insertable-content id that died with the previous encoding, and a FEEDER
	 * row could push its pre-air filler over the new run's programme. The
	 * ledger could not even say afterwards which generation a row belonged to.
	 *
	 * The check runs at the TOP of each fire path, before any claim, and
	 * returns `true` when it has already terminated the row.
	 *
	 * TWO deliberate exclusions:
	 *
	 *  - `fireStart` does NOT consult this. A START row is what CREATES a
	 *    generation, not one that acts on it; refusing a scheduled airing
	 *    because an unrelated test run happened in between would take a
	 *    broadcast off the schedule for a bookkeeping reason.
	 *
	 *  - A row with no bind at all fires and binds LAZILY, here. This is where
	 *    the bind is written for every creation-time row (the create route
	 *    writes them inside the channel's own transaction, before any run
	 *    exists) and for any row armed against a channel that has never aired.
	 *    Binding them in the START path instead — nailing them to run 1 the
	 *    moment provisioning mints it — would be the dangerous direction: a
	 *    channel that errored and was re-aired as run 2 would then have its
	 *    OWN programme's feeder, slate and STOP rows refused as stale.
	 *
	 * A bound row on a channel with NO run rows fails OPEN (fires). Runs are
	 * never deleted, so the state is unreachable today; if it ever occurs it
	 * means the evidence is gone, and refusing a STOP on missing evidence is
	 * how an encoding bills forever.
	 */
	async function refuseStaleGeneration(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
	): Promise<boolean> {
		const current = await runs.latest(row.liveChannelId);
		if (row.liveChannelRunId === null) {
			if (current) {
				// A concurrent sweep may have bound a different airing. Only the
				// winner may use its proposed ID; the next scan reads the winner's bind.
				const bound = await deps.prisma.liveSchedule.updateMany({
					where: { id: row.id, status: "ARMED", liveChannelRunId: null },
					data: { liveChannelRunId: current.id },
				});
				if (!bound.count) {
					stats.waiting += 1;
					return true;
				}
				row.liveChannelRunId = current.id;
			}
			return false;
		}
		// The comparison itself lives in core (`isStaleGeneration`) so the ARM
		// routes and this fire path cannot drift into disagreeing about what
		// "stale" means — and so a route test can pin the CONSEQUENCE of its
		// own write, not merely its shape.
		if (!current || !isStaleGeneration(row.liveChannelRunId, current.id)) {
			return false;
		}
		// BOTH ids in the note: "stale" is only auditable if the row says which
		// airing it wanted and which one it found.
		const note = `armed for run ${row.liveChannelRunId}, but this channel is now on run ${current.id} (seq ${current.seq}) — refused rather than fired into a different airing`;
		if (
			await transitionScheduleToStale(deps.prisma, {
				scheduleId: row.id,
				...(row.action === "STOP"
					? {
							stop: {
								liveChannelId: row.liveChannelId,
								liveChannelRunId: row.liveChannelRunId,
							},
						}
					: {}),
				note,
				at: deps.now(),
			})
		) {
			stats.skippedStale += 1;
			// The existing MISSED event, not a new kind: what an operator needs
			// to know is that a scheduled action did not happen, and why, which
			// is exactly this event's contract. The reason carries the detail.
			await emitMissed(
				row,
				`${row.action} was armed for a different airing of this channel (run ${row.liveChannelRunId}) and was not fired`,
			);
		}
		return true;
	}

	/**
	 * Publish the FIRED outbox row, the channel's next generation and the selected
	 * airing in one transaction. A failed claim leaves the schedule ARMED.
	 */
	async function claimWithRun(
		row: ScheduleRow,
		expectedFenceVersion: number,
		snapshot: { plan: unknown; bitmovinAccountId: string | null },
		claim: {
			where: Prisma.LiveChannelWhereInput;
			data: Prisma.LiveChannelUpdateManyMutationInput;
		},
		runWrite:
			| { kind: "create"; id: string; seq: number; outputPrefix: string }
			| {
					kind: "revive";
					runId: string;
					outputPrefix?: string;
					polling?: string;
			  }
			| { kind: "ensure"; latestId: string | null },
	): Promise<boolean> {
		const liveChannelId = row.liveChannelId;
		// A precompiled first start also calls ensureCurrentRun. Only a
		// stranded dispatch bound to an existing airing has prior admission.
		const polling = runWrite.kind === "revive" ? runWrite.polling : undefined;
		const observed =
			polling || (runWrite.kind === "ensure" && runWrite.latestId !== null)
				? null
				: await observeLiveStreamKeys(
						deps.prisma,
						snapshot,
						async (account) => {
							if (!reservationWindow || reservationWindow.aborted) {
								resumeStartChannel ??= liveChannelId;
								throw new LiveStreamKeyError("LIVE_STREAM_KEY_CHECK_PENDING");
							}
							if (!deps.readLiveStreamKeys)
								throw new LiveStreamKeyError("LIVE_STREAM_KEY_CHECK_PENDING");
							return deps.readLiveStreamKeys(account, reservationWindow);
						},
					);
		requireStartWindow(row);
		const runId = await deps.prisma.$transaction(
			async (tx) => {
				{
					const { channel, latest, archivesRetired } =
						await readLockedLiveStartState(tx, liveChannelId);
					// A preceding STOP can become visible during the provider read.
					if (await hasPrecedingStop(tx, row, channel, latest)) return null;
					if (hasAisaLiveBinding(channel, latest)) {
						await tx.liveSchedule.updateMany({
							where: {
								id: row.id,
								liveChannelId,
								action: "START",
								status: "ARMED",
							},
							data: {
								status: "CANCELED",
								note: "A scheduled START cannot re-air an AISA Live Preview channel.",
							},
						});
						return null;
					}
					if (
						!archivesRetired ||
						(runWrite.kind === "create" &&
							(latest?.seq ?? 0) + 1 !== runWrite.seq) ||
						(runWrite.kind === "revive" && latest?.id !== runWrite.runId) ||
						(runWrite.kind === "ensure" &&
							((latest?.id ?? null) !== runWrite.latestId ||
								(latest && !isLiveRunStatus(latest.status))))
					)
						return null;
					if (
						latest &&
						channel &&
						runWrite.kind !== "create" &&
						claim.data.stepLog
					) {
						const primary =
							latest.bitmovinEncodingId ?? channel.bitmovinEncodingId;
						let restored: StepLogEntry[] | null;
						if (
							runWrite.kind === "revive" &&
							runWrite.outputPrefix !== undefined
						) {
							// The pre-lock read compiled this graph because the channel
							// log was empty. Recheck under the actual airing lock.
							if (!Array.isArray(channel.stepLog) || channel.stepLog.length)
								return null;
							// A journal from before per-run rebasing can own output at
							// the plan paths even when seq >= 2. Recompile missing steps
							// against that recorded layout before restoring its receipts.
							let compiled: unknown = claim.data.stepLog;
							if (Array.isArray(latest.stepLog) && latest.stepLog.length) {
								const effective = effectiveLivePlanForRun(channel.plan, latest);
								if (!effective) return null;
								compiled = initStepLog(compileLiveChannel(effective));
								runWrite.outputPrefix = latest.outputPrefix;
							}
							restored = restoreCompiledLiveProvisionGraph(
								compiled,
								latest.stepLog,
								primary,
								latest.archivedRtmpAttempt ?? 0,
							);
						} else {
							const saved = restoreLiveProvisionEvidence(
								channel.stepLog,
								latest.stepLog,
								primary,
								true,
							);
							restored =
								saved &&
								restoreLiveProvisionEvidence(
									claim.data.stepLog,
									saved,
									primary,
									true,
								);
						}
						if (
							!restored ||
							(channel.bitmovinEncodingId &&
								latest.bitmovinEncodingId &&
								channel.bitmovinEncodingId !== latest.bitmovinEncodingId)
						)
							return null;
						claim.data.stepLog = reseedFailedSteps(
							restored,
						) as unknown as Prisma.InputJsonValue;
					}
					if (
						polling &&
						(!claim.data.stepLog ||
							pollingLiveStreamEncoding(
								channel,
								latest,
								deps.now().getTime(),
								claim.data.stepLog,
							) !== polling)
					)
						return null;
					if (observed) {
						const entries = stepLogSchema.parse(
							claim.data.stepLog ?? channel?.stepLog,
						);
						await admitLiveStreamKeys(tx, observed, entries, {
							channelId: liveChannelId,
							firstClaim: !latest,
							resumeRunId:
								runWrite.kind === "revive" ? runWrite.runId : undefined,
						});
						claim.data.stepLog = entries as unknown as Prisma.InputJsonValue;
					}
				}
				const claimed = await tx.liveChannel.updateMany({
					where: {
						...claim.where,
						liveEffectFenceVersion: expectedFenceVersion,
						runs: {
							none: { cancelRequested: true, status: { not: "STOPPED" } },
						},
						effectClaims: {
							none: {
								state: { in: ["CLAIMED", "DISPATCHING", "AMBIGUOUS"] },
							},
						},
					},
					data: {
						...claim.data,
						liveEffectFenceVersion: { increment: 1 },
					},
				});
				if (claimed.count === 0) {
					return null;
				}
				let runId: string;
				if (runWrite.kind === "create") {
					runId = runWrite.id;
					await tx.liveChannelRun.create({
						data: {
							id: runWrite.id,
							liveChannelId,
							seq: runWrite.seq,
							status: "PROVISIONING",
							outputPrefix: runWrite.outputPrefix,
						},
					});
				} else if (runWrite.kind === "revive") {
					runId = runWrite.runId;
					// Same airing, same row (#108 PR3); endedAt clears WITH the
					// revival (review-259 116-A2), and the corpse arm stamps the
					// prefix its recompiled log writes under (#155). The heartbeat
					// summary clears with endedAt too — BOTH columns: the lock, so
					// the resumed airing is re-summarized over ALL its rows when it
					// finally ends, and the JSON, so a RUNNING revived run does not
					// serve the aborted airing's figures meanwhile (rev405 R4).
					await tx.liveChannelRun.update({
						where: { id: runWrite.runId },
						data: {
							status: "PROVISIONING",
							error: null,
							endedAt: null,
							// rev431 R3: the revived run restarts the SAME encoding — a
							// stop/CREATED confirmation for its pointer is void from here
							// (route parity: actions/route.ts revive).
							encoderStoppedConfirmedFor: null,
							heartbeatSummary: DB_NULL,
							heartbeatSummaryAt: null,
							...(runWrite.outputPrefix !== undefined
								? { outputPrefix: runWrite.outputPrefix }
								: {}),
						},
					});
				} else {
					// First-start/join must bind the same generation while the
					// channel claim still holds its row lock, before any enqueue.
					const claimedRuns = createRunMirror(tx);
					runId = await claimedRuns.ensureCurrentRun(liveChannelId);
					await claimedRuns.mirror(liveChannelId, {
						status: "PROVISIONING",
						encoderStoppedConfirmedFor: null,
					});
				}
				const bound = await tx.liveSchedule.updateMany({
					where: {
						id: row.id,
						liveChannelId,
						action: "START",
						status: "ARMED",
						liveChannelRunId: row.liveChannelRunId,
					},
					data: {
						status: "FIRED",
						firedAt: requireStartWindow(row),
						dispatchedAt: null,
						firstStartDispatchAt: null,
						dispatchJobId: scheduledStartJobId(
							row.id,
							expectedFenceVersion + 1,
						),
						liveChannelRunId: runId,
						startAdmissionFenceVersion: expectedFenceVersion + 1,
					},
				});
				if (bound.count !== 1)
					throw new Error("START schedule run binding lost");
				// The schedule CAS can itself wait on a concurrent writer.
				// Roll back the channel, run and outbox if it crossed grace.
				requireStartWindow(row);
				return runId;
			},
			observed || polling ? liveStreamKeyTransaction : undefined,
		);
		if (runId === null) return false;
		row.liveChannelRunId = runId;
		row.startAdmissionFenceVersion = expectedFenceVersion + 1;
		return true;
	}

	// The cursor may separate a waiting STOP from the next START, so an
	// in-memory group is insufficient. Ignore canceled stops and bindings
	// from a different run. The cap uses the same boundary under its lock.
	function firstDueStop(
		store: Pick<AppPrismaClient, "liveSchedule">,
		liveChannelId: string,
		until: Date,
		runId?: string,
	) {
		return store.liveSchedule.findFirst({
			where: {
				liveChannelId,
				action: "STOP",
				status: "ARMED",
				fireAt: { lte: until },
				OR: [
					{ liveChannelRunId: null },
					...(runId ? [{ liveChannelRunId: runId }] : []),
				],
			},
			orderBy: [{ fireAt: "asc" }, { id: "asc" }],
			select: { id: true, fireAt: true },
		});
	}

	async function hasPrecedingStop(
		store: Pick<AppPrismaClient, "liveSchedule">,
		row: ScheduleRow,
		channel: { status: string; error?: string | null } | null,
		latest?: { id: string; status?: string } | null,
	) {
		// A STOP bound to a confirmed-ended run can only become stale on
		// re-air. It may still be ARMED behind the cursor. Always check for
		// unbound STOPs: they could otherwise bind to the new airing.
		const ended =
			channel?.status === "STOPPED" &&
			channel.error === null &&
			latest?.status === "STOPPED";
		const stop = await firstDueStop(
			store,
			row.liveChannelId,
			row.fireAt,
			ended ? undefined : latest?.id,
		);
		return stop !== null && precedes(stop, row);
	}

	function precedes(
		a: { id: string; fireAt: Date },
		b: { id: string; fireAt: Date },
	) {
		return (
			a.fireAt < b.fireAt ||
			(a.fireAt.getTime() === b.fireAt.getTime() && a.id < b.id)
		);
	}

	function beforeSchedule(row: { id: string; fireAt: Date }) {
		return [
			{ fireAt: { lt: row.fireAt } },
			{ fireAt: row.fireAt, id: { lt: row.id } },
		];
	}

	async function fireStart(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
	): Promise<void> {
		const channel = await deps.prisma.liveChannel.findUnique({
			where: { id: row.liveChannelId },
			select: {
				status: true,
				bitmovinEncodingId: true,
				liveEffectFenceVersion: true,
				error: true,
				runs: {
					orderBy: { seq: "desc" },
					take: 1,
					select: { id: true, status: true },
				},
				bitmovinAccountId: true,
				stepLog: true,
				// #155: the STOPPED and empty-log arms compile the run's step
				// log here — provision EXECUTES the row's log, never compiles.
				plan: true,
			},
		});
		if (!channel) {
			if (await rowTo(row, "ERROR", { error: "channel no longer exists" })) {
				stats.errors += 1;
				await emitMissed(row, "channel no longer exists");
			}
			return;
		}
		// Avoid a provider lookup when an earlier STOP is still pending.
		// The final decision for either path is made under the channel lock.
		if (
			channel.status !== "RUNNING" &&
			channel.status !== "PROVISIONING" &&
			channel.status !== "STOPPING" &&
			(await hasPrecedingStop(deps.prisma, row, channel, channel.runs[0]))
		) {
			stats.waiting += 1;
			return;
		}
		switch (channel.status) {
			case "RUNNING": {
				// A competing STOP can disappear from the ARMED scan by
				// committing STOPPING. Lock channel first, as fireStop does,
				// and complete only against the same still-running airing.
				const completed = await deps.prisma.$transaction(async (tx) => {
					const [current] = await tx.$queryRaw<
						{
							status: string;
							bitmovinEncodingId: string | null;
							liveEffectFenceVersion: number;
						}[]
					>`SELECT status, "bitmovinEncodingId", "liveEffectFenceVersion" FROM "LiveChannel" WHERE id = ${row.liveChannelId}::uuid FOR UPDATE`;
					if (
						current?.status !== "RUNNING" ||
						current.liveEffectFenceVersion !== channel.liveEffectFenceVersion ||
						current.bitmovinEncodingId !== channel.bitmovinEncodingId
					)
						return false;
					const latest = await tx.liveChannelRun.findFirst({
						where: { liveChannelId: row.liveChannelId },
						orderBy: { seq: "desc" },
						select: { id: true },
					});
					if (
						latest?.id !== channel.runs[0]?.id ||
						(await hasPrecedingStop(tx, row, current, latest))
					)
						return false;
					return rowTo(row, "COMPLETED", { note: ALREADY_RUNNING_NOTE }, tx);
				});
				if (completed) stats.completed += 1;
				else stats.waiting += 1;
				return;
			}
			case "PROVISIONING":
			case "STOPPING": {
				// Transient: WAIT (review-190 re-verify N1 — an in-flight
				// provision can still FAIL, and a row already COMPLETED could
				// never retry inside its grace; RUNNING is the only state
				// that proves the start happened). Grace bounds the wait.
				stats.waiting += 1;
				return;
			}
			case "CREATED":
			case "ERROR": {
				// Route-symmetric start decisions (#155; review-284 M1/M3/m6/m7
				// closed the sweep⇔route asymmetries instead of ledgering them):
				//   latest LIVE  × CREATED → wait (mid-write world, #48)
				//   latest LIVE  × ERROR   → join-heal: the stranded-enqueue
				//                            shape (the route's enqueue-failure
				//                            marks the channel ERROR while its
				//                            committed run stays PROVISIONING) —
				//                            reseed and rejoin, unattended
				//   latest ERROR × ERROR   → revive the SAME airing (an empty
				//                            log recompiles at the run's own
				//                            coordinates, prefix restamped)
				//   latest STOPPED         → RE-AIR: that airing ENDED, and
				//                            resuming its log would restart a
				//                            FINISHED encoding (C30) — fresh
				//                            compiled log, fresh run row, same
				//                            answer the route's isReair gives
				//   latest absent          → first start (CREATED keeps its
				//                            create-compiled log; an ERROR
				//                            corpse with an empty log compiles
				//                            seq 1 fresh)
				// Every fresh compile stamps its run's prefix, so a run row can
				// no longer claim "" while the channel log walks rebased paths.
				const latest = await runs.latest(
					row.liveChannelId,
					channel.status === "ERROR",
				);
				const latestLive = latest ? isLiveRunStatus(latest.status) : false;
				if (
					latestLive &&
					(channel.status === "CREATED" || latest?.status === "RUNNING")
				) {
					// CREATED × live: a mid-write world (#48). ERROR × RUNNING
					// (review-284 Note A): the boot reconciler explicitly
					// refuses this signature — a RUNNING run under an ERROR
					// channel may point at an encoder genuinely live at
					// Bitmovin, and re-provisioning onto it risks a second
					// encoding beside it. The sweep takes the reconciler's
					// position and waits for the operator; only the
					// TRANSITIONAL trio (CREATED/PROVISIONING/STOPPING) gets
					// the unattended stranded-enqueue heal below.
					stats.waiting += 1;
					return;
				}
				const providerLifecycle = latest
					? deriveProviderLifecycle(latest, deps.now().getTime())
					: "UNOBSERVED";
				const isReair =
					latest?.status === "STOPPED" || providerLifecycle === "TERMINAL";
				const isRevive =
					channel.status === "ERROR" && latest?.status === "ERROR" && !isReair;
				const freshRunId = randomUUID();
				let stepLogData: Prisma.InputJsonValue | undefined;
				let revive: { runId: string; outputPrefix?: string } | null =
					isRevive && latest ? { runId: latest.id } : null;
				let createRun: {
					id: string;
					seq: number;
					outputPrefix: string;
				} | null = null;
				if (channel.status === "ERROR" || isReair) {
					try {
						// A re-air never reads the old log (that airing ended;
						// its log is not an input) — parsing it here would
						// refuse a valid re-air over an unparsable leftover
						// and misblame the plan (review-284 N3 nit).
						const reseeded = isReair
							? []
							: reseedFailedSteps(stepLogSchema.parse(channel.stepLog));
						if (latestLive && !isReair && reseeded.length === 0) {
							// A live run beside an EMPTY channel log is a torn
							// read of a mid-write world — joining it with []
							// would be the zero-step death inside someone
							// else's run. Wait for the writer to finish.
							stats.waiting += 1;
							return;
						}
						if (isReair || reseeded.length === 0) {
							const runForCompile =
								revive && latest
									? { seq: latest.seq, runId: latest.id }
									: { seq: (latest?.seq ?? 0) + 1, runId: freshRunId };
							const compiled = compileLiveRunStepLog(
								liveChannelPlanSchema.parse(channel.plan),
								runForCompile,
							);
							stepLogData =
								compiled.entries as unknown as Prisma.InputJsonValue;
							if (revive && latest) {
								revive = {
									runId: latest.id,
									outputPrefix: compiled.outputPrefix,
								};
							} else {
								createRun = {
									id: runForCompile.runId,
									seq: runForCompile.seq,
									outputPrefix: compiled.outputPrefix,
								};
							}
						} else if (channel.status === "ERROR") {
							stepLogData = reseeded as unknown as Prisma.InputJsonValue;
						}
					} catch (err) {
						// One failure, one name per arm (review-284 N3): a
						// re-air compiles the PLAN, a resume reseeds the LOG.
						const failure =
							err instanceof MslEncoderVersionError
								? err.message
								: isReair
									? "channel plan does not compile — cannot re-air"
									: "step log or plan unusable — cannot resume";
						if (await rowTo(row, "ERROR", { error: failure })) {
							stats.errors += 1;
							await emitMissed(row, failure);
						}
						return;
					}
				}
				let claimed: boolean;
				try {
					claimed = await claimWithRun(
						row,
						channel.liveEffectFenceVersion ?? 0,
						channel,
						{
							where: {
								id: row.liveChannelId,
								status: { in: ["CREATED", "ERROR"] },
							},
							data: {
								status: "PROVISIONING",
								error: null,
								// Release the previous run's provisioning lease in
								// the SAME claim — see PROVISION_LEASE_RELEASE.
								...PROVISION_LEASE_RELEASE,
								...(stepLogData !== undefined ? { stepLog: stepLogData } : {}),
								// A re-air frees the per-run channel columns exactly
								// as the STOPPED arm does (review-244 K1): the fresh
								// encoding must not display the ended airing's
								// encoder pointers or ingest sample.
								...(isReair
									? {
											bitmovinEncodingId: null,
											encoderIp: null,
											streamKey: null,
											lastHeartbeat: DB_NULL,
											liveToVod: DB_NULL,
										}
									: {}),
							},
						},
						revive
							? {
									kind: "revive",
									...revive,
									polling: pollingLiveStreamEncoding(
										channel,
										latest,
										deps.now().getTime(),
									),
								}
							: createRun
								? { kind: "create", ...createRun }
								: { kind: "ensure", latestId: latest?.id ?? null },
					);
				} catch (error) {
					if (await expireDueRow(row, stats, deps.now())) return;
					if (error instanceof LiveStreamKeyError && error.status !== 503) {
						if (await rowTo(row, "ERROR", { error: error.code })) {
							stats.errors += 1;
							await emitMissed(row, error.code);
						}
						return;
					}
					// An uncommitted START leaves the row ARMED. Revisit it on the next tick.
					dueRearmed.add(row.id);
					stats.errors += 1;
					return;
				}
				if (!claimed) {
					// The channel moved before commit. Retry the still-armed row on the next tick.
					dueRearmed.add(row.id);
					stats.waiting += 1;
					return;
				}
				const jobId = scheduledStartJobId(
					row.id,
					row.startAdmissionFenceVersion,
				);
				try {
					await deps.enqueue(scheduledProvision(row), jobId);
				} catch {
					// Redis may have accepted the job. The FIRED outbox owns its retry.
					stats.errors += 1;
					return;
				}
				stats.fired += 1;
				if (await markDispatched(row, jobId)) void emitFired(row);
				return;
			}
			case "STOPPED": {
				//  CLOSED here (#108 PR3): a scheduled START on a
				// STOPPED channel begins a NEW RUN with a FRESH encoding —
				// never the restart C30 forbids (the finished encoding is
				// unrecoverable and untouched; #107 removed the button, this
				// removes the unattended path that kept firing it).
				//
				// #155: the re-air's step log is compiled HERE, into the new
				// run's own subtree — provision EXECUTES the row's log and
				// never compiles. The first cut wrote [] under a comment
				// claiming provision compiles (the same false belief the
				// route's first cut had, which the first real re-air killed
				// on 2026-08-21): a SCHEDULED re-air would have provisioned
				// zero steps and stranded the channel at ERROR.
				const latest = await runs.latest(row.liveChannelId);
				if (latest && isLiveRunStatus(latest.status)) {
					// A live run beside a STOPPED channel is a mid-write world
					// — wait, never a second encoding (#48; route parity).
					stats.waiting += 1;
					return;
				}
				const runId = randomUUID();
				const seq = (latest?.seq ?? 0) + 1;
				let compiled: ReturnType<typeof compileLiveRunStepLog>;
				try {
					compiled = compileLiveRunStepLog(
						liveChannelPlanSchema.parse(channel.plan),
						{ seq, runId },
					);
				} catch (err) {
					const failure =
						err instanceof MslEncoderVersionError
							? err.message
							: "channel plan does not compile — cannot re-air";
					if (await rowTo(row, "ERROR", { error: failure })) {
						stats.errors += 1;
						await emitMissed(
							row,
							err instanceof MslEncoderVersionError
								? failure
								: "channel plan does not compile — cannot re-air",
						);
					}
					return;
				}
				let claimed: boolean;
				try {
					claimed = await claimWithRun(
						row,
						channel.liveEffectFenceVersion ?? 0,
						channel,
						{
							// `error: null` is part of the CLAIM, not just of the
							// write . A channel
							// whose stop never confirmed is STOPPED WITH an error,
							// and this claim would clear that error, the encoder
							// pointer and the step log in one write — deleting the
							// warning, deleting the only in-app way to retry the
							// stop (the stop path reads the column and the step
							// log, both just cleared), and then starting a SECOND
							// encoding while the first may still be up. Unattended,
							// off an armed START row. So it refuses until the stop
							// confirms or the operator retries it.
							where: {
								id: row.liveChannelId,
								status: "STOPPED",
								error: null,
							},
							data: {
								status: "PROVISIONING",
								error: null,
								// Release the previous run's provisioning lease in
								// the SAME claim — see PROVISION_LEASE_RELEASE.
								...PROVISION_LEASE_RELEASE,
								// The fresh COMPILED log (#155 — rebased for seq ≥ 2);
								// freeing the per-run columns stays: provision creates
								// a fresh encoding, the old run row keeps the history
								// (already mirrored). review-244 K1:
								// lastHeartbeat/liveToVod too — the detail page is
								// deliberately value-level for display, which is only
								// sound if re-air CLEANS the channel column; without
								// this the unattended path showed the previous
								// airing's sample as ingest-connected while the new
								// run was still provisioning.
								stepLog: compiled.entries as unknown as Prisma.InputJsonValue,
								bitmovinEncodingId: null,
								encoderIp: null,
								streamKey: null,
								lastHeartbeat: DB_NULL,
								liveToVod: DB_NULL,
							},
						},
						// The run row the compiled log's paths already name — id,
						// seq and prefix are baked into the entries above, so it
						// commits WITH the claim, never lazily minted (#155/N2).
						{
							kind: "create",
							id: runId,
							seq,
							outputPrefix: compiled.outputPrefix,
						},
					);
				} catch (error) {
					if (await expireDueRow(row, stats, deps.now())) return;
					if (error instanceof LiveStreamKeyError && error.status !== 503) {
						if (await rowTo(row, "ERROR", { error: error.code })) {
							stats.errors += 1;
							await emitMissed(row, error.code);
						}
						return;
					}
					// An uncommitted START leaves the row ARMED. Revisit it on the next tick.
					dueRearmed.add(row.id);
					stats.errors += 1;
					return;
				}
				if (!claimed) {
					dueRearmed.add(row.id);
					stats.waiting += 1;
					return;
				}
				const jobId = scheduledStartJobId(
					row.id,
					row.startAdmissionFenceVersion,
				);
				try {
					await deps.enqueue(scheduledProvision(row), jobId);
				} catch {
					// Redis may have accepted the job. The FIRED outbox owns its retry.
					stats.errors += 1;
					return;
				}
				stats.fired += 1;
				if (await markDispatched(row, jobId)) void emitFired(row);
				return;
			}
			default:
				return;
		}
	}

	async function fireStop(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
	): Promise<void> {
		// A failed reservation read leaves START armed. Do not complete its
		// unbound STOP against CREATED or bind it to the previous airing.
		// Consult the ledger, not just the current scan page: the cursor or
		// another sweep may have processed the earlier START separately.
		if (
			row.liveChannelRunId === null &&
			(await deps.prisma.liveSchedule.findFirst({
				where: {
					liveChannelId: row.liveChannelId,
					action: "START",
					status: "ARMED",
					OR: beforeSchedule(row),
				},
				select: { id: true },
			}))
		) {
			stats.waiting += 1;
			return;
		}
		// : before the channel state is even read — a STOP armed for
		// last night's airing must not take tonight's off the air.
		if (await refuseStaleGeneration(row, stats)) {
			return;
		}
		const channel = await deps.prisma.liveChannel.findUnique({
			where: { id: row.liveChannelId },
			select: { status: true, error: true },
		});
		if (!channel) {
			if (await rowTo(row, "ERROR", { error: "channel no longer exists" })) {
				stats.errors += 1;
				await emitMissed(row, "channel no longer exists");
			}
			return;
		}
		switch (channel.status) {
			case "STOPPED":
			case "CREATED": {
				const complete = (store: Pick<AppPrismaClient, "liveSchedule">) =>
					rowTo(
						row,
						"COMPLETED",
						{
							note: `nothing to stop (channel ${channel.status})`,
						},
						store,
					);
				if (channel.status === "STOPPED") {
					const completed = await deps.prisma.$transaction(async (tx) => {
						const locked = await readLockedLiveStartState(
							tx,
							row.liveChannelId,
						);
						if (
							locked.channel?.status !== "STOPPED" ||
							locked.channel.error !== null ||
							!locked.archivesRetired ||
							(row.liveChannelRunId &&
								locked.latest?.id !== row.liveChannelRunId)
						)
							return false;
						return complete(tx);
					});
					if (completed) stats.completed += 1;
					else stats.waiting += 1;
				} else if (await complete(deps.prisma)) {
					stats.completed += 1;
				}
				return;
			}
			case "PROVISIONING":
			case "STOPPING": {
				// Mid-transition: WAIT. Stop has no grace, so the row retries
				// every tick until the channel is stoppable — "fires no matter
				// how late" means eventually, never into a broken transition
				// (review-190 C2: an unclaimed stop on PROVISIONING threw AND
				// the dead-job handler corrupted the channel to ERROR).
				stats.waiting += 1;
				return;
			}
			case "RUNNING":
			case "ERROR": {
				const admitted = await deps.prisma
					.$transaction(async (tx) => {
						// All airing writers lock the channel first. The outbox and its
						// exact provider envelope become visible in the same commit as STOPPING.
						const [locked] = await tx.$queryRaw<
							{ status: string; bitmovinEncodingId: string | null }[]
						>`SELECT status, "bitmovinEncodingId" FROM "LiveChannel" WHERE id = ${row.liveChannelId}::uuid FOR UPDATE`;
						if (!locked || !["RUNNING", "ERROR"].includes(locked.status))
							return "WAIT";
						if (!row.liveChannelRunId) return null;
						const fired = await tx.liveSchedule.updateMany({
							where: {
								id: row.id,
								liveChannelId: row.liveChannelId,
								action: "STOP",
								status: "ARMED",
								liveChannelRunId: row.liveChannelRunId,
							},
							data: {
								status: "FIRED",
								firedAt: deps.now(),
								dispatchedAt: null,
								dispatchJobId: null,
							},
						});
						if (!fired.count) return "WAIT";
						if (!locked.bitmovinEncodingId) {
							await bindArchivedStopTargetInTransaction(
								tx,
								row.liveChannelId,
								row.liveChannelRunId,
							);
						}
						const effect = await effectIntentFor(row, "STOP", undefined, 1, tx);
						if (!effect) throw new UnownedScheduledStop();
						const completed =
							locked.status === "RUNNING"
								? await completeSatisfiedStarts(
										tx,
										row.liveChannelId,
										effect.liveChannelRunId,
										deps.now(),
										row,
									)
								: [];
						const stopDeliveryToken = randomUUID();
						const changed = await tx.liveChannel.updateMany({
							where: {
								id: row.liveChannelId,
								status: { in: ["RUNNING", "ERROR"] },
								bitmovinEncodingId: effect.providerEncodingId,
								liveEffectFenceVersion: effect.admissionFenceVersion - 1,
							},
							data: {
								status: "STOPPING",
								liveEffectFenceVersion: { increment: 1 },
							},
						});
						if (!changed.count) throw new UnownedScheduledStop();
						await tx.liveChannelRun.update({
							where: {
								id: effect.liveChannelRunId,
								liveChannelId: row.liveChannelId,
							},
							data: { status: "STOPPING" },
						});
						await tx.liveSchedule.updateMany({
							where: {
								id: row.id,
								liveChannelRunId: effect.liveChannelRunId,
								status: "FIRED",
							},
							data: {
								stopProviderEncodingId: effect.providerEncodingId,
								stopAdmissionFenceVersion: effect.admissionFenceVersion,
								stopDeliveryToken,
							},
						});
						return {
							effect: { ...effect, stopDeliveryToken },
							completed: completed.length,
						};
					})
					.catch((error: unknown) => {
						if (error instanceof UnownedScheduledStop) return null;
						throw error;
					});
				if (admitted === "WAIT") {
					stats.waiting += 1;
					return;
				}
				if (!admitted) {
					await failUnfencedArmedEffect(row, stats, "Scheduled STOP");
					return;
				}
				const { effect, completed } = admitted;
				stats.completed += completed;
				try {
					await deps.enqueue(
						{
							liveChannelId: row.liveChannelId,
							action: "stop",
							// (row 266): the airing this
							// STOP was armed for. A stop re-delivered after a
							// re-air must not take the NEW run off the air.
							...plannedRunStamp(row.liveChannelRunId),
							effect,
						},
						scheduledStopJobId(row.id, effect.stopDeliveryToken),
					);
				} catch {
					// A rejected add can already be executing in Redis. Leave FIRED
					// and its open outbox intact for retry under the original job ID.
					stats.errors += 1;
					return;
				}
				await recordScheduledStopHandoff(
					deps.prisma,
					{
						id: row.id,
						liveChannelId: row.liveChannelId,
						liveChannelRunId: effect.liveChannelRunId,
					},
					deps.now(),
					effect,
				);
				stats.fired += 1;
				return;
			}
			default:
				return;
		}
	}

	async function fireSlate(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
	): Promise<void> {
		// review-190 I4: a row missing its content fields must never become a
		// doomed queue job — refuse BEFORE any claim. Two legal shapes now
		// : an armed-with-content row (panel path) and a
		// creation-time row whose content is still being registered
		// (slateSource + slateUntil, no id yet).
		// : an insertable-content id dies with its encoding, so a slate
		// armed for run N is not merely wrong for run N+1 — it names a resource
		// that no longer exists.
		if (await refuseStaleGeneration(row, stats)) {
			return;
		}
		const pendingRegistration =
			!row.insertableContentId && row.slateSource !== null;
		const armedWithContent =
			row.insertableContentId !== null &&
			(row.slateDurationSeconds !== null || row.slateUntil !== null);
		if (!pendingRegistration && !armedWithContent) {
			if (
				await rowTo(row, "ERROR", {
					error: "slate row missing insertableContentId/slateDurationSeconds",
				})
			) {
				stats.errors += 1;
				await emitMissed(row, "slate row missing content fields");
			}
			return;
		}
		const channel = await deps.prisma.liveChannel.findUnique({
			where: { id: row.liveChannelId },
			select: {
				status: true,
				lastHeartbeat: true,
				//  PR2b: the RUN's heartbeat is the authority; the
				// channel column stays as the dual-write fallback until the
				// column drop.
				runs: {
					orderBy: { seq: "desc" },
					take: 1,
					select: { lastHeartbeat: true },
				},
			},
		});
		if (channel?.status !== "RUNNING") {
			// A slate can only cut into a RUNNING program; wait out the grace.
			stats.waiting += 1;
			return;
		}
		if (
			!ingestConnectedFresh(
				// review-243 R1: run-PRESENCE-level, not value-level. A run
				// row's null means "no sample THIS run" — a meaningful null
				// that ?? would treat as absence, letting run N's final
				// sample prove ingest for run N+1 in the finalize→first-poll
				// window (the 2026-08-15 failure, reconstructed on a re-air).
				// The channel fallback applies ONLY where no run row exists
				// (pre-#108 channels — what the dual-write fallback is for).
				//  closes the REVIVE variant of the same incident:
				// the run row is reused, its pre-error CONNECTED sample is
				// present, and only its AGE says the proof expired.
				channel.runs?.[0]
					? channel.runs[0].lastHeartbeat
					: channel.lastHeartbeat,
				deps.now().getTime(),
			)
		) {
			//  (2026-08-15 incident): RUNNING is not ENOUGH. An
			// insertable-content splice against an encoder with no input was
			// ACCEPTED (200) and rendered nothing — there is no output
			// timeline to splice into — and had ingest arrived later, the
			// already-scheduled duration would have covered the wrong
			// wall-clock minutes (the program, not the pre-air gap). Fire
			// only into a PROVEN-connected input; the F2 window deadline
			// bounds this wait, and window-close lands MISSED, which is the
			// truth: a slate no one could see was not delivered.
			stats.waiting += 1;
			return;
		}
		if (pendingRegistration) {
			// Registration (registerPendingSlates) has not delivered a READY
			// content id yet — the id only appears once the content IS ready,
			// so this wait doubles as the READY gate. Grace decides the limit.
			stats.waiting += 1;
			return;
		}
		// Fire-time duration : a slateUntil row covers UNTIL the
		// program starts, however late provisioning made this fire. A fixed
		// duration would overrun into the program it exists to protect.
		let durationSeconds = row.slateDurationSeconds;
		if (row.slateUntil !== null) {
			// floor, not round (review-223 F6): rounding 5.6s up to 6 overruns
			// the program by 0.4s — the whole point of fire-time computation is
			// never to cover the program itself.
			const remaining = Math.floor(
				(row.slateUntil.getTime() - deps.now().getTime()) / 1000,
			);
			if (remaining < MIN_SLATE_FIRE_SECONDS) {
				if (
					await rowTo(row, "MISSED", {
						note: `program start already passed — ${remaining}s of slate window left (minimum ${MIN_SLATE_FIRE_SECONDS}s)`,
					})
				) {
					stats.missed += 1;
					await emitMissed(row, "slate window already over at fire time");
				}
				return;
			}
			durationSeconds = remaining;
		}
		const effect = await effectIntentFor(
			row,
			"SLATE_INSERT",
			row.insertableContentId ?? undefined,
		);
		if (!effect) {
			await failUnfencedArmedEffect(row, stats, "Scheduled slate insertion");
			return;
		}
		if (!(await rowTo(row, "FIRED", { firedAt: deps.now() }))) {
			return;
		}
		try {
			await deps.enqueue(
				{
					liveChannelId: row.liveChannelId,
					action: "insert-content",
					// (row 266): the airing this slate
					// was armed for. A slate insertion re-delivered after a re-air must
					// not splice content bound to the previous encoding onto the
					// new run.
					...plannedRunStamp(row.liveChannelRunId),
					effect,
					params: {
						insertableContentId: row.insertableContentId,
						durationSeconds,
						// ALWAYS, not only for windowed rows (review-299): the
						// insert record is the operator's trace of which schedule
						// row aired, and a skip is only traceable if it names one.
						scheduleId: row.id,
						// review-223 F6: the queue retries with backoff, so the
						// insert can run ~75s after this computation. The
						// processor re-derives the duration from the window at
						// the moment it calls the SDK; durationSeconds above is
						// the fallback for rows without a window.
						...(row.slateUntil !== null
							? { slateUntil: row.slateUntil.toISOString() }
							: {}),
					},
				},
				scheduleJobId(row.id),
			);
		} catch {
			// No channel mark — a slate enqueue failure does not own channel
			// status; the row re-arms and the grace machinery decides.
			await rearm(row);
			stats.errors += 1;
			return;
		}
		await markDispatched(row, scheduleJobId(row.id));
		stats.fired += 1;
		await emitFired(row);
	}

	/**
	 * fire a FEEDER row — validate the source, require a RUNNING
	 * channel (the processor also needs the encoder IP; a pending IP is the
	 * processor's own retry), claim FIRED via the row CAS, and enqueue the
	 * liveChannel action. The processor owns session creation and, for
	 * SWITCH, stopping the active sessions first — the sweep never touches
	 * the feeder subsystem directly (same principle as provision/stop).
	 */
	async function fireFeeder(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
	): Promise<void> {
		// : pushing a previous airing's filler over the current
		// programme is the audit's own case.
		if (await refuseStaleGeneration(row, stats)) {
			return;
		}
		// : the SEALED shape — a bare `slateSourceSchema` is strict and
		// would reject (and so ERROR) every row whose source carries a version.
		const parsed = sealedFeederSourceSchema.safeParse(row.feederSource);
		if (!parsed.success) {
			if (
				await rowTo(row, "ERROR", {
					error: "feeder row has no valid source — cannot start a feed",
				})
			) {
				stats.errors += 1;
				await emitMissed(row, "feeder row missing its source");
			}
			return;
		}
		const channel = await deps.prisma.liveChannel.findUnique({
			where: { id: row.liveChannelId },
			select: { status: true },
		});
		if (channel?.status !== "RUNNING") {
			// The START row provisions at the same instant; wait for RUNNING —
			// the window deadline (useful-until) bounds this wait.
			stats.waiting += 1;
			return;
		}
		if (row.action === "FEEDER_SWITCH") {
			await commitSwitch(row, stats);
			return;
		}
		const effect = await effectIntentFor(row, "FEEDER_START");
		if (!effect) {
			await failUnfencedArmedEffect(row, stats, "Scheduled feeder start");
			return;
		}
		if (!(await rowTo(row, "FIRED", { firedAt: deps.now() }))) {
			return;
		}
		try {
			await deps.enqueue(
				{
					liveChannelId: row.liveChannelId,
					action: "feeder-start",
					// (row 266): the airing this feed
					// was armed for — the audit's own case. A feeder-start
					// re-delivered after a re-air must not push this row's
					// pre-air filler over the NEW run's programme.
					...plannedRunStamp(row.liveChannelRunId),
					effect,
					params: { scheduleId: row.id, source: parsed.data },
				},
				scheduleJobId(row.id),
			);
		} catch {
			await rearm(row);
			stats.errors += 1;
			return;
		}
		await markDispatched(row, scheduleJobId(row.id));
		stats.fired += 1;
		await emitFired(row);
	}

	/**
	 *  — Phase B at fireAt: COMMIT a switch whose session is READY,
	 * or refuse it. The readiness read is of the SESSION, never of the row's
	 * mirrored `readyAt`: a takeover re-stages a session and clears its
	 * readiness, and a source nobody holds must not be committed to.
	 *
	 * A switch that is not READY at fire time does NOT fire. The row lands
	 * MISSED with outcome FAILED and a note that says which of the three
	 * things happened — no pre-stage ran (the channel was not RUNNING inside
	 * the lead window, or the row was armed too close to its fire time), the
	 * stage is still downloading, or the staged session already failed its
	 * gates — and the previous feed keeps pushing, because a switch that
	 * starts its download at air time is the seam the audit measured.
	 */
	async function commitSwitch(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
	): Promise<void> {
		const now = deps.now();
		const verdict = await switchReadiness(row);
		if (!verdict.ready) {
			const note = `not staged — ${verdict.reason}`;
			if (await rowTo(row, "MISSED", { note })) {
				stats.missed += 1;
				await recordScheduleOutcomeBestEffort(
					deps.prisma,
					{ scheduleId: row.id },
					"FAILED",
					note,
					now,
					"EFFECT_FAILED",
				);
				await emitMissed(
					row,
					`feeder switch was not staged by its fire time — ${verdict.reason}; the previous feed keeps pushing`,
				);
			}
			return;
		}
		const effect = await effectIntentFor(
			row,
			"FEEDER_COMMIT",
			verdict.sessionId,
		);
		if (!effect) {
			await failUnfencedArmedEffect(row, stats, "Scheduled feeder commit");
			return;
		}
		if (!(await rowTo(row, "FIRED", { firedAt: now }))) {
			return;
		}
		try {
			await deps.enqueue(
				{
					liveChannelId: row.liveChannelId,
					action: "feeder-commit",
					// (row 266): the airing this switch
					// was armed for — a commit re-delivered after a re-air must
					// not cut a stale staged source into the new run.
					...plannedRunStamp(row.liveChannelRunId),
					effect,
					params: { scheduleId: row.id, feederSessionId: verdict.sessionId },
				},
				scheduleJobId(row.id),
			);
		} catch {
			await rearm(row);
			stats.errors += 1;
			return;
		}
		await markDispatched(row, scheduleJobId(row.id));
		stats.fired += 1;
		await emitFired(row);
	}

	async function switchReadiness(
		row: ScheduleRow,
	): Promise<
		{ ready: true; sessionId: string } | { ready: false; reason: string }
	> {
		const sessionId = row.feederSessionId ?? null;
		if (sessionId === null) {
			return {
				ready: false,
				reason: row.stagedAt
					? "the pre-stage job has not created a session yet"
					: "no pre-stage ran (the channel was not RUNNING inside the lead window, or the row was armed too close to its fire time)",
			};
		}
		const session = await deps.prisma.feederSession.findUnique({
			where: { id: sessionId },
			select: { status: true, readyAt: true, error: true },
		});
		if (!session) {
			return { ready: false, reason: "the staged session no longer exists" };
		}
		if (session.status !== "DOWNLOADING") {
			return {
				// Row 259 review (spelled without `#` — `session.status` above sits
				// inside the ledger-pointer regex's window): `session.error` is the
				// STRUCTURED payload on the row, and this reason becomes a MISSED note
				// and a SCHEDULE_MISSED Slack event, both locale-less — so render the
				// English sentence here.
				ready: false,
				reason: `the staged session is ${session.status}${session.error ? `: ${feederErrorEnglish(session.error)}` : ""}`,
			};
		}
		if (session.readyAt === null) {
			return {
				ready: false,
				reason:
					"the staged session has not finished downloading and probing its source",
			};
		}
		return { ready: true, sessionId };
	}

	/**
	 *  — Phase A, at fireAt − lead: hand a FEEDER_SWITCH row's
	 * pre-stage to the queue. The lead is estimated from the sealed source's
	 * size (`estimateStageLeadMs`), so the scan window is the maximum lead
	 * and each row decides for itself whether its own lead has begun. The
	 * row stays ARMED — staging is not firing — and the claim is its own
	 * outbox pair (`stagedAt` / `stageDispatchedAt`), recovered by
	 * `dispatchPending` exactly like a lost fire.
	 *
	 * Requires a RUNNING channel, like the fire path: the staged session
	 * needs the run's ingest reference for its compatibility gate, and a
	 * channel that is not up cannot be switched anyway. A row whose channel
	 * only comes up after its fire time is then refused at fire time as
	 * "not staged", which is the honest answer — the alternative was to
	 * start a download at air time, which is the seam this exists to end.
	 */
	async function stageDueSwitches(stats: ScheduleSweepStats): Promise<void> {
		const now = deps.now();
		const rows = await deps.prisma.liveSchedule.findMany({
			where: {
				status: "ARMED",
				action: "FEEDER_SWITCH",
				stagedAt: null,
				// rev367 I-3: a row already past its fire time is the DUE
				// scan's to refuse ("not staged") this same tick — staging it
				// would download a whole source for a switch that can no longer
				// happen, and the two passes would race over one row.
				fireAt: {
					gt: now,
					lte: new Date(now.getTime() + STAGE_LEAD_MAX_MS),
				},
			},
			orderBy: [{ fireAt: "asc" }, { id: "asc" }],
			take: STAGE_SCAN_BUDGET,
		});
		for (const row of rows) {
			if (row.action !== "FEEDER_SWITCH" || row.stagedAt !== null) {
				continue;
			}
			const parsed = sealedFeederSourceSchema.safeParse(row.feederSource);
			if (!parsed.success) {
				// The fire path refuses it as ERROR with the source message.
				continue;
			}
			const lead = estimateStageLeadMs(parsed.data.identity?.size ?? null);
			if (row.fireAt.getTime() - lead > now.getTime()) {
				continue;
			}
			if (await refuseStaleGeneration(row, stats)) {
				continue;
			}
			const channel = await deps.prisma.liveChannel.findUnique({
				where: { id: row.liveChannelId },
				select: { status: true },
			});
			if (channel?.status !== "RUNNING") {
				continue;
			}
			if (row.fireAt.getTime() <= now.getTime()) {
				continue;
			}
			const claimed = await deps.prisma.liveSchedule.updateMany({
				where: { id: row.id, status: "ARMED", stagedAt: null },
				data: { stagedAt: now, stageDispatchedAt: null },
			});
			if (claimed.count !== 1) {
				continue;
			}
			// The id carries the claim instant just written (rev367 I-2).
			const jobId = scheduleStageJobId(row.id, now);
			try {
				await deps.enqueue(
					{
						liveChannelId: row.liveChannelId,
						action: "feeder-stage",
						// (row 266): the airing this
						// pre-stage is for. A stage re-delivered after a re-air
						// must not download a whole source for a dead run.
						...plannedRunStamp(row.liveChannelRunId),
						params: {
							scheduleId: row.id,
							source: parsed.data,
							commitAt: row.fireAt.toISOString(),
						},
					},
					jobId,
				);
			} catch (err) {
				// Release the claim: a synchronous add failure is not a lost
				// handoff, and the next tick re-stages while the lead lasts.
				await deps.prisma.liveSchedule.updateMany({
					where: { id: row.id, status: "ARMED", stageDispatchedAt: null },
					data: { stagedAt: null },
				});
				stats.errors += 1;
				console.error(
					`[scheduler] pre-stage enqueue for schedule ${row.id} failed (next tick retries):`,
					err instanceof Error ? err.message : err,
				);
				continue;
			}
			await markStageDispatched(row.id);
			stats.staged += 1;
		}
	}

	/** : the stage handoff's stamp — once, after `add` resolved. */
	async function markStageDispatched(rowId: string): Promise<void> {
		await deps.prisma.liveSchedule.updateMany({
			where: { id: rowId, status: "ARMED", stageDispatchedAt: null },
			data: { stageDispatchedAt: deps.now() },
		});
	}

	/**
	 * creation-time slates carry a SOURCE, not a content id —
	 * content is per-encoding and did not exist at creation. Once the channel
	 * is RUNNING, claim the row (contentClaimedAt CAS — two ticks and two
	 * workers must not register twice) and hand registration to the live
	 * queue; the processor writes insertableContentId only when the content
	 * is READY, which is what the fire path waits on. Runs ahead of fireAt on
	 * purpose: registration + processing takes real time.
	 */
	async function registerPendingSlates(
		stats: ScheduleSweepStats,
	): Promise<void> {
		// A claim older than the registration timeout (+ a scheduling slack)
		// belongs to a job that died without releasing — the liveChannel queue
		// runs maxStalledCount 1 , so a STALLED registration job is
		// never retried by BullMQ and its claim would otherwise pin the row
		// until the F2 window closes. Stale claims are re-claimable.
		const staleBefore = new Date(deps.now().getTime() - STALE_CLAIM_MS);
		// : paged with a resuming cursor, for the same reason the due
		// scan is — a row whose channel is not RUNNING is skipped WITHOUT
		// being changed, so it holds its place at the head of the window
		// until the channel moves. See REGISTRATION_SCAN_BUDGET.
		const replay = registrationRearmed.drain();
		registrationCursor = await pageScan({
			start: registrationCursor,
			replay,
			budget: REGISTRATION_SCAN_BUDGET,
			pageSize: REGISTRATION_PAGE_SIZE,
			fetch: (cursor, replayIds, take) =>
				deps.prisma.liveSchedule.findMany({
					where: {
						status: "ARMED",
						action: "SLATE_IN",
						insertableContentId: null,
						// The scan's OWN top-level OR. `scanWindow` deliberately
						// spreads an `AND` element rather than a second `OR:`
						// key, which would silently replace this one.
						OR: [
							{ contentClaimedAt: null },
							{ contentClaimedAt: { lt: staleBefore } },
						],
						NOT: { slateSource: { equals: DB_NULL } },
						...scanWindow(cursor, replayIds),
					},
					orderBy: [{ fireAt: "asc" }, { id: "asc" }],
					take,
				}),
			handle: (row) => registerPendingSlate(row, stats),
		});
		stats.rearmsDropped += registrationRearmed.takeDropped();
	}

	/** One registration candidate — the body of the paged scan above. */
	async function registerPendingSlate(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
	): Promise<void> {
		const parsedSource = slateSourceSchema.safeParse(row.slateSource);
		if (!parsedSource.success) {
			await deps.prisma.liveSchedule.updateMany({
				where: { id: row.id, status: "ARMED" },
				data: { error: "slate source failed validation — cannot register" },
			});
			return;
		}
		const channel = await deps.prisma.liveChannel.findUnique({
			where: { id: row.liveChannelId },
			select: { status: true },
		});
		if (channel?.status !== "RUNNING") {
			// Registration needs an encoding; RUNNING is the measured-safe
			// state. The grace machinery bounds how long we hold out.
			return;
		}
		const registrationRun = await deps.prisma.liveChannelRun.findFirst({
			where: { liveChannelId: row.liveChannelId },
			orderBy: { seq: "desc" },
			select: { id: true },
		});
		if (!registrationRun) {
			return;
		}
		if (row.liveChannelRunId === null) {
			const bound = await deps.prisma.liveSchedule.updateMany({
				where: { id: row.id, status: "ARMED", liveChannelRunId: null },
				data: { liveChannelRunId: registrationRun.id },
			});
			if (bound.count === 0) {
				return;
			}
			row.liveChannelRunId = registrationRun.id;
		} else if (row.liveChannelRunId !== registrationRun.id) {
			return;
		}
		const effect = await effectIntentFor(row, "SLATE_REGISTER");
		if (!effect) {
			await failUnfencedArmedEffect(row, stats, "Scheduled slate registration");
			return;
		}
		// CAS against the value we READ (null or the stale timestamp) — two
		// ticks and two workers must not both claim, and a FRESH claim by a
		// racing worker must not be stolen as "stale".
		const claimedAt = deps.now();
		const claim = await deps.prisma.liveSchedule.updateMany({
			where: {
				id: row.id,
				contentClaimedAt: row.contentClaimedAt,
				status: "ARMED",
			},
			data: { contentClaimedAt: claimedAt },
		});
		if (claim.count === 0) {
			return;
		}
		const source: SlateSource = parsedSource.data;
		try {
			await deps.enqueue(
				{
					liveChannelId: row.liveChannelId,
					action: "register-slate-content",
					effect,
					params: { scheduleId: row.id, source },
				},
				// review-223 F1 (CRITICAL): BullMQ's jobId dedupe consults the
				// COMPLETED/FAILED sets too — `sched-content-<row>` alone means
				// a re-registration after a released claim is accepted and then
				// silently never run (verified against real Redis). The claim
				// epoch scopes dedupe to ONE claim: within a claim, redeliveries
				// dedupe; a new claim (new epoch) is a runnable job. The CAS
				// above guarantees claims are serial, so epochs never collide.
				`sched-content-${row.id}-${claimedAt.getTime()}`,
			);
		} catch {
			// Release the claim so the next tick retries (: the
			// release enrols the id in this scan's next query, which is what
			// makes "next tick" true rather than "whenever the cursor comes
			// round"); the row itself stays ARMED and the grace machinery
			// still owns the deadline.
			const { count } = await deps.prisma.liveSchedule.updateMany({
				where: { id: row.id, insertableContentId: null },
				data: { contentClaimedAt: null },
			});
			if (count === 1) {
				//  (review #356 v2): a released claim puts the row back
				// in THIS scan's population, behind a cursor that has already
				// passed it — the registration analogue of `rearm`.
				registrationRearmed.add(row.id);
			}
		}
	}

	/**
	 *  — the OUTBOX dispatcher (audit 2026-08-29 CRITICAL-1).
	 *
	 * Every fire path above commits its CLAIM first (the row to FIRED, and
	 * where one exists the channel too: START→PROVISIONING, STOP and the
	 * runtime cap→STOPPING) and calls `queue.add` second. A synchronous add
	 * failure is caught and released, but SIGKILL / OOM / a lost pod is not:
	 * the claim stands, no job exists, and NOTHING re-reads it — `fireDue`
	 * selects ARMED, the boot reconciler only touches ERROR channels, and
	 * BullMQ's retry count applies to jobs that were created. A START or a
	 * feeder then never runs while its row reads FIRED, and a STOP or a cap
	 * is lost while the encoding keeps billing.
	 *
	 * `dispatchedAt` closes it: FIRED + null is a claim whose handoff is
	 * unaccounted for, and this pass re-adds it under the same deterministic
	 * job id. That id is what makes the recovery safe rather than a
	 * double-fire — if the add HAD landed before the process died, BullMQ
	 * returns the existing job and this pass only writes the stamp.
	 *
	 * The claims themselves are deliberately NOT released: PROVISIONING and
	 * STOPPING are the states the re-dispatched job expects to run against
	 * (provision accepts CREATED|PROVISIONING under its lease;
	 * `stopChannel` accepts RUNNING|STOPPING|ERROR), so recovery lands in
	 * exactly the world a healthy dispatch produces.
	 */
	async function dispatchPending(): Promise<number> {
		// Boot recovery may overlap the first tick. Share that pass so a late
		// caller cannot overwrite either cursor with an older scan position.
		if (dispatchInFlight) return dispatchInFlight;
		dispatchInFlight = dispatchPendingOnce();
		try {
			return await dispatchInFlight;
		} finally {
			dispatchInFlight = null;
		}
	}

	async function dispatchPendingOnce(): Promise<number> {
		await deps.recoverExhaustedDeliveries?.();
		const now = deps.now();
		let redispatched = 0;
		// Outbox failures retain their rows. Resume in stable schedule order,
		// not from the same oldest 100 every tick; after the tail, retry the
		// head. Grace and deterministic queue ids remain unchanged (#245).
		dispatchCursor = await pageScan({
			start: dispatchCursor,
			replay: new Set(),
			budget: 100,
			pageSize: 100,
			fetch: (cursor, replay, take) =>
				deps.prisma.liveSchedule.findMany({
					where: {
						status: "FIRED",
						dispatchedAt: null,
						firedAt: { lt: new Date(now.getTime() - DISPATCH_GRACE_MS) },
						...scanWindow(cursor, replay),
					},
					orderBy: [{ fireAt: "asc" }, { id: "asc" }],
					take,
				}),
			handle: async (row) => {
				// Exhausted START recovery owns the failure. A missing queue stamp
				// cannot authorize dispatching that failed provision again.
				if (row.action === "START") {
					if (row.outcome !== "PENDING") return;
					if (
						!row.liveChannelRunId ||
						typeof row.startAdmissionFenceVersion !== "number"
					) {
						// An unbound pre-upgrade row supplies no authority for a
						// delivery or a notification for this broadcast.
						await recordScheduleOutcomeBestEffort(
							deps.prisma,
							{
								scheduledStart: {
									id: row.id,
									liveChannelId: row.liveChannelId,
									...(row.liveChannelRunId && {
										liveChannelRunId: row.liveChannelRunId,
									}),
									startAdmissionFenceVersion: null,
								},
							},
							"UNKNOWN",
							"The original Live startup could not be tied to an airing.",
							now,
							"STALE_GENERATION_REFUSAL",
						);
						return;
					}
				}
				if (row.action === "STOP" && row.outcome !== "PENDING") {
					if (!row.liveChannelRunId) return;
					// Older workers could mark every FIRED stop on a channel. Only the
					// original run's exact effect proves delivery after Redis job retention.
					const owned = await deps.prisma.liveEffectClaim.findFirst({
						where: {
							action: "STOP",
							ownerId: { not: "legacy-stop-observer" },
							scheduleId: row.id,
							liveChannelId: row.liveChannelId,
							liveChannelRunId: row.liveChannelRunId,
							idempotencyKey: `schedule:${row.id}:stop`,
						},
						select: { id: true },
					});
					if (owned)
						await recordScheduledStopHandoff(
							deps.prisma,
							{
								id: row.id,
								liveChannelId: row.liveChannelId,
								liveChannelRunId: row.liveChannelRunId,
							},
							deps.now(),
							storedStopAdmission(row),
						);
					return;
				}
				if (
					row.action !== "STOP" &&
					deps.allowNewWork &&
					!(await deps.allowNewWork())
				) {
					const allowed = await admitInactiveOrganization(
						deps.prisma,
						"liveChannel",
						row.action === "START"
							? scheduledProvision(row)
							: {
									liveChannelId: row.liveChannelId,
									action: "insert-content",
									params: { scheduleId: row.id },
								},
						{
							id:
								row.action === "START"
									? scheduledStartJobId(row.id, row.startAdmissionFenceVersion)
									: scheduleJobId(row.id),
						},
					);
					if (!allowed) {
						if (row.action === "START") return;
						await deps.prisma.liveSchedule.updateMany({
							where: { id: row.id, status: "FIRED", dispatchedAt: null },
							data: {
								status: "CANCELED",
								note: "Organization is inactive; new work was suppressed",
							},
						});
						return;
					}
				}
				const job = await jobForStrandedRow(row, now);
				if (!job) {
					return;
				}
				const jobId =
					job.action === "stop"
						? scheduledStopJobId(row.id, job.effect?.stopDeliveryToken)
						: row.action === "START"
							? scheduledStartJobId(row.id, row.startAdmissionFenceVersion)
							: scheduleJobId(row.id);
				try {
					if (
						row.action === "START" &&
						row.liveChannelRunId &&
						typeof row.startAdmissionFenceVersion === "number" &&
						deps.readStartJob
					) {
						const start = {
							id: row.id,
							liveChannelId: row.liveChannelId,
							liveChannelRunId: row.liveChannelRunId,
							startAdmissionFenceVersion: row.startAdmissionFenceVersion,
						};
						const delivery = await prepareScheduledStartDispatch(
							deps.prisma,
							deps.readStartJob,
							start,
							row,
						);
						if (!delivery) return;
						if (delivery.state === null) await deps.enqueue(job, delivery.id);
						const recorded = await recordRetainedScheduledStart(
							deps.prisma,
							start,
							{ id: delivery.id, state: delivery.state ?? "waiting" },
							now,
						);
						if (delivery.state === null || recorded) redispatched += 1;
						if (recorded === "handoff") void emitFired(row);
						return;
					}
					await deps.enqueue(job, jobId);
				} catch (err) {
					// Leave FIRED + unstamped and retry on the next cursor lap.
					// Re-arming would be wrong here in a way it is not in the fire
					// paths: the claim this row belongs to was committed by a
					// process that is GONE, so there is no channel state to hand
					// back — releasing the row while the channel sits STOPPING
					// would strand the channel instead of the row.
					console.error(
						`[scheduler] re-dispatch of schedule ${row.id} failed (next scan lap retries):`,
						err instanceof Error ? err.message : err,
					);
					return;
				}
				if (row.action === "STOP" && row.liveChannelRunId) {
					await recordScheduledStopHandoff(
						deps.prisma,
						{
							id: row.id,
							liveChannelId: row.liveChannelId,
							liveChannelRunId: row.liveChannelRunId,
						},
						deps.now(),
						job.effect ?? null,
					);
					redispatched += 1;
					return;
				}
				const firstHandoff = await markDispatched(row, jobId);
				redispatched += 1;
				// Notification follows the receipt and does not delay the next row.
				if (row.action !== "START" || firstHandoff) void emitFired(row);
			},
		});
		redispatched += await redispatchStrandedStages(now);
		return redispatched;
	}

	/**
	 *  — the pre-stage's half of the outbox. A stage claim
	 * (`stagedAt`) with no handoff stamp (`stageDispatchedAt`) older than the
	 * grace is a crash between the claim and `queue.add`; re-adding it under
	 * the same deterministic id is safe for the same reason the fire's
	 * recovery is — an add that DID land dedupes. Only ARMED rows: once the
	 * row fired (or ended) the stage is moot.
	 */
	async function redispatchStrandedStages(now: Date): Promise<number> {
		let redispatched = 0;
		stageDispatchCursor = await pageScan({
			start: stageDispatchCursor,
			replay: new Set(),
			budget: 100,
			pageSize: 100,
			fetch: (cursor, replay, take) =>
				deps.prisma.liveSchedule.findMany({
					where: {
						status: "ARMED",
						action: "FEEDER_SWITCH",
						stagedAt: {
							not: null,
							lt: new Date(now.getTime() - DISPATCH_GRACE_MS),
						},
						stageDispatchedAt: null,
						// rev367 I-3: a claim stranded PAST its fire time is not
						// recovered — this pass runs before the due scan, which lands
						// the row MISSED ("not staged") in the same tick; re-adding the
						// stage would download a whole source for a switch that can no
						// longer happen and then overwrite the refused row's story.
						fireAt: { gt: now },
						...scanWindow(cursor, replay),
					},
					orderBy: [{ fireAt: "asc" }, { id: "asc" }],
					take,
				}),
			handle: async (row) => {
				if (
					row.action !== "FEEDER_SWITCH" ||
					row.stagedAt === null ||
					row.fireAt.getTime() <= now.getTime()
				) {
					return;
				}
				const parsed = sealedFeederSourceSchema.safeParse(row.feederSource);
				if (!parsed.success) {
					await rowTo(row, "ERROR", {
						error: "feeder row has no valid source — cannot stage a feed",
					});
					return;
				}
				// The SAME claim instant, so a handoff that DID land dedupes.
				const jobId = scheduleStageJobId(row.id, row.stagedAt);
				try {
					await deps.enqueue(
						{
							liveChannelId: row.liveChannelId,
							action: "feeder-stage",
							// (row 266): a bound stranded
							// row carries that airing through the recovery add too —
							// the fence must see the SAME planned run a healthy
							// dispatch would have stamped.
							...plannedRunStamp(row.liveChannelRunId),
							params: {
								scheduleId: row.id,
								source: parsed.data,
								commitAt: row.fireAt.toISOString(),
							},
						},
						jobId,
					);
				} catch (err) {
					console.error(
						`[scheduler] re-dispatch of pre-stage ${row.id} failed (next scan lap retries):`,
						err instanceof Error ? err.message : err,
					);
					return;
				}
				await markStageDispatched(row.id);
				redispatched += 1;
			},
		});
		return redispatched;
	}

	/**
	 * Rebuild the queue payload for a stranded row, or refuse it.
	 *
	 * Refusals write the row's outcome rather than dropping it silently, and
	 * they re-apply the SAME rules the fire path applied — a windowed slate
	 * or feeder whose useful-until has passed while the handoff was lost was
	 * not delivered, and an insert-content job built from a closed window
	 * would carry a duration the worker's own schema rejects.
	 */
	async function jobForStrandedRow(
		row: ScheduleRow & { note?: string | null },
		now: Date,
	): Promise<LiveChannelJob | null> {
		if (row.action === "START") return scheduledProvision(row);
		if (row.action === "STOP") {
			// Includes the runtime cap's synthetic row — same action, same
			// claim, same recovery. (row 266): a
			// stranded STOP was FIRED, so its bind is set — carry it so the
			// recovery add fences on the SAME airing a healthy dispatch would.
			let effect: LiveEffectIntent | null = null;
			const admission = storedStopAdmission(row);
			if (row.liveChannelRunId && admission) {
				effect = {
					action: "STOP",
					scheduleId: row.id,
					liveChannelRunId: row.liveChannelRunId,
					...admission,
					idempotencyKey: `schedule:${row.id}:stop`,
				};
			} else if (row.liveChannelRunId) {
				const runId = row.liveChannelRunId;
				try {
					effect = await deps.prisma.$transaction(async (tx) => {
						await tx.$queryRaw`SELECT id FROM "LiveChannel" WHERE id = ${row.liveChannelId}::uuid FOR UPDATE`;
						await bindArchivedStopTargetInTransaction(
							tx,
							row.liveChannelId,
							runId,
						);
						const channel = await tx.liveChannel.findUnique({
							where: { id: row.liveChannelId },
							select: {
								status: true,
								liveEffectFenceVersion: true,
								legacyAdmissionFenceVersion: true,
							},
						});
						if (
							channel?.status !== "STOPPING" ||
							channel.legacyAdmissionFenceVersion == null ||
							channel.legacyAdmissionFenceVersion !==
								channel.liveEffectFenceVersion
						)
							throw new UnownedScheduledStop();
						const recovered = await effectIntentFor(
							row,
							"STOP",
							undefined,
							0,
							tx,
						);
						if (!recovered) throw new UnownedScheduledStop();
						const stopDeliveryToken = randomUUID();
						// Once a pre-upgrade intent has been recovered, later passes must
						// reuse it even when Redis accepted the first job but lost its reply.
						const saved = await tx.liveSchedule.updateMany({
							where: {
								id: row.id,
								action: "STOP",
								liveChannelId: row.liveChannelId,
								liveChannelRunId: runId,
								status: "FIRED",
								outcome: { in: ["PENDING"] },
								dispatchedAt: null,
								stopProviderEncodingId: null,
							},
							data: {
								stopProviderEncodingId: recovered.providerEncodingId,
								stopAdmissionFenceVersion: recovered.admissionFenceVersion,
								stopDeliveryToken,
							},
						});
						if (!saved.count) throw new RecoveredScheduledStop();
						return { ...recovered, stopDeliveryToken };
					});
				} catch (err) {
					if (err instanceof RecoveredScheduledStop) return null;
					if (!(err instanceof UnownedScheduledStop)) throw err;
				}
			}
			if (!effect) {
				await failUnfencedStrandedEffect(row.id, "Stranded STOP", row);
				return null;
			}
			return {
				liveChannelId: row.liveChannelId,
				action: "stop",
				...plannedRunStamp(row.liveChannelRunId),
				effect,
			};
		}
		const windowClosed =
			row.slateUntil !== null &&
			Math.floor((row.slateUntil.getTime() - now.getTime()) / 1000) <
				MIN_SLATE_FIRE_SECONDS;
		if (windowClosed) {
			const reason = `${row.action === "SLATE_IN" ? "slate" : "feeder"} window closed while the queue handoff was lost`;
			// rev346 LOW-1: the notification follows the TRANSITION, never the
			// decision. Two passes can reach this branch for one row — the
			// boot `dispatchPending` is NOT under the tick's `inFlight`
			// latch, so it can overlap the first tick, and in a rolling
			// deploy two workers' boot passes overlap each other. The loser's
			// CAS matches nothing; emitting anyway would page an operator
			// twice for one missed slate. Only the writer speaks.
			if (await strandedRowTo(row.id, "MISSED", { note: reason })) {
				await emitMissed(row, reason);
			}
			return null;
		}
		if (
			row.action === "FEEDER_SWITCH" &&
			typeof row.feederSessionId === "string"
		) {
			// : a fired switch is a lost COMMIT for the session the
			// stage created — the same payload the fire path built. audit
			// (row 266): plus the airing it was armed for.
			const effect = await effectIntentFor(
				row,
				"FEEDER_COMMIT",
				row.feederSessionId,
			);
			if (!effect) {
				await failUnfencedStrandedEffect(row.id, "Stranded feeder commit");
				return null;
			}
			return {
				liveChannelId: row.liveChannelId,
				action: "feeder-commit",
				...plannedRunStamp(row.liveChannelRunId),
				effect,
				params: { scheduleId: row.id, feederSessionId: row.feederSessionId },
			};
		}
		if (row.action === "FEEDER_START" || row.action === "FEEDER_SWITCH") {
			// : same sealed shape the fire path parses — the recovery
			// must rebuild the SAME payload, version and all. A FEEDER_SWITCH
			// with no session was fired before the two-phase model and comes
			// back as the immediate form.
			const parsed = sealedFeederSourceSchema.safeParse(row.feederSource);
			if (!parsed.success) {
				await strandedRowTo(row.id, "ERROR", {
					error: "feeder row has no valid source — cannot start a feed",
				});
				return null;
			}
			const effect = await effectIntentFor(
				row,
				row.action === "FEEDER_SWITCH" ? "FEEDER_COMMIT" : "FEEDER_START",
			);
			if (!effect) {
				await failUnfencedStrandedEffect(row.id, "Stranded feeder start");
				return null;
			}
			return {
				liveChannelId: row.liveChannelId,
				action:
					row.action === "FEEDER_SWITCH" ? "feeder-switch" : "feeder-start",
				// (row 266): carry the armed airing.
				...plannedRunStamp(row.liveChannelRunId),
				effect,
				params: { scheduleId: row.id, source: parsed.data },
			};
		}
		if (row.insertableContentId === null) {
			// Unreachable through the fire path (it refuses before claiming),
			// so this is a corrupted row rather than a lost handoff.
			await strandedRowTo(row.id, "ERROR", {
				error: "slate row missing insertableContentId",
			});
			return null;
		}
		// The duration is re-derived from the window at THIS instant, not the
		// one the dead process computed — every second of the outage would
		// otherwise be slate on top of the program (review-223 F6's rule,
		// applied to the recovery path).
		const durationSeconds =
			row.slateUntil !== null
				? Math.floor((row.slateUntil.getTime() - now.getTime()) / 1000)
				: row.slateDurationSeconds;
		if (durationSeconds === null) {
			await strandedRowTo(row.id, "ERROR", {
				error: "slate row missing slateDurationSeconds",
			});
			return null;
		}
		const effect = await effectIntentFor(
			row,
			"SLATE_INSERT",
			row.insertableContentId,
		);
		if (!effect) {
			await failUnfencedStrandedEffect(row.id, "Stranded slate insertion");
			return null;
		}
		return {
			liveChannelId: row.liveChannelId,
			action: "insert-content",
			// (row 266): carry the armed airing.
			...plannedRunStamp(row.liveChannelRunId),
			effect,
			params: {
				insertableContentId: row.insertableContentId,
				durationSeconds,
				scheduleId: row.id,
				...(row.slateUntil !== null
					? { slateUntil: row.slateUntil.toISOString() }
					: {}),
			},
		};
	}

	/**
	 * Terminal transition for a row the dispatcher refuses (CAS on FIRED).
	 * Returns whether THIS caller made the transition — `rowTo`'s contract,
	 * for the same reason: a notification belongs to the writer, not to
	 * everyone who reached the decision (rev346 LOW-1).
	 */
	async function strandedRowTo(
		rowId: string,
		status: "MISSED" | "ERROR",
		extra: { note?: string; error?: string },
	): Promise<boolean> {
		const { count } = await deps.prisma.liveSchedule.updateMany({
			where: { id: rowId, status: "FIRED", dispatchedAt: null },
			data: { status, ...extra },
		});
		return count === 1;
	}

	async function failUnfencedStrandedEffect(
		rowId: string,
		label: string,
		missedStop?: { liveChannelId: string; liveChannelRunId: string | null },
	): Promise<void> {
		const reason = missedStop
			? MISSED_UNOWNED_STOP_REASON
			: `${label} refused: legacy outbox row has no exact current run/provider identity`;
		const at = deps.now();
		const refuse = (client: Pick<AppTransactionClient, "liveSchedule">) =>
			client.liveSchedule.updateMany({
				where: {
					id: rowId,
					...(missedStop && {
						action: "STOP" as const,
						liveChannelId: missedStop.liveChannelId,
						liveChannelRunId: missedStop.liveChannelRunId,
						stopAdmissionFenceVersion: null,
						stopDeliveryToken: null,
					}),
					status: "FIRED",
					dispatchedAt: null,
					stopProviderEncodingId: null,
					outcome: { in: ["PENDING"] },
				},
				data: {
					status: "ERROR",
					error: reason,
					outcome: "UNKNOWN",
					outcomeAt: at,
					outcomeNote: reason,
					outcomeEvidenceVersion: CURRENT_SCHEDULE_OUTCOME_EVIDENCE_VERSION,
					outcomeEvidenceKind: "JOB_TERMINAL_UNKNOWN",
					outcomeEvidenceAt: at,
				},
			});
		if (!missedStop) {
			await refuse(deps.prisma);
			return;
		}
		await deps.prisma.$transaction(async (tx) => {
			if (!(await refuse(tx)).count) return;
			await writeScheduledStopNotification(
				tx,
				{ id: rowId, liveChannelId: missedStop.liveChannelId },
				"SCHEDULE_MISSED",
				at,
			);
		});
	}

	// Freeze only the scan horizon. Grace is measured again at execution
	// and at commit, including time spent querying the provider.
	async function fireDue(stats: ScheduleSweepStats): Promise<void> {
		const now = deps.now();
		// Drain LAST tick's re-arms into this tick's window before any handler
		// can enrol a new one — the two must never be the same collection, or
		// a row re-arming inside this tick would be replayed inside it too.
		const pending = new Map<string, ScheduleRow[]>();
		const replay = dueRearmed.drain();
		dueCursor = await pageScan({
			start: dueCursor,
			replay,
			budget: DUE_SCAN_BUDGET,
			pageSize: DUE_PAGE_SIZE,
			fetch: (cursor, replayIds, take) =>
				deps.prisma.liveSchedule.findMany({
					where: {
						status: "ARMED",
						fireAt: { lte: now },
						...scanWindow(cursor, replayIds),
					},
					// The `id` tiebreaker is what makes the cursor CORRECT, not
					// merely tidy: rows sharing a fireAt (a chain armed at one
					// instant) have no stable order without it, so a page
					// boundary inside such a group would drop or repeat rows.
					orderBy: [{ fireAt: "asc" }, { id: "asc" }],
					take,
				}),
			handle: async (row) => {
				// Preserve every channel's own fireAt/id order. In particular a
				// STOP following START must never complete before that START.
				const group = pending.get(row.liveChannelId);
				if (group) group.push(row);
				else if (row.action === "START") pending.set(row.liveChannelId, [row]);
				else await fireDueRow(row, stats, deps.now());
			},
		});
		// All independent stops and runtime caps precede provider lookups.
		const satisfiedStarts = await enforceCaps(stats);
		if (pending.size) {
			const groups = [...pending.values()];
			const first = groups.findIndex(
				(group) => group[0]?.liveChannelId === resumeStartChannel,
			);
			if (first > 0) groups.push(...groups.splice(0, first));
			resumeStartChannel = undefined;
			reservationWindow = AbortSignal.timeout(RESERVATION_WINDOW_MS);
			const queue = groups.values();
			async function consume() {
				for (const group of queue)
					for (const row of group) {
						if (!satisfiedStarts.has(row.id))
							await fireDueRow(row, stats, deps.now());
					}
			}
			// Drain every consumer before releasing the sweep's reentrancy guard.
			const results = await Promise.allSettled(
				Array.from(
					{ length: Math.min(groups.length, START_CONCURRENCY) },
					consume,
				),
			);
			reservationWindow = undefined;
			for (const result of results)
				if (result.status === "rejected") throw result.reason;
		}
		// AFTER the pass, not before: the drops this tick's handlers caused
		// belong to THIS tick's stats, or the operator reads them one tick
		// late and against the wrong `waiting` count.
		stats.rearmsDropped += dueRearmed.takeDropped();
	}

	async function expireDueRow(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
		now: Date,
	): Promise<boolean> {
		const overdueMs = now.getTime() - row.fireAt.getTime();
		const startLike =
			row.action === "START" ||
			row.action === "SLATE_IN" ||
			row.action === "FEEDER_START" ||
			row.action === "FEEDER_SWITCH";
		// review-223 F2: a slate that covers UNTIL program start is worth
		// firing for as long as the window has MIN_SLATE_FIRE_SECONDS left —
		// its deadline is the window itself, not fireAt+grace. The fixed
		// grace (10m) sat INSIDE a 51-minute pre-air window: provisioning
		// that took 12 minutes killed a slate that still had 48 minutes of
		// cover to give. Rows without slateUntil keep the fixed grace.
		// #96 rides the same machinery: a FEEDER row's slateUntil is its
		// USEFUL-UNTIL (pre-air feeder until air, program feeder until
		// end) — one deadline rule for every windowed row.
		const windowed =
			(row.action === "SLATE_IN" ||
				row.action === "FEEDER_START" ||
				row.action === "FEEDER_SWITCH") &&
			row.slateUntil !== null;
		// #160 PR3: an auto-lead START's fireAt is EARLY on purpose
		// (airAt − lead), so fireAt+grace would expire the row while the
		// whole lead window — and the air time itself — still lay ahead.
		// Its useful-until is the AIR time; grace runs from there.
		const autoLead =
			row.action === "START" && row.autoLeadTime === true && row.airAt;
		const deadline =
			windowed && row.slateUntil !== null
				? row.slateUntil.getTime() - MIN_SLATE_FIRE_SECONDS * 1000
				: row.action === "START"
					? startDeadline(row)
					: row.fireAt.getTime() + grace;
		if (startLike && now.getTime() > deadline) {
			// review-pr34 m3: an auto-lead row's overdue is measured from
			// the AIR time — its fireAt is early BY DESIGN (airAt − lead),
			// so "overdue by 18m" from fireAt would report the lead window
			// itself as lateness in the operator's note.
			const autoLeadOverdueMs =
				autoLead && row.airAt ? now.getTime() - row.airAt.getTime() : null;
			if (
				await rowTo(row, "MISSED", {
					note: windowed
						? `${row.action === "SLATE_IN" ? "slate" : "feeder"} window closed (${row.slateUntil?.toISOString()}) before the row could fire`
						: autoLeadOverdueMs !== null
							? `air time passed ${Math.round(autoLeadOverdueMs / 60_000)}m ago — grace is ${grace / 60_000}m`
							: `overdue by ${Math.round(overdueMs / 60_000)}m — grace is ${grace / 60_000}m`,
				})
			) {
				stats.missed += 1;
				await emitMissed(
					row,
					windowed
						? `${row.action === "SLATE_IN" ? "slate" : "feeder"} window closed before the row could fire`
						: autoLeadOverdueMs !== null
							? `${row.action} air time passed ${Math.round(autoLeadOverdueMs / 60_000)}m ago`
							: `${row.action} overdue by ${Math.round(overdueMs / 60_000)}m`,
				);
			}
			return true;
		}
		return false;
	}

	async function fireDueRow(
		row: ScheduleRow,
		stats: ScheduleSweepStats,
		now: Date,
	): Promise<void> {
		if (
			row.action !== "STOP" &&
			deps.allowNewWork &&
			!(await deps.allowNewWork())
		) {
			await deps.prisma.liveSchedule.updateMany({
				where: { id: row.id, status: "ARMED" },
				data: {
					status: "CANCELED",
					note: "Organization is inactive; new work was suppressed",
				},
			});
			return;
		}
		if (await expireDueRow(row, stats, now)) return;
		if (row.action === "START") {
			await fireStart(row, stats);
		} else if (row.action === "STOP") {
			await fireStop(row, stats);
		} else if (
			row.action === "FEEDER_START" ||
			row.action === "FEEDER_SWITCH"
		) {
			await fireFeeder(row, stats);
		} else {
			await fireSlate(row, stats);
		}
	}

	// Both scheduled and runtime-cap STOPs own the RUNNING channel lock.
	// Complete satisfied STARTs before releasing it, even across scan cursors.
	// Otherwise a racing sweep can re-air the same programme after this STOP.
	async function completeSatisfiedStarts(
		tx: AppTransactionClient,
		liveChannelId: string,
		runId: string,
		now: Date,
		claimedStop?: ScheduleRow,
	) {
		// The claimed STOP is already FIRED. An earlier ARMED STOP is also a
		// boundary, so a START beyond it belongs to a different airing.
		const pending = await firstDueStop(tx, liveChannelId, now, runId);
		const stop =
			claimedStop && (!pending || precedes(claimedStop, pending))
				? claimedStop
				: pending;
		// Preserve startDeadline (including auto-lead) for MISSED rows.
		const earliest = new Date(now.getTime() - grace);
		return tx.liveSchedule.updateManyAndReturn({
			where: {
				liveChannelId,
				action: "START",
				status: "ARMED",
				...(stop && { AND: { OR: beforeSchedule(stop) } }),
				fireAt: { lte: now },
				OR: [
					{ fireAt: { gte: earliest } },
					{ autoLeadTime: true, airAt: { gte: earliest } },
				],
			},
			data: {
				status: "COMPLETED",
				note: ALREADY_RUNNING_NOTE,
			},
			select: { id: true },
		});
	}

	/** Commit the exact airing's cap and its durable STOP together before touching Redis. */
	async function enforceCaps(stats: ScheduleSweepStats): Promise<Set<string>> {
		const satisfiedStarts = new Set<string>();
		const now = deps.now();
		const capped = await deps.prisma.liveChannel.findMany({
			where: {
				status: "RUNNING",
				maxRunMinutes: { not: null },
				runningSince: { not: null },
			},
			select: {
				id: true,
				maxRunMinutes: true,
				runningSince: true,
				bitmovinEncodingId: true,
				liveEffectFenceVersion: true,
				runs: {
					orderBy: { seq: "desc" },
					take: 1,
					select: { id: true },
				},
			},
		});
		for (const channel of capped) {
			if (channel.maxRunMinutes === null || channel.runningSince === null)
				continue;
			const deadline = new Date(
				channel.runningSince.getTime() + channel.maxRunMinutes * 60_000,
			);
			if (now < deadline) continue;
			const run = channel.runs[0];
			const providerEncodingId = channel.bitmovinEncodingId;
			if (!run || !providerEncodingId) {
				stats.errors += 1;
				continue;
			}
			let scheduleId: string | null = null;
			const stopDeliveryToken = randomUUID();
			const admissionFenceVersion = channel.liveEffectFenceVersion + 1;
			try {
				const cappedRun = await deps.prisma.$transaction(async (tx) => {
					const locked = await tx.liveChannel.updateMany({
						where: {
							id: channel.id,
							status: "RUNNING",
							runningSince: channel.runningSince,
							maxRunMinutes: channel.maxRunMinutes,
							bitmovinEncodingId: providerEncodingId,
							liveEffectFenceVersion: channel.liveEffectFenceVersion,
						},
						data: {
							status: "STOPPING",
							liveEffectFenceVersion: { increment: 1 },
						},
					});
					if (!locked.count) return null;
					const latest = await tx.liveChannelRun.findFirst({
						where: { liveChannelId: channel.id },
						orderBy: { seq: "desc" },
						select: { id: true, bitmovinEncodingId: true, stepLog: true },
					});
					if (
						latest?.id !== run.id ||
						!liveStopRunOwnsEncoding(latest, providerEncodingId)
					)
						throw new Error("runtime cap no longer owns this broadcast");
					const epoch = {
						liveChannelId: channel.id,
						note: CAP_NOTE,
						fireAt: deadline,
					};
					const prior = await tx.liveSchedule.findFirst({
						where: epoch,
						select: {
							id: true,
							liveChannelRunId: true,
							status: true,
							outcome: true,
							dispatchedAt: true,
						},
					});
					if (
						prior &&
						(prior.liveChannelRunId !== run.id ||
							prior.status !== "FIRED" ||
							prior.outcome !== "PENDING" ||
							prior.dispatchedAt !== null)
					)
						throw new Error(
							"runtime cap found a different or already dispatched schedule for this deadline",
						);
					const receipt = {
						stopProviderEncodingId: providerEncodingId,
						stopAdmissionFenceVersion: admissionFenceVersion,
						stopDeliveryToken,
					};
					if (prior) {
						const renewed = await tx.liveSchedule.updateMany({
							where: {
								id: prior.id,
								liveChannelRunId: run.id,
								status: "FIRED",
								outcome: "PENDING",
								dispatchedAt: null,
							},
							data: receipt,
						});
						if (renewed.count !== 1)
							throw new Error(
								"runtime cap STOP handoff changed during admission",
							);
					}
					const row =
						prior ??
						(await tx.liveSchedule.create({
							data: {
								...epoch,
								...receipt,
								liveChannelRunId: run.id,
								action: "STOP",
								status: "FIRED",
								firedAt: now,
							},
							select: { id: true },
						}));
					await tx.liveChannelRun.update({
						where: { id: run.id, liveChannelId: channel.id },
						data: { status: "STOPPING" },
					});
					const completed = await completeSatisfiedStarts(
						tx,
						channel.id,
						run.id,
						now,
					);
					return { id: row.id, completed };
				});
				if (!cappedRun) continue;
				scheduleId = cappedRun.id;
				for (const start of cappedRun.completed) satisfiedStarts.add(start.id);
				stats.completed += cappedRun.completed.length;
				const jobId = scheduledStopJobId(scheduleId, stopDeliveryToken);
				const effect: LiveEffectIntent = {
					action: "STOP",
					scheduleId,
					liveChannelRunId: run.id,
					providerEncodingId,
					idempotencyKey: `schedule:${scheduleId}:stop`,
					admissionFenceVersion,
					stopDeliveryToken,
				};
				await deps.enqueue(
					{
						liveChannelId: channel.id,
						action: "stop",
						plannedLiveChannelRunId: run.id,
						effect,
					},
					jobId,
				);
				await recordScheduledStopHandoff(
					deps.prisma,
					{
						id: scheduleId,
						liveChannelId: channel.id,
						liveChannelRunId: run.id,
					},
					deps.now(),
					effect,
				);
			} catch (err) {
				const reason = `runtime-cap STOP handoff failed: ${err instanceof Error ? err.message : String(err)}`;
				if (scheduleId) {
					await deps.prisma.liveSchedule.updateMany({
						where: {
							id: scheduleId,
							status: "FIRED",
							dispatchedAt: null,
							stopDeliveryToken,
						},
						data: { error: reason },
					});
				} else {
					// The transaction rolled back. The qualifying RUNNING epoch will be retried.
					console.error("[scheduler]", reason);
				}
				stats.errors += 1;
				continue;
			}
			stats.capStops += 1;
		}
		return satisfiedStarts;
	}

	/**
	 *  PR2 — the #94-F11 gap closed: a channel that never reaches
	 * RUNNING by its intended AIR time used to surface as two separate
	 * things (the row's MISSED state and a channel error), neither of them
	 * an alert. A START row with `airAt` set arms deadline monitoring: if
	 * its channel is not RUNNING by `airAt − deadlineMarginSeconds`, ONE
	 * `SCHEDULE_NOT_RUNNING_AT_DEADLINE` event fires (deduped by the
	 * `deadlineNotifiedAt` stamp) while there is still margin to act. The
	 * check is independent of the row's own lifecycle on purpose — a FIRED
	 * row whose provision is stuck in the queue is exactly the case.
	 */
	async function fireDeadlines(): Promise<void> {
		const now = deps.now();
		// The arm schema caps deadlineMarginSeconds at 3600, so any row whose
		// airAt is further out than that cannot be due yet — bounding the
		// query keeps the scanned population to actually-decidable rows:
		// an unbounded scan over far-future rows plus
		// take:100 could starve the row whose deadline is NOW.
		const horizon = new Date(now.getTime() + 3600 * 1000);
		const due = await deps.prisma.liveSchedule.findMany({
			where: {
				action: "START",
				airAt: { not: null, lte: horizon },
				deadlineNotifiedAt: null,
				// A CANCELED row is the operator saying this broadcast will not
				// happen — alerting "not running at deadline" for it is noise.
				// Every OTHER status stays in scope on purpose: FIRED-but-stuck
				// is the motivating case, and MISSED/ERROR still mean "air time
				// approaches and you are not live" — they alert here even
				// though SCHEDULE_MISSED already fired, because that event said
				// "the start did not run" and this one says "air time is upon
				// you and the channel is still not live", which is the one an
				// operator can still act on.
				status: { not: "CANCELED" },
			},
			select: {
				id: true,
				liveChannelId: true,
				airAt: true,
				deadlineMarginSeconds: true,
			},
			// Most-urgent first, so a backlog past `take` cannot starve the
			// row whose deadline is NOW.
			orderBy: { airAt: "asc" },
			take: 100,
		});
		for (const row of due) {
			const airAt = row.airAt as Date;
			const deadline = airAt.getTime() - row.deadlineMarginSeconds * 1000;
			if (now.getTime() < deadline) {
				continue;
			}
			const channel = await deps.prisma.liveChannel.findUnique({
				where: { id: row.liveChannelId },
				select: { status: true },
			});
			if (!channel || channel.status === "RUNNING") {
				// RUNNING in time (or the channel is gone): stamp silently so
				// the row never re-enters this scan.
				await deps.prisma.liveSchedule.updateMany({
					where: { id: row.id, deadlineNotifiedAt: null },
					data: { deadlineNotifiedAt: now },
				});
				continue;
			}
			// CAS on the stamp: two overlapping sweeps notify once (the same
			// claim discipline every other transition here uses).
			const { count } = await deps.prisma.liveSchedule.updateMany({
				where: { id: row.id, deadlineNotifiedAt: null },
				data: { deadlineNotifiedAt: now },
			});
			if (count === 0) {
				continue;
			}
			try {
				await deps.emitEvent?.({
					kind: "SCHEDULE_NOT_RUNNING_AT_DEADLINE",
					scheduleId: row.id,
					liveChannelId: row.liveChannelId,
					airAt: airAt.toISOString(),
					channelStatus: channel.status,
					path: `/live/${row.liveChannelId}`,
				});
			} catch (err) {
				// stamp-then-emit loses the alert forever on
				// a throw, and silent loss is worse than a duplicate for an
				// alert whose whole value is "while there is still margin".
				// Roll the stamp back so the next tick retries (at-least-once).
				await deps.prisma.liveSchedule
					.updateMany({
						where: { id: row.id },
						data: { deadlineNotifiedAt: null },
					})
					.catch(() => {});
				console.error(
					"deadline alert emit failed (will retry):",
					err instanceof Error ? err.message : err,
				);
			}
		}
	}

	async function runOnce(): Promise<ScheduleSweepStats> {
		const stats: ScheduleSweepStats = {
			fired: 0,
			missed: 0,
			completed: 0,
			waiting: 0,
			capStops: 0,
			errors: 0,
			redispatched: 0,
			rearmsDropped: 0,
			skippedStale: 0,
			staged: 0,
		};
		// review-190 I2: a tick that outruns the interval must not overlap
		// itself — that self-overlap was what made the cap race reachable
		// in ONE process.
		if (inFlight) {
			return stats;
		}
		inFlight = true;
		try {
			const allowNewWork = !deps.allowNewWork || (await deps.allowNewWork());
			if (!allowNewWork)
				await deps.prisma.liveSchedule.updateMany({
					where: { status: "ARMED", action: { not: "STOP" } },
					data: {
						status: "CANCELED",
						note: "Organization is inactive; new work was suppressed",
					},
				});
			// : FIRST, and best-effort like every other pass — a
			// lost handoff from the previous process is older work than
			// anything this tick is about to claim, and a broken recovery
			// must not stop the tick from firing what is due.
			try {
				stats.redispatched = await dispatchPending();
			} catch (err) {
				console.error(
					"schedule dispatch recovery failed:",
					err instanceof Error ? err.message : err,
				);
			}
			if (allowNewWork) await registerPendingSlates(stats);
			// : the pre-stage runs BEFORE the due scan, so a switch
			// row inside its lead window is staged on the tick it enters it,
			// and a row that is due this tick is judged against a stage that
			// has already been dispatched.
			try {
				if (allowNewWork) await stageDueSwitches(stats);
			} catch (err) {
				console.error(
					"feeder switch pre-stage failed:",
					err instanceof Error ? err.message : err,
				);
			}
			await fireDue(stats);
			// Own try/catch: a throw here must not skip
			// the reconcile below, and a broken deadline pass must not break
			// the tick's fired/missed work either.
			try {
				await fireDeadlines();
			} catch (err) {
				console.error(
					"deadline sweep failed:",
					err instanceof Error ? err.message : err,
				);
			}
			//  PR1 (review-160 M10): the in-job FAILED sample dies
			// with a stalled job, so the worst region would read 0% failures —
			// this sweep-side reconciler records the stuck runs. Best-effort:
			// a statistics write must never break the tick.
			try {
				await reconcileStartupSamples(deps.prisma, deps.now());
			} catch (err) {
				console.error(
					"startup-sample reconcile failed:",
					err instanceof Error ? err.message : err,
				);
			}
		} finally {
			inFlight = false;
		}
		return stats;
	}

	// The tick IS the sweep (every call site calls it directly); the boot
	// pass rides along as a property so adding it did not have to rewrite
	// every caller into an object destructure.
	return Object.assign(runOnce, { dispatchPending });
}
