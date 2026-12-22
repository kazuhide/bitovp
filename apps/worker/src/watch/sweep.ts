import {
	instantiateWatchPlan,
	isManagedEditingObjectKey,
	redactSecrets,
	type SubmitOutcome,
	watchObjectExtension,
	watchSelfIntersectionIssues,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	type Prisma,
	watchAzureOutputAccounts,
	watchMeasurementReservation,
	watchOutputConflict,
} from "@bitovp/db";
import type { EmitProductEvent } from "../notify/emitter";
import {
	type StopRemoteDeps,
	stopRemoteEncodingsFor,
} from "../orchestrator/stop-remote-encodings";
import {
	type HeadWatchObject,
	type WatchSource,
	WatchStorageConfigurationError,
} from "./event-identity";
import {
	handoffSnapshot,
	interruptedWatchHandoff,
	recoverInterruptedHandoff,
} from "./manual-handoff";
import type { WatchQueueState } from "./queue-state";
import { finishChecked, holdUpdate, watchAdmissionDecision } from "./revision";
import {
	confirmRetiredSighting,
	verifyEventCandidate,
	verifyLinkedWatchSource,
} from "./source-identity";

/**
 * Watch-folder sweeps list the customer's bucket read-only. The worker
 * keeps processed objects and queue handoffs in the tenant database.
 *
 * Multi-worker safety is layered: the SEEN→STABLE→SUBMITTED transitions
 * are status-guarded updateMany claims. A rule-row lock serializes capacity
 * reservations across workers, and the (rule, key, contentId)
 * unique index makes the racing-insert loser's P2002 a no-op (#14
 * precedent). A rule's failures back off exponentially (cap 15 min) and
 * never affect other rules.
 */

const MAX_PAGES_PER_SWEEP = 5;
const POLL_RECHECK_BATCH = 8;
const BACKOFF_CAP_MS = 15 * 60_000;
/**
 * A worker can die between claim and job creation. After this window,
 * a reservation with no job becomes a visible ERROR for operator review.
 * Legacy workers could create jobs without a link, so auto-submission
 * of unlinked rows could charge twice. Linked POLL jobs recover separately.
 */
const LOST_CLAIM_REAP_MS = 15 * 60_000;
const HANDOFF_RETRY_MS = 30_000;
const HANDOFF_BATCH = 64;
const POLL_HANDOFF_ERROR = "Enqueue failed — retry the job";
const TERMINAL_HANDOFF_ERROR =
	"Queue delivery ended while the job remained queued. Inspect the linked encoding and use Retry.";
const RESERVED_EDITING_OUTPUT_REASON =
	"The bitovp-editing namespace is reserved for Content Library output and is never encoded automatically.";

export type WatchListedObject = {
	key: string;
	size: number;
	lastModified?: string;
};

// POLL can release and reserve the same receipt within one millisecond.
// Keep the timestamp strictly increasing across each claim and release.
function nextPollStamp(previous: Date) {
	return new Date(Math.max(Date.now(), previous.getTime() + 1));
}

type WatchOutput = {
	configRevision?: number;
	pollClaimedAt?: Date;
	prefix: string;
	outputPrefixTemplate: string;
	presetId: string;
	presetRevision: number;
};

export type WatchSweepDeps = {
	prisma: AppPrismaClient;
	/** One page of RECURSIVE listing under the rule's prefix. */
	listPage(
		rule: {
			credentialId: string;
			bucket: string;
			prefix: string;
			source?: WatchSource;
		},
		cursor: string | undefined,
	): Promise<{ objects: WatchListedObject[]; nextCursor?: string }>;
	headObject?: HeadWatchObject;
	/** Idempotent handoff for a linked initial QUEUED job. */
	enqueueEventJob?(jobId: string): Promise<void>;
	/** Inspect the original tenant-scoped BullMQ job before redelivery. */
	watchQueueState?(jobId: string, generation: number): Promise<WatchQueueState>;
	/** Only the orchestrator's tenant-scoped runtime can reconcile a lost RUNNING attempt. */
	stopRemoteDeps?(): StopRemoteDeps;
	/** The create callback commits the job and its object link together,
	 * before attempting any queue handoff. */
	submitPlan(
		plan: unknown,
		provenance: { presetId: string; presetRevision: number },
		objectId: string,
		mode: "POLL" | "EVENT",
		output: WatchOutput,
	): Promise<SubmitOutcome>;
	emitEvent?: EmitProductEvent;
	now(): Date;
	uuid(): string;
};

export type WatchSweepStats = {
	rulesSwept: number;
	seen: number;
	submitted: number;
	errors: number;
};

/** size:mtime — our storage contract surfaces no etag (recorded limit). */
function contentIdOf(object: WatchListedObject): string {
	const mtime = object.lastModified ? Date.parse(object.lastModified) : 0;
	return `${object.size}:${Number.isFinite(mtime) ? mtime : 0}`;
}

function isP2002(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { code?: string }).code === "P2002"
	);
}

const WATCH_RULE_INCLUDE = {
	outputCredential: { select: { provider: true, config: true } },
	preset: { select: { body: true, revision: true } },
	credential: { select: { provider: true, updatedAt: true } },
} satisfies Prisma.WatchRuleInclude;
type WatchRuleWithTemplate = Prisma.WatchRuleGetPayload<{
	include: typeof WATCH_RULE_INCLUDE;
}>;

function activeReservations(ruleId: string): Prisma.WatchedObjectWhereInput {
	return {
		watchRuleId: ruleId,
		// A manual /retry may reactivate a linked job after the original
		// queue failure. It must consume the same slot and per-key exclusion.
		state: { in: ["SUBMITTED", "ERROR"] },
		OR: [
			{ state: "SUBMITTED", encodingJobId: null },
			{
				encodingJob: {
					is: { status: { in: ["QUEUED", "RUNNING", "AWAITING_QC"] } },
				},
			},
		],
	};
}

