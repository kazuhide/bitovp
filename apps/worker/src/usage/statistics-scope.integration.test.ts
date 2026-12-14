import { randomUUID } from "node:crypto";
import { USAGE_BACKFILL_SETTING_PREFIX } from "@bitovp/core";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createUsageBackfillProcessor } from "./statistics-backfill";
import { runScheduledUsageSweep } from "./statistics-sweep";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

describe.runIf(Boolean(adminUrl && appUrl))(
	"statistics account ownership on PostgreSQL",
	() => {
		let admin: AppPrismaClient, app: AppPrismaClient, prisma: AppPrismaClient;
		const organizationId = randomUUID();
		beforeAll(async () => {
			for (const url of [adminUrl, appUrl]) {
				const parsed = new URL(url ?? "");
				expect(parsed.hostname).toBe("127.0.0.1");
				expect(parsed.pathname).toMatch(/^\/bitovp_integration_[a-f0-9]{32}$/);
			}
			admin = createPrismaClient(adminUrl);
			app = createPrismaClient(appUrl);
			prisma = createTenantPrismaClient(app, organizationId);
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "Scope fixture",
					slug: organizationId,
				},
			});
		});
		afterAll(async () => {
			if (!admin) return;
			try {
				await admin.appSetting.deleteMany({ where: { organizationId } });
				await admin.bitmovinAccount.deleteMany({ where: { organizationId } });
				await admin.organization.delete({ where: { id: organizationId } });
			} finally {
				await Promise.all([admin.$disconnect(), app.$disconnect()]);
			}
		});
		it("serializes upstream tenant rotation with a synchronous sweep without moving the cursor", async () => {
			const account = await prisma.bitmovinAccount.create({
				data: {
					label: "scheduled",
					tenantOrgId: randomUUID(),
					encryptedApiKey: "fixture",
				},
			});
			const sameTenant = await prisma.bitmovinAccount.update({
				where: { id: account.id },
				data: { label: "renamed", encryptedApiKey: "replacement" },
			});
			expect(sameTenant.resourceScopeVersion).toBe(
				account.resourceScopeVersion,
			);
			const listDaily = vi.fn(async () => {
				const rotated = await prisma.bitmovinAccount.update({
					where: { id: account.id },
					data: { tenantOrgId: randomUUID() },
				});
				expect(rotated.resourceScopeVersion).not.toBe(
					account.resourceScopeVersion,
				);
				return [];
			});
			const providerFor = vi.fn(async () => ({ listDaily }));
			const result = await runScheduledUsageSweep({
				prisma,
				providerFor,
				log: () => {},
			});
			expect(result).toEqual({ retryAfterMs: 300_000 });
			expect(providerFor).toHaveBeenCalledExactlyOnceWith(
				account.id,
				account.resourceScopeVersion,
			);
			expect(listDaily).toHaveBeenCalledOnce();
			expect(
				(
					await prisma.bitmovinAccount.findUniqueOrThrow({
						where: { id: account.id },
					})
				).resourceScopeVersion,
			).not.toBe(account.resourceScopeVersion);
			expect(await prisma.usageSweepCursor.count()).toBe(0);
			expect(await prisma.usageDailyStatistic.count()).toBe(0);
		});
		it("preserves an earlier snapshot when an unscoped API key changes during an automatic import and on retry", async () => {
			const account = await prisma.bitmovinAccount.create({
				data: { label: "import", encryptedApiKey: "fixture" },
			});
			const generation = randomUUID();
			await prisma.appSetting.create({
				data: {
					key: USAGE_BACKFILL_SETTING_PREFIX + account.id,
					value: generation,
				},
			});
			const date = new Date("2024-02-03");
			const original = await prisma.usageDailyStatistic.create({
				data: {
					bitmovinAccountId: account.id,
					kind: "VOD",
					date,
					bytesEncoded: 42,
					fetchedAt: date,
				},
			});
			const job = {
				data: {
					accountId: account.id,
					generation,
					from: "2024-02-03",
					to: "2024-02-03",
					automatic: true,
					resourceScopeVersion: account.resourceScopeVersion,
				},
				progress: 0 as unknown,
				updateProgress: vi.fn(async (next: unknown) => {
					job.progress = next;
				}),
			};
			const listDaily = vi.fn(async () => {
				await prisma.bitmovinAccount.update({
					where: { id: account.id },
					data: { encryptedApiKey: "replacement" },
				});
				return [];
			});
			const providerFor = vi.fn(async () => ({ listDaily }));
			const run = createUsageBackfillProcessor({ prisma, providerFor });
			await expect(run(job)).rejects.toThrow("Statistics import failed");
			const rotated = await prisma.bitmovinAccount.findUniqueOrThrow({
				where: { id: account.id },
			});
			expect(rotated.resourceScopeVersion).not.toBe(
				account.resourceScopeVersion,
			);
			await expect(run(job)).rejects.toThrow("Statistics import failed");
			expect(listDaily).toHaveBeenCalledOnce();
			expect(providerFor).toHaveBeenCalledExactlyOnceWith(
				account.id,
				account.resourceScopeVersion,
			);
			expect(job.progress).toMatchObject({
				completedChunks: 0,
				rowsUpserted: 0,
			});
			expect(await prisma.usageSweepCursor.count()).toBe(0);
			expect(await prisma.usageDailyStatistic.findMany()).toEqual([original]);
		});
	},
);
