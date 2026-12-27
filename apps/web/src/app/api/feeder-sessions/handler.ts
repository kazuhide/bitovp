import { randomUUID } from "node:crypto";
import type { LiveVerificationRequest } from "@bitovp/core";
import {
	type CreateFeederSessionRequest,
	createFeederSessionSchema,
	enqueueFeederJob,
	FEEDER_ACTIVE_STATUSES,
	FEEDER_MAX_ACTIVE_SESSIONS,
	feederJobId,
	feederJobSchema,
	feederOccupancyWhere,
	isLocalGpuEnabled,
	masterKeyFromEnv,
	redactSecrets,
} from "@bitovp/core";
import { localGpuAllows } from "@bitovp/core/local-gpu";
import {
	acceptLiveVerification,
	LiveVerificationConflict,
	type Prisma,
} from "@bitovp/db";
import type { Queue } from "bullmq";
import { NextResponse } from "next/server";
import { z } from "zod";
import { AuthContextError } from "@/lib/auth/tenancy";
import { customerErrorDetails } from "@/lib/customer-error";
import { isInternalFeederError } from "@/lib/feeder-error-audience";
import { getServerContext, type ServerContext } from "@/lib/server/context";
import {
	type CreateRequestIdentity,
	createRequestConflictResponse,
	createRequestGoneResponse,
	createRequestIdentity,
	InvalidCreateRequestError,
	isCreateRequestUniqueConflict,
	lookupCreateRequest,
	recordCreateRequest,
} from "@/lib/server/create-request";
import {
	jsonError,
	localGpuDisabledResponse,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import { getFeederQueue } from "@/lib/server/queue";
import { sealSourceIdentity } from "@/lib/server/storage";

/**
 * a P2002 from the partial unique index
 * `FeederSession_one_active_pusher_per_channel` — the DB's atomic single-pusher
 * guarantee. Matched structurally (no runtime Prisma error-class import;
 * `code`/`meta` are public fields of PrismaClientKnownRequestError).
 *
 * The only unique a `feederSession.create` in this route can violate is that
 * index (the id is a fresh uuid), so a P2002 here IS that, by construction. The
 * name/column check keeps a FUTURE second unique from silently borrowing this
 * 409 — tolerating both `meta.target` shapes (a raw partial index surfaces as
 * its index name, a modeled one as its field list) and an adapter that omits
 * `target` entirely.
 */
function isActivePusherViolation(err: unknown): boolean {
	if (typeof err !== "object" || err === null) {
		return false;
	}
	const e = err as { code?: unknown; meta?: { target?: unknown } };
	if (e.code !== "P2002") {
		return false;
	}
	const target = String(e.meta?.target ?? "");
	return (
		target === "" ||
		target.includes("FeederSession_one_active_pusher_per_channel") ||
		target.includes("liveChannelId")
	);
}

/**
 * Lean projection — NEVER target (it carries the RTMP streamKey),
 * logTail or loopBoundaries in lists (the live-channels list contract).
 */
const LIST_SELECT = {
	id: true,
	liveChannelId: true,
	liveChannelRunId: true,
	status: true,
	protocol: true,
	playbackMode: true,
	playbackDispatchedAt: true,
	playbackReceipt: true,
	sourceBucket: true,
	sourceKey: true,
	// The process ledger (audit 2026-08-29 CRITICAL-2): a terminal row that
	// still records an unreclaimed pid is stoppable and NOT deletable, and the
	// list is where an operator sees that — without these two fields the row
	// looks finished and the stop affordance disappears with the status.
	pid: true,
	processGoneAt: true,
	// The two-phase columns (row 240) the lists render as a phase chip — a
	// DOWNLOADING row that is READY is holding for a switch, not downloading.
	commitAt: true,
	readyAt: true,
	committedAt: true,
	switchSeamMs: true,
	// the publisher claim, so the panel's "this channel
	// is occupied — offer the switch" decision reads the SAME three facts the
	// server's admission counts (claim held / process may be alive / active
	// single-phase) instead of the status alone.
	publisherClaimedAt: true,
	publisherReleasedAt: true,
	startedAt: true,
	stoppedAt: true,
	error: true,
	createdAt: true,
	updatedAt: true,
} as const;

type FeederSession = Prisma.FeederSessionGetPayload<{
	select: typeof LIST_SELECT;
}>;
const ONCE_REQUEST_KIND = "FEEDER_ONCE";

function publicFeederSession<T extends FeederSession>(row: T) {
	const internalFailure =
		typeof row.error === "string" && isInternalFeederError(row.error);
	return {
		...row,
		playbackReceipt: redactSecrets(row.playbackReceipt),
		error: internalFailure ? null : row.error,
		internalFailure,
	};
}

const querySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	cursor: z.uuid().optional(),
	/** Channel detail views list their attached feeders with this. */
	liveChannelId: z.uuid().optional(),
	/**
	 * Row 268: opt-in per-session `queued` — whether
	 * the feeder queue still holds a pending job for the session. Off by default
	 * so the UI list stays Redis-free; the verify cleanup seal turns it on to
	 * prove the queue is drained for a channel BEFORE calling teardown clean.
	 */
	queue: z.enum(["1"]).optional(),
});

