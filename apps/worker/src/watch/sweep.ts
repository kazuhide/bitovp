import {
	instantiateWatchPlan,
	isManagedEditingObjectKey,
	redactSecrets,
	type SubmitOutcome,
	watchObjectExtension,
	watchSelfIntersectionIssues,
} from "@bitovp/core";
import type { AppPrismaClient, Prisma } from "@bitovp/db";
import type { EmitProductEvent } from "../notify/emitter";
import {
	type HeadWatchObject,
	verifyS3WatchObject,
	WatchStorageConfigurationError,
} from "./s3-event";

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
		rule: { credentialId: string; bucket: string; prefix: string },
		cursor: string | undefined,
	): Promise<{ objects: WatchListedObject[]; nextCursor?: string }>;
	headObject?: HeadWatchObject;
	/** Recover a linked QUEUED event job after an interrupted queue handoff. */
	requeueLinkedJob?(jobId: string): Promise<void>;
	/** Core's submitEncodingJob wrapped with worker deps (queue + egress). */
	submitPlan(
		plan: unknown,
		provenance?: { presetId: string; presetRevision: number },
		eventObjectId?: string,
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
type WatchTriggerMode = WatchRuleWithTemplate["triggerMode"];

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
	encodingJob: { is: { status: "QUEUED" } },
} satisfies Prisma.WatchedObjectWhereInput;

class PausedWatchEventRule extends Error {}

