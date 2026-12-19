import { classifyProviderStatusWord } from "@bitovp/core";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	type Prisma,
	replaceLiveRunStepLogSnapshot,
} from "@bitovp/db";
import { HEARTBEAT_SWEEP_INTERVAL_MS } from "../heartbeat-cadence";
import { tryLockCurrentPollChannel } from "../live/poll-channel-lock";
import {
	findPushHeartbeatRegistration,
	type PushSample,
} from "../live/push-heartbeat";
import type { LiveHeartbeatSample } from "./sdk-ops";

/**
 *  §6 step 3 — the DUAL-WRITE seam. The worker still writes the
 * channel columns (the rollback-safe side); this mirror copies each write
 * onto the channel's CURRENT run row, so readers can move to runs (PR2's
 * second half) before the channel columns are dropped (a later migration).
 *
 * Mirroring is deliberately BEST-EFFORT-SHAPED but not silent: a mirror
 * failure throws — the two sides drifting silently is the exact disease the
 * run model exists to cure. The one tolerated absence: a channel with NO run
 * row (never started, or a pre-PR3 start path that hasn't ensured one) —
 * `mirror` is a no-op there, because there is no history to lie about, and
 * the provision path calls `ensure` first.
 */
export type RunMirrorData = {
	status?:
		| "CREATED"
		| "PROVISIONING"
		| "RUNNING"
		| "STOPPING"
		| "STOPPED"
		| "ERROR";
	error?: string | null;
	stepLog?: Prisma.InputJsonValue;
	encoderIp?: string;
	streamKey?: string;
	runningSince?: Date;
	liveToVod?: Prisma.InputJsonValue;
	bitmovinEncodingId?: string;
	aisaAnalysisId?: string;
	aisaStatus?: string;
	aisaObservedAt?: Date;
	aisaSnapshot?: Prisma.InputJsonValue;
	/** rev431: null clears the run's stop/CREATED confirmation (a (re)start). */
	encoderStoppedConfirmedFor?: null;
};

const TERMINAL = new Set(["STOPPED", "ERROR"]);

