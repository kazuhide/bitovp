import { randomBytes, randomUUID } from "node:crypto";
import {
	AesGcmCipher,
	computeWebhookSignature,
	deriveWebhookKey,
	hashWebhookToken,
	newWebhookToken,
} from "@bitovp/core";
import {
	createPrismaClient,
	createTenantPrismaClient,
	readResetCleanupTask,
	resolveWebhookMasterSecret,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readInboundEncodingWake } from "../../../../worker/src/notify/dispatcher";
import type { ServerContext } from "./context";
import { readEncodingObservations } from "./encoding-observation";
import { snapshotResetCleanup } from "./reset-cleanup-snapshot";
import { deleteSelectedData } from "./selected-reset";
import { readDeliveryOverview } from "./webhook-delivery";
import { receiveSignedWebhook } from "./webhook-receiver";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const runtimeUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
describe.runIf(Boolean(adminUrl && runtimeUrl))(
	"signed provider observations under tenant isolation",
	() => {
		const admin = createPrismaClient(adminUrl),
			runtime = createPrismaClient(runtimeUrl);
		const org = randomUUID(),
			other = randomUUID();
		const db = createTenantPrismaClient(runtime, org);
		const cipher = new AesGcmCipher(randomBytes(32)),
			account = randomUUID();
		let master: string, version: string;
		const now = "2026-12-17T01:00:02.000Z";
		beforeAll(async () => {
			for (const id of [org, other])
				await admin.organization.create({
					data: { id, slug: id, name: "Webhook test" },
				});
			version = (
				await db.bitmovinAccount.create({
					data: { id: account, label: "fixture", encryptedApiKey: "fixture" },
				})
			).resourceScopeVersion;
			master = (await resolveWebhookMasterSecret({ prisma: db, cipher }))
				.secret;
		});
		afterAll(async () => {
			await db.appSetting.deleteMany({});
			await db.webhookRegistration.deleteMany();
			await db.webhookEvent.deleteMany();
			await db.liveHeartbeat.deleteMany();
			await db.liveChannelRun.deleteMany();
			await db.liveChannel.deleteMany();
			await db.encodingJob.deleteMany();
			await db.bitmovinAccount.deleteMany();
			await admin.organization.deleteMany({
				where: { id: { in: [org, other] } },
			});
			await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
		});

		async function subscribe(
			kind: string,
			id: string,
			owner: { encodingJobId: string } | { liveChannelRunId: string },
			token = newWebhookToken(),
		) {
			const notificationId = randomUUID();
			const reg = await db.webhookRegistration.create({
				data: {
					...owner,
					kind,
					encodingId: id,
					scope: "j",
					status: "ACTIVE",
					bitmovinAccountId: account,
					providerWebhookId: notificationId,
					tokenHash: hashWebhookToken(token),
					keyId: "test",
					registeredAt: new Date(now),
					configuration: {
						createAttempted: true,
						resourceScopeVersion: version,
					},
				},
			});
			return {
				reg,
				token,
				send: async (
					eventType: string,
					fields: Record<string, unknown> = {},
					eventId = randomUUID(),
				) => {
					const raw = JSON.stringify({
						eventId,
						notificationId,
						resourceId: id,
						eventType,
						state: "FIRED",
						...fields,
					});
					const res = await receiveSignedWebhook(
						new Request("http://test", {
							method: "POST",
							body: raw,
							headers: {
								"bitmovin-signature": computeWebhookSignature(
									raw,
									deriveWebhookKey(master, token),
								),
							},
						}),
						{ scope: "j", token },
						{
							ctx: () => ({ prisma: db, cipher }) as unknown as ServerContext,
							now: () => new Date(now),
						},
					);
					expect(res.status).toBe(200);
					return res.json();
				},
			};
		}
		async function vod() {
			const id = randomUUID();
			return db.encodingJob.create({
				data: {
					name: "Webhook test",
					status: "RUNNING",
					plan: {},
					bitmovinEncodingId: id,
					bitmovinAccountId: account,
					stepLog: [
						{
							kind: "AWAIT_ENCODING",
							status: "RUNNING",
							response: {
								encodingId: id,
								status: "RUNNING",
								progress: 51,
								observedAt: now,
							},
						},
					],
				},
			});
		}

		it("keeps both events on one subscription, ignores a replay and merges concurrent updates without promoting the job", async () => {
			const job = await vod();
			const { send } = await subscribe(
				"encodingStatusChanged",
				job.bitmovinEncodingId as string,
				{ encodingJobId: job.id },
			);
			const stage = (progress: number, triggeredAt: string) => ({
				triggeredAt,
				encodingStatus: { type: "Encoding", progress, status: "RUNNING" },
			});
			const event = randomUUID();
			const newest = stage(26, "2026-12-17T01:00:01.123456789Z");
			await send("ENCODING_STATUS_CHANGED", newest, event);
			await send(
				"ENCODING_STATUS_CHANGED",
				stage(100, "2026-12-17T01:00:01.123456788Z"),
			);
			expect(
				await send("ENCODING_STATUS_CHANGED", newest, event),
			).toMatchObject({ duplicate: true });
			const rows = await db.webhookEvent.findMany({
				where: { encodingJobId: job.id },
			});
			expect(rows).toHaveLength(2);
			expect(
				await Promise.all(rows.map((r) => readInboundEncodingWake(db, r))),
			).toEqual([null, null]);
			const get = async (prisma: typeof db) =>
				(await readEncodingObservations(prisma, [job])).get(job.id);
			expect(await get(db)).toMatchObject({
				registered: true,
				pollProgress: 51,
				lastPollAt: now,
				stages: [
					{ type: "Encoding", progress: 26, observedAt: newest.triggeredAt },
				],
			});
			expect(await get(createTenantPrismaClient(runtime, other))).toMatchObject(
				{
					registered: false,
					stages: [],
					lastWebhookAt: null,
					lastPollAt: null,
				},
			);
			expect(
				(await db.encodingJob.findUniqueOrThrow({ where: { id: job.id } }))
					.status,
			).toBe("RUNNING");
		});
		it("matches the exact manifest and wakes a manifest wait without waking a terminal encoding wait", async () => {
			const job = await vod(),
				id = randomUUID();
			const stepLog = [
				{
					kind: "CREATE_MANIFEST_DASH",
					status: "DONE",
					resourceAccount: { id: account, version },
					resourceId: id,
				},
			];
			await db.encodingJob.update({ where: { id: job.id }, data: { stepLog } });
			const { send } = await subscribe("manifestError", id, {
				encodingJobId: job.id,
			});
			await send("MANIFEST_ERROR", { manifestId: id });
			const event = await db.webhookEvent.findFirstOrThrow({
				where: { encodingJobId: job.id },
			});
			expect(await readInboundEncodingWake(db, event)).toEqual({
				encodingId: id,
				vodTerminal: false,
			});
			expect(
				(await readEncodingObservations(db, [{ ...job, stepLog }])).get(job.id)
					?.manifests,
			).toEqual([{ manifestId: id, status: "ERROR", observedAt: now }]);
			// Simulate two separate resets. The first removed the job but kept
			// an unstamped registration older than the current credential scope.
			const parent = await vod();
			const orphanId = parent.bitmovinEncodingId as string;
			const { reg } = await subscribe("finished", orphanId, {
				encodingJobId: parent.id,
			});
			await db.webhookRegistration.update({
				where: { id: reg.id },
				data: {
					createdAt: new Date(0),
					configuration: { createAttempted: true },
				},
			});
			await db.encodingJob.delete({ where: { id: parent.id } });
			// A later reset must retain the exact creation account even when the
			// subscription predates credential stamps and the job will be deleted.
			const taskId = await db.$transaction((tx) =>
				snapshotResetCleanup(tx, new Set(["webhookRegistrations"]), cipher),
			);
			if (!taskId) throw new Error("Expected reset evidence");
			try {
				const task = await readResetCleanupTask(db, cipher, taskId);
				expect(
					task?.payload.webhooks.find((x) => x.encodingId === orphanId)
						?.resourceAccount,
				).toBe("conflict");
				expect(
					task?.payload.webhooks.find((x) => x.encodingId === id)
						?.resourceAccount,
				).toEqual({ id: account, version });
			} finally {
				await db.resetCleanupTask.delete({ where: { id: taskId } });
			}
			await db.encodingJob.update({
				where: { id: job.id },
				data: { stepLog: [] },
			});
			expect(await readInboundEncodingWake(db, event)).toBeNull();
		});
		it("stamps only the matching kind with a shared receiver and ignores a superseded encoding", async () => {
			const job = await vod(),
				id = job.bitmovinEncodingId as string;
			const owner = { encodingJobId: job.id };
			const a = await subscribe("finished", id, owner);
			const b = await subscribe("error", id, owner, a.token);
			await a.send("ENCODING_FINISHED");
			expect(
				(
					await db.webhookRegistration.findUniqueOrThrow({
						where: { id: b.reg.id },
					})
				).lastDeliveryAt,
			).toBeNull();
			const e = await db.webhookEvent.findFirstOrThrow({ where: owner });
			expect(await readInboundEncodingWake(db, e)).toEqual({
				encodingId: id,
				vodTerminal: true,
			});
			await db.encodingJob.update({
				where: { id: job.id },
				data: { bitmovinEncodingId: randomUUID() },
			});
			expect(await readInboundEncodingWake(db, e)).toBeNull();
		});
		it("recognizes a plain-key replay across upgrades while admitting another event on that same hook", async () => {
			const job = await vod(),
				id = job.bitmovinEncodingId as string;
			const owner = { encodingJobId: job.id };
			const { reg, send } = await subscribe("finished", id, owner);
			const notificationId = reg.providerWebhookId,
				eventId = randomUUID();
			await db.webhookEvent.create({
				data: {
					...owner,
					receiverTokenHash: reg.tokenHash,
					externalEventId: notificationId,
					signatureValid: true,
					eventType: "ENCODING_FINISHED",
					raw: {
						eventId,
						notificationId,
						resourceId: id,
						eventType: "ENCODING_FINISHED",
						state: "FIRED",
					},
				},
			});
			expect(await send("ENCODING_FINISHED", {}, eventId)).toMatchObject({
				duplicate: true,
			});
			expect(
				(
					await db.webhookRegistration.findUniqueOrThrow({
						where: { id: reg.id },
					})
				).lastDeliveryAt,
			).toBeNull();
			await send("ENCODING_FINISHED");
			expect(await db.webhookEvent.count({ where: owner })).toBe(2);
			// SET NULL removes the registration owner while the historical inbox
			// keeps its original owner ID. The token's identity is unchanged.
			await db.encodingJob.delete({ where: { id: job.id } });
			expect(
				(
					await db.webhookRegistration.findUniqueOrThrow({
						where: { id: reg.id },
					})
				).encodingJobId,
			).toBeNull();
			expect(await send("ENCODING_FINISHED", {}, eventId)).toMatchObject({
				duplicate: true,
			});
			expect(
				await db.webhookEvent.count({
					where: { receiverTokenHash: reg.tokenHash },
				}),
			).toBe(2);
		});

		it("reports partial coverage while matching receipts to the stamped account, including singleton jobs", async () => {
			const job = await vod(),
				id = job.bitmovinEncodingId as string;
			const owner = { encodingJobId: job.id };
			const stepLog = [id, randomUUID()].map((resourceId) => ({
				kind: "CREATE_ENCODING",
				status: "DONE",
				resourceId,
				resourceAccount: { id: account, version },
			}));
			await db.encodingJob.update({ where: { id: job.id }, data: { stepLog } });
			const { send } = await subscribe("encodingStatusChanged", id, owner);
			await send("ENCODING_STATUS_CHANGED", {
				triggeredAt: now,
				encodingStatus: { type: "Encoding", progress: 77, status: "RUNNING" },
			});
			const event = await db.webhookEvent.findFirstOrThrow({ where: owner });
			expect(
				(
					await readEncodingObservations(db, [
						{ ...job, stepLog, bitmovinEncodingId: null },
					])
				).get(job.id),
			).toMatchObject({
				registered: false,
				progressCoverage: { active: 1, total: 2 },
			});
			const changed = await db.bitmovinAccount.update({
				where: { id: account },
				data: { tenantOrgId: randomUUID() },
			});
			expect(changed.resourceScopeVersion).not.toBe(version);
			version = changed.resourceScopeVersion;
			expect(await readInboundEncodingWake(db, event)).toBeNull();
			const row = await db.webhookRegistration.findFirstOrThrow({
				where: owner,
			});
			expect(row.configuration).not.toHaveProperty("stages");
			expect(
				(await readEncodingObservations(db, [job])).get(job.id),
			).toMatchObject({ registered: false, stages: [], lastWebhookAt: null });
		});
		it("separates Live input, manifest readiness and terminal checks from actual Poll samples", async () => {
			const id = randomUUID(),
				dash = randomUUID(),
				hls = randomUUID();
			const resourceAccount = { id: account, version };
			const channel = await db.liveChannel.create({
				data: { name: "Live", plan: {}, bitmovinAccountId: account },
			});
			const run = await db.liveChannelRun.create({
				data: {
					liveChannelId: channel.id,
					bitmovinEncodingId: id,
					seq: 1,
					status: "RUNNING",
					outputPrefix: "run1",
					stepLog: [
						{
							kind: "CREATE_ENCODING",
							status: "DONE",
							resourceId: id,
							resourceAccount,
						},
						{
							kind: "CREATE_MANIFEST_HLS",
							status: "DONE",
							resourceId: hls,
							resourceAccount,
						},
						{
							kind: "CREATE_MANIFEST_DASH",
							status: "DONE",
							resourceId: dash,
							resourceAccount,
						},
						{
							kind: "START_LIVE_ENCODING",
							startedAt: now,
							finishedAt: new Date(Date.parse(now) + 5).toISOString(),
							status: "DONE",
							response: { started: true },
							request: {
								streamKey: "fixture-secret",
								refs: {
									encodingId: id,
									liveHlsManifestIds: [hls],
									liveDashManifestIds: [dash],
								},
							},
						},
					],
				},
			});
			const owner = { liveChannelRunId: run.id };
			for (const [kind, type] of [
				["liveInputStreamChanged", "LIVE_INPUT_STREAM_CHANGED"],
				["liveManifestReady", "LIVE_MANIFEST_READY"],
				["error", "ENCODING_ERROR"],
			] as const) {
				const { send, reg } = await subscribe(kind, id, owner);
				const direct = kind === "liveManifestReady";
				await send(
					type,
					direct ? { manifest: { id: dash, type: "DASH" } } : {},
				);
				const event = await db.webhookEvent.findFirstOrThrow({
					where: { ...owner, eventType: type },
				});
				expect(await readInboundEncodingWake(db, event)).toEqual({
					encodingId: id,
					vodTerminal: false,
					...(kind === "error"
						? { liveTerminalRunId: run.id }
						: kind === "liveInputStreamChanged"
							? { liveChangeRunId: run.id }
							: {}),
				});
				if (direct) {
					await db.webhookEvent.update({
						where: { id: event.id },
						data: { processedAt: new Date(Date.parse(now) + 17) },
					});
					await send(type, { manifest: { id: hls, type: "HLS" } });
					await db.webhookRegistration.update({
						where: { id: reg.id },
						data: {
							updatedAt: new Date(now),
							configuration: {
								resourceScopeVersion: version,
								deliveredKind: kind,
								historyEpoch: "initial",
								historyStartedAt: now,
							},
						},
					});
					const at = Date.parse(now) + 100;
					const report = await readDeliveryOverview(db, at);
					expect(
						report.registrations.find((r) => r.id === reg.id),
					).toMatchObject({
						fired: null,
						muted: null,
						verified: 2,
						history: "unavailable",
						direct: {
							complete: true,
							manifests: expect.arrayContaining([
								{
									id: dash,
									format: "DASH",
									expected: true,
									receivedAt: now,
									processedAt: new Date(Date.parse(now) + 17).toISOString(),
								},
								{
									id: hls,
									format: "HLS",
									expected: true,
									receivedAt: now,
									processedAt: null,
								},
							]),
						},
					});
					// A removal attempt with no response cannot prove coverage
					// while the stream may still need notifications.
					await db.$executeRaw`UPDATE "WebhookRegistration" SET configuration=jsonb_set(configuration,'{firstRemovalAttemptAt}',to_jsonb(${new Date(Date.parse(now) + 50).toISOString()}::text)) WHERE id=${reg.id}::uuid`;
					const covered = async () =>
						(await readDeliveryOverview(db, at)).registrations.find(
							(r) => r.id === reg.id,
						)?.direct?.complete;
					expect(await covered()).toBe(false);
					await db.liveChannelRun.update({
						where: { id: run.id },
						data: { providerTerminalAt: new Date(Date.parse(now) + 30) },
					});
					expect(await covered()).toBe(true);
					// A recovered START only verifies the existing encoder.
					// Preserve both signed receipts but withhold negative claims.
					await db.$executeRaw`UPDATE "LiveChannelRun" SET "stepLog"=jsonb_set("stepLog",'{3,response,resumed}','true'::jsonb) WHERE id=${run.id}::uuid`;
					const recovered = await readDeliveryOverview(db, at);
					expect(
						recovered.registrations.find((r) => r.id === reg.id),
					).toMatchObject({
						verified: 2,
						direct: {
							complete: false,
							manifests: expect.arrayContaining([
								expect.objectContaining({ id: hls, receivedAt: now }),
								expect.objectContaining({ id: dash, receivedAt: now }),
							]),
						},
					});
					expect(JSON.stringify(report)).not.toContain("fixture-secret");
					const isolated = await readDeliveryOverview(
						createTenantPrismaClient(runtime, other),
						at,
					);
					expect(isolated.registrations).toEqual([]);
				}
				await db.webhookRegistration.update({
					where: { id: reg.id },
					data: { status: "DELETED" },
				});
				expect(await readInboundEncodingWake(db, event)).toBeNull();
			}
			for (const source of ["POLL", "PUSH"] as const)
				await db.liveHeartbeat.create({
					data: {
						...owner,
						liveChannelId: channel.id,
						source,
						at:
							source === "POLL"
								? new Date(now)
								: new Date(Date.parse(now) + 1000),
						raw: {},
						deltas: {},
					},
				});
			expect(
				(await readEncodingObservations(db, [{ ...run, live: true }])).get(
					run.id,
				),
			).toMatchObject({
				inputChangedAt: now,
				manifestReadyAt: now,
				lastPollAt: now,
			});
		});
		it("keeps resolved receipts in the inbox without treating them as triggers or losing explicit null states", async () => {
			const job = await vod();
			const { reg, send } = await subscribe(
				"finished",
				job.bitmovinEncodingId as string,
				{
					encodingJobId: job.id,
				},
			);
			await send("ENCODING_FINISHED", { state: "RESOLVED" });
			const event = await db.webhookEvent.findFirstOrThrow({
				where: { encodingJobId: job.id },
			});
			expect(await readInboundEncodingWake(db, event)).toBeNull();
			const at = Date.parse(now);
			await db.webhookRegistration.update({
				where: { id: reg.id },
				data: {
					updatedAt: new Date(at),
					configuration: { historyEpoch: "initial", historyStartedAt: now },
				},
			});
			const verified = async () =>
				(await readDeliveryOverview(db, at + 100)).registrations.find(
					(r) => r.id === reg.id,
				)?.verified;
			expect.soft(await verified()).toBe(0);
			await send("ENCODING_FINISHED", { state: null });
			expect(await verified()).toBeNull();
		});
		it("compares the signed inbox with the right job and snapshot, without exposing the token or another organization", async () => {
			const job = await vod(),
				id = job.bitmovinEncodingId as string;
			const { send, reg, token } = await subscribe("finished", id, {
				encodingJobId: job.id,
			});
			const at = new Date(now);
			await db.webhookRegistration.update({
				where: { id: reg.id },
				data: {
					createdAt: new Date(+at - 5000),
					registeredAt: new Date(+at - 4000),
					updatedAt: at,
					configuration: {
						historyEpoch: "initial",
						historyStartedAt: new Date(+at - 5000).toISOString(),
						providerHistory: {
							status: "complete",
							fired: 2,
							muted: 1,
							total: 2,
							capturedAt: now,
						},
					},
				},
			});
			await db.encodingJob.update({
				where: { id: job.id },
				data: {
					stepLog: [
						{
							step: "one",
							kind: "CREATE_ENCODING",
							resourceId: id,
							status: "DONE",
						},
						{
							kind: "AWAIT_ENCODING",
							refs: { encodingId: "one" },
							status: "DONE",
							response: { status: "FINISHED" },
							finishedAt: new Date(+at - 100).toISOString(),
						},
					],
				},
			});
			await send("ENCODING_FINISHED", {
				triggeredAt: new Date(+at - 900).toISOString(),
				hidden: "private-metadata",
			});
			// Updating lastDeliveryAt advances Prisma's automatic updatedAt to the wall clock.
			await db.webhookRegistration.update({
				where: { id: reg.id },
				data: { updatedAt: at },
			});
			const data = await readDeliveryOverview(db, +at + 100);
			expect(data.registrations.find((r) => r.id === reg.id)).toMatchObject({
				fired: 2,
				muted: 1,
				verified: 1,
				pollOnly: true,
			});
			const text = JSON.stringify(data);
			for (const v of [
				reg.providerWebhookId,
				token,
				reg.tokenHash,
				"private-metadata",
			])
				expect(text).not.toContain(v);
			const isolated = await readDeliveryOverview(
				createTenantPrismaClient(runtime, other),
				+at + 100,
			);
			expect(isolated).toMatchObject({
				registrations: [],
				verified: 0,
				delivery: null,
				processing: null,
				recent: [],
			});
			// A selective purge retains the job and its provider snapshot. A subsequent
			// receipt cannot restore an incomplete receipt history.
			const past = new Date(Date.now() - 10000);
			await db.webhookRegistration.update({
				where: { id: reg.id },
				data: { createdAt: past, registeredAt: past, updatedAt: past },
			});
			// Legacy registrations rely on PostgreSQL's timezone-less column
			// default. The apparent creation time must not defeat a purge.
			const tokyo = await admin.$transaction(async (tx) => {
				await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Tokyo'`;
				const entry = await tx.webhookRegistration.create({
					data: {
						organizationId: org,
						encodingJobId: job.id,
						kind: "error",
						encodingId: id,
						scope: "j",
						status: "ACTIVE",
						bitmovinAccountId: account,
						providerWebhookId: randomUUID(),
						tokenHash: hashWebhookToken(newWebhookToken()),
						keyId: "test",
						registeredAt: past,
						configuration: {
							createAttempted: true,
							resourceScopeVersion: version,
						},
					},
				});
				// Prisma supplies its own clock on create. Explicit DEFAULT
				// exercises the database default used by legacy writers.
				await tx.$executeRaw`UPDATE "WebhookRegistration" SET "createdAt" = DEFAULT WHERE id = ${entry.id}::uuid`;
				return tx.webhookRegistration.findUniqueOrThrow({
					where: { id: entry.id },
				});
			});
			expect(+tokyo.createdAt).toBeGreaterThan(Date.now() + 8 * 3600_000);
			await deleteSelectedData(db, ["webhookHistory"], cipher);
			expect(await db.webhookEvent.count()).toBe(0);
			const retained = await readDeliveryOverview(db, Date.now() + 1000);
			expect(retained.registrations.find((h) => h.id === reg.id)).toMatchObject(
				{ verified: null, pollOnly: null, fired: 2 },
			);
			expect(
				retained.registrations.find((h) => h.id === tokyo.id),
			).toMatchObject({ verified: null, pollOnly: null });
			const key = "webhooks.historyResetAt";
			expect(await db.appSetting.findUnique({ where: { key } })).not.toBeNull();
			expect(
				await createTenantPrismaClient(runtime, other).appSetting.findUnique({
					where: { key },
				}),
			).toBeNull();
		});
	},
);