/**
 * Does the feeder queue still hold a PENDING (not-settled) job for this session?
 * Row 268: a queued-but-not-yet-spawned start job is a push the process scan
 * cannot see yet, so the drained check is first-class, not inferred from status.
 * `null` = the queue could not be read (Redis down) — which cannot prove 0 jobs.
 */
async function feederJobPending(
	queue: Queue,
	sessionId: string,
): Promise<boolean | null> {
	try {
		for (const action of ["start", "stop"] as const) {
			const job = await queue.getJob(
				feederJobId({ feederSessionId: sessionId, action }),
			);
			if (!job) {
				continue;
			}
			const state = await job.getState();
			// `enqueueFeederJob` retains settled jobs (removeOnComplete/Fail 1000),
			// so a completed/failed job is present but DRAINED — only an unsettled
			// state is a job still to run.
			if (state !== "completed" && state !== "failed") {
				return true;
			}
		}
		return false;
	} catch {
		return null;
	}
}

export async function GET(req: Request) {
	const url = new URL(req.url);
	const parsed = querySchema.safeParse({
		limit: url.searchParams.get("limit") ?? undefined,
		cursor: url.searchParams.get("cursor") ?? undefined,
		liveChannelId: url.searchParams.get("liveChannelId") ?? undefined,
		queue: url.searchParams.get("queue") ?? undefined,
	});
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	const { limit, cursor, liveChannelId, queue } = parsed.data;
	try {
		const ctx = await getServerContext();
		// Read membership before any page. The verifier reads the first page
		// again after the final cursor. xmin detects changes even within one
		// millisecond, when updatedAt alone is not a generation.
		const snapshot =
			liveChannelId && queue === "1" && url.searchParams.get("snapshot") === "1"
				? (
						await ctx.prisma.$queryRaw<
							Array<{ generation: string; total: number }>
						>`
 SELECT count(*)::int AS total,
 md5(coalesce(string_agg("id"::text || ':' || xmin::text, ',' ORDER BY "id"),'')) AS generation
 FROM "FeederSession" WHERE "liveChannelId"=${liveChannelId}::uuid`
					)[0]
				: undefined;
		const rows = await ctx.prisma.feederSession.findMany({
			...(liveChannelId ? { where: { liveChannelId } } : {}),
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			take: limit + 1,
			...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
			select: {
				...LIST_SELECT,
				liveChannel: { select: { name: true } },
				ownerId: !!snapshot,
				ownerHost: !!snapshot,
				ownerGeneration: !!snapshot,
				ownerLeaseAt: !!snapshot,
				publisherGeneration: !!snapshot,
			},
		});
		const items = rows.slice(0, limit);
		const customerItems = items.map(
			({
				ownerId,
				ownerHost,
				ownerGeneration,
				ownerLeaseAt,
				publisherGeneration,
				...row
			}) => {
				// A start claim increments the durable generation. A STOPPED row
				// that never left CREATED cannot have a process-gone timestamp.
				// Release only the derived proof, never host or ownership data.
				const unclaimed =
					snapshot &&
					row.status === "STOPPED" &&
					(row.playbackMode === "LOOP" || row.playbackMode === "ONCE") &&
					row.stoppedAt instanceof Date &&
					row.startedAt === null &&
					row.pid === null &&
					row.processGoneAt === null &&
					ownerGeneration === 0 &&
					ownerId === null &&
					ownerHost === null &&
					ownerLeaseAt === null &&
					publisherGeneration === 0 &&
					row.publisherClaimedAt === null &&
					row.publisherReleasedAt === null &&
					row.playbackDispatchedAt === null &&
					row.playbackReceipt === null &&
					row.readyAt === null &&
					row.committedAt === null;
				return {
					...publicFeederSession(row),
					...(unclaimed && { stoppedBeforeClaim: true }),
				};
			},
		);
		const withQueue = queue === "1";
		// `getFeederQueue` itself can throw with no broker — degrade to
		// `queued: null` (unknown) rather than failing the whole list.
		const feederQueue = withQueue
			? (() => {
					try {
						return getFeederQueue();
					} catch {
						return undefined;
					}
				})()
			: undefined;
		const itemsOut = withQueue
			? await Promise.all(
					customerItems.map(async (item) => ({
						...item,
						queued: feederQueue
							? await feederJobPending(feederQueue, item.id)
							: null,
					})),
				)
			: customerItems;
		return NextResponse.json({
			items: itemsOut,
			...snapshot,
			nextCursor: rows.length > limit ? items[items.length - 1]?.id : undefined,
		});
	} catch (err) {
		return routeError(err);
	}
}