export function createRunMirror(
	prisma: Pick<AppPrismaClient, "liveChannelRun" | "$executeRaw">,
) {
	async function latestRun(liveChannelId: string, withJournal = false) {
		return prisma.liveChannelRun.findFirst({
			where: { liveChannelId },
			orderBy: { seq: "desc" },
			select: {
				id: true,
				seq: true,
				status: true,
				stepLog: withJournal,
				bitmovinEncodingId: withJournal,
				providerStatus: true,
				providerStatusObservedAt: true,
				providerUnknownSince: true,
				providerTerminalAt: true,
			},
		});
	}

	return {
		/**
		 * The newest run's coordinates — what the sweep's start arms need to
		 * decide seq, revive-vs-create and the #155 rebase. A READ only: the
		 * start arms' run WRITES ride the channel-claim transaction (the
		 * sweep's claimWithRun, exactly like the route's own tx — review-284
		 * N2), so a failed run write rolls the claim back instead of
		 * committing an orphan step log.
		 */
		async latest(liveChannelId: string, withJournal = false) {
			return latestRun(liveChannelId, withJournal);
		},

		/**
		 * The current run's id, creating a CREATED row when the latest run is
		 * absent or terminal (the lazy path for channels whose start predates
		 * PR3's run-creating START). Serialized by the partial unique index
		 * `LiveChannelRun_one_live_per_channel`: a concurrent creator loses
		 * with P2002 and re-reads — the transition-is-the-lock pattern.
		 */
		async ensureCurrentRun(liveChannelId: string): Promise<string> {
			const latest = await latestRun(liveChannelId);
			if (latest && !TERMINAL.has(latest.status)) {
				return latest.id;
			}
			// review-242 A2: P2002 is a CONTENTION signal, and both unique
			// indexes raise it (the one-live-per-channel partial AND the
			// (channel,seq) pair) — indistinguishable here. Two attempts,
			// seq RECOMPUTED each time (the winner consumed latest.seq+1):
			// if the racing winner is still live we join it; if it already
			// went terminal, the index is demonstrably free and a fresh
			// create succeeds. Throwing was the old shape — fail-loud for a
			// state that had already resolved itself.
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const current = await latestRun(liveChannelId);
				if (current && !TERMINAL.has(current.status)) {
					return current.id;
				}
				try {
					const created = await prisma.liveChannelRun.create({
						data: {
							liveChannelId,
							seq: (current?.seq ?? 0) + 1,
							status: "CREATED",
							// The lazy path serves channels whose start predates the
							// run-creating START — those wrote at the plan's own
							// destinations, so "" stays the honest record here even
							// now that #155 rebases the runs the start paths create.
							outputPrefix: "",
						},
						select: { id: true },
					});
					return created.id;
				} catch (err) {
					if ((err as { code?: string }).code !== "P2002") {
						throw err;
					}
				}
			}
			const final = await latestRun(liveChannelId);
			if (final && !TERMINAL.has(final.status)) {
				return final.id;
			}
			throw new Error(
				`ensureCurrentRun: run creation for ${liveChannelId} lost two races and no live run exists`,
			);
		},

		/**
		 * Copy a channel-column write onto the current run. `endedAt` is
		 * stamped only on its first terminal transition (the run's clock, not
		 * a later cleanup observation or a subsequent run's clock).
		 */
		async mirror(liveChannelId: string, data: RunMirrorData): Promise<void> {
			const latest = await latestRun(liveChannelId);
			if (!latest) {
				return;
			}
			if (data.stepLog !== undefined) {
				if (!Array.isArray(data.stepLog))
					throw new Error("A live run step-log snapshot must be an array");
				const updated = await replaceLiveRunStepLogSnapshot(
					prisma,
					liveChannelId,
					latest.id,
					data.stepLog,
				);
				if (updated !== 1)
					throw new Error("The live run snapshot target no longer exists");
			}
			// EXPLICIT pick, never a spread (review-109pr1, round 6): a spread
			// would let any wider object smuggle fields — including the
			// heartbeat anchor — past the type into the row. With the pick,
			// mirror CANNOT write lastHeartbeatAt no matter what it is
			// handed; the door factory is the anchor's only entrance. Nor can
			// it write lastHeartbeat (review-242 final suggestion): the
			// displayed sample and the alerting anchor must move TOGETHER,
			// so recordHeartbeat writes both halves and nothing else writes
			// either.
			await prisma.liveChannelRun.update({
				where: { id: latest.id },
				data: {
					...(data.status !== undefined ? { status: data.status } : {}),
					...(data.error !== undefined ? { error: data.error } : {}),
					...(data.aisaAnalysisId !== undefined
						? { aisaAnalysisId: data.aisaAnalysisId }
						: {}),
					...(data.aisaStatus !== undefined
						? { aisaStatus: data.aisaStatus }
						: {}),
					...(data.aisaObservedAt !== undefined
						? { aisaObservedAt: data.aisaObservedAt }
						: {}),
					...(data.aisaSnapshot !== undefined
						? { aisaSnapshot: data.aisaSnapshot }
						: {}),
					// Preserve the normal activity clock after moving JSON replacement
					// to its atomic SQL seam. Heartbeat and end clocks stay separate.
					...(data.stepLog !== undefined ? { updatedAt: new Date() } : {}),
					...(data.encoderIp !== undefined
						? { encoderIp: data.encoderIp }
						: {}),
					...(data.streamKey !== undefined
						? { streamKey: data.streamKey }
						: {}),
					...(data.runningSince !== undefined
						? { runningSince: data.runningSince }
						: {}),
					...(data.liveToVod !== undefined
						? { liveToVod: data.liveToVod }
						: {}),
					// rev431: a mirrored pointer is an encoding being (re)started —
					// the run's stop/CREATED confirmation cannot stand for it.
					...(data.bitmovinEncodingId !== undefined
						? {
								bitmovinEncodingId: data.bitmovinEncodingId,
								encoderStoppedConfirmedFor: null,
							}
						: {}),
					...(data.encoderStoppedConfirmedFor !== undefined
						? { encoderStoppedConfirmedFor: data.encoderStoppedConfirmedFor }
						: {}),
				},
			});
			if (data.status && TERMINAL.has(data.status)) {
				// Null-only at the write, not a stale read's `??`: another writer
				// may already have recorded the first end while mirror awaited.
				await prisma.liveChannelRun.updateMany({
					where: { id: latest.id, status: data.status, endedAt: null },
					data: { endedAt: new Date() },
				});
			}
		},
	};
}

