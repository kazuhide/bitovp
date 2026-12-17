import {
	PROVIDER_STATUS_TTL_MS,
	PROVIDER_UNKNOWN_GRACE_MS,
	type ProviderLifecycle,
	providerUnknownPastGrace,
	redactSecrets,
} from "@bitovp/core";
import type { HeartbeatAlertFence } from "../alerts/engine";
import {
	HEARTBEAT_SWEEP_CONCURRENCY,
	HEARTBEAT_SWEEP_INTERVAL_MS,
	HEARTBEAT_SWEEP_PER_CHANNEL_TIMEOUT_MS,
} from "../heartbeat-cadence";
import {
	heartbeatSampleRef,
	logHeartbeatStateChanges,
} from "../live/heartbeat-state-log";
import type { RunLifecycleRow } from "../live/provider-lifecycle";
import {
	findPushHeartbeatRegistration,
	type PushHeartbeatReceipt,
	type PushHeartbeatRegistration,
	type PushSilenceCheck,
	parsePushHeartbeatReceipt,
	pushHeartbeatDeadline,
} from "../live/push-heartbeat";
import type { EmitInput } from "../notify/emitter";
import { computeHeartbeatDeltas } from "./heartbeat-deltas";
import {
	emitChannelEvent,
	type LiveChannelDeps,
	type LiveChannelRow,
} from "./live-channel-runtime";
import type { LiveHeartbeatBindings } from "./live-processor";
import type { HeartbeatPollToken } from "./run-mirror";
import type { LiveHeartbeatSample } from "./sdk-ops";
import {
	CHANNEL_TIMED_OUT,
	createSingleFlightSweep,
	type HeartbeatSweepResult,
	runChannelsBounded,
} from "./sweep-runner";

/** What one channel's sweep tick observed and did . */
export type SweepTickResult = {
	lifecycle: ProviderLifecycle | "UNOBSERVED";
	/** The provider readback was TERMINAL and THIS tick reconciled it. */
	terminal: boolean;
	pollFailed: boolean;
	/** The tick's token no longer matched — sample/history/alert dropped. */
	discarded: boolean;
	/** A current poll returned an observation too old or invalid to store. */
	outdated?: true;
	/** UNKNOWN only: when the window opened. */
	unknownSince: Date | null;
};

export type LiveHeartbeatSweepDeps = LiveChannelDeps & {
	/**
	 * Alert transition engine  — evaluated per channel AFTER
	 * the poll attempt, success or failure: HEARTBEAT_STALE exists
	 * precisely for channels whose polls keep failing. Optional so the
	 * sweep's poll tests stay poll tests.
	 */
	alertEngine?: (
		liveChannelId: string,
		channelStatus: string,
		lastTouchedAt?: string,
		programWindow?: {
			programStartAt: Date | null;
			programEndAt: Date | null;
		},
		/**
		 * The current run  — this sweep already holds the row
		 * for the stale anchor, so it hands the engine the scope rather
		 * than making it re-read. `null` means "looked, no run row".
		 */
		runScope?: { id: string; createdAt: Date } | null,
		pollToken?: HeartbeatAlertFence | null,
	) => Promise<{ opened: number; resolved: number }>;
	/**
	 * review-83b C1: resolves open alert events the engine can no longer
	 * reach (channel left RUNNING, rule disabled or re-scoped) — without
	 * it those events were stranded OPEN forever with no escape in the
	 * product. Runs once per sweep over the RUNNING id set.
	 */
	resolveOrphanedAlerts?: (
		runningChannelIds: ReadonlySet<string>,
	) => Promise<{ resolved: number }>;
	/**
	 * The per-run heartbeat summarizer (`createRunHeartbeatSummarizer`):
	 * writes `LiveChannelRun.heartbeatSummary` once for every run whose
	 * `endedAt` has landed, a few per tick. Rides this sweep — BEFORE the
	 * RUNNING-only channel query, like the terminal feeder-stop retry —
	 * because the runs it serves have, by definition, left RUNNING.
	 * Optional so the sweep's poll tests stay poll tests.
	 */
	summarizeEndedRuns?: () => Promise<{ summarized: number }>;
	/**
	 * Per-channel deadline + parallel lane count.
	 * Test seams; default to the shared cadence
	 * constants. A monitoring attempt that outlives `perChannelTimeoutMs`
	 * is cancelled before alert evaluation; `sweepConcurrency` caps how
	 * many channel attempts run at once.
	 */
	/** Producer for a tenant-scoped, delayed run check. */
	schedulePushSilence?: (check: PushSilenceCheck) => Promise<void>;
	perChannelTimeoutMs?: number;
	sweepConcurrency?: number;
};