/** Check current admission and seal the selected object outside the receipt transaction. */
async function prepareFeederSession(
	ctx: ServerContext,
	data: CreateFeederSessionRequest,
): Promise<Prisma.FeederSessionUncheckedCreateInput | NextResponse> {
	// Stop-slot guarantee: every active session holds a feeder-worker
	// slot for its WHOLE push, so admissions are capped BELOW the worker
	// concurrency — a stop job must always find a free slot (soft cap:
	// the count-then-create window is unguarded, acceptable for an
	// operator tool; the worst case is one extra session, still < the
	// concurrency because the cap is concurrency − 1).
	// The SLOT population — every active row, staged holds included, because
	// each one's START job occupies a worker slot for its whole life. This
	// is deliberately NOT replaced by publisher occupancy (
	// LC-02): that would omit staged holds and break the reserved stop-slot
	// guarantee. The separate publisher-cap question follows immediately.
	const activeSessions = await ctx.prisma.feederSession.count({
		where: { status: { in: [...FEEDER_ACTIVE_STATUSES] } },
	});
	if (activeSessions >= FEEDER_MAX_ACTIVE_SESSIONS) {
		return jsonError(
			409,
			`File-input session limit reached (${activeSessions}/${FEEDER_MAX_ACTIVE_SESSIONS}) — stop a session before starting another`,
			customerErrorDetails("FEEDER_LIMIT_REACHED", {
				current: activeSessions,
				limit: FEEDER_MAX_ACTIVE_SESSIONS,
			}),
		);
	}
	// LC-02: the stop-slot cap and the publisher cap protect different
	// resources. A staged hold consumes a long-lived worker slot but owns no
	// publisher; conversely, a terminal row whose claim/process is unproven
	// consumes no BullMQ slot but must still count against publisher
	// admission. Keep both gates, and ask core's shared occupancy predicate
	// here exactly as the worker and per-channel doors do.
	if (!data.switchFromActive) {
		const publisherOccupancies = await ctx.prisma.feederSession.count({
			where: feederOccupancyWhere(),
		});
		if (publisherOccupancies >= FEEDER_MAX_ACTIVE_SESSIONS) {
			return jsonError(
				409,
				`Concurrent file-input limit reached (${publisherOccupancies}/${FEEDER_MAX_ACTIVE_SESSIONS}) — stop a session and wait for shutdown to complete before starting another`,
				customerErrorDetails("FEEDER_LIMIT_REACHED", {
					current: publisherOccupancies,
					limit: FEEDER_MAX_ACTIVE_SESSIONS,
				}),
			);
		}
	}
	const channel = await ctx.prisma.liveChannel.findUnique({
		where: { id: data.liveChannelId },
		select: { id: true, status: true },
	});
	if (!channel) {
		return jsonError(
			400,
			"Live channel does not exist",
			customerErrorDetails("FEEDER_CHANNEL_NOT_FOUND"),
		);
	}
	if (channel.status !== "RUNNING" && channel.status !== "PROVISIONING") {
		return jsonError(
			409,
			`File input is available only while the channel is RUNNING or PROVISIONING (current status: ${channel.status})`,
			customerErrorDetails("FEEDER_CHANNEL_NOT_READY", {
				status: channel.status,
			}),
		);
	}
	/**
	 * rev367 S-1 — the SERVER owns the single-pusher rule. The panel
	 * offers the switch checkbox only while a feeder is active, but the
	 * flag arrived unchecked: an ordinary create beside an active session
	 * opened a second push at one ingest (the jammed-socket class), and a
	 * stale switch flag staged a swap from nothing. Both directions are
	 * refused with the way forward in the message. Soft like the global
	 * cap above: the count-then-create window is unguarded, acceptable
	 * for an operator tool.
	 *
	 * "active" was the STATUS list, and a
	 * row that left it with its ffmpeg still pushing — a cross-host takeover
	 * refusal (ERROR, pid kept), a stop the owner's host could not verify,
	 * a dead START job — was invisible here for up to a lease renewal plus
	 * a kill grace, so an ordinary create was admitted beside a live push.
	 * The population is now the channel's OCCUPANCY, core's one fragment
	 * (a held publisher claim, a process nobody has proven gone, an active
	 * uncoordinated session; a staged hold for a LATER switch is none of
	 * these). The worker refuses to spawn against the same fragment and the
	 * DB refuses a second claim, so this count is the door's UX, not the
	 * guarantee — but it is the same door the audit walked through.
	 */
	const occupiedOnChannel = await ctx.prisma.feederSession.count({
		where: feederOccupancyWhere(data.liveChannelId),
	});
	if (occupiedOnChannel > 0 && !data.switchFromActive) {
		return jsonError(
			409,
			"This channel already has an active file input. Start the new file as a staged switch, or stop the active input first. A previous session whose shutdown is not yet confirmed also occupies the channel.",
			customerErrorDetails("FEEDER_CHANNEL_OCCUPIED"),
		);
	}
	if (data.switchFromActive && occupiedOnChannel === 0) {
		return jsonError(
			409,
			"A staged switch needs an active file input on this channel. Start this file as a normal input instead.",
			customerErrorDetails("FEEDER_SWITCH_REQUIRES_ACTIVE"),
		);
	}
	const sourceCredential = await ctx.credentials.get(data.source.credentialId);
	if (!sourceCredential) {
		return jsonError(
			400,
			"Source storage credential does not exist",
			customerErrorDetails("FEEDER_SOURCE_CREDENTIAL_MISSING"),
		);
	}
	if (
		data.protocol === "SRT_CALLER" &&
		data.target.passphraseCredentialId !== undefined
	) {
		const passCred = await ctx.credentials.get(
			data.target.passphraseCredentialId,
		);
		if (!passCred) {
			return jsonError(
				400,
				"SRT passphrase credential does not exist",
				customerErrorDetails("FEEDER_SRT_CREDENTIAL_INVALID"),
			);
		}
		if (passCred.provider !== "SRT_PASSPHRASE") {
			return jsonError(
				400,
				`SRT passphrase credential must have provider SRT_PASSPHRASE (got ${passCred.provider})`,
				customerErrorDetails("FEEDER_SRT_CREDENTIAL_INVALID"),
			);
		}
	}
	/**
	 * SEAL the bytes at creation — the IMMEDIATE door's half of
	 * the same rule the scheduled door follows. An immediate session is
	 * short-lived, but "short" is not "atomic": the download still runs
	 * behind a channel wait, an ffprobe and a compatibility gate, and an
	 * object replaced in that window used to be pushed with no trace.
	 *
	 * A read failure is a 422 here rather than a 502: the operator picked
	 * this object seconds ago and can pick another, and creating a session
	 * whose source cannot be read only moves the failure to the worker.
	 */
	const seal = await sealSourceIdentity(
		ctx,
		data.source.credentialId,
		data.source.bucket,
		data.source.key,
	);
	if (!seal.ok) {
		return jsonError(
			422,
			`Source object cannot be read: ${seal.message}`,
			customerErrorDetails("FEEDER_SOURCE_UNREADABLE"),
		);
	}
	//  PR2 + SC-01: a manual feeder is admitted against one exact airing. A nullable run
	// cannot be fenced at the eventual process-spawn boundary, so legacy
	// never-run channels fail closed instead of creating an unbound session.
	const currentRun = await ctx.prisma.liveChannelRun.findFirst({
		where: { liveChannelId: data.liveChannelId },
		orderBy: { seq: "desc" },
		select: { id: true },
	});
	if (!currentRun) {
		return jsonError(
			409,
			"Feeder start needs a current live run — start the channel and wait for its run to be created, then retry",
			customerErrorDetails("FEEDER_RUN_MISSING"),
		);
	}
	/**
	 * an immediate SWITCH is the scheduled switch with lead 0 —
	 * the commit instant is now and the commit is requested at creation,
	 * so the feeder worker stages first, stops the active feeder only
	 * once the new source is READY, and spawns after it is proven gone.
	 */
	const now = new Date();
	return {
		liveChannelId: data.liveChannelId,
		liveChannelRunId: currentRun.id,
		...(data.switchFromActive ? { commitAt: now, commitRequestedAt: now } : {}),
		status: "CREATED",
		playbackMode: data.playbackMode,
		sourceCredentialId: data.source.credentialId,
		sourceBucket: data.source.bucket,
		sourceKey: data.source.key,
		// : null throughout when the driver cannot name a
		// version — the download then demands nothing, which is the
		// pre-seal behaviour, named rather than pretended away.
		...(seal.identity
			? {
					sourceEtag: seal.identity.etag ?? null,
					sourceVersionId: seal.identity.versionId ?? null,
					sourceGeneration: seal.identity.generation ?? null,
					sourceSize: BigInt(seal.identity.size),
				}
			: {}),
		protocol: data.protocol,
		// streamKey inside target rides the ledgered LiveChannel.streamKey
		// redaction exception (schema comment); the SRT passphrase is a
		// vault ref only and never reaches this row.
		target: data.target as unknown as Prisma.InputJsonValue,
	};
}