export type RunMirror = ReturnType<typeof createRunMirror>;

/**
 * The HEARTBEAT_STALE anchor's ONLY door — a SEPARATE FACTORY, not a method
 * on the mirror (review-109pr1 round 7): the round-6 call-shaped grep was
 * escaped by measurement twice (destructure `const { recordHeartbeat } =
 * runs`, then aliasing), and a regex cannot decide reachability. The
 * structural end: the mirror OBJECT physically lacks the door, so a consumer
 * holding a RunMirror cannot reach recordHeartbeat by destructure, alias,
 * bracket or any other spelling — tsc refuses, the instrument that killed a
 * mutation vitest survived. The door exists only where THIS factory is
 * constructed, and importing it is the only way in — which is what the
 * token-presence pin watches (dynamic import remains the named residual).
 */
/**
 * the poll token a sweep holds for one
 * channel's tick — the run it read, the encoding that run carried, and the
 * epoch its claim bumped to. A heartbeat write carrying a token lands only
 * while the run still IS that run, still carries that encoding, and no later
 * sweep has claimed the channel since; otherwise it is discarded whole.
 */
export type HeartbeatPollToken = {
	runId: string;
	encodingId: string;
	epoch: number;
	pushObservation?: { at: Date | null; webhookId: string | null };
};

class StaleHeartbeatPollError extends Error {}

