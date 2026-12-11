import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AppPrismaClient, createPrismaClient } from "./client";
import {
	listenForDatabaseNotifications,
	parseActivityNotification,
	parseInboundWebhookNotification,
} from "./notifications";
import { createTenantPrismaClient } from "./tenant-client";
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