// A start receipt identifies what must be stopped. The insert committed
// before Redis was contacted, so the receipt cannot attest to delivery.
async function inspectStart(id: string) {
	try {
		const jobId = feederJobId({ feederSessionId: id, action: "start" });
		const job = await getFeederQueue().getJob(jobId);
		if (!job) return "MISSING";
		const data = feederJobSchema.safeParse(job.data).data;
		if (
			job.id !== jobId ||
			job.name !== "feeder" ||
			data?.action !== "start" ||
			data.feederSessionId !== id
		)
			return "CONFLICT";
		const state = await job.getState();
		return ["waiting", "active", "delayed", "prioritized"].includes(state)
			? "PENDING"
			: "UNKNOWN";
	} catch (error) {
		if (error instanceof AuthContextError) throw error;
		return "UNKNOWN";
	}
}

export async function readFeederDispatch(
	prisma: ServerContext["prisma"],
	id: string,
	target: { channelId: string; runId: string | null },
) {
	const job = await inspectStart(id);
	// Read again after Redis. A worker wins ownership with one atomic
	// CREATED -> DOWNLOADING transition, even if Redis lost our reply.
	const current = await prisma.feederSession.findUnique({
		where: { id },
		select: {
			id: true,
			liveChannelId: true,
			liveChannelRunId: true,
			status: true,
			ownerId: true,
			ownerGeneration: true,
		},
	});
	if (
		!current ||
		current.id !== id ||
		current.liveChannelId !== target.channelId ||
		current.liveChannelRunId !== target.runId ||
		job === "CONFLICT"
	)
		return "UNKNOWN";
	if (
		(current.status === "DOWNLOADING" || current.status === "PUSHING") &&
		current.ownerId &&
		current.ownerGeneration > 0
	)
		return "CLAIMED";
	if (
		current.status === "CREATED" &&
		current.ownerId === null &&
		current.ownerGeneration === 0
	) {
		if (job === "PENDING") return "QUEUED";
		if (job === "MISSING") return "MISSING";
	}
	return "UNKNOWN";
}