export function createHeartbeatDoor(prisma: AppPrismaClient) {
	return {
		recordPushHeartbeat(
			packet: PushSample,
			project: Parameters<typeof recordPushHeartbeat>[2],
			onSample?: Parameters<typeof recordPushHeartbeat>[3],
		) {
			return recordPushHeartbeat(prisma, packet, project, onSample);
		},
		/**
		 * True when stored, false when ownership changed, or "outdated" when
		 * an owned read contained no newer measurement. Unfenced (no token — the manual
		 * `heartbeat` action and channels whose run carries no encoding id),
		 * count 0 is the tolerated absence mirror has and reads as landed;
		 * fenced, count 0 means the token no longer matches and the caller
		 * must discard the sample, its history row and its alert evaluation.
		 */
		async recordHeartbeat(
			liveChannelId: string,
			encodingId: string,
			at: Date,
			redactedSample: Prisma.InputJsonValue,
			token?: HeartbeatPollToken,
			history?: {
				raw: Prisma.InputJsonValue;
				deltas: Prisma.InputJsonValue;
				receivedAt?: Date;
				rebase?: (previous: unknown) => {
					sample: Prisma.InputJsonValue;
					deltas: Prisma.InputJsonValue;
				};
			},
			signal?: AbortSignal,
		): Promise<boolean | "outdated"> {
			signal?.throwIfAborted();
			// review-242 A3: match the run by the ENCODING the sample was
			// fetched for — a unique-index hit, and it deletes the "sample
			// stamped onto the wrong run" race when a stop landed between the
			// poll and this write. count 0 (no run carries the id yet) is the
			// same tolerated absence as mirror's.
			if (!token) {
				await prisma.liveChannelRun.updateMany({
					where: { liveChannelId, bitmovinEncodingId: encodingId },
					data: { lastHeartbeat: redactedSample, lastHeartbeatAt: at },
				});
				return true;
			}
			if (!history) {
				throw new Error(
					"a fenced heartbeat write requires its history payload",
				);
			}
			try {
				return await prisma.$transaction(async (tx) => {
					signal?.throwIfAborted();
					// This row update both validates the token and locks the exact run.
					// A later sweep's epoch claim therefore cannot pass this point until
					// the run sample, channel fallback and history row commit together.
					const scope = {
						id: token.runId,
						liveChannelId,
						bitmovinEncodingId: encodingId,
						heartbeatPollEpoch: token.epoch,
					};
					const marker = token.pushObservation;
					let observationAt = at;
					let sample = redactedSample;
					let deltas = history.deltas;
					if (marker) {
						// Use the same lock order as Push. A hook can become active
						// while a Pull that started without registration is in flight.
						if (
							!(await tryLockCurrentPollChannel(
								tx,
								liveChannelId,
								token.runId,
								encodingId,
								"channel-first",
							))
						)
							throw new StaleHeartbeatPollError();
						signal?.throwIfAborted();
						const [current] = await tx.$queryRaw<
							{
								lastHeartbeat: unknown;
								lastHeartbeatAt: Date | null;
								lastHeartbeatPushAt: Date | null;
								lastHeartbeatPushWebhookId: string | null;
							}[]
						>`
							SELECT "lastHeartbeat", "lastHeartbeatAt",
								"lastHeartbeatPushAt", "lastHeartbeatPushWebhookId"
							FROM "LiveChannelRun"
							WHERE id = ${token.runId}::uuid
								AND "liveChannelId" = ${liveChannelId}::uuid
								AND "bitmovinEncodingId" = ${encodingId}
								AND "heartbeatPollEpoch" = ${token.epoch}
								AND status = 'RUNNING'
								AND "providerTerminalAt" IS NULL
							FOR UPDATE`;
						signal?.throwIfAborted();
						if (!current) throw new StaleHeartbeatPollError();
						const providerAt = rawHeartbeatProviderTime(history.raw);
						if (
							providerAt &&
							history.receivedAt &&
							providerAt > history.receivedAt
						)
							return "outdated";
						const lastProviderAt = persistedHeartbeatProviderTime(
							current.lastHeartbeat,
						);
						if (
							providerAt &&
							((current.lastHeartbeatPushAt !== null &&
								providerAt <= current.lastHeartbeatPushAt) ||
								(lastProviderAt !== null && providerAt <= lastProviderAt))
						)
							return "outdated";

						const pushAdvanced =
							current.lastHeartbeatPushAt?.getTime() !== marker.at?.getTime() ||
							current.lastHeartbeatPushWebhookId !== marker.webhookId;
						if (pushAdvanced) {
							if (!providerAt || !current.lastHeartbeatPushAt)
								return "outdated";
							// Sort by the provider observation while preserving the
							// request time in the sample for feeder attachment.
							observationAt = providerAt > at ? providerAt : at;
							const rebased = history.rebase?.(current.lastHeartbeat);
							sample = rebased?.sample ?? sample;
							deltas = rebased?.deltas ?? deltas;
						}
						if (
							current.lastHeartbeatAt &&
							observationAt <= current.lastHeartbeatAt
						)
							return "outdated";
						// Some successful reads carry metrics but omit provider time.
						// Keep the last measured timestamp across those local observations.
						if (record(sample)) {
							sample = {
								...sample,
								providerSampledAt:
									(providerAt ?? lastProviderAt)?.toISOString() ?? null,
							} as Prisma.InputJsonValue;
						}
					}
					const runWrite = await tx.liveChannelRun.updateMany({
						where: scope,
						data: { lastHeartbeat: sample, lastHeartbeatAt: observationAt },
					});
					signal?.throwIfAborted();
					if (runWrite.count !== 1) throw new StaleHeartbeatPollError();
					// The older run-first path never waits behind a transition.
					// Roll back its sample if the channel or current run moved.
					if (
						!marker &&
						!(await tryLockCurrentPollChannel(
							tx,
							liveChannelId,
							token.runId,
							encodingId,
						))
					) {
						throw new StaleHeartbeatPollError();
					}
					signal?.throwIfAborted();
					const channelWrite = await tx.liveChannel.updateMany({
						where: { id: liveChannelId, bitmovinEncodingId: encodingId },
						data: { lastHeartbeat: sample },
					});
					signal?.throwIfAborted();
					if (channelWrite.count !== 1) {
						throw new StaleHeartbeatPollError();
					}
					await tx.liveHeartbeat.create({
						data: {
							liveChannelId,
							liveChannelRunId: token.runId,
							at: observationAt,
							raw: history.raw,
							deltas,
						},
					});
					signal?.throwIfAborted();
					return true;
				});
			} catch (err) {
				if (err instanceof StaleHeartbeatPollError) {
					return false;
				}
				throw err;
			}
		},
	};
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function heartbeatProviderTime(timestamp: unknown): Date | null {
	if (typeof timestamp !== "string") return null;
	const time = new Date(timestamp);
	return Number.isFinite(time.getTime()) ? time : null;
}

function rawHeartbeatProviderTime(raw: unknown): Date | null {
	return record(raw) ? heartbeatProviderTime(raw.timestamp) : null;
}

function persistedHeartbeatProviderTime(sample: unknown): Date | null {
	if (!record(sample)) return null;
	if ("providerSampledAt" in sample)
		return heartbeatProviderTime(sample.providerSampledAt);
	const providerAt = rawHeartbeatProviderTime(sample.raw);
	const observedAt = heartbeatProviderTime(sample.at);
	// Legacy samples only retained the recorded observation clock.
	return providerAt && observedAt && providerAt <= observedAt
		? providerAt
		: null;
}

type PushHeartbeatProjection = {
	at: string;
	raw: LiveHeartbeatSample;
	deltas: Prisma.InputJsonObject;
	source: "PUSH";
};

type PushHeartbeatChange = {
	channel: {
		id: string;
		purpose: string | null;
		programStartAt: Date | null;
		programEndAt: Date | null;
	};
	run: { id: string; createdAt: Date };
	previous: Record<string, unknown> | null;
	sample: PushHeartbeatProjection;
};

async function recordPushHeartbeat(
	prisma: AppPrismaClient,
	packet: PushSample,
	project: (
		previous: unknown,
		at: Date,
		raw: LiveHeartbeatSample,
	) => PushHeartbeatProjection,
	onSample?: (
		tx: AppTransactionClient,
		change: PushHeartbeatChange,
	) => Promise<void>,
) {
	return prisma.$transaction(async (tx) => {
		const bound = await tx.liveChannelRun.findUnique({
			where: { id: packet.runId },
			select: { liveChannelId: true },
		});
		if (!bound) return null;
		// Like stop/restart, take the channel first. Poll transactions skip
		// that lock while holding the run, so they cannot deadlock with this.
		const [channel] = await tx.$queryRaw<
			(PushHeartbeatChange["channel"] & { bitmovinAccountId: string | null })[]
		>`
			SELECT id, "bitmovinAccountId", purpose, "programStartAt", "programEndAt"
			FROM "LiveChannel"
			WHERE id = ${bound.liveChannelId}::uuid
				AND "bitmovinEncodingId" = ${packet.encodingId}
				AND status = 'RUNNING'
			FOR UPDATE`;
		const accountId = channel?.bitmovinAccountId;
		if (!accountId) return null;
		const run = await tx.liveChannelRun.findFirst({
			where: { liveChannelId: bound.liveChannelId },
			orderBy: { seq: "desc" },
			select: {
				id: true,
				status: true,
				bitmovinEncodingId: true,
				providerTerminalAt: true,
				providerStatus: true,
				createdAt: true,
				runningSince: true,
				lastHeartbeat: true,
				lastHeartbeatAt: true,
				lastHeartbeatPushAt: true,
				lastHeartbeatPushWebhookId: true,
			},
		});
		if (
			!run ||
			run.id !== packet.runId ||
			run.status !== "RUNNING" ||
			run.providerTerminalAt !== null ||
			classifyProviderStatusWord(run.providerStatus) === "TERMINAL" ||
			run.bitmovinEncodingId !== packet.encodingId ||
			packet.at < (run.runningSince ?? run.createdAt)
		) {
			return null;
		}
		const registration = await findPushHeartbeatRegistration(tx, {
			id: run.id,
			liveChannelId: bound.liveChannelId,
			bitmovinEncodingId: packet.encodingId,
			bitmovinAccountId: accountId,
		});
		if (
			!registration ||
			registration.providerWebhookId !== packet.providerWebhookId ||
			registration.tokenHash !== packet.tokenHash ||
			packet.at < registration.registeredAt
		) {
			return null;
		}
		// Recheck and hold the registration across the writes. A queued receipt
		// can survive a hook replacement, a token rotation or a run ending.
		const hook = await tx.$queryRaw<{ id: string }[]>`
			SELECT id FROM "WebhookRegistration"
			WHERE id = ${registration.id}::uuid AND status = 'ACTIVE'
				AND "providerWebhookId" = ${packet.providerWebhookId}
				AND "tokenHash" = ${packet.tokenHash}
				-- Compare the UTC timestamp column to the same instant in every
				-- database session. Prisma binds a Date as timestamptz.
				AND "registeredAt" = (${registration.registeredAt}::timestamptz AT TIME ZONE 'UTC')
			FOR SHARE`;
		if (hook.length !== 1) return null;

		if (
			run.lastHeartbeatPushWebhookId === packet.providerWebhookId &&
			run.lastHeartbeatPushAt &&
			packet.at <= run.lastHeartbeatPushAt
		) {
			return null;
		}

		const previous = record(run.lastHeartbeat) ? run.lastHeartbeat : null;
		const previousRaw = record(previous?.raw) ? previous.raw : null;
		const previousIngest = record(previousRaw?.ingest)
			? previousRaw.ingest
			: null;
		const nextStatus = packet.raw.ingest?.status;
		const changedInput =
			typeof nextStatus === "string" && nextStatus !== previousIngest?.status;
		// Keep the existing alert observation cadence for stable inputs, while
		// projecting connection changes immediately. Full-cadence receipts stay
		// in WebhookEvent for the signed Push history.
		const previousMs = run.lastHeartbeatAt?.getTime() ?? -Infinity;
		const previousSampleMs =
			persistedHeartbeatProviderTime(previous)?.getTime() ?? previousMs;
		const sampleMs = packet.at.getTime();
		// Delayed evidence behind the last provider observation cannot keep
		// this hook live or invalidate the fallback Pull already in flight.
		if (sampleMs <= previousSampleMs) return null;
		const publish =
			// History and alert windows order materialized rows by at. An
			// overlapping Pull request can have a later local observation
			// time even when its provider measurement is older. Accept Push
			// liveness in that case without writing behind the chart tail.
			sampleMs > previousMs &&
			(changedInput ||
				Math.floor(sampleMs / HEARTBEAT_SWEEP_INTERVAL_MS) >
					Math.floor(previousMs / HEARTBEAT_SWEEP_INTERVAL_MS));
		const sample = publish ? project(previous, packet.at, packet.raw) : null;
		await tx.liveChannelRun.update({
			where: { id: run.id },
			data: {
				lastHeartbeatPushAt: packet.at,
				lastHeartbeatPushWebhookId: packet.providerWebhookId,
				...(sample
					? {
							lastHeartbeat: sample as unknown as Prisma.InputJsonValue,
							lastHeartbeatAt: packet.at,
						}
					: {}),
			},
		});
		if (!sample) return null;
		await tx.liveChannel.update({
			where: { id: bound.liveChannelId },
			data: { lastHeartbeat: sample as unknown as Prisma.InputJsonValue },
		});
		await tx.liveHeartbeat.create({
			data: {
				liveChannelId: bound.liveChannelId,
				liveChannelRunId: run.id,
				at: packet.at,
				source: "PUSH",
				raw: sample.raw as Prisma.InputJsonValue,
				deltas: sample.deltas,
			},
		});
		const change = {
			channel,
			run: { id: run.id, createdAt: run.createdAt },
			previous,
			sample,
		};
		// The history row and its alert transitions commit together. A
		// delivery retry cannot evaluate a committed edge against a newer run
		// window or acknowledge part of the observation.
		await onSample?.(tx, change);
		return change;
	});
}
