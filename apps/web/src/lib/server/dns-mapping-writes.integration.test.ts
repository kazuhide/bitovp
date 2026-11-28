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
		const tenantOrgId = randomUUID();
		const prisma = createTenantPrismaClient(runtime, organizationId);
		const cipher = new AesGcmCipher(randomBytes(32));
		const send = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
		const accountId = randomUUID();
		const aliasId = randomUUID();
		const base = "http://local.test/api/live/dns-mappings";
		let resourceScopeVersion: string;

		beforeAll(async () => {
			await admin.organization.create({
				data: {
					id: organizationId,
					name: "DNS lock fixture",
					slug: organizationId,
				},
			});
			for (const id of [accountId, aliasId]) {
				const account = await prisma.bitmovinAccount.create({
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

		beforeEach(() => {
			vi.spyOn(auth, "getServerContext").mockResolvedValue({
				prisma,
				cipher,
				credentials: createCredentialStore(prisma, cipher),
				bitmovinAccounts: createBitmovinAccountStore(prisma, cipher),
				tenant: {
					organizationId,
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
			});
			send.mockReset();
			vi.stubGlobal("fetch", send);
		});

		afterEach(async () => {
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			await prisma.auditLog.deleteMany();
			await prisma.liveChannelRun.deleteMany();
			await prisma.liveChannel.deleteMany();
		});

		afterAll(async () => {
			await prisma.bitmovinAccount.deleteMany();
			await admin.organization.delete({ where: { id: organizationId } });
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
				add: (id: string = encodingId) =>
					POST(
						put("POST", {
							bitmovinAccountId: aliasId,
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

		it("holds a common encoding lock through preflight across account aliases and all write routes", async () => {
			const s = await seed();
			const initialRead = defer(),
				finishRead = defer();
			let firstList = true;
			send.mockImplementation(async (url, { method }) => {
				const path = new URL(url).pathname;
				if (path.endsWith("/status")) return success({ status: "RUNNING" });
				if (method === "POST") return success({ id: randomUUID() });
				if (method === "DELETE")
					return success(
						path.endsWith("/dns-mappings")
							? [{ id: s.mappingId }]
							: { id: s.mappingId },
					);
				if (firstList) {
					firstList = false;
					initialRead.release();
					await finishRead.promise;
					return s.mappings();
				}
				return success({ offset: 0, totalCount: 0, items: [] });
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
				"DELETE",
				"GET",
			]);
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
				"DELETE",
			]);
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