function unconfirmedStart() {
	return jsonError(
		503,
		"File-input queueing is unconfirmed. Check the existing session before starting another.",
		{ code: "FEEDER_ENQUEUE_UNCONFIRMED" },
	);
}

export async function replayVerificationFeeder(
	prisma: ServerContext["prisma"],
	id: string,
	target: LiveVerificationRequest["target"],
) {
	const dispatch = await readFeederDispatch(prisma, id, target);
	return dispatch === "QUEUED" || dispatch === "CLAIMED"
		? NextResponse.json({ id, replayed: true })
		: unconfirmedStart();
}

async function retryFailedSinglePassStart(queue: Queue, jobId: string) {
	const job = await queue.getJob(jobId);
	if (!job || (await job.getState()) !== "failed") return false;
	try {
		await job.retry("failed", {
			resetAttemptsMade: true,
			resetAttemptsStarted: true,
		});
		return true;
	} catch (error) {
		if (error instanceof AuthContextError) throw error;
		// BullMQ only reprocesses a failed job. A concurrent retry can win
		// first, while deletion of the retained job leaves the ID free to add.
		const state = await job.getState();
		if (state === "failed") throw error;
		return state !== "unknown";
	}
}

/** Redeliver only the original UUID. The worker's start claim and ONCE
 * dispatch fence also apply if the row changes while we contact Redis. */
