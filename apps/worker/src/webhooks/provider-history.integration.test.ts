import { randomBytes, randomUUID } from "node:crypto";
import { AesGcmCipher } from "@bitovp/core";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { BitmovinApi } from "../bitmovin/sdk-ctor";
import { createRegistrarProvider } from "./provider";
import { createWebhookRegistrar, type RegistrarProviderApi } from "./registrar";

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
				const cipher = new AesGcmCipher(randomBytes(32));
				const registrar = createWebhookRegistrar({
					prisma: db,
					cipher,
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
				await checkLegacyTimeZone(
					admin,
					db,
					org,
					account.id,
					await providerFor(account.id),
					cipher,
				);
			} finally {
				try {
					await db.auditLog.deleteMany();
					await db.webhookRegistration.deleteMany();
					await db.encodingJob.deleteMany();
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

async function checkLegacyTimeZone(
	admin: AppPrismaClient,
	db: AppPrismaClient,
	org: string,
	accountId: string,
	api: RegistrarProviderApi,
	cipher: AesGcmCipher,
) {
	const encodingId = randomUUID();
	const { jobId, registrationId } = await admin.$transaction(async (tx) => {
		await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Tokyo'`;
		const job = await tx.encodingJob.create({
			data: {
				organizationId: org,
				name: "Legacy owner",
				plan: {},
				bitmovinAccountId: accountId,
				status: "RUNNING",
				bitmovinEncodingId: encodingId,
			},
		});
		const registration = await tx.webhookRegistration.create({
			data: {
				organizationId: org,
				encodingJobId: job.id,
				kind: "finished",
				encodingId,
				bitmovinAccountId: accountId,
				status: "SKIPPED",
				note: "ingressUnavailable",
			},
		});
		// Exercise SQL defaults even if Prisma supplied its own UTC timestamp.
		await tx.$executeRaw`UPDATE "EncodingJob" SET "createdAt"=DEFAULT WHERE id=${job.id}::uuid`;
		await tx.$executeRaw`UPDATE "WebhookRegistration" SET "createdAt"=DEFAULT WHERE id=${registration.id}::uuid`;
		return { jobId: job.id, registrationId: registration.id };
	});
	// The original writer's session is gone. Rotating this same account stamps
	// UTC, which can appear earlier than both legacy timestamps.
	const rotated = await db.bitmovinAccount.update({
		where: { id: accountId },
		data: { tenantOrgId: randomUUID() },
	});
	const since = rotated.resourceScopeSince;
	if (!since) throw new Error("Expected the scope rotation trigger");
	const owner = await db.encodingJob.findUniqueOrThrow({
		where: { id: jobId },
	});
	const pending = await db.webhookRegistration.findUniqueOrThrow({
		where: { id: registrationId },
	});
	for (const created of [owner.createdAt, pending.createdAt])
		expect(+created - +since).toBeGreaterThan(8 * 60 * 60_000);
	const now = new Date(Date.now() + 2_000);
	const epoch = since.toISOString();
	await db.appSetting.create({
		data: { key: "webhooks.historyResetAt", value: epoch },
	});
	// Keep the shared ingress setting isolated from other fixture files.
	vi.stubGlobal("prisma", {
		platformSetting: {
			findUnique: async () => ({
				value: {
					v: 1,
					mode: "quick-tunnel",
					checkedAt: epoch,
					current: {
						baseUrl: "https://fixture.trycloudflare.com",
						source: "cloudflared-quicktunnel",
						observedAt: epoch,
					},
				},
			}),
		},
	});
	const create = vi.fn(async () => ({ id: randomUUID() }));
	const registrar = createWebhookRegistrar({
		prisma: db,
		cipher,
		envSecret: "history-fixture",
		now: () => now,
		providerFor: async () => ({
			...api,
			create,
			resourceScopeVersion: rotated.resourceScopeVersion,
			resourceScopeSince: since,
		}),
	});
	await registrar.registerFor({ encodingJobId: jobId });
	expect(create).not.toHaveBeenCalled();
	expect(
		await db.webhookRegistration.findUniqueOrThrow({
			where: { id: registrationId },
		}),
	).toMatchObject({
		status: "SKIPPED",
		configuration: null,
		url: null,
	});
	// A current, stamped resource remains eligible immediately after rotation.
	const currentId = randomUUID();
	const current = await db.encodingJob.create({
		data: {
			name: "Stamped owner",
			plan: {},
			bitmovinAccountId: accountId,
			status: "RUNNING",
			bitmovinEncodingId: currentId,
			stepLog: [
				{
					kind: "CREATE_ENCODING",
					status: "DONE",
					resourceId: currentId,
					resourceAccount: {
						id: accountId,
						version: rotated.resourceScopeVersion,
					},
				},
			],
		},
	});
	await registrar.registerFor({ encodingJobId: current.id });
	expect(create).toHaveBeenCalledTimes(4);
	const hooks = await db.webhookRegistration.findMany({
		where: { encodingJobId: current.id },
	});
	expect(hooks).toHaveLength(4);
	for (const hook of hooks)
		expect(hook).toMatchObject({
			status: "ACTIVE",
			createdAt: now,
			configuration: {
				createAttempted: true,
				resourceScopeVersion: rotated.resourceScopeVersion,
				historyEpoch: epoch,
				historyStartedAt: now.toISOString(),
			},
		});
}
