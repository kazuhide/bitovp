import { randomUUID } from "node:crypto";
import { liveStreamKeyIds, type StepLogEntry } from "@bitovp/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	createPrismaClient,
} from "./client";
import {
	admitLiveStreamKeys,
	liveStreamKeyTransaction,
	observeLiveStreamKeys,
} from "./live-stream-key-admission";
import { createTenantPrismaClient } from "./tenant-client";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const appUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
const org = randomUUID(),
	anotherOrg = randomUUID();
const ids = [org, anotherOrg];

function planFor(accountId: string, keys: string[]) {
	const staticIngestPoints = keys.map((streamKeyId) => ({
		streamKeyConfiguration: { type: "ASSIGN", streamKeyId },
	}));
	return {
		bitmovin: { accountId },
		liveInput: { kind: "REDUNDANT_RTMP", staticIngestPoints },
	};
}
function log(plan: ReturnType<typeof planFor>): StepLogEntry[] {
	return [
		{
			kind: "CREATE_INPUT_REDUNDANT_RTMP",
			status: "PENDING",
			step: "input",
			payload: { staticIngestPoints: plan.liveInput.staticIngestPoints },
			refs: {},
		},
	];
}
async function pid(tx: AppTransactionClient) {
	const [row] = await tx.$queryRaw<
		{ pid: number }[]
	>`SELECT pg_backend_pid() AS pid`;
	if (!row) throw new Error("Missing backend");
	return row.pid;
}