// A measurement can outlive the encoder. Its output must remain available
// for this key, without using up a concurrent encoding slot for another key.
async function measuringKeys(
	db: Pick<AppTransactionClient, "watchedObject">,
	watchRuleId: string,
) {
	return db.watchedObject.findMany({
		where: { watchRuleId, ...watchMeasurementReservation },
		distinct: ["objectKey"],
		select: { objectKey: true },
	});
}

// Let another key use the slot even at capacity one. Stop after two
// failed checks so a provider outage cannot stall the whole event inbox.
const MAX_DEFERRED_EVENT_KEYS = 2;

const WATCH_OBJECT_ORDER = [
	{ createdAt: "asc" },
	{ id: "asc" },
] satisfies Prisma.WatchedObjectOrderByWithRelationInput[];

const LINKED_QUEUED_WATCH_OBJECT = {
	state: "SUBMITTED",
	encodingJob: {
		is: {
			status: "QUEUED",
			queueGeneration: 0,
			attemptClaimedAt: null,
			watchHandoff: null,
		},
	},
} satisfies Prisma.WatchedObjectWhereInput;

class WatchOutputCollision extends Error {
	constructor() {
		super(
			"The output directory overlaps another upload or its previous destinations could not be verified. Check the earlier job and use separate directories with {uuid} before re-arming.",
		);
	}
}

class ReloadWatchPlan extends Error {}

class DeferredWatchAdmission extends Error {
	constructor() {
		super("The watch-folder claim is no longer active");
	}
}

class ConfirmedPollEnqueueFailure extends Error {
	constructor(readonly objectId: string) {
		super(POLL_HANDOFF_ERROR);
	}
}

/** Only polling submits directly. A lost Redis acknowledgement is not a
 * failure if a consumer or a retry owns the job. Never separate a failed
 * attempt from its receipt or publish its failure before commit. */
export async function markWatchEnqueueFailed(
	prisma: AppPrismaClient,
	id: string,
	objectId: string,
): Promise<"retained" | undefined> {
	const result = await failUnclaimedHandoff(
		prisma,
		id,
		objectId,
		"POLL_ENQUEUE",
	);
	if (result === "failed") throw new ConfirmedPollEnqueueFailure(objectId);
	return result;
}

async function failUnclaimedHandoff(
	prisma: AppPrismaClient,
	id: string,
	objectId: string,
	reason: "POLL_ENQUEUE" | "TERMINAL" | "SOURCE",
	error = reason === "POLL_ENQUEUE"
		? POLL_HANDOFF_ERROR
		: TERMINAL_HANDOFF_ERROR,
) {
	return prisma.$transaction(async (tx) => {
		const { count } = await tx.encodingJob.updateMany({
			where: {
				id,
				status: "QUEUED",
				queueGeneration: 0,
				watchHandoff: null,
				attemptClaimedAt: null,
			},
			data: { status: "ERROR", error, watchHandoff: null },
		});
		if (!count) {
			const existing = await tx.encodingJob.findUnique({
				where: { id },
				select: { id: true },
			});
			return existing ? ("retained" as const) : undefined;
		}
		const receipt = await tx.watchedObject.updateMany({
			where: {
				id: objectId,
				encodingJobId: id,
				state: "SUBMITTED",
				...(reason === "POLL_ENQUEUE"
					? { watchRule: { is: { triggerMode: "POLL" as const } } }
					: {}),
			},
			data: { state: "ERROR", error },
		});
		if (receipt.count !== 1)
			throw new Error("Watch job no longer has its reservation");
		return "failed" as const;
	});
}