async function enqueueSinglePass(row: FeederSession, recoverFailed = false) {
	if (row.status !== "CREATED" || row.playbackDispatchedAt) return;
	try {
		const queue = getFeederQueue();
		if (recoverFailed && (await retryFailedSinglePassStart(queue, row.id)))
			return;
		await enqueueFeederJob(queue, {
			feederSessionId: row.id,
			action: "start",
		});
	} catch (error) {
		if (error instanceof AuthContextError) throw error;
		return jsonError(
			503,
			"Could not confirm file-input queueing. Retry with the same Idempotency-Key.",
			{ code: "FEEDER_ENQUEUE_UNCONFIRMED" },
		);
	}
}

async function replaySinglePass(
	prisma: ServerContext["prisma"],
	identity: CreateRequestIdentity,
) {
	const receipt = await lookupCreateRequest(
		prisma,
		ONCE_REQUEST_KIND,
		identity,
	);
	if (receipt.kind === "none") return;
	if (receipt.kind === "conflict") return createRequestConflictResponse();
	const row = await prisma.feederSession.findUnique({
		where: { id: receipt.resourceId },
		select: LIST_SELECT,
	});
	if (!row) return createRequestGoneResponse();
	const enqueueFailure = await enqueueSinglePass(row, true);
	return (
		enqueueFailure ??
		NextResponse.json(
			{ ...publicFeederSession(row), replayed: true },
			{ status: 200 },
		)
	);
}

