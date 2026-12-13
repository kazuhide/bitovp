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
	type Prisma,
	watchAzureOutputAccounts,
} from "@bitovp/db";
import type { EmitProductEvent } from "../notify/emitter";
import {
	type HeadWatchObject,
	verifyWatchObject,
	type WatchSource,
	WatchStorageConfigurationError,
} from "./event-identity";

/**
 * Watch-folder sweep . LISTS the customer's own
 * bucket — never writes a byte to it; processed-state lives in OUR rows.
 *
 * Multi-worker safety is layered: the SEEN→STABLE→SUBMITTED transitions
 * are status-guarded updateMany claims. A rule-row lock serializes capacity
 * reservations across workers, and the (rule, key, contentId)
 * unique index makes the racing-insert loser's P2002 a no-op (#14
 * precedent). A rule's failures back off exponentially (cap 15 min) and
 * never affect other rules.
 */

const MAX_PAGES_PER_SWEEP = 5;
const BACKOFF_CAP_MS = 15 * 60_000;
/**
 * review-87b I-2: a worker that dies between the claim and the submit
 * leaves SUBMITTED ∧ encodingJobId NULL forever — unretried, unsurfaced,
 * and keeps a capacity reservation. After this window such rows are swept to
 * ERROR (visible, re-armable). NOT back to STABLE: the crash may have
 * landed AFTER the job row was created but BEFORE the link write, and an
 * auto-retry there is a second paid encoding. At-most-once wins.
 */
const LOST_CLAIM_REAP_MS = 15 * 60_000;
const RESERVED_EDITING_OUTPUT_REASON =
	"The bitovp-editing namespace is reserved for Content Library output and is never encoded automatically.";