export async function createWatchEncodingJob(
	prisma: AppPrismaClient,
	data: Prisma.EncodingJobUncheckedCreateInput,
	objectId: string,
	mode: "POLL" | "EVENT",
	output: WatchOutput,
) {
	const args = { data, select: { id: true } } as const;
	const { prefix: watchOutputPrefix } = output;
	const linked = await prisma.$transaction(
		async (tx) => {
			// A slow HEAD or validation may outlive the rule or preset used to
			// render this output. Hold both through job creation and linking.
			const [rule] = await tx.$queryRaw<
				(Omit<WatchOutput, "prefix"> & {
					awsManagedEventRouting: boolean;
					acceptedConfigRevision: number | null;
					id: string;
					maxConcurrentJobs: number;
					objectKey: string;
					enabled: boolean;
				})[]
			>`
			SELECT rule.id, rule."maxConcurrentJobs", object."objectKey", rule.enabled,
 rule."configRevision",rule."awsManagedEventRouting",object."acceptedConfigRevision",
				rule."outputPrefixTemplate", rule."presetId", preset.revision AS "presetRevision",
				object."updatedAt" AS "pollClaimedAt"
			FROM "WatchRule" AS rule
			JOIN "WatchedObject" AS object ON object."watchRuleId" = rule.id
				AND object."organizationId" = rule."organizationId"
			JOIN "Preset" AS preset ON preset.id = rule."presetId"
				AND preset."organizationId" = rule."organizationId"
			WHERE object.id = ${objectId}::uuid AND object."encodingJobId" IS NULL
				AND CASE WHEN ${mode}::text = 'POLL'
					THEN rule."triggerMode" = 'POLL' AND object.state = 'SUBMITTED'
					ELSE rule."triggerMode" <> 'POLL' AND rule."eventEnabled" AND object.state = 'STABLE'
				END
			FOR UPDATE OF rule, object FOR SHARE OF preset`;
			const stamp = output.pollClaimedAt;
			const decision = rule ? watchAdmissionDecision(output, rule) : "reload";
			if (rule && decision === "hold") {
				await tx.watchedObject.updateMany({
					where: { id: objectId, state: "STABLE", encodingJobId: null },
					data: holdUpdate,
				});
				return null;
			}
			if (
				rule?.awsManagedEventRouting &&
				decision === "reload" &&
				mode === "EVENT" &&
				output.configRevision !== undefined
			)
				throw new ReloadWatchPlan();
			if (
				mode === "POLL" &&
				(!stamp || (rule && stamp.getTime() !== rule.pollClaimedAt?.getTime()))
			)
				throw new DeferredWatchAdmission();
			if (
				!rule ||
				(mode === "POLL" && !rule.enabled) ||
				decision === "reload" ||
				rule.outputPrefixTemplate !== output.outputPrefixTemplate
			) {
				// A preset change while waiting for the rule can invalidate the
				// join. Release only our own unlinked POLL claim even then.
				// An event remains STABLE. Commit the release before deferring.
				if (mode === "POLL" && stamp)
					await tx.watchedObject.updateMany({
						where: {
							id: objectId,
							watchRule: { is: { triggerMode: "POLL" } },
							state: "SUBMITTED",
							encodingJobId: null,
							updatedAt: stamp,
						},
						data: { state: "STABLE", updatedAt: nextPollStamp(stamp) },
					});
				return null;
			}
			if (mode === "POLL") {
				if (await watchOutputConflict(tx, objectId, watchOutputPrefix))
					throw new WatchOutputCollision();
				// The claim already consumes capacity. If the reaper won or this
				// reservation was consumed, roll back creation before reaching Redis.
				const job = await tx.encodingJob.create(args);
				const { count } = await tx.watchedObject.updateMany({
					where: {
						id: objectId,
						state: "SUBMITTED",
						encodingJobId: null,
						updatedAt: stamp,
						watchRule: { is: { triggerMode: "POLL" } },
					},
					data: { encodingJobId: job.id, watchOutputPrefix },
				});
				if (count !== 1) throw new DeferredWatchAdmission();
				return job;
			}
			// Reserve capacity, create and link atomically. A process death
			// before commit leaves the verified receipt STABLE for recovery.
			const active = activeReservations(rule.id);
			const inFlight = await tx.watchedObject.findMany({
				where: active,
				select: { objectKey: true },
			});
			if (
				inFlight.length >= rule.maxConcurrentJobs ||
				inFlight.some(({ objectKey }) => objectKey === rule.objectKey) ||
				(await tx.watchedObject.findFirst({
					where: {
						watchRuleId: rule.id,
						objectKey: rule.objectKey,
						...watchMeasurementReservation,
					},
					select: { id: true },
				}))
			) {
				throw new DeferredWatchAdmission();
			}
			if (await watchOutputConflict(tx, objectId, watchOutputPrefix))
				throw new WatchOutputCollision();
			const job = await tx.encodingJob.create(args);
			const { count } = await tx.watchedObject.updateMany({
				where: {
					id: objectId,
					state: "STABLE",
					encodingJobId: null,
				},
				data: { state: "SUBMITTED", encodingJobId: job.id, watchOutputPrefix },
			});
			if (count !== 1) throw new DeferredWatchAdmission();
			return job;
		},
		{ isolationLevel: "ReadCommitted" },
	);
	if (!linked) throw new DeferredWatchAdmission();
	return linked;
}

/**
 * Reserve one object while holding the rule row, then release the transaction
 * before plan submission. Unlinked SUBMITTED rows already occupy a slot.
 */
export async function claimStableWatchObjects(
	prisma: AppPrismaClient,
	ruleId: string,
): Promise<{ id: string; objectKey: string; updatedAt: Date }[]> {
	return prisma.$transaction(
		async (tx) => {
			const [rule] = await tx.$queryRaw<
				{ id: string; maxConcurrentJobs: number }[]
			>`
			SELECT id, "maxConcurrentJobs" FROM "WatchRule"
			WHERE id = ${ruleId}::uuid AND "triggerMode" = 'POLL' AND enabled
			FOR UPDATE`;
			if (!rule) return [];
			const active = activeReservations(ruleId);
			const inFlight = await tx.watchedObject.findMany({
				where: active,
				select: { objectKey: true },
				take: rule.maxConcurrentJobs,
			});
			const budget = Math.max(0, rule.maxConcurrentJobs - inFlight.length);
			if (budget === 0) return [];
			const measuring = await measuringKeys(tx, ruleId);
			const stable = await tx.watchedObject.findMany({
				// Exclude occupied keys before limiting so an upload waiting on
				// manifest delivery cannot starve unrelated keys behind it.
				where: {
					watchRuleId: ruleId,
					state: "STABLE",
					objectKey: {
						notIn: [...inFlight, ...measuring].map((row) => row.objectKey),
					},
				},
				orderBy: WATCH_OBJECT_ORDER,
				take: budget,
				select: { id: true, objectKey: true, updatedAt: true },
			});
			for (const object of stable) {
				if (isManagedEditingObjectKey(object.objectKey)) {
					// Old observations and explicit re-arms follow the same permanent exclusion.
					await tx.watchedObject.updateMany({
						where: { id: object.id, state: "STABLE" },
						data: { state: "SKIPPED", error: RESERVED_EDITING_OUTPUT_REASON },
					});
					continue;
				}
				const updatedAt = nextPollStamp(object.updatedAt);
				const { count } = await tx.watchedObject.updateMany({
					where: {
						id: object.id,
						state: "STABLE",
						updatedAt: object.updatedAt,
					},
					data: { state: "SUBMITTED", updatedAt },
				});
				if (count === 1) return [{ ...object, updatedAt }];
			}
			return [];
		},
		{ isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 5_000 },
	);
}