export async function createFeeder(
	req: Request,
	verification?: LiveVerificationRequest,
) {
	const body = createFeederSessionSchema.safeParse(await readJson(req));
	if (!body.success) return validationError(body.error);
	if (!localGpuAllows("FEEDER_START", isLocalGpuEnabled()))
		return localGpuDisabledResponse();
	const data = body.data;
	const singlePass = data.playbackMode === "ONCE";
	let identity: CreateRequestIdentity | undefined;
	try {
		identity = createRequestIdentity(req, data);
	} catch (error) {
		if (!(error instanceof InvalidCreateRequestError)) throw error;
		// LOOP historically ignores this header. A valid key can still match
		// an earlier ONCE receipt if the caller changed the playback mode.
		if (singlePass)
			return jsonError(
				400,
				"Idempotency-Key must contain 1 to 200 ASCII letters, digits, periods, underscores, colons or hyphens",
			);
	}
	if (singlePass && !identity && !verification)
		return jsonError(400, "Idempotency-Key is required for ONCE playback");

	try {
		const ctx = await getServerContext();
		const replay = () => identity && replaySinglePass(ctx.prisma, identity);
		const existing = await replay();
		if (existing) return existing;
		// New work must be able to decrypt the source at dispatch.
		masterKeyFromEnv();

		let row: FeederSession | NextResponse;
		try {
			const prepared = await prepareFeederSession(ctx, data);
			if (prepared instanceof NextResponse) row = prepared;
			else if (verification) {
				if (
					prepared.liveChannelId !== verification.target.channelId ||
					prepared.liveChannelRunId !== verification.target.runId
				)
					return jsonError(
						409,
						"The verification airing changed during feeder preparation",
					);
				const id = randomUUID();
				const accepted = await acceptLiveVerification(
					ctx.prisma,
					verification,
					id,
					(tx) =>
						tx.feederSession.create({
							data: { ...prepared, id },
							select: LIST_SELECT,
						}),
				);
				if (accepted.replayed)
					return await replayVerificationFeeder(
						ctx.prisma,
						accepted.issuedId,
						verification.target,
					);
				row = accepted.value;
			} else if (singlePass && identity) {
				const request = identity;
				const id = randomUUID();
				row = await ctx.prisma.$transaction(async (tx) => {
					// Win the request key before hitting the channel's independent
					// active-publisher index. A rejected insert rolls both back.
					await recordCreateRequest(tx, ONCE_REQUEST_KIND, request, id);
					return tx.feederSession.create({
						data: { ...prepared, id },
						select: LIST_SELECT,
					});
				});
			} else {
				row = await ctx.prisma.feederSession.create({
					data: prepared,
					select: LIST_SELECT,
				});
			}
		} catch (error) {
			if (verification && error instanceof LiveVerificationConflict)
				return jsonError(409, error.message);
			if (isCreateRequestUniqueConflict(error))
				row = createRequestConflictResponse();
			else if (isActivePusherViolation(error)) {
				row = jsonError(
					409,
					"This channel already has an active file input. Stop it first, or start the new file as a staged switch.",
					customerErrorDetails("FEEDER_CHANNEL_OCCUPIED"),
				);
			} else throw error;
		}
		// A simultaneous POST can commit after our first miss, before any
		// capacity check or uniqueness failure has been observed.
		if (row instanceof NextResponse) return (await replay()) ?? row;
		if (singlePass) {
			const enqueueFailure = await enqueueSinglePass(row);
			return (
				enqueueFailure ??
				NextResponse.json(verification ? { id: row.id } : row, { status: 201 })
			);
		}
		try {
			// Shared producer convention: start jobs dedupe on the bare row id.
			await enqueueFeederJob(getFeederQueue(), {
				feederSessionId: row.id,
				action: "start",
			});
		} catch (enqueueErr) {
			if (enqueueErr instanceof AuthContextError) throw enqueueErr;
			const dispatch = await readFeederDispatch(ctx.prisma, row.id, {
				channelId: row.liveChannelId,
				runId: row.liveChannelRunId,
			});
			if (dispatch === "MISSING" && !verification) {
				// Ordinary LOOP has no replay key. Only retire a confirmed missing
				// start while this exact row is still untouched. A delayed start will
				// fail the same CREATED claim, and a worker that already won is safe.
				const retired = await ctx.prisma.feederSession.updateMany({
					where: {
						id: row.id,
						status: "CREATED",
						ownerGeneration: 0,
						ownerId: null,
						pid: null,
						publisherGeneration: 0,
					},
					data: {
						status: "ERROR",
						error: "Enqueue failed — create a new session",
					},
				});
				if (retired.count === 1) throw enqueueErr;
			}
			// Verification owns a durable stop path even for an unclaimed row.
			if (dispatch !== "QUEUED" && dispatch !== "CLAIMED")
				return unconfirmedStart();
		}
		return NextResponse.json(verification ? { id: row.id } : row, {
			status: 201,
		});
	} catch (err) {
		return routeError(err);
	}
}