describe.runIf(Boolean(adminUrl && appUrl))(
	"PostgreSQL Live reservation admission",
	() => {
		let admin: AppPrismaClient,
			runtime: AppPrismaClient,
			tenant: AppPrismaClient,
			other: AppPrismaClient;
		let primary: string, alias: string, foreign: string;
		beforeAll(async () => {
			for (const value of [adminUrl, appUrl]) {
				if (!value) throw new Error("Integration fixture required");
				const url = new URL(value);
				if (
					url.hostname !== "127.0.0.1" ||
					!/^\/bitovp_integration_[a-f0-9]{32}$/.test(url.pathname)
				)
					throw new Error("Dedicated loopback fixture required");
			}
			admin = createPrismaClient(adminUrl);
			runtime = createPrismaClient(appUrl);
			await admin.organization.createMany({
				data: ids.map((id) => ({ id, slug: id, name: "Reservation test" })),
			});
			tenant = createTenantPrismaClient(runtime, org);
			other = createTenantPrismaClient(runtime, anotherOrg);
			const account = async (db: AppPrismaClient) =>
				(
					await db.bitmovinAccount.create({
						data: { label: randomUUID(), encryptedApiKey: "fixture" },
					})
				).id;
			primary = await account(tenant);
			alias = await account(tenant);
			foreign = await account(other);
		});
		afterAll(async () => {
			try {
				if (!admin) return;
				const where = { organizationId: { in: ids } };
				await admin.createRequest.deleteMany({ where });
				await admin.liveChannel.deleteMany({ where });
				await admin.bitmovinAccount.deleteMany({ where });
				await admin.organization.deleteMany({ where: { id: { in: ids } } });
			} finally {
				await runtime?.$disconnect();
				await admin?.$disconnect();
			}
		});
		async function prepare(
			db: AppPrismaClient,
			accountId: string,
			keys: string[],
			busy?: string,
		) {
			const plan = planFor(accountId, keys);
			const observed = await observeLiveStreamKeys(db, { plan }, async (id) => {
				const account = await db.bitmovinAccount.findUniqueOrThrow({
					where: { id },
				});
				return {
					version: account.resourceScopeVersion,
					get: async (id) =>
						id === busy
							? {
									id,
									status: "ASSIGNED" as const,
									encodingId: "another-encoding",
								}
							: { id, status: "UNASSIGNED" as const },
				};
			});
			expect(observed?.ids).toEqual(liveStreamKeyIds(plan));
			return { plan, observed, db };
		}
		type Request = Awaited<ReturnType<typeof prepare>>;
		async function create(
			tx: AppTransactionClient,
			req: Request,
			requestKey: string,
		) {
			const { observed, plan } = req;
			const entries = log(plan);
			await admitLiveStreamKeys(tx, observed, entries);
			const channel = await tx.liveChannel.create({
				data: {
					name: requestKey,
					plan,
					bitmovinAccountId: plan.bitmovin.accountId,
					stepLog: JSON.parse(JSON.stringify(entries)),
				},
			});
			await tx.liveSchedule.create({
				data: {
					liveChannelId: channel.id,
					action: "START",
					fireAt: new Date(),
				},
			});
			await tx.createRequest.create({
				data: {
					kind: "LIVE_CHANNEL",
					requestKey,
					requestSha256: "1".repeat(64),
					resourceId: channel.id,
				},
			});
			return channel.id;
		}
		function save(req: Request) {
			return req.db.$transaction(
				(tx) => create(tx, req, randomUUID()),
				liveStreamKeyTransaction,
			);
		}
		// Force an uncommitted winner and verify the loser actually waited for it.
		async function race(a: Request, b: Request, sameRequest: boolean) {
			const req = randomUUID();
			const retry = sameRequest ? req : randomUUID();
			const jobs: string[] = [];
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let arrived = (pid: number) => {
				void pid;
			};
			const locked = new Promise<number>((resolve) => {
				arrived = resolve;
			});
			const first = a.db
				.$transaction(async (tx) => {
					const id = await create(tx, a, req);
					arrived(await pid(tx));
					await held;
					return id;
				}, liveStreamKeyTransaction)
				.then((id) => {
					jobs.push(id);
					return id;
				});
			const owner = await Promise.race([
				locked,
				first.then(() => {
					throw new Error("Lost barrier");
				}),
			]);
			const second = b.db
				.$transaction(async (tx) => {
					const waiter = await pid(tx);
					expect(waiter).not.toBe(owner);
					const deadline = Date.now() + 1500;
					const verifyWait = async () => {
						try {
							while (Date.now() < deadline) {
								const [row] = await admin.$queryRaw<
									{ blocked: boolean }[]
								>`SELECT ${owner}::integer = ANY(pg_blocking_pids(${waiter}::integer)) AS blocked`;
								if (row?.blocked) return true;
								await new Promise((resolve) => setTimeout(resolve, 5));
							}
							return false;
						} finally {
							release();
						}
					};
					const [blocked, result] = await Promise.all([
						verifyWait(),
						create(tx, b, retry).then(
							(id) => ({ id }),
							(error) => ({ error }),
						),
					]);
					expect(blocked).toBe(true);
					if ("error" in result) throw result.error;
					return result.id;
				}, liveStreamKeyTransaction)
				.then(
					(id) => {
						jobs.push(id);
						return id;
					},
					async (error) => {
						expect(error).toMatchObject({ code: "LIVE_STREAM_KEY_IN_USE" });
						return (
							await b.db.createRequest.findFirst({
								where: { requestKey: retry },
							})
						)?.resourceId;
					},
				)
				.finally(release);
			const [winner, loser] = await Promise.all([first, second]);
			expect(loser).toBe(sameRequest ? winner : undefined);
			expect(jobs).toEqual([winner]);
			expect(
				await tenant.liveChannel.count({
					where: { name: { in: [req, retry] } },
				}),
			).toBe(1);
			expect(
				await tenant.liveSchedule.count({
					where: { liveChannel: { name: { in: [req, retry] } } },
				}),
			).toBe(1);
			expect(
				await tenant.createRequest.count({
					where: { requestKey: { in: [req, retry] } },
				}),
			).toBe(1);
		}
		it("serializes two accounts and reversed, case-insensitive pairs after a real lock wait", async () => {
			const a = randomUUID(),
				b = randomUUID();
			await race(
				await prepare(tenant, primary, [a.toUpperCase(), b]),
				await prepare(tenant, alias, [b, a]),
				false,
			);
		});
		it("reads a concurrently committed create receipt after admission refusal", async () => {
			const key = randomUUID();
			await race(
				await prepare(tenant, primary, [key]),
				await prepare(tenant, primary, [key]),
				true,
			);
		});
		it("allows an unrelated key and a different tenant to commit while a reservation is held", async () => {
			const key = randomUUID();
			const held = await prepare(tenant, primary, [key]);
			const independent = await prepare(tenant, alias, [randomUUID()]);
			const elsewhere = await prepare(other, foreign, [key]);
			await tenant.$transaction(async (tx) => {
				await create(tx, held, randomUUID());
				await Promise.all([save(independent), save(elsewhere)]);
			}, liveStreamKeyTransaction);
		});
		it("holds uncertain errors, permits a confirmed unsent failure and fences a scope replacement", async () => {
			const req = await prepare(tenant, primary, [randomUUID()]);
			const id = await save(req);
			await tenant.liveChannel.update({
				where: { id },
				data: { status: "ERROR", error: "queue delivery uncertain" },
			});
			await expect(save(req)).rejects.toMatchObject({
				code: "LIVE_STREAM_KEY_IN_USE",
			});
			const entries = log(req.plan);
			await tenant.liveChannelRun.create({
				data: {
					liveChannelId: id,
					seq: 1,
					status: "ERROR",
					outputPrefix: "",
					stepLog: JSON.parse(JSON.stringify(entries)),
				},
			});
			const next = await save(req);
			await tenant.liveChannel.update({
				where: { id: next },
				data: { status: "STOPPED" },
			});
			// A canceled input POST is independent of encoder retirement. Even
			// a different account alias reporting the key as free must wait.
			const stopped = await tenant.liveChannelRun.create({
				data: {
					liveChannelId: next,
					seq: 1,
					status: "STOPPED",
					cancelRequested: true,
					outputPrefix: "",
					stepLog: [
						{
							...JSON.parse(JSON.stringify(entries[0])),
							status: "RUNNING",
							startedAt: new Date().toISOString(),
						},
					],
				},
			});
			const competing = await prepare(
				tenant,
				alias,
				liveStreamKeyIds(req.plan),
			);
			await expect(save(competing)).rejects.toMatchObject({
				code: "LIVE_STREAM_KEY_CHECK_PENDING",
			});
			await tenant.liveChannelRun.update({
				where: { id: stopped.id },
				data: {
					stepLog: [
						{
							...JSON.parse(JSON.stringify(entries[0])),
							status: "DONE",
							resourceId: randomUUID(),
						},
					],
				},
			});
			await save(competing);
			// The database trigger owns the version. Change the binding, not its revision.
			const changed = await tenant.bitmovinAccount.update({
				where: { id: primary },
				data: { tenantOrgId: randomUUID() },
			});
			expect(changed.resourceScopeVersion).not.toBe(req.observed?.version);
			await expect(save(req)).rejects.toMatchObject({
				code: "LIVE_STREAM_KEY_RESELECT",
			});
		});
		it("refuses both points atomically and prevents a re-air from joining a different owner", async () => {
			const a = randomUUID(),
				b = randomUUID();
			const req = await prepare(tenant, alias, [a, b], b);
			await expect(save(req)).rejects.toMatchObject({
				code: "LIVE_STREAM_KEY_IN_USE",
			});
			const vacant = await prepare(tenant, primary, [a]);
			const previous = await save(vacant);
			await tenant.liveChannel.update({
				where: { id: previous },
				data: { status: "STOPPED" },
			});
			await save(vacant);
			await expect(
				tenant.$transaction(
					(tx) =>
						admitLiveStreamKeys(tx, vacant.observed, log(vacant.plan), {
							channelId: previous,
						}),
					liveStreamKeyTransaction,
				),
			).rejects.toMatchObject({ code: "LIVE_STREAM_KEY_IN_USE" });
		});
	},
);