export async function createWatchEncodingJob(
	prisma: AppPrismaClient,
	data: Prisma.EncodingJobUncheckedCreateInput,
	eventObjectId?: string,
) {
	const args = { data, select: { id: true } } as const;
	if (!eventObjectId) return prisma.encodingJob.create(args);
	return prisma.$transaction(async (tx) => {
		// Order a pause and the durable admission on the same rule lock.
		// Only encodings linked before a pause can be handed off afterward.
		const [rule] = await tx.$queryRaw<{ eventEnabled: boolean }[]>`
			SELECT rule."eventEnabled" FROM "WatchRule" AS rule
			JOIN "WatchedObject" AS object ON object."watchRuleId" = rule.id
				AND object."organizationId" = rule."organizationId"
			WHERE object.id = ${eventObjectId}::uuid AND rule."triggerMode" = 'AWS_S3_EVENT'
			FOR UPDATE OF rule`;
		if (!rule?.eventEnabled) throw new PausedWatchEventRule();
		const job = await tx.encodingJob.create(args);
		const { count } = await tx.watchedObject.updateMany({
			where: {
				id: eventObjectId,
				state: "SUBMITTED",
				encodingJobId: null,
			},
			data: { encodingJobId: job.id },
		});
		if (count !== 1)
			throw new Error("S3 watch-folder claim is no longer active");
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
	expected?: { triggerMode: WatchTriggerMode; objectId?: string },
): Promise<{ id: string; objectKey: string }[]> {
	return prisma.$transaction(
		async (tx) => {
			const [rule] = await tx.$queryRaw<
				{
					id: string;
					maxConcurrentJobs: number;
					triggerMode: WatchTriggerMode;
				}[]
			>`
			SELECT id, "maxConcurrentJobs", "triggerMode" FROM "WatchRule"
			WHERE id = ${ruleId}::uuid AND (
				("triggerMode" = 'POLL' AND enabled)
				OR ("triggerMode" = 'AWS_S3_EVENT' AND "eventEnabled")
			)
			FOR UPDATE`;
			if (!rule || (expected && rule.triggerMode !== expected.triggerMode))
				return [];
			const active = activeReservations(ruleId);
			const inFlight = await tx.watchedObject.count({ where: active });
			const budget = Math.max(0, rule.maxConcurrentJobs - inFlight);
			if (budget === 0) return [];
			const stable = await tx.watchedObject.findMany({
				where: {
					watchRuleId: ruleId,
					state: "STABLE",
					...(expected?.objectId ? { id: expected.objectId } : {}),
				},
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
	async function scan(rule: {
		id: string;
		credentialId: string;
		bucket: string;
		prefix: string;
		extensions: string[];
		stabilityChecks: number;
		scanCursor: string | null;
	}): Promise<{ seen: number; nextCursor: string | null }> {
		let cursor = rule.scanCursor ?? undefined;
		let seen = 0;
		for (let page = 0; page < MAX_PAGES_PER_SWEEP; page++) {
			const result = await deps.listPage(
				{
					credentialId: rule.credentialId,
					bucket: rule.bucket,
					prefix: rule.prefix,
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

	async function nextS3EventObject(rule: WatchRuleWithTemplate) {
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
				reason: "S3 object is outside this watch rule.",
			};
		}
		return await verifyS3WatchObject(candidate, async () => {
			if (!deps.headObject)
				throw new WatchStorageConfigurationError("S3 HEAD unavailable");
			return await deps.headObject({
				credentialId: rule.credentialId,
				bucket: rule.bucket,
				key: candidate.objectKey,
			});
		});
	}

	/** Claim STABLE rows under the backpressure cap and submit each. */
	async function submitStable(
		rule: WatchRuleWithTemplate,
	): Promise<{ submitted: number; errors: number }> {
		let submitted = 0;
		let errors = 0;
		const templateIssues =
			rule.triggerMode === "AWS_S3_EVENT"
				? watchSelfIntersectionIssues(rule.preset.body, rule)
				: [];
		// Reserve just before each submission so an aborted pass leaves later
		// objects STABLE. Every reservation rechecks the current database cap.
		for (let attempt = 0; attempt < rule.maxConcurrentJobs; attempt++) {
			const candidate =
				rule.triggerMode === "AWS_S3_EVENT"
					? await nextS3EventObject(rule)
					: undefined;
			if (candidate === null) break;
			// Verify outside the DB transaction and before claiming. If S3 is
			// temporarily unavailable, retrying cannot repeat a paid submission.
			const verification =
				candidate && templateIssues.length === 0
					? await verifyEventCandidate(rule, candidate)
					: null;
			const [object] = await claimStableWatchObjects(deps.prisma, rule.id, {
				triggerMode: rule.triggerMode,
				objectId: candidate?.id,
			});
			if (!object) break;
			if (isManagedEditingObjectKey(object.objectKey)) {
				// Final admission backstop for a reservation produced before this policy.
				await deps.prisma.watchedObject.updateMany({
					where: { id: object.id, state: "SUBMITTED", encodingJobId: null },
					data: { state: "SKIPPED", error: RESERVED_EDITING_OUTPUT_REASON },
				});
				continue;
			}
			if (verification) {
				await deps.prisma.watchedObject.updateMany({
					where: { id: object.id, state: "SUBMITTED", encodingJobId: null },
					data: { state: verification.state, error: verification.reason },
				});
				if (verification.state === "ERROR") {
					errors += 1;
					await deps.emitEvent?.({
						kind: "WATCH_ERROR",
						watchFolderId: rule.id,
						objectPath: object.objectKey,
						error: verification.reason,
						path: "/settings/watch-folders",
					});
				}
				continue;
			}
			const instantiated = instantiateWatchPlan({
				presetBody: rule.preset.body,
				objectKey: object.objectKey,
				rule: {
					name: rule.name,
					bucket: rule.bucket,
					credentialId: rule.credentialId,
					outputPrefixTemplate: rule.outputPrefixTemplate,
					labels: rule.labels,
					credentialProvider: rule.credential.provider,
				},
				now: deps.now(),
				uuid: deps.uuid(),
			});
			if (!instantiated.ok || templateIssues.length > 0) {
				const issues = instantiated.ok ? templateIssues : instantiated.issues;
				errors += 1;
				await deps.prisma.watchedObject.updateMany({
					where: { id: object.id },
					data: {
						state: "ERROR",
						error: issues.map((issue) => issue.message).join("; "),
					},
				});
				await deps.emitEvent?.({
					kind: "WATCH_ERROR",
					watchFolderId: rule.id,
					objectPath: object.objectKey,
					error: issues[0]?.message ?? "instantiation failed",
					path: "/settings/watch-folders",
				});
				continue;
			}
			try {
				const provenance = {
					presetId: rule.presetId,
					presetRevision: rule.preset.revision,
				};
				const outcome =
					rule.triggerMode === "AWS_S3_EVENT"
						? await deps.submitPlan(instantiated.plan, provenance, object.id)
						: await deps.submitPlan(instantiated.plan, provenance);
				if (!outcome.ok) {
					errors += 1;
					/**
					 * The ISSUES, not just the headline (review-210 C2). A bare
					 * "Plan validation failed" is unactionable for the one
					 * submitter that has no UI in front of it — the operator sees
					 * this string in the row and in the notification, and nowhere
					 * else. The instantiation branch above already joins its
					 * issues; this branch discarded them.
					 */
					const errorIssues = (outcome.issues ?? []).filter(
						(i) => i.level === "error",
					);
					// Bounded (review-210 I5): this string is persisted AND emitted
					// as a notification, so a spec with many constraints — or a long
					// id — must not become an oversized payload that burns the
					// notify job's retries once per discovered object.
					const shown = errorIssues.slice(0, 5).map((i) => i.message);
					const detail = errorIssues.length
						? `${outcome.message}: ${shown.join("; ")}${
								errorIssues.length > shown.length
									? ` …and ${errorIssues.length - shown.length} more`
									: ""
							}`
						: outcome.message;
					const safeDetail = redactSecrets(detail);
					await deps.prisma.watchedObject.updateMany({
						where: { id: object.id },
						data: { state: "ERROR", error: safeDetail },
					});
					await deps.emitEvent?.({
						kind: "WATCH_ERROR",
						watchFolderId: rule.id,
						objectPath: object.objectKey,
						// REDACTED on the emit too (review-210 I6): the event schema
						// promises "already redacted at persist time", and this
						// string became plan-derived when the delivery refusal
						// started spelling its deviations.
						error: safeDetail,
						path: "/settings/watch-folders",
					});
					continue;
				}
				submitted += 1;
				// Event jobs link within createJob before a consumer can run them.
				if (rule.triggerMode === "POLL") {
					await deps.prisma.watchedObject.updateMany({
						where: { id: object.id },
						data: { encodingJobId: outcome.id },
					});
				}
				await deps.emitEvent?.({
					kind: "WATCH_SUBMITTED",
					watchFolderId: rule.id,
					objectPath: object.objectKey,
					jobId: outcome.id,
					path: `/vod/jobs/${outcome.id}`,
				});
			} catch (err) {
				if (err instanceof PausedWatchEventRule) {
					await deps.prisma.watchedObject.updateMany({
						where: { id: object.id, state: "SUBMITTED", encodingJobId: null },
						data: { state: "STABLE" },
					});
					break;
				}
				const error = redactSecrets(
					err instanceof Error ? err.message : String(err),
				);
				const { count } = await deps.prisma.watchedObject.updateMany({
					where: {
						id: object.id,
						...(rule.triggerMode === "AWS_S3_EVENT"
							? { state: "SUBMITTED", encodingJobId: null }
							: {}),
					},
					data: {
						state: "ERROR",
						error,
					},
				});
				// For an already linked event job, recover the queue handoff
				// through the wake pump. Never downgrade a job another worker
				// may already have received.
				if (rule.triggerMode === "AWS_S3_EVENT" && count === 0) throw err;
				errors += 1;
				await deps.emitEvent?.({
					kind: "WATCH_ERROR",
					watchFolderId: rule.id,
					objectPath: object.objectKey,
					error,
					path: "/settings/watch-folders",
				});
			}
		}
		return { submitted, errors };
	}

	async function processEventRule(ruleId: string) {
		const rule = await deps.prisma.watchRule.findFirst({
			where: { id: ruleId, triggerMode: "AWS_S3_EVENT" },
			include: WATCH_RULE_INCLUDE,
		});
		if (!rule) return;
		if (deps.requeueLinkedJob) {
			const pendingJobs = await deps.prisma.watchedObject.findMany({
				where: { watchRuleId: ruleId, ...LINKED_QUEUED_WATCH_OBJECT },
				select: { encodingJobId: true },
			});
			// jobId is stable, so recovering a handoff that already reached
			// Redis is a no-op. QUEUED rows are retained before the first add.
			for (const { encodingJobId } of pendingJobs) {
				if (encodingJobId) await deps.requeueLinkedJob(encodingJobId);
			}
		}
		if (rule.eventEnabled) return submitStable(rule);
	}

	async function recoverEventRules() {
		const rules = await deps.prisma.watchRule.findMany({
			where: {
				triggerMode: "AWS_S3_EVENT",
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