export type WatchListedObject = {
	key: string;
	size: number;
	lastModified?: string;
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
	/** Wake durable handoff recovery without waiting for the next reconnect. */
	requestPollRecovery?(ruleId: string): void;
	/** The create callback commits the job and its object link together,
	 * before attempting any queue handoff. */
	submitPlan(
		plan: unknown,
		provenance: { presetId: string; presetRevision: number },
		objectId: string,
		mode: "POLL" | "EVENT",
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
	preset: { select: { body: true, revision: true } },
	credential: { select: { provider: true } },
} satisfies Prisma.WatchRuleInclude;
type WatchRuleWithTemplate = Prisma.WatchRuleGetPayload<{
	include: typeof WATCH_RULE_INCLUDE;
}>;

function activeReservations(ruleId: string): Prisma.WatchedObjectWhereInput {
	return {
		watchRuleId: ruleId,
		state: "SUBMITTED",
		OR: [
			{ encodingJobId: null },
			{ encodingJob: { is: { status: { in: ["QUEUED", "RUNNING"] } } } },
		],
	};
}

const WATCH_OBJECT_ORDER = [
	{ createdAt: "asc" },
	{ id: "asc" },
] satisfies Prisma.WatchedObjectOrderByWithRelationInput[];

const LINKED_QUEUED_WATCH_OBJECT = {
	state: "SUBMITTED",
	encodingJob: {
		is: { status: "QUEUED", queueGeneration: 0, attemptClaimedAt: null },
	},
} satisfies Prisma.WatchedObjectWhereInput;

class DeferredWatchAdmission extends Error {
	constructor() {
		super("The watch-folder claim is no longer active");
	}
}

/** Only polling submits directly. An event already has a durable link and
 * uses its separate recovery handoff. The link is already committed for
 * both modes. Neither a failed rollback nor a failed lookup can detach it. */
export async function markWatchEnqueueFailed(
	prisma: AppPrismaClient,
	id: string,
): Promise<"retained" | undefined> {
	const { count } = await prisma.encodingJob.updateMany({
		where: { id, status: "QUEUED", queueGeneration: 0, attemptClaimedAt: null },
		data: { status: "ERROR", error: "Enqueue failed — retry the job" },
	});
	if (
		!count &&
		(await prisma.encodingJob.findUnique({
			where: { id },
			select: { id: true },
		}))
	)
		return "retained";
}

export async function createWatchEncodingJob(
	prisma: AppPrismaClient,
	data: Prisma.EncodingJobUncheckedCreateInput,
	objectId: string,
	mode: "POLL" | "EVENT",
) {
	const args = { data, select: { id: true } } as const;
	return prisma.$transaction(async (tx) => {
		if (mode === "POLL") {
			// The claim already consumes capacity. If the reaper won or this
			// reservation was consumed, roll back creation before reaching Redis.
			const job = await tx.encodingJob.create(args);
			const { count } = await tx.watchedObject.updateMany({
				where: {
					id: objectId,
					state: "SUBMITTED",
					encodingJobId: null,
					watchRule: { is: { triggerMode: "POLL" } },
				},
				data: { encodingJobId: job.id },
			});
			if (count !== 1) throw new DeferredWatchAdmission();
			return job;
		}
		// Reserve capacity, create and link atomically. A process death
		// before commit leaves the verified receipt STABLE for recovery.
		const [rule] = await tx.$queryRaw<
			{ id: string; maxConcurrentJobs: number; objectKey: string }[]
		>`
			SELECT rule.id, rule."maxConcurrentJobs", object."objectKey"
			FROM "WatchRule" AS rule
			JOIN "WatchedObject" AS object ON object."watchRuleId" = rule.id
				AND object."organizationId" = rule."organizationId"
			WHERE object.id = ${objectId}::uuid AND object.state = 'STABLE'
				AND object."encodingJobId" IS NULL
				AND rule."triggerMode" <> 'POLL' AND rule."eventEnabled"
			FOR UPDATE OF rule`;
		if (!rule) throw new DeferredWatchAdmission();
		const active = activeReservations(rule.id);
		const inFlight = await tx.watchedObject.findMany({
			where: active,
			select: { objectKey: true },
		});
		if (
			inFlight.length >= rule.maxConcurrentJobs ||
			inFlight.some(({ objectKey }) => objectKey === rule.objectKey)
		) {
			throw new DeferredWatchAdmission();
		}
		const job = await tx.encodingJob.create(args);
		const { count } = await tx.watchedObject.updateMany({
			where: {
				id: objectId,
				state: "STABLE",
				encodingJobId: null,
			},
			data: { state: "SUBMITTED", encodingJobId: job.id },
		});
		if (count !== 1) throw new DeferredWatchAdmission();
		return job;
	});
}

/**
 * Reserve one object while holding the rule row, then release the transaction
 * before plan submission. Unlinked SUBMITTED rows already occupy a slot.
 */
export async function claimStableWatchObjects(
	prisma: AppPrismaClient,
	ruleId: string,
): Promise<{ id: string; objectKey: string }[]> {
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
			const inFlight = await tx.watchedObject.count({ where: active });
			const budget = Math.max(0, rule.maxConcurrentJobs - inFlight);
			if (budget === 0) return [];
			const stable = await tx.watchedObject.findMany({
				where: { watchRuleId: ruleId, state: "STABLE" },
				orderBy: WATCH_OBJECT_ORDER,
				take: budget,
				select: { id: true, objectKey: true },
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
				// A re-upload of the same key waits for the earlier reservation.
				const sameKey = await tx.watchedObject.findFirst({
					where: { ...active, objectKey: object.objectKey },
					select: { id: true },
				});
				if (sameKey) continue;
				const { count } = await tx.watchedObject.updateMany({
					where: { id: object.id, state: "STABLE" },
					data: { state: "SUBMITTED" },
				});
				if (count === 1) return [object];
			}
			return [];
		},
		{ isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 5_000 },
	);
}

