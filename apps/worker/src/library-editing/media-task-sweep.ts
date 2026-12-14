import { createHash, randomUUID } from "node:crypto";
import {
	DEFAULT_ASR_MODEL_SHA256,
	type MediaTaskIdentity,
	mediaTaskEnvelopeSchema,
	mediaTaskResultCacheable,
} from "@bitovp/core";
import { dbSql, type LibraryMediaTask, type Prisma } from "@bitovp/db";
import {
	executeMediaTask,
	type MediaTaskExecutionDependencies,
	speechSelectionIntentFailureCode,
	trackingIntentFailureCode,
	type VerifiedMediaTask,
	verifyMediaTaskEvidence,
} from "./media-task-execution";
import {
	cpuWhisperExecutableAvailable,
	nativeGenerationComponents,
} from "./native-preflight";
import { MediaOperationError } from "./process";
import { readCudaTranscriptionRuntime } from "./transcription";

export const MEDIA_TASK_LEASE_MS = 120_000;
export const MEDIA_TASK_HEARTBEAT_MS = 5_000;
export const MEDIA_TASK_MAX_ATTEMPTS = 3;
const MEDIA_TASK_ADMISSION_DEFER_MS = 15_000;
const SEMANTIC_CANCEL_UNCONFIRMED = "LOCAL_SEMANTIC_CANCEL_UNCONFIRMED";
let activeLocalTasks = 0;
const json = (value: unknown): Prisma.InputJsonValue => {
	const serialized = JSON.stringify(value);
	if (!serialized || serialized.length > 8 * 1024 * 1024)
		throw new MediaOperationError("TASK_RESULT_LIMIT");
	return JSON.parse(serialized) as Prisma.InputJsonValue;
};
const errorCode = (error: unknown) => {
	const code =
		error && typeof error === "object" && "code" in error
			? error.code
			: undefined;
	return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(code)
		? code
		: "PRODUCTION_TASK_FAILED";
};
const cacheLock = (organizationId: string, cacheKey: string) =>
	BigInt.asIntN(
		64,
		BigInt(
			`0x${createHash("sha256").update(`media-task-cache:${organizationId}:${cacheKey}`).digest("hex").slice(0, 16)}`,
		),
	);
type Dependencies = MediaTaskExecutionDependencies & {
	now?: () => Date;
	signal?: AbortSignal;
	concurrency?: number;
	timeoutMs?: number;
	localStoryTimeoutMs?: number;
	canClaim: (
		organizationId: string,
		identity?: MediaTaskIdentity,
	) => Promise<boolean | "TARGET_WAITING" | "TARGET_RETIRED">;
};
type Claimed = {
	task: LibraryMediaTask;
	verified: VerifiedMediaTask;
	priorSemanticCleanupUnconfirmed: boolean;
};
type Candidate = Pick<LibraryMediaTask, "id" | "organizationId" | "cacheKey">;

// Missing probe data cannot exempt speech jobs from decoder or model checks.
// Keep this candidate predicate aligned with the locked check below.
const videoOnlyGeneration = dbSql`("kind" = 'GENERATE' AND EXISTS (
	SELECT 1 FROM "LibraryMediaVersion" AS m
	WHERE m."id" = "LibraryMediaTask"."mediaVersionId"
		AND m."organizationId" = "LibraryMediaTask"."organizationId"
		AND m."state" = 'READY'
		AND m."probe"->'streams' @> '[{"codec_type":"video"}]'::jsonb
		AND NOT (m."probe"->'streams' @> '[{"codec_type":"audio"}]'::jsonb)
))`;

function videoOnly(probe: unknown) {
	if (
		!probe ||
		typeof probe !== "object" ||
		!("streams" in probe) ||
		!Array.isArray(probe.streams)
	)
		return false;
	return (
		probe.streams.some((stream) => stream?.codec_type === "video") &&
		!probe.streams.some((stream) => stream?.codec_type === "audio")
	);
}

