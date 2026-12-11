import { randomUUID } from "node:crypto";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAlertEngine } from "../alerts/engine";
import { fakeSdk } from "../orchestrator/fake-sdk";
import { createHeartbeatDoor } from "../orchestrator/run-mirror";
import {
	createProviderLifecycleReconciler,
	type RunLifecycleRow,
} from "./provider-lifecycle";
import { parsePushHeartbeatReceipt } from "./push-heartbeat";

const runtimeUrl = process.env.BITOVP_MONITORING_TEST_DATABASE_URL;
const adminUrl = process.env.BITOVP_MONITORING_TEST_ADMIN_URL;
const kinds = ["heartbeat", "provider terminal"] as const;
type Kind = (typeof kinds)[number];

function barrier() {
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}

async function backendPid(tx: AppTransactionClient) {
	const [row] = await tx.$queryRaw<{ pid: number }[]>`
		SELECT pg_backend_pid() AS pid`;
	if (!row) throw new Error("Missing PostgreSQL backend");
	return row.pid;
}

async function waitForBlockedBy(
	admin: AppPrismaClient,
	waiter: number,
	owner: number,
) {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const [row] = await admin.$queryRaw<{ blocked: boolean }[]>`
			SELECT ${owner}::integer = ANY(pg_blocking_pids(${waiter}::integer)) AS blocked`;
		if (row?.blocked) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("Cancellation did not wait for the poll's run lock");
}