export function createWatchSweep(deps: WatchSweepDeps) {
	/** List + upsert + stability advance for ONE rule. */
	async function scan(
		rule: WatchRuleWithTemplate,
	): Promise<{ seen: number; nextCursor: string | null }> {
		if (rule.credential.provider === "AZURE_BLOB" && !rule.azureAccountName)
			throw new WatchStorageConfigurationError(
				"Azure watch rule has no bound account",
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
					select: { id: true, state: true, stableCount: true },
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
				if (existing.state !== "SEEN") {
					continue; // SKIPPED/STABLE/SUBMITTED/ERROR rows don't re-count
				}
				// Same contentId sighted again: one more stability tick. The
				// guarded update makes double-counting a lost race, not a bug.
				const nextCount = existing.stableCount + 1;
				await deps.prisma.watchedObject.updateMany({
					where: { id: existing.id, state: "SEEN" },
					data: {
						stableCount: nextCount,
						...(nextCount >= rule.stabilityChecks
							? { state: "STABLE" as const }
							: {}),
					},
				});
			}
			cursor = result.nextCursor;
			if (!cursor) {
				return { seen, nextCursor: null };
			}
		}
		// Bounded pages exhausted with more to go: SAY so via the cursor
		// (searchObjects honesty rule) — the next sweep resumes here.
		return { seen, nextCursor: cursor ?? null };
	}

	async function nextEventObject(rule: WatchRuleWithTemplate) {
		const active = await deps.prisma.watchedObject.findMany({
			where: activeReservations(rule.id),
			select: { objectKey: true },
		});
		if (active.length >= rule.maxConcurrentJobs) return null;
		return await deps.prisma.watchedObject.findFirst({
			where: {
				watchRuleId: rule.id,
				state: "STABLE",
				// A blocked upload of one key must not hide other eligible keys.
				objectKey: { notIn: active.map(({ objectKey }) => objectKey) },
			},
			orderBy: WATCH_OBJECT_ORDER,
			select: { id: true, objectKey: true, size: true, s3Event: true },
		});
	}

	async function verifyEventCandidate(
		rule: WatchRuleWithTemplate,
		candidate: {
			objectKey: string;
			size: bigint | null;
			s3Event: Prisma.JsonValue;
		},
	) {
		const extension = watchObjectExtension(candidate.objectKey);
		if (
			!candidate.objectKey.startsWith(rule.prefix) ||
			candidate.objectKey.endsWith("/") ||
			(rule.extensions.length > 0 && !rule.extensions.includes(extension))
		) {
			return {
				state: "SKIPPED" as const,
				reason: "The object is outside this watch rule.",
			};
		}
		return await verifyWatchObject(rule, candidate, async (source) => {
			if (
				source.provider === "AZURE_BLOB" &&
				source.accountName !== rule.azureAccountName
			)
				throw new WatchStorageConfigurationError(
					"Azure watch event no longer matches the configured account",
				);
			if (!deps.headObject)
				throw new WatchStorageConfigurationError("Storage HEAD unavailable");
			return await deps.headObject({
				source,
				credentialId: rule.credentialId,
				bucket: rule.bucket,
				key: candidate.objectKey,
			});
		});
	}

	async function finishUnsubmittedObject(
		rule: WatchRuleWithTemplate,
		object: { id: string; objectKey: string },
		failure: { state: "ERROR" | "SKIPPED"; reason: string },
	): Promise<number> {
		const error = redactSecrets(failure.reason);
		const { count } = await deps.prisma.watchedObject.updateMany({
			where: {
				id: object.id,
				state: rule.triggerMode !== "POLL" ? "STABLE" : "SUBMITTED",
				encodingJobId: null,
			},
			data: { state: failure.state, error },
		});
		if (count !== 1 || failure.state !== "ERROR") return 0;
		await deps.emitEvent?.({
			kind: "WATCH_ERROR",
			watchFolderId: rule.id,
			objectPath: object.objectKey,
			error,
			path: "/settings/watch-folders",
		});
		return 1;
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
		const templateIssues = watchSelfIntersectionIssues(rule.preset.body, {
			...rule,
			azureOutputAccounts,
		});
		for (let attempt = 0; attempt < rule.maxConcurrentJobs; attempt++) {
			const candidate = eventMode ? await nextEventObject(rule) : null;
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
				const verification = await verifyEventCandidate(rule, candidate);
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
				if (eventMode) {
					await handoffLinkedJob(rule.id, object.objectKey, outcome.id);
				} else {
					if (outcome.enqueueConfirmed === false)
						deps.requestPollRecovery?.(rule.id);
					await deps.emitEvent?.({
						kind: "WATCH_SUBMITTED",
						watchFolderId: rule.id,
						objectPath: object.objectKey,
						jobId: outcome.id,
						path: `/vod/jobs/${outcome.id}`,
					});
				}
				submitted += 1;
			} catch (err) {
				if (err instanceof DeferredWatchAdmission) break;
				// Event errors leave either a STABLE receipt or a linked QUEUED
				// job. Retry from that committed state without changing it here.
				if (eventMode) throw err;
				// A POLL failure is safe to release only before commit. This
				// conditional write cannot release a linked job, even when the
				// database lost its COMMIT or rollback acknowledgement.
				let recorded = 0;
				try {
					recorded = await finishUnsubmittedObject(rule, object, {
						state: "ERROR",
						reason: err instanceof Error ? err.message : String(err),
					});
				} finally {
					// A poll receipt sends no database notification. Wake the
					// durable handoff pump even if the conditional write failed.
					if (!recorded) deps.requestPollRecovery?.(rule.id);
				}
				if (!recorded) throw err;
				errors += recorded;
			}
		}
		return { submitted, errors };
	}

	async function processEventRule(ruleId: string) {
		const rule = await deps.prisma.watchRule.findFirst({
			where: { id: ruleId },
			include: WATCH_RULE_INCLUDE,
		});
		if (!rule) return;
		if (deps.enqueueEventJob) {
			const pendingJobs = await deps.prisma.watchedObject.findMany({
				where: { watchRuleId: ruleId, ...LINKED_QUEUED_WATCH_OBJECT },
				select: { encodingJobId: true, objectKey: true },
			});
			// jobId is stable, so recovering a handoff that already reached
			// Redis is a no-op. QUEUED rows are retained before the first add.
			for (const { encodingJobId, objectKey } of pendingJobs) {
				if (encodingJobId)
					await handoffLinkedJob(ruleId, objectKey, encodingJobId);
			}
		}
		if (rule.triggerMode !== "POLL" && rule.eventEnabled)
			return submitStable(rule);
	}

	async function recoverEventRules() {
		const rules = await deps.prisma.watchRule.findMany({
			where: {
				OR: [
					{
						triggerMode: { not: "POLL" },
						eventEnabled: true,
						objects: { some: { state: "STABLE" } },
					},
					// POLL can also lose a COMMIT or Redis reply. Redeliver
					// its original accepted job without listing or submitting.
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

	async function runOnce(): Promise<WatchSweepStats> {
		const stats: WatchSweepStats = {
			rulesSwept: 0,
			seen: 0,
			submitted: 0,
			errors: 0,
		};
		const now = deps.now();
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
			select: { id: true, watchRuleId: true, objectKey: true },
		});
		for (const lost of lostClaims) {
			const { count } = await deps.prisma.watchedObject.updateMany({
				where: { id: lost.id, state: "SUBMITTED", encodingJobId: null },
				data: {
					state: "ERROR",
					error:
						"Claimed but never submitted — the worker likely died mid-claim. Not auto-retried (the encoding may exist unlinked); use Re-encode after checking the jobs list.",
				},
			});
			if (count === 1) {
				stats.errors += 1;
				await deps.emitEvent?.({
					kind: "WATCH_ERROR",
					watchFolderId: lost.watchRuleId,
					objectPath: lost.objectKey,
					error: "claimed but never submitted (lost claim reaped)",
					path: "/settings/watch-folders",
				});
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