export function createWatchSweep(deps: WatchSweepDeps) {
	// HEAD never holds a transaction open. At commit, compare both the
	// receipt and the rule/credential read before listing. A newer sighting
	// or a concurrent edit wins, even if HEAD reported a missing object.
	async function retirePollSightings(
		rule: WatchRuleWithTemplate,
		rows: {
			id: string;
			objectKey: string;
			updatedAt: Date;
			stableCount: number;
		}[],
		head: HeadWatchObject,
	) {
		const checked = await Promise.all(
			rows.map(async (row) => {
				const reason = await confirmRetiredSighting(
					deps.prisma,
					rule,
					row,
					head,
				);
				return { row, reason };
			}),
		);
		for (const { row, reason } of checked) {
			await deps.prisma.watchedObject.updateMany({
				where: {
					id: row.id,
					watchRuleId: rule.id,
					state: "SEEN",
					encodingJobId: null,
					updatedAt: row.updatedAt,
					stableCount: row.stableCount,
					watchRule: {
						is: {
							triggerMode: "POLL",
							enabled: true,
							updatedAt: rule.updatedAt,
							credential: { is: { updatedAt: rule.credential.updatedAt } },
						},
					},
				},
				data: {
					updatedAt: nextPollStamp(row.updatedAt),
					...(reason && { state: "SKIPPED" as const, error: reason }),
				},
			});
		}
	}

	/** List + upsert + stability advance for ONE rule. */
	async function scan(
		rule: WatchRuleWithTemplate,
	): Promise<{ seen: number; nextCursor: string | null }> {
		if (rule.credential.provider === "AZURE_BLOB" && !rule.azureAccountName)
			throw new WatchStorageConfigurationError(
				"Azure watch rule has no bound account",
			);
		// Snapshot only pre-existing, unlinked automatic sightings. Skip
		// reconciliation entirely on partial/failed listings. Rotate a small
		// oldest-first batch so one inaccessible key cannot starve the rest.
		const pending = new Map(
			(deps.headObject
				? await deps.prisma.watchedObject.findMany({
						where: {
							watchRuleId: rule.id,
							state: "SEEN",
							encodingJobId: null,
							NOT: { contentId: { contains: "#rearm-" } },
						},
						select: {
							id: true,
							objectKey: true,
							updatedAt: true,
							stableCount: true,
						},
						orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
						take: POLL_RECHECK_BATCH,
					})
				: []
			).map((row) => [row.id, row]),
		);
		let cursor = rule.scanCursor ?? undefined;
		let seen = 0;
		for (let page = 0; page < MAX_PAGES_PER_SWEEP; page++) {
			const result = await deps.listPage(
				{
					credentialId: rule.credentialId,
					bucket: rule.bucket,
					prefix: rule.prefix,
					...(rule.azureAccountName
						? {
								source: {
									provider: "AZURE_BLOB",
									accountName: rule.azureAccountName,
								} as const,
							}
						: {}),
				},
				cursor,
			);
			for (const object of result.objects) {
				// Independent of credential identity and of when this rule was registered.
				if (isManagedEditingObjectKey(object.key)) continue;
				seen += 1;
				const contentId = contentIdOf(object);
				const extension = watchObjectExtension(object.key);
				const allowed =
					rule.extensions.length === 0 || rule.extensions.includes(extension);
				const existing = await deps.prisma.watchedObject.findUnique({
					where: {
						watchRuleId_objectKey_contentId: {
							watchRuleId: rule.id,
							objectKey: object.key,
							contentId,
						},
					},
					select: { id: true, state: true, stableCount: true, updatedAt: true },
				});
				if (!existing) {
					try {
						await deps.prisma.watchedObject.create({
							data: {
								watchRuleId: rule.id,
								objectKey: object.key,
								contentId,
								state: allowed ? "SEEN" : "SKIPPED",
								size: BigInt(object.size),
								mtimeMs: object.lastModified
									? Date.parse(object.lastModified)
									: null,
								stableCount: 1,
							},
						});
					} catch (err) {
						// Another worker inserted the same sighting first —
						// exactly the state we wanted (#14 precedent).
						if (!isP2002(err)) {
							throw err;
						}
					}
					continue;
				}
				pending.delete(existing.id);
				if (existing.state !== "SEEN") {
					continue; // SKIPPED/STABLE/SUBMITTED/ERROR rows don't re-count
				}
				// Same contentId sighted again: one more stability tick. The
				// guarded update makes double-counting a lost race, not a bug.
				const nextCount = existing.stableCount + 1;
				await deps.prisma.watchedObject.updateMany({
					where: {
						id: existing.id,
						state: "SEEN",
						updatedAt: existing.updatedAt,
						stableCount: existing.stableCount,
					},
					data: {
						updatedAt: nextPollStamp(existing.updatedAt),
						stableCount: nextCount,
						...(nextCount >= rule.stabilityChecks
							? { state: "STABLE" as const }
							: {}),
					},
				});
			}
			cursor = result.nextCursor;
			if (!cursor) {
				if (deps.headObject && pending.size)
					await retirePollSightings(
						rule,
						[...pending.values()],
						deps.headObject,
					);
				return { seen, nextCursor: null };
			}
		}
		// Bounded pages exhausted with more to go: SAY so via the cursor
		// (searchObjects honesty rule) — the next sweep resumes here.
		return { seen, nextCursor: cursor ?? null };
	}

	async function nextEventObject(
		rule: WatchRuleWithTemplate,
		deferredKeys: string[],
	) {
		const active = await deps.prisma.watchedObject.findMany({
			where: activeReservations(rule.id),
			select: { objectKey: true },
		});
		if (active.length >= rule.maxConcurrentJobs) return null;
		const measuring = await measuringKeys(deps.prisma, rule.id);
		const reserved = [...active, ...measuring].map(
			({ objectKey }) => objectKey,
		);
		return await deps.prisma.watchedObject.findFirst({
			where: {
				watchRuleId: rule.id,
				state: "STABLE",
				// A blocked upload of one key must not hide other eligible keys.
				encodingJobId: null,
				objectKey: { notIn: [...reserved, ...deferredKeys] },
			},
			// Revisit older untouched receipts first, across workers and restarts.
			orderBy: [{ updatedAt: "asc" }, ...WATCH_OBJECT_ORDER],
			select: {
				id: true,
				objectKey: true,
				size: true,
				s3Event: true,
				acceptedConfigRevision: true,
				acceptedEventTime: true,
				updatedAt: true,
			},
		});
	}

	async function finishUnsubmittedObject(
		rule: WatchRuleWithTemplate,
		object: { id: string; objectKey: string; updatedAt: Date },
		failure: { state: "ERROR" | "SKIPPED"; reason: string },
	): Promise<number> {
		const error = redactSecrets(failure.reason);
		if (rule.configRevision !== undefined) {
			const result = await deps.prisma.$transaction((tx) =>
				finishChecked(
					tx,
					{
						id: rule.id,
						triggerMode: rule.triggerMode,
						presetId: rule.presetId,
						presetRevision: rule.preset.revision,
						configRevision: rule.configRevision,
					},
					object,
					{ state: failure.state, error },
				),
			);
			if (result.action === "reload" && rule.awsManagedEventRouting)
				throw new ReloadWatchPlan();
			if (
				!result.count ||
				result.action === "reload" ||
				(result.action !== "hold" && failure.state !== "ERROR")
			)
				return 0;
			await notifyWatchError(
				rule.id,
				object.objectKey,
				result.action === "hold" ? holdUpdate.error : error,
			);
			return 1;
		}
		const { count } = await deps.prisma.watchedObject.updateMany({
			where: {
				id: object.id,
				state: rule.triggerMode !== "POLL" ? "STABLE" : "SUBMITTED",
				encodingJobId: null,
				...(rule.triggerMode === "POLL" && { updatedAt: object.updatedAt }),
			},
			data: { state: failure.state, error },
		});
		if (count !== 1 || failure.state !== "ERROR") return 0;
		await notifyWatchError(rule.id, object.objectKey, error);
		return 1;
	}

	async function notifyWatchError(
		watchFolderId: string,
		objectPath: string,
		error: string,
	) {
		await deps.emitEvent?.({
			kind: "WATCH_ERROR",
			watchFolderId,
			objectPath,
			error,
			path: "/settings/watch-folders",
		});
	}

	async function notifyPollSubmission(
		watchFolderId: string,
		objectPath: string,
		jobId: string,
	) {
		await deps.emitEvent?.({
			kind: "WATCH_SUBMITTED",
			watchFolderId,
			objectPath,
			jobId,
			path: `/vod/jobs/${jobId}`,
		});
	}

	async function prepareHandoff(
		ruleId: string,
		objectId: string,
		objectKey: string,
		jobId: string,
		verifySource = true,
	): Promise<"READY" | "OWNED" | "FAILED"> {
		const state = await deps.watchQueueState?.(jobId, 0);
		if (state === "ACTIVE") return "OWNED";
		const terminal = state === "TERMINAL";
		// Never dispatch an unversioned path using a stale receipt. A
		// transient read throws and leaves the linked QUEUED attempt intact.
		const failure = terminal
			? TERMINAL_HANDOFF_ERROR
			: verifySource
				? await verifyLinkedWatchSource(
						deps.prisma,
						jobId,
						0,
						deps.headObject,
						objectId,
					)
				: null;
		if (failure) {
			const result = await failUnclaimedHandoff(
				deps.prisma,
				jobId,
				objectId,
				terminal ? "TERMINAL" : "SOURCE",
				failure,
			);
			if (result === "failed") {
				await notifyWatchError(ruleId, objectKey, failure);
				return "FAILED";
			}
			return "OWNED";
		}
		return "READY";
	}

	async function handoffLinkedJob(
		ruleId: string,
		objectKey: string,
		jobId: string,
	) {
		// A consumer can finish immediately after enqueueing. Record the
		// notification first, while the QUEUED row is still recoverable.
		await deps.emitEvent?.(
			{
				kind: "WATCH_SUBMITTED",
				watchFolderId: ruleId,
				objectPath: objectKey,
				jobId,
				path: `/vod/jobs/${jobId}`,
			},
			undefined,
			{ requireEnqueue: true },
		);
		// The consumer, a cancellation or /retry may have advanced the
		// attempt while the notification was in flight. Never recover a
		// later generation using the original BullMQ ID.
		if (
			deps.enqueueEventJob &&
			(await deps.prisma.watchedObject.findFirst({
				where: {
					watchRuleId: ruleId,
					encodingJobId: jobId,
					...LINKED_QUEUED_WATCH_OBJECT,
				},
				select: { id: true },
			}))
		)
			await deps.enqueueEventJob(jobId);
	}

	async function submitStable(
		rule: WatchRuleWithTemplate,
	): Promise<{ submitted: number; errors: number }> {
		let submitted = 0;
		let errors = 0;
		const eventMode = rule.triggerMode !== "POLL";
		const azureOutputAccounts = await watchAzureOutputAccounts(
			deps.prisma,
			rule.preset.body,
		);
		if (
			rule.outputCredentialId &&
			rule.outputAzureAccountName &&
			rule.outputCredential
		) {
			const account = (
				rule.outputCredential.config as { accountName?: unknown }
			)?.accountName;
			if (typeof account === "string")
				azureOutputAccounts.set(rule.outputCredentialId, account);
		}
		const templateIssues = watchSelfIntersectionIssues(rule.preset.body, {
			...rule,
			azureOutputAccounts,
		});
		const deferredKeys: string[] = [];
		let firstFailure: unknown;
		for (
			let attempt = 0;
			attempt < rule.maxConcurrentJobs + deferredKeys.length;
			attempt++
		) {
			const candidate = eventMode
				? await nextEventObject(rule, deferredKeys)
				: null;
			const object = eventMode
				? candidate
				: (await claimStableWatchObjects(deps.prisma, rule.id))[0];
			if (!object) break;
			if (isManagedEditingObjectKey(object.objectKey)) {
				await finishUnsubmittedObject(rule, object, {
					state: "SKIPPED",
					reason: RESERVED_EDITING_OUTPUT_REASON,
				});
				continue;
			}
			const instantiated = instantiateWatchPlan({
				presetBody: rule.preset.body,
				objectKey: object.objectKey,
				rule: {
					name: rule.name,
					bucket: rule.bucket,
					prefix: rule.prefix,
					credentialId: rule.credentialId,
					outputPrefixTemplate: rule.outputPrefixTemplate,
					labels: rule.labels,
					credentialProvider: rule.credential.provider,
					outputCredentialId: rule.outputCredentialId,
					outputBucket: rule.outputBucket,
					outputCredential: rule.outputCredential,
					outputBasePrefix: rule.outputBasePrefix,
					outputAzureAccountName: rule.outputAzureAccountName,
					azureAccountName: rule.azureAccountName,
					azureOutputAccounts,
				},
				now: deps.now(),
				uuid: deps.uuid(),
			});
			if (!instantiated.ok || templateIssues.length > 0) {
				const issues = instantiated.ok ? templateIssues : instantiated.issues;
				errors += await finishUnsubmittedObject(rule, object, {
					state: "ERROR",
					reason: issues.map((issue) => issue.message).join("; "),
				});
				continue;
			}
			if (candidate) {
				// HEAD does not reserve capacity. Leave transient failures in the
				// durable STABLE inbox so the wake pump can retry them.
				let verification: Awaited<ReturnType<typeof verifyEventCandidate>>;
				try {
					verification = await verifyEventCandidate(
						rule,
						candidate,
						deps.headObject,
					);
				} catch (error) {
					// Verification has not reserved a slot. Rotate only the
					// exact unclaimed receipt we read. Another worker may have
					// admitted it while the provider request was outstanding.
					await deps.prisma.watchedObject.updateMany({
						where: {
							id: candidate.id,
							watchRuleId: rule.id,
							state: "STABLE",
							encodingJobId: null,
							updatedAt: candidate.updatedAt,
						},
						data: {
							updatedAt: new Date(
								Math.max(
									candidate.updatedAt.getTime() + 1,
									deps.now().getTime(),
								),
							),
						},
					});
					if (!deferredKeys.length) firstFailure = error;
					deferredKeys.push(candidate.objectKey);
					if (deferredKeys.length >= MAX_DEFERRED_EVENT_KEYS) break;
					continue;
				}
				if (verification) {
					errors += await finishUnsubmittedObject(rule, object, verification);
					continue;
				}
			}
			try {
				const provenance = {
					presetId: rule.presetId,
					presetRevision: rule.preset.revision,
				};
				const outcome = await deps.submitPlan(
					instantiated.plan,
					provenance,
					object.id,
					eventMode ? "EVENT" : "POLL",
					{
						...provenance,
						...(rule.configRevision !== undefined && {
							configRevision: rule.configRevision,
						}),
						...(!eventMode && { pollClaimedAt: object.updatedAt }),
						outputPrefixTemplate: rule.outputPrefixTemplate,
						prefix: instantiated.outputPrefix,
					},
				);
				if (!outcome.ok) {
					// Keep actionable validation diagnostics within the notification
					// payload budget shared by watch errors.
					const issues = (outcome.issues ?? []).filter(
						(i) => i.level === "error",
					);
					const shown = issues.slice(0, 5).map((i) => i.message);
					const reason = issues.length
						? `${outcome.message}: ${shown.join("; ")}${issues.length > shown.length ? ` …and ${issues.length - shown.length} more` : ""}`
						: outcome.message;
					errors += await finishUnsubmittedObject(rule, object, {
						state: "ERROR",
						reason,
					});
					continue;
				}
				if (deps.enqueueEventJob) {
					const handoff = await prepareHandoff(
						rule.id,
						object.id,
						object.objectKey,
						outcome.id,
						!eventMode,
					);
					if (handoff === "FAILED") {
						errors++;
						continue;
					}
					if (handoff === "OWNED") continue;
				}
				if (eventMode) {
					await handoffLinkedJob(rule.id, object.objectKey, outcome.id);
				} else {
					if (deps.enqueueEventJob) {
						const current = await deps.prisma.watchedObject.findFirst({
							where: {
								id: object.id,
								encodingJobId: outcome.id,
								...LINKED_QUEUED_WATCH_OBJECT,
							},
							select: { id: true },
						});
						if (!current) continue;
						try {
							await deps.enqueueEventJob(outcome.id);
						} catch (error) {
							if (
								(await markWatchEnqueueFailed(
									deps.prisma,
									outcome.id,
									object.id,
								)) !== "retained"
							)
								throw error;
						}
					}
					await notifyPollSubmission(rule.id, object.objectKey, outcome.id);
				}
				submitted += 1;
			} catch (err) {
				if (err instanceof ReloadWatchPlan) throw err;
				if (err instanceof DeferredWatchAdmission) break;
				if (err instanceof WatchOutputCollision) {
					errors += await finishUnsubmittedObject(rule, object, {
						state: "ERROR",
						reason: err.message,
					});
					continue;
				}
				// Event errors leave either a STABLE receipt or a linked QUEUED
				// job. Retry from that committed state without changing it here.
				if (eventMode) throw err;
				if (
					err instanceof ConfirmedPollEnqueueFailure &&
					err.objectId === object.id
				) {
					await notifyWatchError(rule.id, object.objectKey, err.message);
					errors++;
					continue;
				}
				// A POLL failure is safe to release only before commit. This
				// conditional write cannot release a linked job, even when the
				// database lost its COMMIT or rollback acknowledgement.
				const recorded = await finishUnsubmittedObject(rule, object, {
					state: "ERROR",
					reason: err instanceof Error ? err.message : String(err),
				});
				if (!recorded) throw err;
				errors += recorded;
			}
		}
		// Keep the wake pump's failure signal even if a different key succeeded.
		if (deferredKeys.length) throw firstFailure;
		return { submitted, errors };
	}

	async function processEventRule(ruleId: string) {
		for (let reload = 0; ; reload++) {
			try {
				const rule = await deps.prisma.watchRule.findFirst({
					where: { id: ruleId, triggerMode: { not: "POLL" } },
					include: WATCH_RULE_INCLUDE,
				});
				if (!rule) return;
				const interrupted: unknown[] = [];
				if (deps.enqueueEventJob) {
					const pendingJobs = await deps.prisma.watchedObject.findMany({
						where: { watchRuleId: ruleId, ...LINKED_QUEUED_WATCH_OBJECT },
						select: { id: true, encodingJobId: true, objectKey: true },
					});
					for (const { id, encodingJobId, objectKey } of pendingJobs) {
						if (!encodingJobId) continue;
						try {
							if (
								(await prepareHandoff(ruleId, id, objectKey, encodingJobId)) !==
								"READY"
							)
								continue;
						} catch (error) {
							// The linked job keeps its reservation. Its source check
							// must not strand unrelated keys in other available slots.
							interrupted.push(error);
							continue;
						}
						await handoffLinkedJob(ruleId, objectKey, encodingJobId);
					}
				}
				const result = rule.eventEnabled ? await submitStable(rule) : undefined;
				if (interrupted.length) throw interrupted[0];
				return result;
			} catch (error) {
				if (!(error instanceof ReloadWatchPlan) || reload >= 2) throw error;
			}
		}
	}

	async function recoverEventRules() {
		const rules = await deps.prisma.watchRule.findMany({
			where: {
				triggerMode: { not: "POLL" },
				OR: [
					{ eventEnabled: true, objects: { some: { state: "STABLE" } } },
					{ objects: { some: LINKED_QUEUED_WATCH_OBJECT } },
				],
			},
			select: { id: true },
		});
		const failures: unknown[] = [];
		for (const rule of rules) {
			try {
				await processEventRule(rule.id);
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length > 0)
			throw new AggregateError(failures, "Watch event recovery failed");
	}

	// A producer can die after committing the link. Even event jobs can
	// fail in Redis before the consumer reaches the database, with no new
	// notification. Reconcile both modes even when new uploads are disabled.
	async function recoverWatchHandoffs(now: Date) {
		if (!deps.enqueueEventJob || !deps.watchQueueState) return 0;
		const eligible = LINKED_QUEUED_WATCH_OBJECT;
		const cutoff = new Date(now.getTime() - HANDOFF_RETRY_MS);
		const deadline = performance.now() + HANDOFF_RETRY_MS;
		const pending = await deps.prisma.watchedObject.findMany({
			where: {
				OR: [eligible, interruptedWatchHandoff(now, !!deps.stopRemoteDeps)],
				updatedAt: { lte: cutoff },
			},
			orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
			take: HANDOFF_BATCH,
			select: {
				id: true,
				updatedAt: true,
				watchRuleId: true,
				watchRule: { select: { triggerMode: true } },
				state: true,
				encodingJob: { select: handoffSnapshot },
				objectKey: true,
				encodingJobId: true,
			},
		});
		let errors = 0;
		for (const {
			id,
			updatedAt,
			watchRuleId,
			watchRule,
			state,
			encodingJob,
			objectKey,
			encodingJobId,
		} of pending) {
			// A slow storage provider cannot consume an entire backlog's
			// worth of HEAD timeouts in one tenant tick. Claimed rows rotate.
			if (performance.now() >= deadline) break;
			if (
				!encodingJobId ||
				!encodingJob ||
				(state !== "ERROR" && state !== "SUBMITTED")
			)
				continue;
			try {
				// Advance even ordinary backlog so an old queue entry cannot
				// starve later jobs. Recheck the same generation before any write.
				const initial =
					encodingJob.status === "QUEUED" &&
					encodingJob.queueGeneration === 0 &&
					!encodingJob.attemptClaimedAt;
				const { count } = await deps.prisma.watchedObject.updateMany({
					where: {
						id,
						updatedAt,
						state,
						encodingJobId,
						encodingJob: {
							is: {
								watchContinuationId: null,
								remoteStopRequestedAt: null,
								fileQcPublicationPhase: null,
								...encodingJob,
							},
						},
					},
					data: { updatedAt: now },
				});
				if (count !== 1) continue;
				if (!initial) {
					const failure = await recoverInterruptedHandoff(
						deps.prisma,
						{ id, state, watchRuleId, encodingJobId, updatedAt: now },
						encodingJob,
						cutoff,
						deps.watchQueueState,
					);
					if (failure) {
						errors++;
						if (encodingJob.status === "RUNNING" && deps.stopRemoteDeps) {
							// Only the owner of the committed ERROR may reconcile remote
							// resources. A concurrent retry competes with STOP on that row.
							try {
								await stopRemoteEncodingsFor(
									deps.stopRemoteDeps(),
									encodingJobId,
									{
										unattendedOnly: true,
										queueGeneration: encodingJob.queueGeneration,
									},
								);
							} catch {
								// The periodic orphan cleanup can revisit ERROR attempts.
								console.error(
									"[watch] Could not check the interrupted encoding. Remote cleanup is pending.",
								);
							}
						}
						await notifyWatchError(watchRuleId, objectKey, failure);
					}
					continue;
				}
				const ready = await prepareHandoff(
					watchRuleId,
					id,
					objectKey,
					encodingJobId,
				);
				if (ready !== "READY") {
					if (ready === "FAILED") errors++;
					continue;
				}
				// The consumer or a manual retry may have acted during the
				// Redis read. Only this same still-unclaimed attempt can replay.
				const pendingAttempt = await deps.prisma.watchedObject.findFirst({
					where: { ...eligible, id, encodingJobId, updatedAt: now },
					select: { id: true },
				});
				if (!pendingAttempt) continue;
				if (watchRule.triggerMode === "POLL") {
					await deps.enqueueEventJob(encodingJobId);
					await notifyPollSubmission(watchRuleId, objectKey, encodingJobId);
				} else {
					await handoffLinkedJob(watchRuleId, objectKey, encodingJobId);
				}
			} catch {
				// Leave the link intact and continue with independent receipts.
				errors++;
			}
		}
		return errors;
	}

	async function runOnce(): Promise<WatchSweepStats> {
		const stats: WatchSweepStats = {
			rulesSwept: 0,
			seen: 0,
			submitted: 0,
			errors: 0,
		};
		const now = deps.now();
		stats.errors += await recoverWatchHandoffs(now);
		// review-87b I-2 reaper: lost claims (worker died between claim and
		// submit) surface as ERROR after LOST_CLAIM_REAP_MS. Global — a rule
		// disabled after the crash must still surface its stranded row. The
		// per-row CAS keeps a concurrent reaper from double-emitting.
		const lostClaims = await deps.prisma.watchedObject.findMany({
			where: {
				state: "SUBMITTED",
				encodingJobId: null,
				updatedAt: { lt: new Date(now.getTime() - LOST_CLAIM_REAP_MS) },
			},
			select: { id: true, watchRuleId: true, objectKey: true, updatedAt: true },
		});
		for (const lost of lostClaims) {
			const { count } = await deps.prisma.watchedObject.updateMany({
				// The same ID may already have been released and claimed again.
				where: {
					id: lost.id,
					state: "SUBMITTED",
					encodingJobId: null,
					updatedAt: lost.updatedAt,
				},
				data: {
					state: "ERROR",
					error:
						"Claimed but never submitted — the worker likely died mid-claim. Not auto-retried (the encoding may exist unlinked); use Re-encode after checking the jobs list.",
				},
			});
			if (count === 1) {
				stats.errors += 1;
				await notifyWatchError(
					lost.watchRuleId,
					lost.objectKey,
					"claimed but never submitted (lost claim reaped)",
				);
			}
		}
		const rules = await deps.prisma.watchRule.findMany({
			where: { enabled: true, triggerMode: "POLL" },
			include: WATCH_RULE_INCLUDE,
		});
		for (const rule of rules) {
			// Due check incl. exponential backoff: a failing rule waits
			// interval × 2^errorStreak (capped 15 min); a healthy one polls at
			// its own pollIntervalSec (floor 60s — C6 politeness).
			const baseMs = Math.max(60, rule.pollIntervalSec) * 1000;
			const waitMs =
				rule.errorStreak > 0
					? Math.min(
							baseMs * 2 ** Math.min(rule.errorStreak, 10),
							BACKOFF_CAP_MS,
						)
					: baseMs;
			const dueAt = rule.lastSweepAt ? rule.lastSweepAt.getTime() + waitMs : 0;
			if (now.getTime() < dueAt) {
				continue;
			}
			stats.rulesSwept += 1;
			try {
				const scanResult = await scan(rule);
				stats.seen += scanResult.seen;
				const submitResult = await submitStable(rule);
				stats.submitted += submitResult.submitted;
				stats.errors += submitResult.errors;
				await deps.prisma.watchRule.update({
					where: { id: rule.id },
					data: {
						lastSweepAt: now,
						scanCursor: scanResult.nextCursor,
						lastError: null,
						errorStreak: 0,
					},
				});
			} catch (err) {
				// Credential/list failure: record, back off THIS rule only.
				stats.errors += 1;
				await deps.prisma.watchRule
					.update({
						where: { id: rule.id },
						data: {
							lastSweepAt: now,
							lastError: redactSecrets(
								err instanceof Error ? err.message : String(err),
							),
							errorStreak: { increment: 1 },
						},
					})
					.catch(() => {});
			}
		}
		return stats;
	}

	return Object.assign(runOnce, { processEventRule, recoverEventRules });
}

/** Prisma Json → unknown without a cast chain at the call site. */
export type WatchRulePresetBody = Prisma.JsonValue;