/** Decorate a real transaction without replacing its queries or row locks. */
function instrumentTransactions(
	base: AppPrismaClient,
	decorate: (tx: AppTransactionClient) => Promise<AppTransactionClient>,
): AppPrismaClient {
	return new Proxy(base, {
		get(target, key) {
			if (key === "$transaction") {
				return (fn: (tx: AppTransactionClient) => Promise<unknown>) =>
					target.$transaction(async (tx) => fn(await decorate(tx)), {
						maxWait: 5_000,
						timeout: 10_000,
					});
			}
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe.runIf(Boolean(runtimeUrl && adminUrl))(
	"real PostgreSQL poll and channel transition lock ordering",
	() => {
		const organizationIds: [string, string] = [randomUUID(), randomUUID()];
		const now = new Date("2026-10-19T00:00:00Z");
		let admin: AppPrismaClient;
		let runtime: AppPrismaClient;
		let tenant: AppPrismaClient;
		let otherTenant: AppPrismaClient;

		beforeAll(async () => {
			for (const value of [runtimeUrl, adminUrl]) {
				if (
					!value ||
					!["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname)
				) {
					throw new Error(
						"Poll lock tests require dedicated loopback PostgreSQL URLs",
					);
				}
			}
			admin = createPrismaClient(adminUrl);
			runtime = createPrismaClient(runtimeUrl);
			tenant = createTenantPrismaClient(runtime, organizationIds[0]);
			otherTenant = createTenantPrismaClient(runtime, organizationIds[1]);
			for (const id of organizationIds) {
				await admin.organization.create({
					data: { id, name: "Poll lock test", slug: `test-${id}` },
				});
			}
		});

		afterAll(async () => {
			try {
				if (admin) {
					await admin.liveChannel.deleteMany({
						where: { organizationId: { in: organizationIds } },
					});
					await admin.webhookRegistration.deleteMany({
						where: { organizationId: { in: organizationIds } },
					});
					await admin.bitmovinAccount.deleteMany({
						where: { organizationId: { in: organizationIds } },
					});
					await admin.organization.deleteMany({
						where: { id: { in: organizationIds } },
					});
				}
			} finally {
				if (runtime) await runtime.$disconnect();
				if (admin) await admin.$disconnect();
			}
		});

		async function fixture(client = tenant) {
			const encodingId = `test-${randomUUID()}`;
			const channel = await client.liveChannel.create({
				data: {
					name: "Poll transition lock test",
					status: "RUNNING",
					plan: {},
					bitmovinEncodingId: encodingId,
				},
			});
			const run = await client.liveChannelRun.create({
				data: {
					liveChannelId: channel.id,
					seq: 1,
					status: "RUNNING",
					bitmovinEncodingId: encodingId,
					outputPrefix: "",
					heartbeatPollEpoch: 7,
				},
			});
			return { channel, run, encodingId };
		}

		function poll(
			kind: Kind,
			client: AppPrismaClient,
			channelId: string,
			run: RunLifecycleRow,
			encodingId: string,
			epoch = 7,
		) {
			const emitChannel = vi.fn(async () => {});
			const enqueueFeederJob = vi.fn(async () => {});
			const result =
				kind === "heartbeat"
					? createHeartbeatDoor(client).recordHeartbeat(
							channelId,
							encodingId,
							now,
							{ at: now.toISOString(), raw: {} },
							{ runId: run.id, encodingId, epoch },
							{ raw: {}, deltas: {} },
						)
					: createProviderLifecycleReconciler({
							prisma: client,
							now: () => now.toISOString(),
							emitChannel,
							enqueueFeederJob,
						}).reconcile({
							channel: { id: channelId },
							run,
							encodingId,
							sdk: fakeSdk({
								getEncodingStatus: async () => ({ status: "FINISHED" }),
							}),
							fence: { epoch },
						});
			return { result, emitChannel, enqueueFeederJob };
		}

		function expectDiscarded(kind: Kind, result: unknown) {
			if (kind === "heartbeat") expect(result).toBe(false);
			else
				expect(result).toMatchObject({
					landed: false,
					terminalised: false,
					channelLanded: false,
				});
		}

		it("projects verified Push once and fences older Pulls and foreign runs", async () => {
			const account = await tenant.bitmovinAccount.create({
				data: { label: "Heartbeat account", encryptedApiKey: "test-only" },
			});
			const encodingId = randomUUID();
			const webhookId = randomUUID();
			const openedAt = new Date(now.getTime() - 60_000);
			const channel = await tenant.liveChannel.create({
				data: {
					name: "Verified Push projection",
					status: "RUNNING",
					plan: {},
					bitmovinAccountId: account.id,
					bitmovinEncodingId: encodingId,
				},
			});
			const run = await tenant.liveChannelRun.create({
				data: {
					liveChannelId: channel.id,
					seq: 1,
					status: "RUNNING",
					bitmovinEncodingId: encodingId,
					outputPrefix: "",
					heartbeatPollEpoch: 7,
					createdAt: openedAt,
					runningSince: openedAt,
				},
			});
			const registration = await tenant.webhookRegistration.create({
				data: {
					scope: "hb",
					kind: "liveEncodingHeartbeat",
					encodingId,
					bitmovinAccountId: account.id,
					liveChannelRunId: run.id,
					status: "ACTIVE",
					providerWebhookId: webhookId,
					tokenHash: "token-hash",
					registeredAt: openedAt,
					configuration: {
						v: 1,
						mode: "PER_ENCODING",
						registrationId: randomUUID(),
						runId: run.id,
						channelId: channel.id,
						requestedEncoderVersion: null,
						resolvedEncoderVersion: "2.285.0",
						intervalS: 20,
						createAttempted: true,
					},
				},
			});
			const pull = createHeartbeatDoor(tenant);
			const originalAt = new Date(now.getTime() - 30_000);
			const providerAt = new Date(now.getTime() - 20_000);
			const pullRaw = {
				timestamp: providerAt.toISOString(),
				ingest: { status: "DISCONNECTED" },
			};
			const olderProviderPush = new Date(now.getTime() - 25_000);
			const next = new Date(now.getTime() + 30_000);
			const token = {
				runId: run.id,
				encodingId,
				epoch: 7,
				pushObservation: { at: null, webhookId: null },
			};
			await expect(
				pull.recordHeartbeat(
					channel.id,
					encodingId,
					originalAt,
					{ at: originalAt.toISOString(), raw: pullRaw },
					token,
					{ raw: pullRaw, deltas: {} },
				),
			).resolves.toBe(true);
			function deliver(
				prisma: AppPrismaClient,
				at: Date,
				status = "CONNECTED",
			) {
				const sample = parsePushHeartbeatReceipt({
					eventType: "LIVE_ENCODING_HEARTBEAT",
					signatureValid: true,
					liveChannelRunId: run.id,
					receiverTokenHash: "token-hash",
					receivedAt: new Date(at.getTime() + 1_000),
					raw: {
						eventType: "LIVE_ENCODING_HEARTBEAT",
						webhookId,
						encoding: { id: encodingId },
						value: {
							timestamp: at.toISOString(),
							ingest: { status },
						},
					},
				});
				if (!sample) throw new Error("test heartbeat did not parse");
				return createHeartbeatDoor(prisma).recordPushHeartbeat(
					sample,
					(_prior, at, raw) => ({
						at: at.toISOString(),
						raw,
						deltas: {},
						source: "PUSH",
					}),
				);
			}
			await expect(deliver(otherTenant, now)).resolves.toBeNull();
			await expect(deliver(tenant, olderProviderPush)).resolves.toBeNull();
			expect(
				await tenant.liveChannelRun.findUnique({ where: { id: run.id } }),
			).toMatchObject({
				lastHeartbeatAt: originalAt,
				lastHeartbeat: { raw: pullRaw },
				lastHeartbeatPushAt: null,
				lastHeartbeatPushWebhookId: null,
			});
			const nextPullAt = new Date(now.getTime() - 5_000);
			const nextPullRaw = {
				timestamp: new Date(now.getTime() - 10_000).toISOString(),
				ingest: { status: "DISCONNECTED" },
			};
			// A delayed Push behind the last provider observation cannot
			// invalidate the Pull already in flight.
			await expect(
				pull.recordHeartbeat(
					channel.id,
					encodingId,
					nextPullAt,
					{ at: nextPullAt.toISOString(), raw: nextPullRaw },
					token,
					{ raw: nextPullRaw, deltas: {} },
				),
			).resolves.toBe(true);
			const landed = await deliver(tenant, now, "DISCONNECTED");
			expect(landed).toMatchObject({
				runScope: { id: run.id },
				sample: { source: "PUSH" },
				replayed: false,
			});
			await expect(deliver(tenant, now)).resolves.toMatchObject({
				replayed: true,
				token: { runId: run.id, encodingId, epoch: 7 },
				runScope: { lastHeartbeatAt: now },
			});
			if (!landed) throw new Error("Push projection did not land");
			await tenant.alertRule.create({
				data: {
					liveChannelId: channel.id,
					metric: "INPUT_DISCONNECTED",
					windowPolls: 1,
				},
			});
			// A status-only deadline claims a new epoch after the sample commits.
			// It does not replace that sample or evaluate its input rules.
			await tenant.liveChannelRun.update({
				where: { id: run.id },
				data: { heartbeatPollEpoch: { increment: 1 } },
			});
			const evaluate = createAlertEngine({
				prisma: tenant,
				now: () => now,
				sweepIntervalMs: 30_000,
			});
			const pushFence = { ...landed.token, source: "PUSH" as const };
			await expect(
				evaluate(
					channel.id,
					"RUNNING",
					now.toISOString(),
					{
						programStartAt: null,
						programEndAt: null,
					},
					landed.runScope,
					pushFence,
				),
			).resolves.toEqual({ opened: 1, resolved: 0 });
			await expect(deliver(tenant, originalAt)).resolves.toBeNull();
			await expect(
				pull.recordHeartbeat(
					channel.id,
					encodingId,
					new Date(now.getTime() + 1_000),
					{ at: now.toISOString(), raw: {} },
					token,
					{ raw: {}, deltas: {} },
				),
			).resolves.toBe(false);

			await expect(deliver(tenant, next)).resolves.toMatchObject({
				replayed: false,
			});
			await expect(deliver(tenant, now)).resolves.toMatchObject({
				replayed: true,
				runScope: { lastHeartbeatAt: next },
			});
			await expect(deliver(tenant, olderProviderPush)).resolves.toBeNull();
			await tenant.webhookRegistration.update({
				where: { id: registration.id },
				data: { status: "FAILED" },
			});
			await expect(deliver(tenant, now)).resolves.toBeNull();
			expect(
				await tenant.liveHeartbeat.findMany({
					where: { liveChannelRunId: run.id },
					orderBy: { at: "asc" },
					select: { at: true, source: true },
				}),
			).toEqual([
				{ at: originalAt, source: "POLL" },
				{ at: nextPullAt, source: "POLL" },
				{ at: now, source: "PUSH" },
				{ at: next, source: "PUSH" },
			]);
			expect(
				await tenant.liveChannelRun.findUnique({ where: { id: run.id } }),
			).toMatchObject({
				lastHeartbeatPushAt: next,
				lastHeartbeatPushWebhookId: webhookId,
				lastHeartbeatAt: next,
			});
		});

		it.each([
			"lost response",
			"open STOP",
		] as const)("rolls back a late CANCELED poll after %s", async (stage) => {
			const { channel, run, encodingId } = await fixture();
			const response = barrier();
			const started = barrier();
			const status = vi.fn(async () => {
				started.release();
				await response.ready;
				return { status: "CANCELED" as const };
			});
			const emitChannel = vi.fn(async () => {});
			const enqueueFeederJob = vi.fn(async () => {});
			const result = createProviderLifecycleReconciler({
				prisma: tenant,
				now: () => now.toISOString(),
				emitChannel,
				enqueueFeederJob,
			}).reconcile({
				channel,
				run,
				encodingId,
				fence: { epoch: 7 },
				sdk: fakeSdk({ getEncodingStatus: status }),
			});
			try {
				await started.ready;
				await tenant.liveEffectClaim.create({
					data: {
						liveChannelId: channel.id,
						liveChannelRunId: run.id,
						providerEncodingId: encodingId,
						action: "STOP",
						state: stage === "lost response" ? "AMBIGUOUS" : "DISPATCHING",
						generation: 1,
						token: randomUUID(),
						idempotencyKey: randomUUID(),
						ownerId: "poll-test",
						expiresAt: now,
						dispatchedAt: now,
					},
				});
				if (stage === "lost response") {
					const data = {
						status: "ERROR" as const,
						error: "STOP response lost",
					};
					await tenant.liveChannel.update({ where: { id: channel.id }, data });
					await tenant.liveChannelRun.update({ where: { id: run.id }, data });
				}
				const beforeChannel = await tenant.liveChannel.findUniqueOrThrow({
					where: { id: channel.id },
				});
				const beforeRun = await tenant.liveChannelRun.findUniqueOrThrow({
					where: { id: run.id },
				});
				response.release();
				expectDiscarded("provider terminal", await result);
				expect(
					await tenant.liveChannel.findUniqueOrThrow({
						where: { id: channel.id },
					}),
				).toEqual(beforeChannel);
				expect(
					await tenant.liveChannelRun.findUniqueOrThrow({
						where: { id: run.id },
					}),
				).toEqual(beforeRun);
				expect(status).toHaveBeenCalledOnce();
				expect(emitChannel).not.toHaveBeenCalled();
				expect(enqueueFeederJob).not.toHaveBeenCalled();
			} finally {
				response.release();
				await result;
			}
		});

		it.each([
			"RUNNING",
			"timeout",
		] as const)("preserves terminal evidence when an in-flight %s read returns", async (word) => {
			const { channel, run, encodingId } = await fixture();
			const response = barrier();
			const started = barrier();
			const emitChannel = vi.fn(async () => {});
			const enqueueFeederJob = vi.fn(async () => {});
			const providerStatus = vi.fn(async () => {
				started.release();
				await response.ready;
				if (word === "timeout") throw new Error("readback timed out");
				return { status: word };
			});
			const result = createProviderLifecycleReconciler({
				prisma: tenant,
				now: () => now.toISOString(),
				emitChannel,
				enqueueFeederJob,
			}).reconcile({
				channel,
				run,
				encodingId,
				fence: { epoch: 7 },
				sdk: fakeSdk({ getEncodingStatus: providerStatus }),
			});
			try {
				await started.ready;
				// Another terminal writer can win without changing the poll epoch.
				const terminal = poll(
					"provider terminal",
					tenant,
					channel.id,
					run,
					encodingId,
				);
				expect(await terminal.result).toMatchObject({
					landed: true,
					terminalised: true,
					channelLanded: true,
				});
				const beforeRun = await tenant.liveChannelRun.findUniqueOrThrow({
					where: { id: run.id },
				});
				expect(beforeRun).toMatchObject({
					providerStatus: "FINISHED",
					providerStatusObservedAt: now,
					providerTerminalAt: now,
					endedAt: now,
					status: "STOPPED",
					heartbeatPollEpoch: 7,
				});
				response.release();
				expect(await result).toMatchObject({
					landed: false,
					channelLanded: false,
				});
				expect(
					await tenant.liveChannelRun.findUniqueOrThrow({
						where: { id: run.id },
					}),
				).toEqual(beforeRun);
				expect(providerStatus).toHaveBeenCalledOnce();
				expect(emitChannel).not.toHaveBeenCalled();
				expect(enqueueFeederJob).not.toHaveBeenCalled();
			} finally {
				response.release();
				await result;
			}
		});

		it("repairs a cached terminal projection under its current epoch without reading the provider again", async () => {
			const { channel, run, encodingId } = await fixture();
			const cached = await tenant.liveChannelRun.update({
				where: { id: run.id },
				data: {
					status: "STOPPED",
					providerStatus: "FINISHED",
					providerStatusObservedAt: now,
					providerTerminalAt: now,
					endedAt: now,
				},
			});
			const emitChannel = vi.fn(async () => {});
			const sdk = fakeSdk();
			const reconciler = createProviderLifecycleReconciler({
				prisma: tenant,
				now: () => now.toISOString(),
				emitChannel,
				enqueueFeederJob: vi.fn(async () => {}),
			});
			const repair = (epoch: number) =>
				reconciler.reconcile({
					channel,
					run: cached,
					encodingId,
					sdk,
					fence: { epoch },
				});
			expectDiscarded("provider terminal", await repair(6));
			expect(
				await tenant.liveChannel.findUniqueOrThrow({
					where: { id: channel.id },
				}),
			).toEqual(channel);
			expect(emitChannel).not.toHaveBeenCalled();
			expect(
				await tenant.liveStopNotification.count({ where: { id: run.id } }),
			).toBe(0);
			expect(await repair(7)).toMatchObject({
				channelLanded: true,
				terminalised: false,
			});
			expect(
				(
					await tenant.liveChannel.findUniqueOrThrow({
						where: { id: channel.id },
					})
				).status,
			).toBe("STOPPED");
			expect(emitChannel).not.toHaveBeenCalled();
			expect(
				await tenant.liveStopNotification.findUniqueOrThrow({
					where: { id: run.id },
				}),
			).toMatchObject({
				id: run.id,
				channelId: channel.id,
				kind: "CHANNEL_STOPPED",
			});
			expect(sdk.getEncodingStatus).not.toHaveBeenCalled();
		});

		it("keeps a pending AISA encoder's terminal readback when a stale RUNNING observation arrives", async () => {
			const { channel, run, encodingId } = await fixture();
			const capturedRun = await tenant.liveChannelRun.update({
				where: { id: run.id },
				data: { aisaAnalysisId: randomUUID(), aisaStatus: "RUNNING" },
			});
			const emitChannel = vi.fn(async () => {});
			const enqueueFeederJob = vi.fn(async () => {});
			const reconciler = createProviderLifecycleReconciler({
				prisma: tenant,
				now: () => now.toISOString(),
				emitChannel,
				enqueueFeederJob,
			});
			const sdk = fakeSdk();
			const observed = (status: string) =>
				reconciler.reconcile({
					channel,
					run: capturedRun,
					encodingId,
					sdk,
					fence: { epoch: 7 },
					observation: { ok: true, status, observedAt: now.toISOString() },
				});
			await observed("FINISHED");
			const before = await tenant.liveChannelRun.findUniqueOrThrow({
				where: { id: run.id },
			});
			expect(before).toMatchObject({
				status: "RUNNING",
				providerStatus: "FINISHED",
				providerStatusObservedAt: now,
				providerTerminalAt: null,
				endedAt: null,
			});
			expect(await observed("RUNNING")).toMatchObject({
				landed: false,
				terminalised: false,
			});
			const cached = await reconciler.reconcile({
				channel,
				run: before,
				encodingId,
				sdk,
				fence: { epoch: 7 },
			});
			expect(cached).toMatchObject({
				lifecycle: "TERMINAL",
				terminalised: false,
				channelLanded: false,
			});
			expect(
				await tenant.liveChannelRun.findUniqueOrThrow({
					where: { id: run.id },
				}),
			).toEqual(before);
			expect(sdk.getEncodingStatus).not.toHaveBeenCalled();
			expect(emitChannel).not.toHaveBeenCalled();
			expect(enqueueFeederJob).not.toHaveBeenCalled();
		});

		it.each(
			kinds,
		)("discards %s instead of deadlocking with cancel-start", async (kind) => {
			const { channel, run, encodingId } = await fixture();
			const cancelAtChannel = barrier();
			const releaseCancelRun = barrier();
			const pollAtRun = barrier();
			const releasePollChannel = barrier();
			let cancelPid = 0;
			let pollPid = 0;
			// Match Web cancel-start's channel CAS followed by its latest-run update.
			const cancelResult = Promise.allSettled([
				tenant.$transaction(
					async (tx) => {
						cancelPid = await backendPid(tx);
						const current = await tx.liveChannel.findUniqueOrThrow({
							where: { id: channel.id },
						});
						const latest = await tx.liveChannelRun.findFirst({
							where: { liveChannelId: channel.id },
							orderBy: { seq: "desc" },
						});
						if (latest?.id !== run.id)
							throw new Error("Test latest run changed");
						const claimed = await tx.liveChannel.updateMany({
							where: {
								id: channel.id,
								status: "RUNNING",
								liveEffectFenceVersion: current.liveEffectFenceVersion,
							},
							data: { status: "STOPPING" },
						});
						if (claimed.count !== 1)
							throw new Error("Test cancellation claim lost");
						cancelAtChannel.release();
						await releaseCancelRun.ready;
						await tx.liveChannelRun.update({
							where: { id: latest.id },
							data: { cancelRequested: true, status: "STOPPING" },
						});
						return run.id;
					},
					{ maxWait: 5_000, timeout: 10_000 },
				),
			]);
			let pollResult: Promise<PromiseSettledResult<unknown>[]> | undefined;
			try {
				await Promise.race([
					cancelAtChannel.ready,
					cancelResult.then((result) => {
						throw new Error("Cancellation settled before its channel barrier", {
							cause: result,
						});
					}),
				]);
				const client = instrumentTransactions(tenant, async (tx) => {
					pollPid = await backendPid(tx);
					return new Proxy(tx, {
						get(target, key) {
							if (key === "liveChannelRun")
								return new Proxy(target.liveChannelRun, {
									get(delegate, method) {
										if (method === "updateMany")
											return async (
												...args: Parameters<typeof delegate.updateMany>
											) => {
												const result = await delegate.updateMany(...args);
												pollAtRun.release();
												await releasePollChannel.ready;
												return result;
											};
										return Reflect.get(delegate, method);
									},
								});
							return Reflect.get(target, key);
						},
					});
				});
				const attempt = poll(kind, client, channel.id, run, encodingId);
				pollResult = Promise.allSettled([attempt.result]);
				await Promise.race([
					pollAtRun.ready,
					pollResult.then((result) => {
						throw new Error("Poll settled before its run barrier", {
							cause: result,
						});
					}),
				]);
				releaseCancelRun.release();
				await waitForBlockedBy(admin, cancelPid, pollPid);
				releasePollChannel.release();
				const [observed] = await pollResult;
				expect(observed?.status).toBe("fulfilled");
				if (observed?.status === "fulfilled")
					expectDiscarded(kind, observed.value);
				expect(await cancelResult).toEqual([
					{ status: "fulfilled", value: run.id },
				]);
				expect(
					await tenant.liveChannel.findUnique({
						where: { id: channel.id },
						select: { status: true, lastHeartbeat: true },
					}),
				).toEqual({ status: "STOPPING", lastHeartbeat: null });
				expect(
					await tenant.liveChannelRun.findUnique({
						where: { id: run.id },
						select: {
							status: true,
							cancelRequested: true,
							lastHeartbeatAt: true,
							providerTerminalAt: true,
							providerFeederStopsEnqueuedAt: true,
						},
					}),
				).toEqual({
					status: "STOPPING",
					cancelRequested: true,
					lastHeartbeatAt: null,
					providerTerminalAt: null,
					providerFeederStopsEnqueuedAt: null,
				});
				expect(
					await tenant.liveHeartbeat.count({
						where: { liveChannelId: channel.id },
					}),
				).toBe(0);
				expect(attempt.emitChannel).not.toHaveBeenCalled();
				expect(attempt.enqueueFeederJob).not.toHaveBeenCalled();
			} finally {
				releaseCancelRun.release();
				releasePollChannel.release();
				await pollResult;
				await cancelResult;
			}
		}, 15_000);

		it.each(
			kinds,
		)("keeps %s fenced to the current run, encoding and tenant while permitting a valid poll", async (kind) => {
			for (const stale of [
				"epoch",
				"channel",
				"encoding",
				"latest run",
				"tenant",
				"foreign channel",
			] as const) {
				const { channel, run, encodingId } = await fixture();
				let channelId = channel.id;
				if (stale === "channel") channelId = (await fixture()).channel.id;
				if (stale === "encoding") {
					await tenant.liveChannel.update({
						where: { id: channel.id },
						data: { bitmovinEncodingId: `new-${encodingId}` },
					});
				}
				if (stale === "latest run") {
					await tenant.liveChannelRun.update({
						where: { id: run.id },
						data: { status: "ERROR", error: "Previous airing failed" },
					});
					await tenant.liveChannelRun.create({
						data: {
							liveChannelId: channel.id,
							seq: 2,
							status: "RUNNING",
							bitmovinEncodingId: `new-${encodingId}`,
							outputPrefix: "",
						},
					});
				}
				if (stale === "foreign channel") {
					const foreign = await fixture(otherTenant);
					await tenant.liveChannel.update({
						where: { id: channel.id },
						data: { bitmovinEncodingId: `new-${encodingId}` },
					});
					await otherTenant.liveChannel.update({
						where: { id: foreign.channel.id },
						data: { bitmovinEncodingId: encodingId },
					});
					channelId = foreign.channel.id;
				}
				const before = await tenant.liveChannelRun.findUniqueOrThrow({
					where: { id: run.id },
				});
				const beforeChannel = await tenant.liveChannel.findUniqueOrThrow({
					where: { id: channel.id },
				});
				const attempt = poll(
					kind,
					stale === "tenant" ? otherTenant : tenant,
					channelId,
					before,
					encodingId,
					stale === "epoch" ? 6 : 7,
				);
				expectDiscarded(kind, await attempt.result);
				expect(
					await tenant.liveChannelRun.findUniqueOrThrow({
						where: { id: run.id },
					}),
				).toEqual(before);
				expect(
					await tenant.liveChannel.findUniqueOrThrow({
						where: { id: channel.id },
					}),
				).toEqual(beforeChannel);
				expect(
					await tenant.liveHeartbeat.count({
						where: { liveChannelId: channel.id },
					}),
				).toBe(0);
				expect(attempt.emitChannel).not.toHaveBeenCalled();
				expect(attempt.enqueueFeederJob).not.toHaveBeenCalled();
			}
			const { channel, run, encodingId } = await fixture();
			const attempt = poll(kind, tenant, channel.id, run, encodingId);
			if (kind === "heartbeat") {
				expect(await attempt.result).toBe(true);
				expect(
					(
						await tenant.liveChannelRun.findUniqueOrThrow({
							where: { id: run.id },
						})
					).lastHeartbeatAt,
				).toEqual(now);
				expect(
					await tenant.liveHeartbeat.count({
						where: { liveChannelId: channel.id },
					}),
				).toBe(1);
			} else {
				expect(await attempt.result).toMatchObject({
					landed: true,
					terminalised: true,
					channelLanded: true,
				});
				expect(
					(
						await tenant.liveChannel.findUniqueOrThrow({
							where: { id: channel.id },
						})
					).status,
				).toBe("STOPPED");
				expect(attempt.emitChannel).not.toHaveBeenCalled();
				expect(
					await tenant.liveStopNotification.findUniqueOrThrow({
						where: { id: run.id },
					}),
				).toMatchObject({
					id: run.id,
					channelId: channel.id,
					kind: "CHANNEL_STOPPED",
				});
			}
		});
	},
);