/** The sweep receives the existing channel actions and Push writer from
 * the processor. Each sweep instance owns its pending polls and timers. */
export function buildLiveHeartbeatSweep(
	deps: LiveHeartbeatSweepDeps,
	{ actions, heartbeatDoor }: LiveHeartbeatBindings,
) {
	const channelSelect = {
		id: true,
		status: true,
		bitmovinAccountId: true,
		updatedAt: true,
		programStartAt: true,
		programEndAt: true,
		purpose: true,
	} as const;
	type HeartbeatChannel = Pick<LiveChannelRow, keyof typeof channelSelect>;
	type ChannelTickOutcome = {
		pollFailed: boolean;
		terminal?: true;
		discarded?: true;
		claimSkipped?: true;
	};
	const nextChecks = new Map<string, PushSilenceCheck>();

	function statusDeadline(run: RunLifecycleRow): number {
		// An exact status read still gates live controls. Leave a 10 second
		// request budget plus 5 seconds for queue dispatch before its TTL.
		const refreshMs =
			PROVIDER_STATUS_TTL_MS - HEARTBEAT_SWEEP_PER_CHANNEL_TIMEOUT_MS - 5_000;
		return (
			(run.providerStatusObservedAt?.getTime() ?? run.createdAt.getTime()) +
			(run.providerStatusObservedAt ? refreshMs : 0)
		);
	}
	function registrationOf(row: HeartbeatChannel, run: RunLifecycleRow) {
		if (!row.bitmovinAccountId || !run.bitmovinEncodingId)
			return Promise.resolve(null);
		return findPushHeartbeatRegistration(deps.prisma, {
			id: run.id,
			liveChannelId: row.id,
			bitmovinEncodingId: run.bitmovinEncodingId,
			bitmovinAccountId: row.bitmovinAccountId,
		});
	}
	function pullDeadline(
		run: RunLifecycleRow,
		registration: PushHeartbeatRegistration,
	) {
		return Math.max(
			pushHeartbeatDeadline(run, registration),
			(run.lastHeartbeatAt?.getTime() ?? 0) + HEARTBEAT_SWEEP_INTERVAL_MS,
		);
	}
	async function scheduleCheck(
		channelId: string,
		run: RunLifecycleRow,
		registration: PushHeartbeatRegistration,
		retry: { push?: number; status?: number } = {},
	) {
		if (!run.bitmovinEncodingId || !deps.schedulePushSilence) return;
		const deadlineAt = Math.min(
			Math.max(retry.push ?? 0, pullDeadline(run, registration)),
			Math.max(retry.status ?? 0, statusDeadline(run)),
		);
		const check = {
			runId: run.id,
			encodingId: run.bitmovinEncodingId,
			registrationId: registration.id,
			providerWebhookId: registration.providerWebhookId,
			deadlineAt: new Date(deadlineAt).toISOString(),
		};
		await deps.schedulePushSilence(check);
		nextChecks.set(channelId, check);
	}
	async function evaluateAlert(
		row: HeartbeatChannel,
		currentRun: {
			id: string;
			createdAt: Date;
			lastHeartbeatAt?: Date | null;
		} | null,
		token: HeartbeatAlertFence | null,
	) {
		if (row.purpose === "PROBE" || row.status !== "RUNNING") return;
		const anchor = currentRun
			? (currentRun.lastHeartbeatAt ?? currentRun.createdAt)
			: row.updatedAt;
		const args = [
			row.id,
			"RUNNING",
			anchor.toISOString(),
			{ programStartAt: row.programStartAt, programEndAt: row.programEndAt },
			currentRun
				? { id: currentRun.id, createdAt: currentRun.createdAt }
				: null,
		] as const;
		if (token) await deps.alertEngine?.(...args, token);
		else await deps.alertEngine?.(...args);
	}
	// Keep ownership across repeat ticks until the physical poll settles. An
	// injected transport may ignore abort; that must not create more requests.
	const pendingPolls = new Map<
		string,
		{
			runId?: string;
			encodingId?: string | null;
			token: HeartbeatPollToken | null;
		}
	>();
	const failedTick: SweepTickResult = {
		lifecycle: "UNOBSERVED",
		terminal: false,
		pollFailed: true,
		discarded: false,
		unknownSince: null,
	};
	type CapturedTick = {
		tick: SweepTickResult;
		token: HeartbeatPollToken | null;
	};
	const pollWithinBudget = async (
		liveChannelId: string,
		run: RunLifecycleRow | null,
		statusOnly: boolean,
	): Promise<CapturedTick | null> => {
		const held = pendingPolls.get(liveChannelId);
		if (held) {
			// Staleness can progress while the first physical read is stuck.
			// Reuse its fence for the same run without claiming another epoch.
			return held.runId === run?.id &&
				held.encodingId === run?.bitmovinEncodingId
				? { tick: failedTick, token: held.token }
				: null;
		}
		const owner = {
			runId: run?.id,
			encodingId: run?.bitmovinEncodingId,
			token: null as HeartbeatPollToken | null,
		};
		pendingPolls.set(liveChannelId, owner);
		const controller = new AbortController();
		const pending = (async () => {
			if (run?.bitmovinEncodingId) {
				// Own the physical poll before bumping its database epoch. A
				// competing check must not invalidate a read it will skip.
				const token = await actions.providerLifecycle.claimHeartbeatPoll(run);
				if (!token) return null;
				owner.token = token;
				if (deps.schedulePushSilence && !statusOnly) {
					owner.token = {
						...token,
						pushObservation: {
							at: run.lastHeartbeatPushAt ?? null,
							webhookId: run.lastHeartbeatPushWebhookId ?? null,
						},
					};
				}
			}
			if (controller.signal.aborted)
				return { tick: failedTick, token: owner.token };
			const tick = await actions.sweepTick(liveChannelId, {
				run,
				token: owner.token,
				signal: controller.signal,
				statusOnly,
			});
			return { tick, token: owner.token };
		})()
			.catch((err) => {
				if (!controller.signal.aborted) {
					console.error(
						`[live-channel] heartbeat poll for ${liveChannelId} failed:`,
						err instanceof Error ? err.message : err,
					);
				}
				return { tick: failedTick, token: owner.token };
			})
			.finally(() => {
				pendingPolls.delete(liveChannelId);
			});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<CapturedTick>((resolve) => {
			timer = setTimeout(() => {
				controller.abort(new Error("Live monitoring deadline exceeded"));
				resolve({ tick: failedTick, token: owner.token });
			}, deps.perChannelTimeoutMs ?? HEARTBEAT_SWEEP_PER_CHANNEL_TIMEOUT_MS);
		});
		try {
			return await Promise.race([pending, deadline]);
		} finally {
			clearTimeout(timer);
		}
	};

	// One channel's bounded poll followed by awaited alert finalization.
	const processChannel = async (
		row: HeartbeatChannel,
		opts?: { run: RunLifecycleRow; statusOnly: boolean },
	): Promise<ChannelTickOutcome> => {
		/**
		 * the RUN first — it is the identity everything below is
		 * fenced on.  PR2 / #243 already read it for the stale
		 * anchor and the alert scope; it moved ahead of the poll so the poll
		 * itself can carry the token. Null = looked, no run row.
		 */
		let currentRun: RunLifecycleRow | null = null;
		try {
			currentRun =
				opts?.run ?? (await actions.providerLifecycle.loadCurrentRun(row.id));
		} catch (err) {
			console.error(
				`[live-channel] run read for ${row.id} failed:`,
				err instanceof Error ? err.message : err,
			);
			return { pollFailed: true };
		}
		if (!opts && deps.schedulePushSilence && currentRun?.status === "RUNNING") {
			try {
				const registration = await registrationOf(row, currentRun);
				if (registration) {
					const pending = nextChecks.get(row.id);
					const nowMs = Date.parse(deps.now());
					if (
						!pending ||
						pending.runId !== currentRun.id ||
						pending.encodingId !== currentRun.bitmovinEncodingId ||
						pending.registrationId !== registration.id ||
						pending.providerWebhookId !== registration.providerWebhookId ||
						Date.parse(pending.deadlineAt) + HEARTBEAT_SWEEP_INTERVAL_MS < nowMs
					) {
						await scheduleCheck(row.id, currentRun, registration);
					}
					return { pollFailed: false, claimSkipped: true };
				}
				nextChecks.delete(row.id);
			} catch (err) {
				console.error(
					`[live-channel] Push check scheduling for ${row.id} failed:`,
					err instanceof Error ? err.message : err,
				);
				return { pollFailed: true };
			}
		}
		const captured = await pollWithinBudget(
			row.id,
			currentRun,
			opts?.statusOnly ?? false,
		);
		if (!captured) return { pollFailed: false, claimSkipped: true };
		const { tick, token } = captured;
		if (tick.terminal) {
			// Reconciled terminal: the channel left RUNNING under this tick;
			// the orphan resolver retires its open alerts on the next sweep.
			return { pollFailed: false, terminal: true };
		}
		if (tick.discarded) {
			// A fenced-out late result: no sample landed, so no alert
			// evaluation either — it would judge a window a newer tick owns.
			return { pollFailed: false, discarded: true };
		}
		const pollFailed = tick.pollFailed;
		/**
		 * UNKNOWN past grace (§14.5 item 3): alert ONCE, on the first tick
		 * whose clock is past `unknownSince + grace` — an edge one sweep
		 * interval wide, not a level, so a long outage does not page every
		 * 30 s. The customer strip shows the window itself from the columns.
		 */
		if (tick.lifecycle === "UNKNOWN" && tick.unknownSince) {
			const nowMs = new Date(deps.now()).getTime();
			if (providerUnknownPastGrace(tick.unknownSince, nowMs)) {
				const message = `provider status for this run's encoding has been unconfirmed since ${tick.unknownSince.toISOString()} (past the ${PROVIDER_UNKNOWN_GRACE_MS / 60_000}-minute grace) — the encoding may or may not be up; every id is kept and Stop remains available`;
				try {
					const claimed =
						currentRun !== null &&
						token !== null &&
						(await actions.providerLifecycle.claimUnknownAlert(
							currentRun,
							token,
							new Date(deps.now()),
						));
					if (claimed) {
						console.error(`[live-channel] ${row.id}: ${message}`);
						await emitChannelEvent(deps, "CHANNEL_ERROR", row.id, message);
					}
				} catch (err) {
					// No marker landed, so a later sweep retries instead of losing
					// the alert because one edge tick or DB write failed.
					console.error(
						`[live-channel] could not persist provider-unknown alert transition for ${row.id}:`,
						err instanceof Error ? err.message : err,
					);
				}
			}
		}
		if (!opts?.statusOnly && (token || !currentRun?.bitmovinEncodingId)) {
			try {
				await evaluateAlert(
					row,
					currentRun,
					tick.outdated && token ? { ...token, freshnessOnly: true } : token,
				);
			} catch (err) {
				console.error(
					`[alerts] evaluation for ${row.id} failed:`,
					err instanceof Error ? err.message : err,
				);
			}
		}
		return { pollFailed };
	};
	// at most ONE sweep runs at a time
	// (the 30s repeat scheduler must never pile on), and every channel is polled
	// under a per-channel deadline with a bounded parallel lane count so one
	// hung provider cannot stall the other lanes. Alert finalization is awaited
	// after the poll deadline, so a timed-out poll still evaluates staleness.
	const runSweep = async (): Promise<HeartbeatSweepResult> => {
		// Terminal feeder-stop intent is a durable second phase. It must keep
		// retrying after the channel left RUNNING, so it rides this repeatable
		// sweep before the RUNNING-only channel query.
		try {
			await actions.providerLifecycle.retryPendingTerminalFeederStops();
		} catch (err) {
			console.error(
				"[live-channel] terminal feeder-stop retry scan failed:",
				err instanceof Error ? err.message : err,
			);
		}
		// Ended runs get their heartbeat summary here, on the same best-effort
		// terms: a failure is logged and the poll loop below still runs.
		try {
			await deps.summarizeEndedRuns?.();
		} catch (err) {
			console.error(
				"[live-channel] run heartbeat summary pass failed:",
				err instanceof Error ? err.message : err,
			);
		}
		const rows = await deps.prisma.liveChannel.findMany({
			where: { status: "RUNNING" },
			// programStartAt/programEndAt ride the sweep's own read (review-223
			// F10) — the engine used to re-read them per channel per tick.
			select: channelSelect,
		});
		let failed = 0;
		let terminal = 0;
		let discarded = 0;
		let claimSkipped = 0;

		await runChannelsBounded(rows, processChannel, {
			concurrency: deps.sweepConcurrency ?? HEARTBEAT_SWEEP_CONCURRENCY,
			onOutcome: (_row, outcome) => {
				if (outcome === CHANNEL_TIMED_OUT || outcome.pollFailed) {
					failed += 1;
				} else if (outcome.terminal) {
					terminal += 1;
				} else if (outcome.discarded) {
					discarded += 1;
				} else if (outcome.claimSkipped) {
					claimSkipped += 1;
				}
			},
		});
		// Remove bookkeeping for a completed or displaced run. The delayed
		// job verifies the exact run again before doing any provider work.
		if (nextChecks.size > 0) {
			const active = new Set(rows.map((row) => row.id));
			for (const channelId of nextChecks.keys()) {
				if (!active.has(channelId)) nextChecks.delete(channelId);
			}
		}
		// Best-effort like everything else in the sweep: a resolver failure
		// must not starve heartbeat collection.
		try {
			await deps.resolveOrphanedAlerts?.(new Set(rows.map((row) => row.id)));
		} catch (err) {
			console.error(
				"[alerts] orphan resolve failed:",
				err instanceof Error ? err.message : err,
			);
		}
		return {
			polled: rows.length - failed - terminal - discarded - claimSkipped,
			failed,
			...(terminal > 0 ? { terminal } : {}),
			...(discarded > 0 ? { discarded } : {}),
			...(claimSkipped > 0 ? { claimSkipped } : {}),
		};
	};
	async function channelForRun(runId: string) {
		const run = await deps.prisma.liveChannelRun.findFirst({
			where: { id: runId },
			select: { liveChannel: { select: channelSelect } },
		});
		return run?.liveChannel ?? null;
	}

	return Object.assign(createSingleFlightSweep(runSweep), {
		async receivePush(event: PushHeartbeatReceipt): Promise<void> {
			const packet = parsePushHeartbeatReceipt(event);
			if (!packet) return;
			const alerts: EmitInput[] = [];
			const landed = await heartbeatDoor.recordPushHeartbeat(
				packet,
				(prior, at, raw) => {
					const previous = heartbeatSampleRef(prior)?.raw as
						| LiveHeartbeatSample
						| undefined;
					return redactSecrets({
						at: at.toISOString(),
						raw,
						deltas: computeHeartbeatDeltas(previous, raw),
						source: "PUSH",
					});
				},
				async (transaction, { channel, run, sample }) => {
					if (channel.purpose === "PROBE") return;
					await deps.alertEngine?.(
						channel.id,
						"RUNNING",
						sample.at,
						{
							programStartAt: channel.programStartAt,
							programEndAt: channel.programEndAt,
						},
						run,
						{
							transaction,
							emitEvent: async (event) => {
								alerts.push(event);
							},
						},
					);
				},
			);
			if (!landed) return;
			// Deliver notifications only after the alert records are visible to
			// the notification consumer.
			for (const alert of alerts) await deps.emitEvent?.(alert);
			logHeartbeatStateChanges(
				landed.channel.id,
				heartbeatSampleRef(landed.previous),
				{ at: landed.sample.at, raw: landed.sample.raw },
			);
			await actions.pruneHeartbeatHistory(landed.channel.id, landed.sample.at);
		},

		async reconcileSilence(check: PushSilenceCheck): Promise<void> {
			const row = await channelForRun(check.runId);
			if (row?.status !== "RUNNING") return;
			const run = await actions.providerLifecycle.loadCurrentRun(row.id);
			if (
				run?.status !== "RUNNING" ||
				run.id !== check.runId ||
				run.bitmovinEncodingId !== check.encodingId
			)
				return;
			const registration = await registrationOf(row, run);
			if (
				!registration ||
				registration.id !== check.registrationId ||
				registration.providerWebhookId !== check.providerWebhookId
			)
				return;
			const nowMs = Date.parse(deps.now());
			const pushDue = pullDeadline(run, registration) <= nowMs;
			const statusDue = statusDeadline(run) <= nowMs;
			if (pushDue || statusDue) {
				const result = await processChannel(row, { run, statusOnly: !pushDue });
				if (result.terminal) {
					nextChecks.delete(row.id);
					return;
				}
			}
			const refreshed = await actions.providerLifecycle.loadCurrentRun(row.id);
			if (
				refreshed?.status !== "RUNNING" ||
				refreshed.id !== check.runId ||
				refreshed.bitmovinEncodingId !== check.encodingId
			)
				return;
			await scheduleCheck(row.id, refreshed, registration, {
				...(pushDue ? { push: nowMs + HEARTBEAT_SWEEP_INTERVAL_MS } : {}),
				...(pushDue || statusDue
					? { status: nowMs + HEARTBEAT_SWEEP_INTERVAL_MS }
					: {}),
			});
		},

		async observeInputChange(runId: string, encodingId: string): Promise<void> {
			const row = await channelForRun(runId);
			if (row?.status !== "RUNNING") return;
			const run = await actions.providerLifecycle.loadCurrentRun(row.id);
			if (run?.id !== runId || run.bitmovinEncodingId !== encodingId) return;
			// The event may describe an intermediate switch. Consult the
			// current input using the same poll fencing as the normal sweep.
			const outcome = await processChannel(row, { run, statusOnly: false });
			// Keep the signed receipt pending across skipped claims and transient
			// provider failures. A retry rechecks the run and encoder above.
			if (outcome.pollFailed || outcome.claimSkipped || outcome.discarded)
				throw new Error("Live input change is awaiting input confirmation");
		},

		async reconcileLifecycle(runId: string, encodingId: string): Promise<void> {
			const row = await channelForRun(runId);
			if (!row || !["RUNNING", "STOPPING", "PROVISIONING"].includes(row.status))
				return;
			const run = await actions.providerLifecycle.loadCurrentRun(row.id);
			if (run?.id !== runId || run.bitmovinEncodingId !== encodingId) return;
			const outcome = await processChannel(row, { run, statusOnly: true });
			if (outcome.pollFailed || !outcome.terminal)
				throw new Error(
					"Live terminal notification is awaiting provider confirmation",
				);
			nextChecks.delete(row.id);
		},
	});
}
