import { randomBytes, randomUUID } from "node:crypto";
import { AesGcmCipher } from "@bitovp/core";
import {
	createBitmovinAccountStore,
	createCredentialStore,
	createPrismaClient,
	createTenantPrismaClient,
} from "@bitovp/db";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { DELETE as removeOne } from "@/app/api/live/dns-mappings/[id]/route";
import { GET, POST, DELETE as remove } from "@/app/api/live/dns-mappings/route";
import * as auth from "./context";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const runtimeUrl = process.env.BITOVP_TENANT_TEST_APP_URL;

function defer() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

function success(result: unknown) {
	return Response.json({ status: "SUCCESS", data: { result } });
}

describe.runIf(!!adminUrl && !!runtimeUrl)(
	"DNS mapping writes under PostgreSQL RLS",
	() => {
		const admin = createPrismaClient(adminUrl);
		const runtime = createPrismaClient(runtimeUrl);
		const organizationId = randomUUID();
		const aliasOrganizationId = randomUUID();
		const tenantOrgId = randomUUID();
		const prisma = createTenantPrismaClient(runtime, organizationId);
		const aliasPrisma = createTenantPrismaClient(runtime, aliasOrganizationId);
		const cipher = new AesGcmCipher(randomBytes(32));
		const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
		const prove =
			vi.fn<(encodingId: string, init: RequestInit) => Promise<Response>>();
		const accountId = randomUUID();
		const aliasId = randomUUID();
		const crossTenantAliasId = randomUUID();
		const base = "http://local.test/api/live/dns-mappings";
		let resourceScopeVersion: string;

		beforeAll(async () => {
			await admin.organization.createMany({
				data: [organizationId, aliasOrganizationId].map((id) => ({
					id,
					name: "DNS lock fixture",
					slug: id,
				})),
			});
			for (const id of [accountId, aliasId, crossTenantAliasId]) {
				const client = id === crossTenantAliasId ? aliasPrisma : prisma;
				const account = await client.bitmovinAccount.create({
					data: {
						id,
						label: "DNS fixture",
						tenantOrgId,
						encryptedApiKey: await cipher.encrypt(
							"fixture",
							`bitmovin-account:${id}`,
						),
					},
				});
				if (id === accountId)
					resourceScopeVersion = account.resourceScopeVersion;
			}
		});

		function context(id = organizationId, client = prisma): auth.ServerContext {
			return {
				prisma: client,
				cipher,
				credentials: createCredentialStore(client, cipher),
				bitmovinAccounts: createBitmovinAccountStore(client, cipher),
				tenant: {
					organizationId: id,
					role: "OPERATOR",
					isImpersonating: false,
					actorRole: "OPERATOR",
					actorUserId: null,
					effectiveUserId: null,
					organizationName: "DNS fixture",
					platformOwner: false,
					targetDisplayName: null,
					actor: "fixture",
				},
			};
		}

		beforeEach(() => {
			vi.spyOn(auth, "getServerContext").mockResolvedValue(context());
			send.mockReset();
			prove.mockReset();
			prove.mockImplementation(async (id) => success({ id }));
			vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
				const liveEncoding = new URL(url).pathname.match(
					/^\/v1\/encoding\/encodings\/([\w-]+)$/,
				);
				return liveEncoding?.[1] && init.method === "GET"
					? prove(liveEncoding[1], init)
					: send(url, init);
			});
		});

		afterEach(async () => {
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			await prisma.dnsMappingWriteFence.deleteMany();
			await aliasPrisma.dnsMappingWriteFence.deleteMany();
			await prisma.auditLog.deleteMany();
			await prisma.liveChannelRun.deleteMany();
			await prisma.liveChannel.deleteMany();
		});

		afterAll(async () => {
			await prisma.bitmovinAccount.deleteMany();
			await aliasPrisma.auditLog.deleteMany();
			await aliasPrisma.bitmovinAccount.deleteMany();
			await admin.organization.deleteMany({
				where: { id: { in: [organizationId, aliasOrganizationId] } },
			});
			await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
		});

		async function seed(historical = false) {
			const encodingId = randomUUID();
			const mappingId = randomUUID();
			const stepLog = [
				{
					step: "encoding",
					kind: "CREATE_ENCODING",
					payload: {},
					refs: {},
					status: "DONE",
					resourceId: encodingId,
					resourceAccount: { id: accountId, version: resourceScopeVersion },
				},
			];
			const channel = await prisma.liveChannel.create({
				data: {
					name: "DNS fixture",
					plan: { bitmovin: { accountId } },
					bitmovinAccountId: accountId,
					status: "RUNNING",
					bitmovinEncodingId: historical ? randomUUID() : encodingId,
					stepLog,
				},
			});
			const run = await prisma.liveChannelRun.create({
				data: {
					liveChannelId: channel.id,
					seq: 1,
					status: historical ? "STOPPED" : "RUNNING",
					bitmovinEncodingId: encodingId,
					stepLog,
					outputPrefix: "fixture",
				},
			});
			const put = (method: string, body: unknown) =>
				new Request(base, {
					method,
					body: JSON.stringify(body),
					headers: { "Content-Type": "application/json" },
				});
			const confirm = { encodingId, confirmMappingIds: [mappingId] };
			return {
				channel,
				run,
				encodingId,
				mappingId,
				clear: () =>
					remove(
						put("DELETE", {
							...confirm,
							bitmovinAccountId: accountId,
							mode: "collection",
							confirmEncodingId: encodingId,
						}),
					),
				add: (id: string = encodingId, account: string = aliasId) =>
					POST(
						put("POST", {
							bitmovinAccountId: account,
							dnsMapping: { encodingId: id, subdomain: "second-mapping" },
						}),
					),
				legacy: () =>
					remove(put("DELETE", { ...confirm, bitmovinAccountId: aliasId })),
				drop: () =>
					removeOne(
						new Request(
							base +
								"/" +
								mappingId +
								"?" +
								new URLSearchParams({
									encodingId,
									bitmovinAccountId: aliasId,
								}),
							{ method: "DELETE" },
						),
						{ params: Promise.resolve({ id: mappingId }) },
					),
				eligible: (id = accountId) =>
					GET(
						new Request(
							base +
								"?" +
								new URLSearchParams({
									mode: "collection-eligibility",
									encodingId,
									bitmovinAccountId: id,
								}),
						),
					),
				mappings: () =>
					success({
						offset: 0,
						totalCount: 1,
						items: [{ id: mappingId, encodingId }],
					}),
			};
		}

		it("completes every DNS writer with one runtime PostgreSQL connection", async () => {
			const [creation, individual, batch, collection] = await Promise.all([
				seed(),
				seed(),
				seed(),
				seed(),
			]);
			const fixtures = [creation, individual, batch, collection];
			const inventory = new Map<string, { id: string; encodingId: string }[]>(
				fixtures.map((f) => [
					f.encodingId,
					[{ id: f.mappingId, encodingId: f.encodingId }],
				]),
			);
			const url = new URL(String(runtimeUrl));
			url.searchParams.set("connection_limit", "1");
			url.searchParams.set("pool_timeout", "1");
			const singleRuntime = createPrismaClient(url.toString());
			const singlePrisma = createTenantPrismaClient(
				singleRuntime,
				organizationId,
			);
			try {
				vi.mocked(auth.getServerContext).mockResolvedValue(
					context(organizationId, singlePrisma),
				);
				send.mockImplementation(async (url, { method }) => {
					const path = new URL(url).pathname;
					if (path.endsWith("/status")) return success({ status: "RUNNING" });
					const [, , , , , encodingId, , mappingId] = path.split("/");
					if (!encodingId || !inventory.has(encodingId))
						throw new Error("Unexpected fixture encoding");
					const rows = inventory.get(encodingId) ?? [];
					if (method === "POST")
						return success({ id: randomUUID(), encodingId });
					if (method === "GET")
						return success({ items: rows, totalCount: rows.length });
					inventory.set(encodingId, []);
					return success(mappingId ? { id: mappingId } : rows);
				});
				expect((await creation.add()).status).toBe(201);
				expect((await individual.drop()).status).toBe(200);
				expect((await batch.legacy()).status).toBe(200);
				expect((await collection.clear()).status).toBe(200);
				expect(
					send.mock.calls
						.map(([, init]) => init.method)
						.filter((verb) => verb !== "GET"),
				).toEqual(["POST", "DELETE", "DELETE", "DELETE"]);
				expect(await singlePrisma.dnsMappingWriteFence.count()).toBe(0);
			} finally {
				await singleRuntime.$disconnect();
			}
		});

		it("holds a common encoding lock through preflight across account aliases and all write routes", async () => {
			const s = await seed();
			const initialRead = defer(),
				finishRead = defer();
			let firstList = true;
			let removed = false;
			send.mockImplementation(async (url, { method }) => {
				const path = new URL(url).pathname;
				if (path.endsWith("/status")) return success({ status: "RUNNING" });
				if (method === "POST") return success({ id: randomUUID() });
				if (method === "DELETE") {
					removed = true;
					return success(
						path.endsWith("/dns-mappings")
							? [{ id: s.mappingId }]
							: { id: s.mappingId },
					);
				}
				if (firstList) {
					firstList = false;
					initialRead.release();
					await finishRead.promise;
					return s.mappings();
				}
				return removed
					? success({ offset: 0, totalCount: 0, items: [] })
					: s.mappings();
			});

			const clearing = s.clear();
			let concurrent: Response[] = [];
			try {
				await initialRead.promise;
				concurrent = await Promise.all([
					s.add(s.encodingId.toUpperCase()),
					s.legacy(),
					s.drop(),
					s.add(randomUUID()),
				]);
			} finally {
				finishRead.release();
			}
			expect((await clearing).status).toBe(200);
			expect(concurrent.map(({ status }) => status)).toEqual([
				409, 409, 409, 201,
			]);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"GET",
				"POST",
				"GET",
				"GET",
				"DELETE",
				"GET",
			]);
			expect((await s.add()).status).toBe(201);
		});

		it("does not dispatch provider requests after a Live row lock uses the deadline", async () => {
			const s = await seed();
			const rowLocked = defer(),
				release = defer();
			const holder = prisma.$transaction(async (tx) => {
				await tx.$queryRaw`SELECT id FROM "LiveChannel" WHERE id=${s.channel.id}::uuid FOR UPDATE`;
				rowLocked.release();
				await release.promise;
			});
			await rowLocked.promise;
			const clearing = s.clear();
			try {
				await vi.waitFor(
					async () => {
						const [row] = await admin.$queryRaw<{ blocked: boolean }[]>`
					SELECT EXISTS (SELECT 1 FROM pg_stat_activity
						WHERE datname = current_database() AND wait_event_type = 'Lock'
						AND query LIKE '%"LiveChannel"%FOR UPDATE%') AS blocked`;
						expect(row?.blocked).toBe(true);
					},
					{ timeout: 1500 },
				);
				vi.spyOn(performance, "now").mockReturnValue(
					performance.now() + 16_000,
				);
			} finally {
				release.release();
				await holder;
			}
			expect((await clearing).status).toBe(504);
			expect(send).not.toHaveBeenCalled();
		});

		it("reports an uncertain effect when a collection DELETE response exceeds the deadline", async () => {
			const s = await seed();
			send.mockResolvedValueOnce(success({ status: "RUNNING" }));
			send.mockImplementationOnce(async () => s.mappings());
			send.mockResolvedValueOnce(success({ status: "RUNNING" }));
			send.mockImplementationOnce(async () => s.mappings());
			send.mockImplementationOnce(async () => {
				vi.spyOn(performance, "now").mockReturnValue(
					performance.now() + 16_000,
				);
				return success([{ id: s.mappingId }]);
			});
			const response = await s.clear();
			expect(response.status).toBe(502);
			expect(await response.text()).toMatch(/removal could not be confirmed/i);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"GET",
				"GET",
				"GET",
				"DELETE",
			]);
		});

		it("blocks every writer on the original encoding after the collection DELETE response is lost", async () => {
			const s = await seed();
			let observed: number[] = [];
			const observedReadPhases: number[] = [];
			send.mockImplementation(async (url, { method }) => {
				const path = new URL(url).pathname;
				if (path.endsWith("/status")) {
					observedReadPhases.push(
						await prisma.dnsMappingWriteFence.count({
							where: { encodingId: s.encodingId, authorizedAt: { not: null } },
						}),
					);
					return success({ status: "RUNNING" });
				}
				if (method === "POST") return success({ id: randomUUID() });
				if (method === "DELETE" && path.endsWith("/dns-mappings")) {
					const query = {
						where: {
							encodingId: s.encodingId,
							authorizedAt: { not: null },
							reservationExpiresAt: null,
						},
					};
					observed = await Promise.all([
						prisma.dnsMappingWriteFence.count(query),
						aliasPrisma.dnsMappingWriteFence.count(query),
					]);
					throw new TypeError("The connection closed after dispatch");
				}
				if (method === "DELETE") return success({ id: s.mappingId });
				return s.mappings();
			});
			expect((await s.clear()).status).toBe(502);
			expect(observed).toEqual([1, 0]);
			expect(observedReadPhases).toEqual([0, 1]);
			// The request and its advisory lock are gone. A subsequent read of the
			// same DNS list cannot tell whether the provider will finish the DELETE.
			const list = await GET(
				new Request(
					base +
						"?" +
						new URLSearchParams({
							bitmovinAccountId: aliasId,
							encodingId: s.encodingId,
						}),
				),
			);
			expect(list.status).toBe(200);
			vi.mocked(auth.getServerContext).mockResolvedValueOnce(
				context(aliasOrganizationId, aliasPrisma),
			);
			expect(
				(await s.add(s.encodingId.toUpperCase(), crossTenantAliasId)).status,
			).toBe(409);
			expect((await s.legacy()).status).toBe(409);
			expect((await s.drop()).status).toBe(409);
			expect((await s.clear()).status).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"GET",
				"GET",
				"GET",
				"DELETE",
				"GET",
			]);
			expect((await s.add(randomUUID())).status).toBe(201);
		});

		it.each([
			{ next: "/encoding/live/dns-mappings?offset=1" },
			{ previous: "/encoding/live/dns-mappings?offset=0" },
			{ limit: 0 },
		])("rejects contradictory raw DNS page metadata before dispatch and releases its reservation: %j", async (metadata) => {
			const s = await seed();
			send.mockResolvedValueOnce(success({ status: "RUNNING" }));
			send.mockResolvedValueOnce(
				success({
					totalCount: 1,
					items: [{ id: s.mappingId, encodingId: s.encodingId }],
					...metadata,
				}),
			);
			send.mockResolvedValue(success({ id: randomUUID() }));
			expect((await s.clear()).status).toBe(502);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"GET",
			]);
			expect((await s.add()).status).toBe(201);
		});

		it("preserves a committed POST fence after a lost response and blocks a collection DELETE", async () => {
			const s = await seed();
			let observed: number[] = [];
			send.mockImplementation(async (url, { method }) => {
				if (method === "POST") {
					const query = {
						where: {
							encodingId: s.encodingId,
							authorizedAt: { not: null },
							reservationExpiresAt: null,
						},
					};
					observed = await Promise.all([
						aliasPrisma.dnsMappingWriteFence.count(query),
						prisma.dnsMappingWriteFence.count(query),
					]);
					throw new TypeError("The create response was lost");
				}
				if (new URL(url).pathname.endsWith("/status"))
					return success({ status: "RUNNING" });
				if (method === "DELETE") return success([{ id: s.mappingId }]);
				return s.mappings();
			});
			vi.mocked(auth.getServerContext).mockResolvedValueOnce(
				context(aliasOrganizationId, aliasPrisma),
			);
			expect((await s.add(s.encodingId, crossTenantAliasId)).status).toBe(502);
			expect(observed).toEqual([1, 0]);
			expect((await s.clear()).status).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["POST"]);
		});

		it("lets a provider alias reclaim an expired unarmed reservation but no authorized row", async () => {
			const s = await seed();
			const expiredToken = randomUUID();
			await prisma.$executeRaw`
				INSERT INTO "DnsMappingWriteFence"
					("encodingId", "token", "reservationExpiresAt", "authorizedAt")
				VALUES (${s.encodingId}::uuid, ${expiredToken}::uuid,
					clock_timestamp() - interval '1 second', NULL)`;
			send.mockResolvedValue(success({ id: randomUUID() }));
			const request = () => {
				vi.mocked(auth.getServerContext).mockResolvedValueOnce(
					context(aliasOrganizationId, aliasPrisma),
				);
				return s.add(s.encodingId, crossTenantAliasId);
			};
			expect((await request()).status).toBe(201);
			expect(await prisma.dnsMappingWriteFence.count()).toBe(0);
			await prisma.dnsMappingWriteFence.create({
				data: {
					encodingId: s.encodingId,
					token: expiredToken,
					createdAt: new Date(0),
				},
			});
			expect((await request()).status).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["POST"]);
		});

		it("cannot arm an expired reservation after an alias reclaims it during preflight", async () => {
			const s = await seed();
			const entered = defer();
			const continuePreflight = defer();
			send.mockImplementation(async (url, { method }) => {
				if (new URL(url).pathname.endsWith("/status"))
					return success({ status: "RUNNING" });
				if (method === "POST") return success({ id: randomUUID() });
				if (method !== "GET")
					throw new Error("The expired writer reached the provider");
				entered.release();
				await continuePreflight.promise;
				return s.mappings();
			});
			const old = s.clear();
			try {
				await entered.promise;
				const expiry = await prisma.$executeRaw`
					UPDATE "DnsMappingWriteFence" SET "reservationExpiresAt" = clock_timestamp() - interval '1 second'
					WHERE "encodingId" = ${s.encodingId}::uuid AND "authorizedAt" IS NULL`;
				expect(expiry).toBe(1);
				vi.mocked(auth.getServerContext).mockResolvedValueOnce(
					context(aliasOrganizationId, aliasPrisma),
				);
				expect((await s.add(s.encodingId, crossTenantAliasId)).status).toBe(
					201,
				);
			} finally {
				continuePreflight.release();
			}
			expect((await old).status).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"GET",
				"POST",
			]);
		});

		it("does not disclose another tenant's fence to an account without a verified provider encoding", async () => {
			const s = await seed();
			await prisma.dnsMappingWriteFence.create({
				data: { encodingId: s.encodingId, token: randomUUID() },
			});
			send.mockResolvedValue(success({ id: randomUUID() }));
			for (const response of [
				() => new Response("{}", { status: 404 }),
				() => new Response("{}", { status: 503 }),
				() => success({ id: randomUUID() }),
			]) {
				prove.mockResolvedValueOnce(response());
				vi.mocked(auth.getServerContext).mockResolvedValueOnce(
					context(aliasOrganizationId, aliasPrisma),
				);
				const fenced = await s.add(s.encodingId, crossTenantAliasId);
				prove.mockResolvedValueOnce(response());
				vi.mocked(auth.getServerContext).mockResolvedValueOnce(
					context(aliasOrganizationId, aliasPrisma),
				);
				const unfenced = await s.add(randomUUID(), crossTenantAliasId);
				expect(fenced.status).toBe(404);
				expect(unfenced.status).toBe(fenced.status);
				expect(await unfenced.json()).toEqual(await fenced.json());
			}
			expect(prove).toHaveBeenCalledTimes(6);
			expect(send).not.toHaveBeenCalled();
		});

		it("does not send a blank explicit tenant and preserves the null default binding", async () => {
			try {
				const stored = await prisma.bitmovinAccount.update({
					where: { id: accountId },
					data: { tenantOrgId: " \t " },
				});
				resourceScopeVersion = stored.resourceScopeVersion;
				const s = await seed();
				send.mockResolvedValue(success({ id: randomUUID() }));
				expect((await s.add(s.encodingId, accountId)).status).toBe(404);
				expect((await s.clear()).status).toBe(409);
				expect(prove).not.toHaveBeenCalled();
				expect(send).not.toHaveBeenCalled();
				await prisma.bitmovinAccount.update({
					where: { id: accountId },
					data: { tenantOrgId: null },
				});
				expect((await s.add(s.encodingId, accountId)).status).toBe(201);
				for (const calls of [prove.mock.calls, send.mock.calls])
					expect(
						new Headers(calls[0]?.[1].headers).has("X-Tenant-Org-Id"),
					).toBe(false);
			} finally {
				const restored = await prisma.bitmovinAccount.update({
					where: { id: accountId },
					data: { tenantOrgId },
				});
				resourceScopeVersion = restored.resourceScopeVersion;
			}
		});

		it("releases the write reservation after a direct provider refusal", async () => {
			const s = await seed();
			send.mockResolvedValueOnce(success({ status: "RUNNING" }));
			send.mockResolvedValueOnce(s.mappings());
			send.mockResolvedValueOnce(success({ status: "RUNNING" }));
			send.mockResolvedValueOnce(s.mappings());
			send.mockResolvedValueOnce(
				new Response(JSON.stringify({ status: "ERROR", data: {} }), {
					status: 403,
				}),
			);
			send.mockResolvedValue(success({ id: randomUUID() }));
			const response = await s.clear();
			expect(response.status).toBe(502);
			expect(await response.text()).toMatch(/provider refused/i);
			expect((await s.add()).status).toBe(201);
		});

		it("checks a historical stopped encoding against its original account without provider requests", async () => {
			const s = await seed(true);
			const matched = await s.eligible();
			expect(matched.status).toBe(200);
			expect(matched.headers.get("Cache-Control")).toBe("private, no-store");
			expect(await matched.json()).toEqual({ eligible: true });
			expect(await (await s.eligible(aliasId)).json()).toEqual({
				eligible: false,
			});
			await prisma.liveChannelRun.update({
				where: { id: s.run.id },
				data: { status: "STOPPING" },
			});
			expect(await (await s.eligible()).json()).toEqual({ eligible: false });
			expect(send).not.toHaveBeenCalled();
		});
	},
);
