import { randomBytes, randomUUID } from "node:crypto";
import { AesGcmCipher } from "@bitovp/core";
import { createPrismaClient, createTenantPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { BitmovinApi } from "../bitmovin/sdk-ctor";
import { createRegistrarProvider } from "./provider";
import { createWebhookRegistrar } from "./registrar";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

describe.runIf(Boolean(adminUrl && appUrl))(
	"terminal registration history on PostgreSQL",
	() => {
		it("retains a concurrent Live observation in the same tenant through history capture and cleanup", async () => {
			for (const url of [adminUrl, appUrl]) {
				const parsed = new URL(url ?? "");
				expect(parsed.hostname).toBe("127.0.0.1");
				expect(parsed.pathname).toMatch(/^\/bitovp_integration_[a-f0-9]{32}$/);
			}
			const admin = createPrismaClient(adminUrl),
				app = createPrismaClient(appUrl);
			const org = randomUUID(),
				other = randomUUID();
			const db = createTenantPrismaClient(app, org),
				foreign = createTenantPrismaClient(app, other);
			// readIngressSnapshot uses the separate, process-wide identity client.
			// Pin that client to the same isolated runtime role as the tenant views.
			vi.stubGlobal("prisma", app);
			try {
				await admin.organization.createMany({
					data: [org, other].map((id) => ({
						id,
						slug: id,
						name: "History fixture",
					})),
				});
				const account = await db.bitmovinAccount.create({
					data: { label: "history", encryptedApiKey: "fixture" },
				});
				const channel = await db.liveChannel.create({
					data: {
						name: "Live",
						status: "STOPPED",
						plan: {},
						bitmovinAccountId: account.id,
					},
				});
				const encodingId = randomUUID(),
					providerWebhookId = randomUUID(),
					legacyId = randomUUID();
				const run = await db.liveChannelRun.create({
					data: {
						liveChannelId: channel.id,
						bitmovinEncodingId: encodingId,
						seq: 1,
						status: "STOPPED",
						outputPrefix: "run1",
					},
				});
				const kind = "liveInputStreamChanged";
				const configuration = {
					createAttempted: true,
					resourceScopeVersion: account.resourceScopeVersion,
				};
				const hook = await db.webhookRegistration.create({
					data: {
						liveChannelRunId: run.id,
						kind,
						encodingId,
						providerWebhookId,
						bitmovinAccountId: account.id,
						status: "ACTIVE",
						configuration,
					},
				});
				const where = { id: hook.id };
				const calls: string[] = [];
				const providerFor = createRegistrarProvider({
					prisma: db,
					revealBitmovinAccount: async () => ({
						apiKey: "fixture",
						tenantOrgId: null,
						resourceScopeSince: new Date(0),
						resourceScopeVersion: account.resourceScopeVersion,
					}),
					makeApi: (options) =>
						new BitmovinApi({
							...options,
							fetch: async (url: string, init: RequestInit) => {
								const path = new URL(url).pathname;
								const id = path.includes(legacyId)
									? legacyId
									: providerWebhookId;
								calls.push(`${init.method} ${path}`);
								if (init.method === "GET") {
									if (id === providerWebhookId)
										await db.webhookRegistration.update({
											where,
											data: {
												configuration: {
													...configuration,
													deliveredKind: kind,
												},
											},
										});
									return Response.json({
										status: "SUCCESS",
										data: {
											result: {
												offset: 0,
												totalCount: 1,
												items: [
													{
														id: randomUUID(),
														state: "FIRED",
														notificationId: id,
														resourceId: encodingId,
														muted: "false",
														triggeredAt: "2026-12-17T08:00:55.000Z",
													},
												],
											},
										},
									});
								}
								return Response.json({
									status: "SUCCESS",
									data: { result: { id } },
								});
							},
						}),
				});
				const registrar = createWebhookRegistrar({
					prisma: db,
					cipher: new AesGcmCipher(randomBytes(32)),
					envSecret: "history-fixture",
					providerFor,
				});
				expect(await registrar.tick()).toMatchObject({ retired: 1, failed: 0 });
				expect(calls).toEqual([
					`GET /v1/notifications/${providerWebhookId}/states/${encodingId}`,
					`DELETE /v1/notifications/${providerWebhookId}`,
				]);
				expect(
					await foreign.webhookRegistration.findUnique({ where }),
				).toBeNull();
				expect(
					await db.webhookRegistration.findUniqueOrThrow({ where }),
				).toMatchObject({
					status: "DELETED",
					claimedUntil: null,
					configuration: {
						...configuration,
						deliveredKind: kind,
						providerHistory: {
							status: "complete",
							total: 1,
							fired: 1,
							muted: 0,
							capturedAt: expect.any(String),
							firstFiredAt: "2026-12-17T08:00:55.000Z",
							lastFiredAt: "2026-12-17T08:00:55.000Z",
						},
					},
				});

				// Legacy rows created before registration intents have SQL NULL
				// configuration. The real JSON CAS must match this value too.
				const legacy = await db.webhookRegistration.create({
					data: {
						liveChannelRunId: run.id,
						kind: "encodingStatusChanged",
						encodingId,
						providerWebhookId: legacyId,
						bitmovinAccountId: account.id,
						status: "ACTIVE",
					},
				});
				expect(legacy.configuration).toBeNull();
				expect(await registrar.tick()).toMatchObject({ retired: 1, failed: 0 });
				expect(calls.slice(2)).toEqual([
					`GET /v1/notifications/${legacyId}/states/${encodingId}`,
					`DELETE /v1/notifications/webhooks/encoding/encodings/encoding-status-changed/${legacyId}`,
				]);
				expect(
					await db.webhookRegistration.findUniqueOrThrow({
						where: { id: legacy.id },
					}),
				).toMatchObject({
					status: "DELETED",
					configuration: {
						providerHistory: {
							status: "complete",
							total: 1,
							fired: 1,
							muted: 0,
						},
					},
				});
			} finally {
				try {
					await db.auditLog.deleteMany();
					await db.webhookRegistration.deleteMany();
					await db.liveChannelRun.deleteMany();
					await db.liveChannel.deleteMany();
					await db.appSetting.deleteMany();
					await db.bitmovinAccount.deleteMany();
					await admin.organization.deleteMany({
						where: { id: { in: [org, other] } },
					});
				} finally {
					vi.unstubAllGlobals();
					await Promise.all([admin.$disconnect(), app.$disconnect()]);
				}
			}
		});
	},
);
