import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AppPrismaClient, createPrismaClient } from "./client";
import {
	listenForDatabaseNotifications,
	notifyWebhookActivity,
	parseActivityNotification,
	parseInboundWebhookNotification,
} from "./notifications";
import { createTenantPrismaClient } from "./tenant-client";
import { watchMeasurementReservation } from "./watch-measurement-output";
import { findProcessableWebhookEvents } from "./webhook-events";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
const organizationId = randomUUID();
type Channel = Parameters<typeof listenForDatabaseNotifications>[0]["channel"];

describe.runIf(Boolean(adminUrl && appUrl))(
	"committed activity and webhook hints",
	() => {
		let admin: AppPrismaClient;
		let runtime: AppPrismaClient;
		let tenant: AppPrismaClient;
		beforeAll(async () => {
			admin = createPrismaClient(adminUrl);
			runtime = createPrismaClient(appUrl);
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "Notification test",
					slug: organizationId,
				},
			});
			tenant = createTenantPrismaClient(runtime, organizationId);
		});
		afterAll(async () => {
			await tenant?.webhookEvent.deleteMany({});
			await tenant?.content.deleteMany({});
			await tenant?.liveChannel.deleteMany({});
			await admin?.organization.deleteMany({ where: { id: organizationId } });
			await Promise.all([admin?.$disconnect(), runtime?.$disconnect()]);
		});

		async function observe(
			channel: Channel,
			run: (
				payloads: string[],
				synchronize: () => Promise<void>,
			) => Promise<void>,
		) {
			const payloads: string[] = [];
			let start = () => {};
			const subscribed = new Promise<void>((resolve) => {
				start = resolve;
			});
			let marker = "";
			let onMarker = () => {};
			const stop = listenForDatabaseNotifications({
				databaseUrl: appUrl as string,
				channel,
				ready: start,
				unavailable: () => {},
				message(payload) {
					if (payload === marker) onMarker();
					else payloads.push(payload);
				},
			});
			try {
				await subscribed;
				await run(payloads, async () => {
					marker = randomUUID();
					const received = new Promise<void>((resolve) => {
						onMarker = resolve;
					});
					await admin.$queryRaw`SELECT pg_notify(${channel}, ${marker})::text`;
					await received;
				});
			} finally {
				await stop();
			}
		}

		it("sends tenant-scoped webhook invalidations without exposing receipt fields", async () => {
			await observe("bitovp_activity", async (payloads, sync) => {
				await notifyWebhookActivity(tenant, true, "ENCODING_FINISHED", 1);
				await notifyWebhookActivity(tenant, true, "LIVE_ENCODING_HEARTBEAT", 1);
				await notifyWebhookActivity(tenant, false, "ENCODING_FINISHED", 1);
				await notifyWebhookActivity(tenant, true, "ENCODING_FINISHED", 0);
				await sync();
				const owned = payloads.filter((message) =>
					message.includes(organizationId),
				);
				expect(owned.map((message) => JSON.parse(message))).toEqual([
					{ organizationId, area: "webhooks" },
				]);
				expect(owned.map(parseActivityNotification)).toEqual([
					{ organizationId, area: "webhooks" },
				]);
			});
		});

		it("emits only after commit, ignores rejected rows, and recovers records received while disconnected", async () => {
			const offline = await tenant.webhookEvent.create({
				data: { raw: { private: true }, signatureValid: true },
			});
			await observe("bitovp_inbound_webhook", async (payloads, sync) => {
				const visible = () =>
					payloads
						.map(parseInboundWebhookNotification)
						.filter((hint) => hint?.organizationId === organizationId);
				const verified = await tenant.$transaction(async (tx) => {
					const row = await tx.webhookEvent.create({
						data: { raw: { secret: "canary" }, signatureValid: true },
					});
					await sync();
					expect(visible()).toEqual([]);
					return row;
				});
				await tenant.webhookEvent.create({
					data: { raw: {}, signatureValid: false },
				});
				await expect(
					tenant.$transaction(async (tx) => {
						await tx.webhookEvent.create({
							data: { raw: {}, signatureValid: true },
						});
						throw new Error("roll back");
					}),
				).rejects.toThrow("roll back");
				await sync();
				expect(visible()).toEqual([{ organizationId, eventId: verified.id }]);
				expect(payloads.join(" ")).not.toContain("canary");
				const pending = await findProcessableWebhookEvents(tenant);
				expect(pending.map((row) => row.id)).toEqual(
					[offline.id, verified.id].sort(),
				);
				await tenant.webhookEvent.updateMany({
					where: { id: verified.id },
					data: { processedAt: new Date() },
				});
				await sync();
				expect(visible()).toHaveLength(1);
			});
		});

		it("wakes event rules after a committed VOD measurement releases a waiting upload", async () => {
			const setup = async (
				triggerMode:
					| "AWS_S3_EVENT"
					| "GCS_PUBSUB"
					| "AZURE_EVENT_GRID"
					| "POLL",
			) => {
				const event = triggerMode !== "POLL";
				const credential = await tenant.credential.create({
					data: {
						label: randomUUID(),
						provider:
							triggerMode === "GCS_PUBSUB"
								? "GCS_SERVICE_ACCOUNT"
								: triggerMode === "AZURE_EVENT_GRID"
									? "AZURE_BLOB"
									: "AWS_S3",
						encryptedSecret: "synthetic",
					},
				});
				const preset = await tenant.preset.create({
					data: { name: randomUUID(), kind: "FULL_PLAN", body: {} },
				});
				const rule = await tenant.watchRule.create({
					data: {
						name: randomUUID(),
						triggerMode,
						enabled: !event,
						eventEnabled: event,
						credentialId: credential.id,
						bucket: "synthetic",
						presetId: preset.id,
						outputPrefixTemplate: "out/{basename}",
					},
				});
				const job = await tenant.encodingJob.create({
					data: {
						name: "Watch",
						status: "FINISHED",
						createdBy: "worker:watch-sweep",
						plan: {},
						stepLog: [],
					},
				});
				const receipt = {
					watchRuleId: rule.id,
					objectKey: "private/clip.mp4",
					...(event && { s3Event: { etag: "synthetic" } }),
				};
				await tenant.watchedObject.create({
					data: {
						...receipt,
						contentId: "upload",
						state: "SUBMITTED",
						encodingJobId: job.id,
					},
				});
				const report = await tenant.vmafJob.create({
					data: {
						mode: "VOD",
						encodingJobId: job.id,
						status: "PENDING",
						model: "CAMBI",
						params: { kind: "BANDING" },
					},
				});
				// Simulate the backlog already present when a worker reconnects.
				await tenant.watchedObject.create({
					data: { ...receipt, contentId: "upload#rearm-1", state: "STABLE" },
				});
				return { eventId: rule.id, reportId: report.id };
			};
			try {
				const s3 = await setup("AWS_S3_EVENT");
				const gcs = await setup("GCS_PUBSUB");
				const azure = await setup("AZURE_EVENT_GRID");
				const poll = await setup("POLL");
				const reserved = () =>
					tenant.watchedObject.count({
						where: { watchRuleId: s3.eventId, ...watchMeasurementReservation },
					});
				await observe("bitovp_watch_folder", async (payloads, sync) => {
					const visible = () =>
						payloads
							.map(parseInboundWebhookNotification)
							.filter((hint) => hint?.organizationId === organizationId);
					const where = { id: s3.reportId };
					expect(await reserved()).toBe(1);
					await expect(
						tenant.$transaction(async (tx) => {
							await tx.vmafJob.update({ where, data: { status: "ERROR" } });
							throw new Error("roll back");
						}),
					).rejects.toThrow("roll back");
					await tenant.vmafJob.updateMany({
						where: { id: { in: [gcs.reportId, azure.reportId] } },
						data: { status: "RUNNING" },
					});
					await tenant.vmafJob.update({
						where: { id: poll.reportId },
						data: { status: "ERROR" },
					});
					await sync();
					expect(visible()).toEqual([]);
					// A superseded backlog report never reaches RUNNING.
					await tenant.$transaction(async (tx) => {
						await tx.vmafJob.update({ where, data: { status: "ERROR" } });
						await sync();
						expect(visible()).toEqual([]);
					});
					await sync();
					expect(visible()).toEqual([{ organizationId, eventId: s3.eventId }]);
					expect(await reserved()).toBe(0);
					await tenant.vmafJob.update({
						where,
						data: { status: "ERROR", error: "bookkeeping" },
					});
					await tenant.vmafJob.update({
						where: { id: gcs.reportId },
						data: { status: "FINISHED" },
					});
					await tenant.vmafJob.update({
						where: { id: azure.reportId },
						data: { status: "ERROR" },
					});
					await sync();
					expect(visible()).toEqual(
						[s3, gcs, azure].map(({ eventId }) => ({
							organizationId,
							eventId,
						})),
					);
					expect(payloads.join(" ")).not.toContain("private/clip.mp4");
				});
			} finally {
				await tenant.vmafJob.updateMany({ data: { status: "ERROR" } });
				await tenant.vmafJob.deleteMany();
				await tenant.encodingJob.deleteMany();
				await tenant.watchRule.deleteMany();
				await tenant.preset.deleteMany();
				await tenant.credential.deleteMany();
			}
		});

		it("coalesces library changes, suppresses bookkeeping, and scopes live hints to the changed run", async () => {
			await observe("bitovp_activity", async (payloads, sync) => {
				const visible = () =>
					payloads
						.map(parseActivityNotification)
						.filter((hint) => hint?.organizationId === organizationId);
				const content = await tenant.$transaction(async (tx) => {
					const row = await tx.content.create({
						data: {
							title: "Fixture",
							locale: "en",
							registrationKey: randomUUID(),
						},
					});
					await tx.content.updateMany({
						where: { id: row.id },
						data: { title: "Edited" },
					});
					return row;
				});
				const live = await tenant.liveChannel.create({
					data: { name: "Live fixture", plan: {} },
				});
				const run = await tenant.liveChannelRun.create({
					data: { liveChannelId: live.id, seq: 1, outputPrefix: "fixture/" },
				});
				await sync();
				expect(visible()).toEqual([
					{ organizationId, area: "library" },
					{ organizationId, area: "live", channelId: live.id, kind: "channel" },
					{
						organizationId,
						area: "live",
						channelId: live.id,
						runId: run.id,
						kind: "channel",
					},
				]);

				await tenant.content.updateMany({
					where: { id: content.id },
					data: { title: "Edited" },
				});
				await tenant.liveChannel.updateMany({
					where: { id: live.id },
					data: { provisionClaimedAt: new Date() },
				});
				await tenant.liveChannelRun.updateMany({
					where: { id: run.id },
					data: {
						moqObservations: { version: 1, sessions: [{ fixture: true }] },
					},
				});
				await sync();
				expect(visible().slice(3)).toEqual([
					{
						organizationId,
						area: "live",
						channelId: live.id,
						runId: run.id,
						kind: "observation",
					},
				]);

				const early = await tenant.webhookEvent.create({
					data: {
						raw: {},
						signatureValid: true,
						eventType: "LIVE_ENCODING_HEARTBEAT",
						processedAt: new Date(),
					},
				});
				await tenant.webhookEvent.updateMany({
					where: { id: early.id },
					data: { liveChannelRunId: run.id, processedAt: null },
				});
				await sync();
				expect(visible().slice(4)).toEqual([
					{
						organizationId,
						area: "live",
						channelId: live.id,
						runId: run.id,
						kind: "heartbeat",
					},
				]);
			});
		});
	},
);