// Standalone transcription can also load a model from the environment.
// Generation uses only its injected model. Preserve CPU handling of a missing model.
function cpuTranscriptionModel(deps: Dependencies) {
	return (
		deps.model?.sha256 ??
		(process.env.WHISPER_MODEL_PATH
			? (process.env.WHISPER_MODEL_SHA256 ?? DEFAULT_ASR_MODEL_SHA256)
			: undefined)
	);
}

async function claim(
	deps: Dependencies,
	candidate: Candidate,
	now: () => Date,
	acceptsCpuAsr: boolean,
): Promise<Claimed | null> {
	return deps.prisma.$transaction(
		async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(${cacheLock(candidate.organizationId, candidate.cacheKey)})`;
			const task = await tx.libraryMediaTask.findUnique({
				where: { id: candidate.id },
			});
			if (
				!task ||
				task.organizationId !== candidate.organizationId ||
				(!task.cancelRequestedAt && task.availableAt > now()) ||
				!["PENDING", "RUNNING"].includes(task.state) ||
				(task.state === "RUNNING" &&
					(!task.leaseUntil || task.leaseUntil > now()))
			)
				return null;
			const fence = {
				id: task.id,
				organizationId: task.organizationId,
				state: task.state,
				...(task.state === "RUNNING"
					? { leaseToken: task.leaseToken, leaseUntil: { lte: now() } }
					: {}),
			};
			const stored = mediaTaskEnvelopeSchema.safeParse(task.parameters);
			const generation =
				stored.success && stored.data.input.kind === "GENERATE"
					? stored.data.input.parameters
					: undefined;
			// Reclaiming the lease cannot confirm cleanup of the former Gateway job.
			const priorSemanticCleanupUnconfirmed =
				task.state === "RUNNING" &&
				task.kind === "GENERATE" &&
				(!generation ||
					generation.policy === "LOCAL_STORY" ||
					generation.captions === "JAPANESE");
			if (task.cancelRequestedAt) {
				await tx.libraryMediaTask.updateMany({
					where: fence,
					data: {
						state: priorSemanticCleanupUnconfirmed ? "ERROR" : "CANCELED",
						phase: priorSemanticCleanupUnconfirmed
							? "CANCEL_UNCONFIRMED"
							: "CANCELED",
						error: priorSemanticCleanupUnconfirmed
							? SEMANTIC_CANCEL_UNCONFIRMED
							: null,
						finishedAt: now(),
						leaseToken: null,
						leaseUntil: null,
					},
				});
				return null;
			}
			// Recheck the stored intent under the cache lock, before admission can
			// defer or reject work belonging to a different decoder or model.
			const identity = stored.success ? stored.data.identity : undefined;
			const cudaDigest = identity?.asrCudaBinarySha256;
			if (
				cudaDigest !== undefined &&
				readCudaTranscriptionRuntime()?.binarySha256 !== cudaDigest
			)
				return null;
			const workerModel =
				task.kind === "TRANSCRIBE" && cudaDigest === undefined
					? cpuTranscriptionModel(deps)
					: deps.model?.sha256;
			const modelMismatch =
				identity !== undefined &&
				workerModel !== undefined &&
				workerModel !== identity.modelSha256;
			const cpuUnavailable = !acceptsCpuAsr && cudaDigest === undefined;
			// Local stories check configured weights even for a silent video.
			if (
				(task.kind === "TRANSCRIBE" && (cpuUnavailable || modelMismatch)) ||
				(generation?.policy === "LOCAL_STORY" && modelMismatch)
			)
				return null;
			const media = await tx.libraryMediaVersion.findUnique({
				where: { id: task.mediaVersionId },
			});
			const requiresVideoOnly =
				(cudaDigest !== undefined && !deps.model) ||
				((cpuUnavailable || modelMismatch) &&
					generation &&
					nativeGenerationComponents(generation, true).includes("ASR_RUNTIME"));
			if (
				requiresVideoOnly &&
				!(
					generation &&
					media?.state === "READY" &&
					media.organizationId === task.organizationId &&
					videoOnly(media.probe)
				)
			)
				return null;
			const admission = await deps.canClaim?.(
				task.organizationId,
				stored.success ? stored.data.identity : undefined,
			);
			const rejectIntent = async (code: string) => {
				await tx.libraryMediaTask.updateMany({
					where: fence,
					data: {
						state: "ERROR",
						phase: "FAILED",
						error: code,
						finishedAt: now(),
						leaseToken: null,
						leaseUntil: null,
					},
				});
			};
			if (admission === "TARGET_RETIRED") {
				await rejectIntent("LOCAL_SEMANTIC_TARGET_UNAVAILABLE");
				return null;
			}
			if (admission !== true) {
				await tx.libraryMediaTask.updateMany({
					where: fence,
					data: {
						availableAt: new Date(
							now().getTime() + MEDIA_TASK_ADMISSION_DEFER_MS,
						),
					},
				});
				return null;
			}
			const unsupportedSpeech = stored.success
				? speechSelectionIntentFailureCode(stored.data)
				: undefined;
			if (unsupportedSpeech) {
				await rejectIntent(unsupportedSpeech);
				return null;
			}
			if (
				media &&
				media.organizationId === task.organizationId &&
				["PENDING", "RUNNING"].includes(media.state)
			) {
				await tx.libraryMediaTask.updateMany({
					where: fence,
					data: {
						state: "PENDING",
						phase: "WAITING_FOR_MEDIA",
						availableAt: new Date(now().getTime() + 5_000),
						leaseToken: null,
						leaseUntil: null,
					},
				});
				return null;
			}
			const verified = await verifyMediaTaskEvidence(tx, task);
			const intentFailure =
				trackingIntentFailureCode(verified.envelope) ??
				speechSelectionIntentFailureCode(verified.envelope);
			if (intentFailure) {
				await rejectIntent(intentFailure);
				return null;
			}
			// A previous generated project's draft/export may have been edited since completion.
			if (task.kind !== "GENERATE" && verified.envelope.identity.mediaSha256) {
				const cached = await tx.libraryMediaTask.findFirst({
					where: {
						id: { not: task.id },
						organizationId: task.organizationId,
						kind: task.kind,
						cacheKey: task.cacheKey,
						state: "SUCCEEDED",
					},
					orderBy: { createdAt: "desc" },
				});
				if (cached && mediaTaskResultCacheable(cached.result)) {
					await tx.libraryMediaTask.updateMany({
						where: fence,
						data: {
							state: "SUCCEEDED",
							phase: "CACHED",
							result: cached.result ?? {},
							progress: json({ cachedFromTaskId: cached.id }),
							finishedAt: now(),
							leaseToken: null,
							leaseUntil: null,
						},
					});
					return null;
				}
			}
			const active = await tx.libraryMediaTask.findFirst({
				where: {
					id: { not: task.id },
					organizationId: task.organizationId,
					kind: task.kind,
					cacheKey: task.cacheKey,
					state: "RUNNING",
				},
			});
			if (active) {
				await tx.libraryMediaTask.updateMany({
					where: fence,
					data: {
						state: "PENDING",
						phase: "WAITING_FOR_CACHE",
						availableAt: new Date(now().getTime() + 5_000),
						leaseToken: null,
						leaseUntil: null,
					},
				});
				return null;
			}
			if (task.attempts >= MEDIA_TASK_MAX_ATTEMPTS) {
				await tx.libraryMediaTask.updateMany({
					where: fence,
					data: {
						state: "ERROR",
						phase: "FAILED",
						error: "TASK_ATTEMPTS_EXHAUSTED",
						finishedAt: now(),
						leaseToken: null,
						leaseUntil: null,
					},
				});
				return null;
			}
			const startedAt = task.startedAt ?? now();
			const leaseToken = randomUUID(),
				leaseUntil = new Date(now().getTime() + MEDIA_TASK_LEASE_MS);
			const changed = await tx.libraryMediaTask.updateMany({
				where: fence,
				data: {
					state: "RUNNING",
					phase: "STARTING",
					attempts: { increment: 1 },
					leaseToken,
					leaseUntil,
					startedAt,
					error: null,
				},
			});
			return changed.count
				? {
						task: {
							...task,
							state: "RUNNING",
							leaseToken,
							leaseUntil,
							startedAt,
							attempts: task.attempts + 1,
						},
						verified,
						priorSemanticCleanupUnconfirmed,
					}
				: null;
		},
		{ maxWait: 5_000, timeout: 15_000, statementTimeoutMs: 5_000 },
	);
}

async function runClaimed(
	deps: Dependencies,
	owned: Claimed,
	timeoutMs: number,
	now: () => Date,
) {
	const task = owned.task,
		started = performance.now(),
		controller = new AbortController();
	const stop = (code: string) => {
		if (!controller.signal.aborted)
			controller.abort(new MediaOperationError(code));
	};
	const shutdown = () => stop("LEASE_LOST");
	deps.signal?.addEventListener("abort", shutdown, { once: true });
	if (deps.signal?.aborted) shutdown();
	const fence = () => ({
		id: task.id,
		organizationId: task.organizationId,
		state: "RUNNING",
		leaseToken: task.leaseToken,
		leaseUntil: { gt: now() },
		cancelRequestedAt: null,
	});
	let touching: Promise<void> | undefined;
	const touch = () =>
		(touching ??= (async () => {
			if (controller.signal.aborted) throw controller.signal.reason;
			const current = await deps.prisma.libraryMediaTask.findUnique({
				where: { id: task.id },
			});
			if (
				current?.leaseToken !== task.leaseToken ||
				current.state !== "RUNNING"
			) {
				stop("LEASE_LOST");
				throw controller.signal.reason;
			}
			if (current.cancelRequestedAt) {
				stop("CANCELED");
				throw controller.signal.reason;
			}
			const changed = await deps.prisma.libraryMediaTask.updateMany({
				where: fence(),
				data: { leaseUntil: new Date(now().getTime() + MEDIA_TASK_LEASE_MS) },
			});
			if (!changed.count) {
				stop("LEASE_LOST");
				throw controller.signal.reason;
			}
		})()
			.catch((error) => {
				if (!controller.signal.aborted) stop("LEASE_LOST");
				throw error;
			})
			.finally(() => {
				touching = undefined;
			}));
	const heartbeat = setInterval(() => {
		void touch().catch(() => {});
	}, MEDIA_TASK_HEARTBEAT_MS);
	heartbeat.unref?.();
	const timeout = setTimeout(() => stop("TIMED_OUT"), timeoutMs);
	timeout.unref?.();
	const onProgress = async (
		phase: string,
		progress?: Record<string, unknown>,
	) => {
		if (
			!/^[A-Z][A-Z0-9_]{0,63}$/.test(phase) ||
			(progress && JSON.stringify(progress).length > 64 * 1024)
		)
			throw new MediaOperationError("TASK_PROGRESS_INVALID");
		await touch();
		const changed = await deps.prisma.libraryMediaTask.updateMany({
			where: fence(),
			data: {
				phase,
				progress: json({
					...progress,
					elapsedMs: Math.round(performance.now() - started),
				}),
			},
		});
		if (!changed.count) {
			stop("LEASE_LOST");
			throw controller.signal.reason;
		}
	};
	try {
		await touch();
		const result = await executeMediaTask({
			task,
			verified: owned.verified,
			dependencies: deps,
			signal: controller.signal,
			timeoutMs,
			onProgress,
		});
		// GENERATE commits its projects and successful task result together.
		// Its terminal row is immutable and must never be touched by a late heartbeat.
		if (task.kind === "GENERATE") {
			const completed = await deps.prisma.libraryMediaTask.findUnique({
				where: { id: task.id },
			});
			if (
				completed?.organizationId === task.organizationId &&
				completed.state === "SUCCEEDED"
			)
				return;
		}
		await touch();
		await deps.prisma.$transaction(
			async (tx) => {
				const current = await tx.libraryMediaTask.findFirst({ where: fence() });
				if (!current) throw new MediaOperationError("LEASE_LOST");
				await verifyMediaTaskEvidence(tx, current, owned.verified.binding);
				const changed = await tx.libraryMediaTask.updateMany({
					where: fence(),
					data: {
						state: "SUCCEEDED",
						phase: "COMPLETE",
						result: json(result),
						progress: json({
							executionMs: Math.round(performance.now() - started),
							queueWaitMs: Math.max(
								0,
								(task.startedAt ?? task.createdAt).getTime() -
									task.createdAt.getTime(),
							),
						}),
						finishedAt: now(),
						leaseToken: null,
						leaseUntil: null,
						error: null,
					},
				});
				if (!changed.count) throw new MediaOperationError("LEASE_LOST");
			},
			{ maxWait: 5_000, timeout: 15_000, statementTimeoutMs: 5_000 },
		);
	} catch (failure) {
		const currentCleanupUnconfirmed =
			errorCode(failure) === SEMANTIC_CANCEL_UNCONFIRMED;
		const code = errorCode(
			!currentCleanupUnconfirmed && controller.signal.aborted
				? controller.signal.reason
				: failure,
		);
		const where = {
			id: task.id,
			organizationId: task.organizationId,
			state: "RUNNING",
			leaseToken: task.leaseToken,
		};
		if (code === "LEASE_LOST") {
			// The same task remains recoverable after shutdown or an interrupted owner.
			await deps.prisma.libraryMediaTask.updateMany({
				where,
				data: { leaseUntil: new Date(now().getTime() - 1), availableAt: now() },
			});
		} else {
			const current = await deps.prisma.libraryMediaTask.findUnique({
				where: { id: task.id },
			});
			const requestedCancel =
				code === "CANCELED" || !!current?.cancelRequestedAt;
			const remoteCleanupUnconfirmed =
				currentCleanupUnconfirmed ||
				(requestedCancel && owned.priorSemanticCleanupUnconfirmed);
			const canceled = requestedCancel && !remoteCleanupUnconfirmed;
			await deps.prisma.libraryMediaTask.updateMany({
				where,
				data: {
					state: canceled ? "CANCELED" : "ERROR",
					phase: remoteCleanupUnconfirmed
						? "CANCEL_UNCONFIRMED"
						: canceled
							? "CANCELED"
							: "FAILED",
					error: remoteCleanupUnconfirmed
						? SEMANTIC_CANCEL_UNCONFIRMED
						: canceled
							? null
							: code,
					finishedAt: now(),
					leaseToken: null,
					leaseUntil: null,
				},
			});
		}
	} finally {
		clearInterval(heartbeat);
		clearTimeout(timeout);
		deps.signal?.removeEventListener("abort", shutdown);
		await touching?.catch(() => {});
	}
}

/** Bounded across tenant factories in one worker, and cache-serialized across processes. */
export function createLibraryMediaTaskSweep(deps: Dependencies) {
	const concurrency =
			deps.concurrency ??
			Number(process.env.LIBRARY_MEDIA_TASK_CONCURRENCY ?? 1),
		timeoutMs = deps.timeoutMs ?? 15 * 60_000,
		localStoryTimeoutMs = deps.localStoryTimeoutMs ?? 90 * 60_000;
	if (
		!Number.isInteger(concurrency) ||
		concurrency < 1 ||
		concurrency > 2 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 30 * 60_000 ||
		!Number.isSafeInteger(localStoryTimeoutMs) ||
		localStoryTimeoutMs < 1 ||
		localStoryTimeoutMs > 120 * 60_000
	)
		throw new RangeError("Invalid production worker bounds");
	const now = deps.now ?? (() => new Date());
	let pending: Promise<void> | undefined;
	return () =>
		(pending ??= (async () => {
			if (deps.signal?.aborted || activeLocalTasks >= concurrency) return;
			const due = now();
			const cudaDigest = readCudaTranscriptionRuntime()?.binarySha256 ?? null;
			// An unset backend always means CPU. Skip incompatible work before
			// LIMIT so it cannot starve the matching queue. Cancellation is universal.
			const acceptsCpuAsr =
				cudaDigest === null || (await cpuWhisperExecutableAvailable());
			// The generation handler and this sweep share the configured model.
			// An executable digest alone cannot identify its ASR weights.
			const modelMatches = deps.model
				? dbSql`"parameters" #>> '{identity,modelSha256}' = ${deps.model.sha256}::text`
				: undefined;
			const cudaModelMatches = modelMatches ?? videoOnlyGeneration;
			const cpuModel = cpuTranscriptionModel(deps);
			const cpuModelMatches =
				modelMatches ??
				(cpuModel !== undefined
					? dbSql`("kind" <> 'TRANSCRIBE' OR "parameters" #>> '{identity,modelSha256}' = ${cpuModel}::text)`
					: dbSql`TRUE`);
			const nonStory = dbSql`"parameters" #>> '{input,parameters,policy}' IS DISTINCT FROM 'LOCAL_STORY'`;
			const candidates = await deps.prisma.$queryRaw<Candidate[]>`
				SELECT "id", "organizationId", "cacheKey"
				FROM "LibraryMediaTask"
				WHERE ("availableAt" <= ${due} OR "cancelRequestedAt" IS NOT NULL)
					AND ("state" = 'PENDING' OR ("state" = 'RUNNING' AND "leaseUntil" <= ${due}))
					AND (
						"cancelRequestedAt" IS NOT NULL
						OR "kind" NOT IN ('TRANSCRIBE', 'GENERATE')
						OR CASE WHEN "parameters" #>> '{input,parameters,asrBackend}' = 'cuda'
							THEN "parameters" #>> '{identity,asrCudaBinarySha256}' = ${cudaDigest}::text
								AND ${cudaModelMatches}
							ELSE (${acceptsCpuAsr}::boolean AND ${cpuModelMatches})
								OR ("kind" = 'GENERATE' AND ${nonStory}
									AND COALESCE("parameters" #>> '{input,parameters,captions}', 'OFF') = 'OFF')
								OR (${videoOnlyGeneration} AND (${nonStory} OR ${cpuModelMatches}))
						END
					)
				ORDER BY "availableAt", "createdAt", "id"
				LIMIT 20`;
			const running: Promise<void>[] = [];
			for (const candidate of candidates) {
				if (deps.signal?.aborted || activeLocalTasks >= concurrency) break;
				activeLocalTasks++;
				try {
					const owned = await claim(deps, candidate, now, acceptsCpuAsr);
					if (!owned) {
						activeLocalTasks--;
						continue;
					}
					const localStory =
						owned.verified.envelope.input.kind === "GENERATE" &&
						owned.verified.envelope.input.parameters.policy === "LOCAL_STORY";
					running.push(
						runClaimed(
							deps,
							owned,
							localStory ? localStoryTimeoutMs : timeoutMs,
							now,
						).finally(() => {
							activeLocalTasks--;
						}),
					);
				} catch (failure) {
					activeLocalTasks--;
					await deps.prisma.libraryMediaTask.updateMany({
						where: {
							id: candidate.id,
							organizationId: candidate.organizationId,
							OR: [
								{ state: "PENDING" },
								{ state: "RUNNING", leaseUntil: { lte: now() } },
							],
						},
						data: {
							state: "ERROR",
							phase: "FAILED",
							error: errorCode(failure),
							finishedAt: now(),
							leaseToken: null,
							leaseUntil: null,
						},
					});
				}
			}
			await Promise.all(running);
		})().finally(() => {
			pending = undefined;
		}));
}
