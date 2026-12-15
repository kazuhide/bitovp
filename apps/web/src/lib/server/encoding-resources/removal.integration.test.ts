import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { AesGcmCipher } from "@bitovp/core";
import {
	type AppPrismaClient,
	createBitmovinAccountStore,
	createCredentialStore,
	createPrismaClient,
	createTenantPrismaClient,
	type Prisma,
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
import {
	GET as listVod,
	DELETE as removeVod,
	POST as verifyVod,
} from "@/app/api/encoding-jobs/[id]/resources/route";
import { DELETE as removeDns } from "@/app/api/live/dns-mappings/route";
import {
	GET as listLive,
	DELETE as removeLive,
} from "@/app/api/live-channels/[id]/runs/[runId]/resources/route";
import { auditedOperationCases } from "../../../../../../scripts/api-coverage-test-cases";
import * as auth from "../context";
import { routeError } from "../http";
import { resourceFixture } from "./__fixtures__/journal";
import contracts from "./__fixtures__/sdk-contracts.json";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL,
	runtimeUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
describe.runIf(!!adminUrl && !!runtimeUrl)(
	"typed provider resource ownership under PostgreSQL RLS",
	() => {
		const admin = createPrismaClient(adminUrl),
			runtime = createPrismaClient(runtimeUrl);
		const ownOrg = randomUUID(),
			otherOrg = randomUUID(),
			upstream = randomUUID(),
			cipher = new AesGcmCipher(randomBytes(32));
		const own = createTenantPrismaClient(runtime, ownOrg),
			foreign = createTenantPrismaClient(runtime, otherOrg);
		const send = vi.fn();
		async function account(db: AppPrismaClient, upstream: string) {
			const id = randomUUID();
			return db.bitmovinAccount.create({
				data: {
					id,
					label: "Ephemeral fixture",
					tenantOrgId: upstream,
					encryptedApiKey: await cipher.encrypt(
						"synthetic-key",
						`bitmovin-account:${id}`,
					),
				},
			});
		}
		type Account = Awaited<ReturnType<typeof account>>;
		let a: Account, b: Account;
		function useTenant(
			db: AppPrismaClient,
			org: string,
			role: "ADMIN" | "OPERATOR" | "VIEWER" = "OPERATOR",
			isImpersonating = false,
		) {
			vi.spyOn(auth, "getServerContext").mockResolvedValue({
				prisma: db,
				cipher,
				credentials: createCredentialStore(db, cipher),
				bitmovinAccounts: createBitmovinAccountStore(db, cipher),
				tenant: {
					organizationId: org,
					role,
					isImpersonating,
					actorRole: role,
					actorUserId: null,
					effectiveUserId: null,
					organizationName: "Fixture",
					platformOwner: false,
					targetDisplayName: null,
					actor: "local fixture",
				},
			});
		}
		beforeAll(async () => {
			await admin.organization.createMany({
				data: [ownOrg, otherOrg].map((id) => ({
					id,
					name: "Typed resources fixture",
					slug: id,
				})),
			});
			a = await account(own, upstream);
			b = await account(foreign, upstream);
		});
		beforeEach(() => {
			useTenant(own, ownOrg);
			send.mockReset();
			vi.stubGlobal("fetch", send);
		});
		afterEach(async () => {
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			for (const db of [own, foreign]) {
				await db.encodingResourceRemoval.deleteMany();
				await db.auditLog.deleteMany();
				await db.liveChannelRun.deleteMany();
				await db.liveChannel.deleteMany();
				await db.encodingJob.deleteMany();
			}
		});
		afterAll(async () => {
			await own.bitmovinAccount.deleteMany();
			await foreign.bitmovinAccount.deleteMany();
			await admin.organization.deleteMany({
				where: { id: { in: [ownOrg, otherOrg] } },
			});
			await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
		});
		const defaultContract = contracts.find(
			(c) => c.kind === "CREATE_CODEC_AAC",
		);
		async function seed(
			db = own,
			acc = a,
			contract = defaultContract,
			target?: string,
			live = false,
		) {
			if (!contract) throw new Error("No contract");
			const f = resourceFixture(contract, acc.id, acc.resourceScopeVersion);
			if (target) {
				for (const s of f.steps)
					if (s.step === "selected") {
						s.resourceId = target;
						s.response = { id: target };
					}
				f.expected = f.expected.replace(f.id, target);
				f.id = target;
			}
			const stepLog = JSON.parse(
				JSON.stringify(f.steps),
			) as Prisma.InputJsonValue;
			if (live) {
				const encodingId =
					f.steps.find((s) => s.kind === "CREATE_ENCODING")?.resourceId ?? null;
				const channel = await db.liveChannel.create({
					data: {
						name: "Fixtures",
						plan: { bitmovin: { accountId: acc.id } },
						bitmovinAccountId: acc.id,
						status: "STOPPED",
						bitmovinEncodingId: encodingId,
						stepLog,
					},
				});
				const run = await db.liveChannelRun.create({
					data: {
						liveChannelId: channel.id,
						seq: 1,
						status: "STOPPED",
						bitmovinEncodingId: encodingId,
						stepLog,
						outputPrefix: "fixture",
					},
				});
				return { ...f, sourceId: run.id, channelId: channel.id };
			}
			const job = await db.encodingJob.create({
				data: {
					name: "Fixture",
					plan: { bitmovin: { accountId: acc.id } },
					bitmovinAccountId: acc.id,
					status: "FINISHED",
					stepLog,
				},
			});
			return { ...f, sourceId: job.id, channelId: null };
		}
		type Source = Awaited<ReturnType<typeof seed>>;
		async function submit(
			s: Source,
			mode: "remove" | "verify" = "remove",
			override = {},
		) {
			const method = mode === "verify" ? "POST" : "DELETE";
			const req = new Request("http://local.test/resources", {
				method,
				headers: {
					"content-type": "application/json",
					"x-bitovp-actor": "session",
				},
				body: JSON.stringify({
					step: "selected",
					attempt: 0,
					confirmResourceId: s.id,
					...override,
				}),
			});
			return s.channelId
				? removeLive(req, {
						params: Promise.resolve({ id: s.channelId, runId: s.sourceId }),
					})
				: (mode === "remove" ? removeVod : verifyVod)(req, {
						params: Promise.resolve({ id: s.sourceId }),
					});
		}
		function wire(s: Source, onDelete?: () => Promise<Response>) {
			send.mockImplementation(async (url: string, init: RequestInit) => {
				expect(new URL(url).pathname).toBe(s.expected);
				expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
				expect(["GET", "DELETE"]).toContain(init.method);
				if (init.method === "DELETE" && onDelete) return onDelete();
				return Response.json({
					status: "SUCCESS",
					data: {
						result: { id: s.id, name: "fixture", secret: "fixture-secret" },
					},
				});
			});
		}
		const filterDeletes = [{ mode: "one" as const }, { mode: "all" as const }];
		async function attachFilter(s: Source) {
			const filterId = randomUUID();
			s.steps.push(
				{
					step: "filter:main",
					kind: "CREATE_FILTER_DEINTERLACE",
					refs: {},
					payload: {},
					status: "DONE",
					resourceId: filterId,
				},
				{
					step: "stream-filters:main",
					kind: "CREATE_STREAM_FILTERS",
					refs: {
						encodingId: "source:encodingId",
						streamId: "selected",
						filterIds: ["filter:main"],
					},
					payload: { positions: [0] },
					status: "DONE",
				},
			);
			await own.encodingJob.update({
				where: { id: s.sourceId },
				data: {
					stepLog: JSON.parse(JSON.stringify(s.steps)) as Prisma.InputJsonValue,
				},
			});
			return filterId;
		}

		it.each(
			auditedOperationCases(
				import.meta.url,
				"recorded-stream-filter-deletes",
				filterDeletes,
				() => [
					"DELETE /encoding/encodings/{encoding_id}/streams/{stream_id}/filters/{filter_id}",
				],
			),
		)("detaches only recorded filters from the recorded stream through %s", async ({
			mode,
		}) => {
			const contract = contracts.find(
				(candidate) => candidate.kind === "CREATE_STREAM",
			);
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			const all = mode === "all";
			const collection = `${s.expected}/filters`;
			const sendTo = `${collection}/${filterId}`;
			send.mockImplementation(async (url: string, init: RequestInit) => {
				expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
				expect(new URL(url).pathname).toBe(
					init.method === "GET" ? collection : sendTo,
				);
				return Response.json({
					status: "SUCCESS",
					data: {
						result:
							init.method === "GET"
								? { filters: [{ id: filterId, position: 0 }] }
								: { id: filterId },
					},
				});
			});
			const command = all
				? { mode: "all", filterIds: [filterId] }
				: { mode: "one", filterId };
			const result = await submit(s, "remove", { filters: command });
			expect(result.status, await result.clone().text()).toBe(200);
			expect(await result.json()).toEqual({
				state: "REMOVED",
				disposition: "removed",
			});
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"DELETE",
			]);
			expect(
				(
					await own.encodingResourceRemoval.findFirst({
						where: { sourceId: s.sourceId },
					})
				)?.step,
			).toMatch(/^selected:filters:/);
		});

		it("rejects a malformed filter list instead of recording a removal", async () => {
			const contract = contracts.find(
				(candidate) => candidate.kind === "CREATE_STREAM",
			);
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			send.mockResolvedValueOnce(
				Response.json({ status: "SUCCESS", data: { result: {} } }),
			);
			const res = await submit(s, "remove", {
				filters: { mode: "one", filterId },
			});
			expect(res.status).toBe(409);
			expect(send).toHaveBeenCalledOnce();
			expect(
				(
					await own.encodingResourceRemoval.findFirst({
						where: { sourceId: s.sourceId },
					})
				)?.state,
			).toBe("REFUSED");
		});

		it("deletes the confirmed VOD stream-filter collection through the SDK", async () => {
			const contract = contracts.find(({ kind }) => kind === "CREATE_STREAM");
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			const collection = `${s.expected}/filters`;
			let remaining = [{ id: filterId, position: 0 }];
			send.mockImplementation(async (url: string, init: RequestInit) => {
				const target = new URL(url);
				expect(target.pathname).toBe(collection);
				expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
				if (init.method === "GET")
					return Response.json({
						status: "SUCCESS",
						data: { result: { filters: remaining } },
					});
				expect(init.method).toBe("DELETE");
				expect(init.body).toBeUndefined();
				remaining = [];
				return Response.json({
					status: "SUCCESS",
					data: { result: [{ id: filterId }] },
				});
			});
			const res = await submit(s, "remove", {
				filters: {
					mode: "collection",
					filterIds: [filterId],
					operationId: randomUUID(),
				},
			});
			expect(res.status, await res.clone().text()).toBe(200);
			expect(await res.json()).toEqual({
				state: "REMOVED",
				disposition: "removed",
			});
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"DELETE",
				"GET",
			]);
		});

		it("does not dispatch a collection delete after unrecorded attachments appear", async () => {
			const contract = contracts.find(({ kind }) => kind === "CREATE_STREAM");
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			send.mockResolvedValueOnce(
				Response.json({
					status: "SUCCESS",
					data: {
						result: { filters: [{ id: filterId }, { id: randomUUID() }] },
					},
				}),
			);
			const res = await submit(s, "remove", {
				filters: {
					mode: "collection",
					filterIds: [filterId],
					operationId: randomUUID(),
				},
			});
			expect(res.status).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
		});

		it("does not dispatch after the stream collection claim expires during preflight", async () => {
			const contract = contracts.find(({ kind }) => kind === "CREATE_STREAM");
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			send.mockImplementationOnce(async () => {
				const receipt = await own.encodingResourceRemoval.findFirstOrThrow({
					where: { sourceId: s.sourceId },
				});
				vi.spyOn(Date, "now").mockReturnValue(
					receipt.updatedAt.getTime() + 60_000,
				);
				return Response.json({
					status: "SUCCESS",
					data: { result: { filters: [{ id: filterId }] } },
				});
			});
			const res = await submit(s, "remove", {
				filters: {
					mode: "collection",
					filterIds: [filterId],
					operationId: randomUUID(),
				},
			});
			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({ state: "REFUSED" });
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
		});

		it("keeps an uncertain collection delete pending and verifies it without resending", async () => {
			const contract = contracts.find(({ kind }) => kind === "CREATE_STREAM");
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			const filters = {
				mode: "collection",
				filterIds: [filterId],
				operationId: randomUUID(),
			};
			send.mockResolvedValueOnce(
				Response.json({
					status: "SUCCESS",
					data: { result: { filters: [{ id: filterId }] } },
				}),
			);
			send.mockRejectedValueOnce(new Error("Response was lost"));
			const pending = await submit(s, "remove", { filters });
			expect(pending.status).toBe(502);
			expect(await pending.json()).toMatchObject({ state: "UNKNOWN" });
			const receipt = await own.encodingResourceRemoval.findFirstOrThrow({
				where: { sourceId: s.sourceId },
			});
			expect(receipt.collectionDispatchUntil).toBeInstanceOf(Date);
			vi.spyOn(Date, "now").mockReturnValue(
				receipt.updatedAt.getTime() + 61_000,
			);
			send.mockResolvedValueOnce(
				Response.json({
					status: "SUCCESS",
					data: { result: { filters: [] } },
				}),
			);
			const checked = await submit(s, "verify", {
				filters: { mode: "collection" },
			});
			expect(checked.status).toBe(200);
			expect(await checked.json()).toEqual({
				state: "UNKNOWN",
				disposition: "empty",
			});
			expect(
				(
					await submit(s, "remove", {
						filters: { ...filters, operationId: randomUUID() },
					})
				).status,
			).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"DELETE",
				"GET",
			]);
		});

		async function collectionFixture(binding = a) {
			const contract = contracts.find(({ kind }) => kind === "CREATE_STREAM");
			const s = await seed(own, binding, contract);
			const filterId = await attachFilter(s);
			const filters = {
				mode: "collection" as const,
				filterIds: [filterId],
				operationId: randomUUID(),
			};
			const list = (
				ids: string[] = [filterId],
				fields: Record<string, number | string | null | undefined> = {},
			) =>
				Response.json({
					status: "SUCCESS",
					data: { result: { filters: ids.map((id) => ({ id })), ...fields } },
				});
			const acknowledge = () =>
				Response.json({
					status: "SUCCESS",
					data: { result: [{ id: filterId }] },
				});
			const receipt = () =>
				own.encodingResourceRemoval.findFirstOrThrow({
					where: { sourceId: s.sourceId },
				});
			const remove = (
				confirmation: {
					mode: "collection";
					filterIds: string[];
					operationId: string;
				} = filters,
			) => submit(s, "remove", { filters: confirmation });
			const verify = () =>
				submit(s, "verify", { filters: { mode: "collection" } });
			return {
				s,
				filterId,
				filters,
				list,
				acknowledge,
				receipt,
				remove,
				verify,
			};
		}

		const providerFailure = (status: number, code = 1001) =>
			Response.json(
				{
					status: "ERROR",
					data: { code, message: "Synthetic provider failure" },
				},
				{ status },
			);

		it("keeps post-dispatch collection read failures guarded until reconciliation", async () => {
			const f = await collectionFixture();
			send
				.mockResolvedValueOnce(f.list())
				.mockResolvedValueOnce(f.acknowledge())
				.mockResolvedValueOnce(providerFailure(429));
			const response = await f.remove();
			expect(response.status).toBe(502);
			expect(await response.json()).toMatchObject({ state: "UNKNOWN" });
			expect(await f.receipt()).toMatchObject({ pendingJobId: f.s.sourceId });
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"DELETE",
				"GET",
			]);
			const result = await f.receipt();
			expect(result.collectionAcknowledged).toBe(true);
			vi.spyOn(Date, "now").mockReturnValue(
				result.updatedAt.getTime() + 61_000,
			);
			send.mockResolvedValueOnce(f.list([]));
			const checked = await f.verify();
			expect(checked.status).toBe(200);
			expect(await checked.json()).toEqual({
				state: "REMOVED",
				disposition: "absent",
			});
			expect((await f.receipt()).pendingJobId).toBeNull();
		});

		it("refuses dispatch after the collection claim token is replaced", async () => {
			const f = await collectionFixture();
			send.mockImplementationOnce(async () => {
				const receipt = await f.receipt();
				await own.encodingResourceRemoval.update({
					where: { id: receipt.id },
					data: { token: randomUUID() },
				});
				return f.list();
			});
			const response = await f.remove();
			expect(response.status).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
		});

		it("releases a collection authorization when the signal expires before fetch", async () => {
			const f = await collectionFixture();
			send.mockResolvedValueOnce(f.list());
			vi.spyOn(AbortSignal, "any").mockReturnValueOnce(AbortSignal.abort());
			const expired = await f.remove();
			expect(expired.status, await expired.clone().text()).toBe(409);
			expect(await f.receipt()).toMatchObject({
				state: "REFUSED",
				pendingJobId: null,
				collectionDispatchUntil: null,
			});
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
			send
				.mockResolvedValueOnce(f.list())
				.mockResolvedValueOnce(f.acknowledge())
				.mockResolvedValueOnce(f.list([]));
			const fresh = await f.remove({ ...f.filters, operationId: randomUUID() });
			expect(fresh.status, await fresh.clone().text()).toBe(200);
		});

		it("limits the collection DELETE transport to the remaining durable lease", async () => {
			const f = await collectionFixture();
			const timer = vi.spyOn(AbortSignal, "timeout");
			send.mockImplementationOnce(async () => {
				const receipt = await f.receipt();
				vi.spyOn(Date, "now").mockReturnValue(
					receipt.updatedAt.getTime() + 59_000,
				);
				return f.list();
			});
			send
				.mockResolvedValueOnce(f.acknowledge())
				.mockResolvedValueOnce(f.list([]));
			expect((await f.remove()).status).toBe(200);
			expect(timer).toHaveBeenCalledWith(1_000);
		});

		it("releases an expired collection preflight that could not have dispatched", async () => {
			const f = await collectionFixture();
			await own.encodingResourceRemoval.create({
				data: {
					sourceKind: "VOD",
					sourceId: f.s.sourceId,
					pendingJobId: f.s.sourceId,
					step: `selected:filters:collection:${randomUUID()}`,
					attempt: 0,
					providerId: f.s.id,
					accountId: a.id,
					scopeVersion: a.resourceScopeVersion,
					token: randomUUID(),
					state: "SENDING",
					updatedAt: new Date(Date.now() - 61_000),
					collectionFilterIds: [f.filterId],
				},
			});
			const checked = await f.verify();
			expect(checked.status, await checked.clone().text()).toBe(200);
			expect(await checked.json()).toEqual({
				state: "REFUSED",
				disposition: "not-sent",
			});
			expect((await f.receipt()).pendingJobId).toBeNull();
			expect(send).not.toHaveBeenCalled();
		});

		it.each([
			"stream",
			"encoding",
		])("settles an uncertain collection when the exact %s is gone", async (missing) => {
			const f = await collectionFixture();
			send
				.mockResolvedValueOnce(f.list())
				.mockRejectedValueOnce(new Error("Response was lost"));
			expect((await f.remove()).status).toBe(502);
			const receipt = await f.receipt();
			vi.spyOn(Date, "now").mockReturnValue(
				receipt.updatedAt.getTime() + 61_000,
			);
			const encoding = f.s.expected.split("/streams/")[0];
			expect(encoding).toMatch(/^\/v1\/encoding\/encodings\/[0-9a-f-]+$/);
			send.mockImplementation(async (url: string, init: RequestInit) => {
				const target = new URL(url);
				expect(init.method).toBe("GET");
				expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
				if (target.pathname === encoding && missing === "stream")
					return Response.json({
						status: "SUCCESS",
						data: { result: { id: encoding?.split("/").at(-1) } },
					});
				if (target.pathname === "/v1/encoding/encodings")
					return Response.json({
						status: "SUCCESS",
						data: {
							result: {
								items: [],
								...(target.searchParams.get("includeTotalCount") === "true" && {
									totalCount: 0,
								}),
							},
						},
					});
				expect([`${f.s.expected}/filters`, f.s.expected, encoding]).toContain(
					target.pathname,
				);
				return providerFailure(404);
			});
			const preview = await listVod(
				new Request(
					"http://local.test/resources?step=selected&attempt=0&view=filterCollection",
				),
				{ params: Promise.resolve({ id: f.s.sourceId }) },
			);
			expect(preview.status).toBe(200);
			expect(await preview.json()).toMatchObject({
				pending: true,
				previewUnavailable: true,
			});
			const response = await f.verify();
			expect(response.status, await response.clone().text()).toBe(200);
			expect(await response.json()).toEqual({
				state: "REMOVED",
				disposition: "absent",
			});
			expect((await f.receipt()).pendingJobId).toBeNull();
			expect(
				send.mock.calls.filter(([, init]) => init.method === "DELETE"),
			).toHaveLength(1);
		});

		it("keeps a changed collection fenced without announcing clearance", async () => {
			const f = await collectionFixture();
			send
				.mockResolvedValueOnce(f.list())
				.mockRejectedValueOnce(new Error("Response was lost"));
			expect((await f.remove()).status).toBe(502);
			const receipt = await f.receipt();
			send.mockResolvedValueOnce(f.list([f.filterId, randomUUID()]));
			expect((await f.verify()).status).toBe(409);
			expect(send).toHaveBeenCalledTimes(2);
			vi.spyOn(Date, "now").mockReturnValue(
				receipt.updatedAt.getTime() + 61_000,
			);
			expect(
				(await submit(f.s, "remove", { filters: f.filters, retry: true }))
					.status,
			).toBe(409);
			expect(send).toHaveBeenCalledTimes(2);
			const result = await f.verify();
			expect(result.status, await result.clone().text()).toBe(200);
			expect(await result.json()).toEqual({
				state: "UNKNOWN",
				disposition: "changed",
			});
			expect(await f.receipt()).toMatchObject({
				state: "UNKNOWN",
				pendingJobId: f.s.sourceId,
			});
			expect(
				(await f.remove({ ...f.filters, operationId: randomUUID() })).status,
			).toBe(409);
			expect(
				send.mock.calls.filter(([, init]) => init.method === "DELETE"),
			).toHaveLength(1);
			const restart = await own.encodingJob.updateMany({
				where: { id: f.s.sourceId },
				data: { status: "QUEUED" },
			});
			expect(restart.count).toBe(0);
		});

		it("uses a fresh receipt when the same filters are reattached", async () => {
			const f = await collectionFixture();
			const first = {
				...f.filters,
				operationId: "abcdef12-3456-4789-8abc-def012345678",
			};
			const next = { ...f.filters, operationId: randomUUID() };
			send
				.mockResolvedValueOnce(f.list())
				.mockResolvedValueOnce(f.acknowledge())
				.mockResolvedValueOnce(f.list([]));
			expect((await f.remove(first)).status).toBe(200);
			const same = await f.remove({
				filterIds: first.filterIds.map((id) => id.toUpperCase()),
				mode: "collection",
				operationId: first.operationId.toUpperCase(),
			});
			expect(await same.json()).toMatchObject({
				disposition: "recorded",
			});
			expect(send).toHaveBeenCalledTimes(3);
			send
				.mockResolvedValueOnce(f.list())
				.mockResolvedValueOnce(f.acknowledge())
				.mockResolvedValueOnce(f.list([]));
			expect((await f.remove(next)).status).toBe(200);
			expect(
				send.mock.calls.filter(([, init]) => init.method === "DELETE"),
			).toHaveLength(2);
		});

		it.each([
			true,
			false,
		])("reconciles legacy v1 collection membership with changed=%s", async (changed) => {
			const f = await collectionFixture();
			const digest = createHash("sha256").update(f.filterId).digest("hex");
			await own.encodingResourceRemoval.create({
				data: {
					sourceKind: "VOD",
					sourceId: f.s.sourceId,
					pendingJobId: f.s.sourceId,
					step: `selected:filters:collection:${digest}`,
					attempt: 0,
					providerId: f.s.id,
					accountId: a.id,
					scopeVersion: a.resourceScopeVersion,
					token: randomUUID(),
					state: "UNKNOWN",
					updatedAt: new Date(Date.now() - 61_000),
				},
			});
			expect((await f.receipt()).collectionFilterIds).toEqual([]);
			send.mockResolvedValueOnce(
				f.list(changed ? [f.filterId, randomUUID()] : [f.filterId]),
			);
			const verified = await f.verify();
			expect(verified.status).toBe(200);
			expect(await verified.json()).toEqual(
				changed
					? { state: "UNKNOWN", disposition: "changed" }
					: { state: "UNKNOWN", disposition: "present" },
			);
			expect((await f.receipt()).pendingJobId).toBe(f.s.sourceId);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
		});

		it.each([
			{ totalCount: 2 },
			{ offset: 1 },
			{ limit: 0 },
			{ next: "https://api.example.test/another-filter-page" },
			{ previous: "https://api.example.test/earlier-filter-page" },
		])("refuses a contradictory raw collection page %j", async (metadata) => {
			const f = await collectionFixture();
			send.mockResolvedValueOnce(f.list([f.filterId], metadata));
			expect((await f.remove()).status).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
		});

		it("releases a collection after a direct provider throttle refusal", async () => {
			const f = await collectionFixture();
			send
				.mockResolvedValueOnce(f.list())
				.mockResolvedValueOnce(providerFailure(429));
			const declined = await f.remove();
			expect(declined.status).toBe(409);
			expect(await declined.json()).toMatchObject({ state: "REFUSED" });
			expect((await f.receipt()).pendingJobId).toBeNull();
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"DELETE",
			]);
		});

		it.each([
			"blank",
			"default",
			"padded",
		] as const)("binds a VOD collection safely with a legacy %s tenant", async (kind) => {
			const binding = await account(own, upstream);
			const tenantOrgId =
				kind === "blank" ? " 	 " : kind === "default" ? null : ` ${upstream} `;
			const legacy = await own.bitmovinAccount.update({
				where: { id: binding.id },
				data: { tenantOrgId },
			});
			const f = await collectionFixture(legacy);
			send
				.mockResolvedValueOnce(f.list())
				.mockResolvedValueOnce(f.acknowledge())
				.mockResolvedValueOnce(f.list([]));
			const result = await f.remove();
			if (kind === "blank") {
				expect(result.status).toBe(409);
				expect(send).not.toHaveBeenCalled();
				return;
			}
			expect(result.status).toBe(200);
			expect(send).toHaveBeenCalledTimes(3);
			for (const [, init] of send.mock.calls)
				expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(
					kind === "default" ? null : upstream,
				);
		});

		it("keeps an acknowledged collection DELETE pending if empty readback advertises another page", async () => {
			const f = await collectionFixture();
			send
				.mockResolvedValueOnce(f.list())
				.mockResolvedValueOnce(f.acknowledge())
				.mockResolvedValueOnce(
					f.list([], { next: "https://api.example.test/another-filter-page" }),
				);
			const reply = await f.remove();
			expect(reply.status).toBe(502);
			expect(await f.receipt()).toMatchObject({
				state: "UNKNOWN",
				pendingJobId: f.s.sourceId,
			});
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"DELETE",
				"GET",
			]);
		});

		async function dnsFixture(running = false) {
			const contract = contracts.find(({ kind }) => kind === "CREATE_STREAM");
			const seedRun = await seed(own, a, contract, undefined, true);
			const root = seedRun.steps.find(({ kind }) => kind === "CREATE_ENCODING");
			if (!root?.resourceId || !seedRun.channelId)
				throw new Error("Missing fixture encoding");
			root.resourceAccount = { id: a.id, version: a.resourceScopeVersion };
			await own.liveChannelRun.update({
				where: { id: seedRun.sourceId },
				data: {
					stepLog: JSON.parse(
						JSON.stringify(seedRun.steps),
					) as Prisma.InputJsonValue,
					...(running && { status: "RUNNING" }),
				},
			});
			if (running)
				await own.liveChannel.update({
					where: { id: seedRun.channelId },
					data: { status: "RUNNING" },
				});
			const live = { ...seedRun, id: root.resourceId };
			const mappingId = randomUUID();
			const submit = (overrides = {}) =>
				removeDns(
					new Request("http://local.test/api/live/dns-mappings", {
						method: "DELETE",
						headers: {
							"Content-Type": "application/json",
							"x-bitovp-actor": "session",
						},
						body: JSON.stringify({
							mode: "collection",
							bitmovinAccountId: a.id,
							encodingId: live.id,
							confirmEncodingId: live.id,
							confirmMappingIds: [mappingId],
							...overrides,
						}),
					}),
				);
			return { ...live, mappingId, submit };
		}

		it("dispatches the DNS collection delete on the exact owned running encoding", async () => {
			const live = await dnsFixture(true);
			const path = `/v1/encoding/live/encodings/${live.id}/dns-mappings`;
			let items = [{ id: live.mappingId, encodingId: live.id }];
			send.mockImplementation(async (url: string, init: RequestInit) => {
				const target = new URL(url);
				expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
				if (target.pathname === `/v1/encoding/encodings/${live.id}`) {
					expect(init.method).toBe("GET");
					return Response.json({
						status: "SUCCESS",
						data: { result: { id: live.id } },
					});
				}
				if (target.pathname === `/v1/encoding/encodings/${live.id}/status`) {
					expect(init.method).toBe("GET");
					return Response.json({
						status: "SUCCESS",
						data: { result: { status: "RUNNING" } },
					});
				}
				expect(target.pathname).toBe(path);
				let result: unknown;
				if (init.method === "GET") {
					expect(target.searchParams.get("offset")).toBe("0");
					result = { items, totalCount: items.length, offset: 0, limit: 100 };
				} else {
					expect(init.method).toBe("DELETE");
					expect(init.body).toBeUndefined();
					result = [{ id: live.mappingId }];
					items = [];
				}
				return Response.json({ status: "SUCCESS", data: { result } });
			});
			const response = await live.submit();
			expect(response.status, await response.clone().text()).toBe(200);
			expect(await response.json()).toEqual({
				ids: [live.mappingId],
				unresolvedIds: [],
			});
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"GET",
				"GET",
				"GET",
				"GET",
				"DELETE",
				"GET",
			]);
		});

		it("refuses the DNS collection delete of a stopping or cross-tenant encoding", async () => {
			const live = await dnsFixture();
			useTenant(foreign, otherOrg);
			expect((await live.submit({ bitmovinAccountId: b.id })).status).toBe(404);
			useTenant(own, ownOrg);
			await own.liveChannelRun.update({
				where: { id: live.sourceId },
				data: { status: "STOPPING" },
			});
			expect((await live.submit()).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
		});

		it("continues beyond the first filter page before checking the confirmed collection", async () => {
			const contract = contracts.find(
				(candidate) => candidate.kind === "CREATE_STREAM",
			);
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			const other = Array.from({ length: 99 }, (_, index) => ({
				id: randomUUID(),
				position: index + 1,
			}));
			const pages = [
				[{ id: filterId, position: 0 }, ...other],
				[{ id: randomUUID(), position: 100 }],
			];
			send.mockImplementation(async (url: string, init: RequestInit) => {
				expect(init.method).toBe("GET");
				const query = new URL(url).searchParams;
				expect(query.get("limit")).toBe("100");
				const offset = Number(query.get("offset") ?? 0);
				return Response.json({
					status: "SUCCESS",
					data: { result: { filters: pages[offset / 100] } },
				});
			});
			const res = await submit(s, "remove", {
				filters: { mode: "all", filterIds: [filterId] },
			});
			expect(res.status).toBe(409);
			expect(send).toHaveBeenCalledTimes(2);
		});

		it("preserves external attachments and refuses unrecorded or changed stream-filter sets", async () => {
			const contract = contracts.find(
				(candidate) => candidate.kind === "CREATE_STREAM",
			);
			const s = await seed(own, a, contract);
			const filterId = await attachFilter(s);
			const extra = randomUUID();
			send.mockResolvedValueOnce(
				Response.json({
					status: "SUCCESS",
					data: {
						result: {
							filters: [
								{ id: filterId, position: 0 },
								{ id: extra, position: 1 },
							],
						},
					},
				}),
			);
			expect(
				(
					await submit(s, "remove", {
						filters: { mode: "one", filterId: extra },
					})
				).status,
			).toBe(409);
			expect(send).not.toHaveBeenCalled();
			expect(
				(
					await submit(s, "remove", {
						filters: { mode: "all", filterIds: [filterId] },
					})
				).status,
			).toBe(409);
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
		});

		it.each(
			filterDeletes,
		)("does not confuse offset shifts with absence during $mode filter removal", async ({
			mode,
		}) => {
			const s = await seed(
				own,
				a,
				contracts.find((entry) => entry.kind === "CREATE_STREAM"),
			);
			const filterId = await attachFilter(s);
			const filters =
				mode === "one" ? { mode, filterId } : { mode, filterIds: [filterId] };
			const path = `${s.expected}/filters`;
			const withTailTarget = () => [
				...Array.from({ length: 100 }, (_, position) => ({
					id: randomUUID(),
					position,
				})),
				{ id: filterId, position: 100 },
			];
			let attached =
				mode === "one" ? withTailTarget() : [{ id: filterId, position: 0 }];
			let loseDelete = true;
			const reads: number[] = [];
			const deletes: string[] = [];
			const ok = (result: object) =>
				Response.json({ status: "SUCCESS", data: { result } });
			send.mockImplementation(async (url: string, init: RequestInit) => {
				const target = new URL(url);
				expect(new Headers(init.headers).get("X-Tenant-Org-Id")).toBe(upstream);
				if (init.method === "GET") {
					expect(target.pathname).toBe(path);
					const offset = Number(target.searchParams.get("offset"));
					expect(target.searchParams.get("limit")).toBe("100");
					reads.push(offset);
					// A concurrent, unrelated removal makes item 101 move into page 1.
					if (offset === 100) attached.shift();
					return ok({ filters: attached.slice(offset, offset + 100) });
				}
				expect(init.method).toBe("DELETE");
				expect(target.pathname).toBe(`${path}/${filterId}`);
				expect(attached.some(({ id }) => id === filterId)).toBe(true);
				deletes.push(target.pathname);
				if (loseDelete) throw new Error("lost delete response");
				attached = attached.filter(({ id }) => id !== filterId);
				return ok({ id: filterId });
			});

			const initial = await submit(s, "remove", { filters });
			expect(initial.status).toBe(502);
			expect(await initial.json()).toMatchObject({ state: "UNKNOWN" });
			expect(reads).toEqual(mode === "one" ? [0, 100] : [0]);
			expect(deletes).toHaveLength(1);

			attached = withTailTarget();
			const verify = await submit(s, "verify", { filters });
			expect(verify.status).toBe(502);
			expect(await verify.json()).toMatchObject({
				state: "UNKNOWN",
				disposition: "unknown",
			});
			expect(reads.slice(-2)).toEqual([0, 100]);
			expect(deletes).toHaveLength(1);
			expect(
				await own.encodingResourceRemoval.findFirst({
					where: { sourceId: s.sourceId },
				}),
			).toMatchObject({ state: "UNKNOWN", pendingJobId: s.sourceId });

			attached = withTailTarget();
			loseDelete = false;
			const retry = await submit(s, "remove", { filters, retry: true });
			expect(retry.status).toBe(200);
			expect(await retry.json()).toEqual({
				state: "REMOVED",
				disposition: "removed",
			});
			expect(reads.slice(-2)).toEqual([0, 100]);
			expect(deletes).toEqual([`${path}/${filterId}`, `${path}/${filterId}`]);
			expect(attached).toHaveLength(99);
			expect(
				await own.encodingResourceRemoval.findFirst({
					where: { sourceId: s.sourceId },
				}),
			).toMatchObject({ state: "REMOVED", pendingJobId: null });
		});

		it.each([
			"CREATE_CODEC_AC3",
			"CREATE_CODEC_EAC3",
			"CREATE_OUTPUT_SFTP",
		])("keeps historical %s records out of provider deletion", async (kind) => {
			if (!defaultContract) throw new Error("No contract");
			const s = await seed(own, a, { ...defaultContract, kind });
			const result = await submit(s);
			expect(result.status).toBe(404);
			expect(send).not.toHaveBeenCalled();
			expect(
				await own.encodingResourceRemoval.count({
					where: { sourceId: s.sourceId },
				}),
			).toBe(0);
		});

		it.each(
			auditedOperationCases(
				import.meta.url,
				"recorded-resource-deletes",
				contracts,
				({ detail }) => [`DELETE ${detail}`],
			),
		)("removes the recorded $kind through its exact SDK path and persists the result", async (c) => {
			const s = await seed(own, a, c);
			wire(s);
			const result = await submit(s);
			const body = await result.json();
			expect(result.status, JSON.stringify(body)).toBe(200);
			expect(body).toEqual({ state: "REMOVED", disposition: "removed" });
			expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
				"GET",
				"DELETE",
			]);
			expect(
				await own.encodingResourceRemoval.findFirst({
					where: { sourceId: s.sourceId },
				}),
			).toMatchObject({
				accountId: a.id,
				state: "REMOVED",
				pendingJobId: null,
				pendingRunId: null,
			});
			expect(await (await submit(s)).json()).toMatchObject({
				state: "REMOVED",
				disposition: "recorded",
			});
			expect(send).toHaveBeenCalledTimes(2);
		});
		it.each([
			"CREATE_CODEC_AAC",
			"CREATE_HDR10_PLUS_INPUT_STREAM",
		])("protects %s across tenant and role boundaries and refuses removal of active jobs", async (kind) => {
			const contract = contracts.find((c) => c.kind === kind);
			if (!contract) throw new Error("Missing recorded resource fixture");
			const s = await seed(own, a, contract);
			const index = () =>
				listVod(new Request("http://fixture/resources"), {
					params: Promise.resolve({ id: s.sourceId }),
				});
			useTenant(foreign, otherOrg);
			expect((await index()).status).toBe(404);
			expect((await submit(s)).status).toBe(404);
			useTenant(own, ownOrg, "VIEWER");
			expect(await (await index()).json()).toMatchObject({
				canRemove: false,
				resources: expect.arrayContaining([
					expect.objectContaining({ id: s.id }),
				]),
			});
			expect((await submit(s)).status).toBe(403);
			useTenant(own, ownOrg, "ADMIN", true);
			expect((await submit(s)).status).toBe(403);
			useTenant(own, ownOrg);
			expect(
				(await submit(s, "remove", { confirmResourceId: randomUUID() })).status,
			).toBe(409);
			await own.encodingJob.update({
				where: { id: s.sourceId },
				data: { status: "RUNNING" },
			});
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
		});
		it("protects shared credentials across two application organizations and permits independent upstream organizations with the same ID", async () => {
			const s = await seed();
			await seed(foreign, b, defaultContract, s.id);
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
			await foreign.encodingJob.deleteMany();
			const separate = await account(foreign, randomUUID());
			await seed(foreign, separate, defaultContract, s.id);
			wire(s);
			expect((await submit(s)).status).toBe(200);
		});
		it("fences incoming VOD plans and live/journal references sharing the provider scope throughout an in-flight removal", async () => {
			const s = await seed();
			const separate = await account(foreign, randomUUID());
			const unreferenced = await foreign.encodingJob.create({
				data: {
					name: "Existing consumer",
					plan: { bitmovin: { accountId: b.id } },
					bitmovinAccountId: b.id,
				},
			});
			const channel = await foreign.liveChannel.create({
				data: {
					name: "Existing live",
					plan: { bitmovin: { accountId: b.id } },
					bitmovinAccountId: b.id,
				},
			});
			const run = await foreign.liveChannelRun.create({
				data: {
					liveChannelId: channel.id,
					seq: 1,
					status: "STOPPED",
					outputPrefix: "test",
				},
			});
			let entered!: () => void, resume!: () => void;
			const seen = new Promise<void>((r) => {
				entered = r;
			});
			const release = new Promise<void>((r) => {
				resume = r;
			});
			wire(s, async () => {
				entered();
				await release;
				return Response.json({
					status: "SUCCESS",
					data: { result: { id: s.id } },
				});
			});
			const first = submit(s);
			try {
				await Promise.race([
					seen,
					first.then(() => {
						throw new Error("Native removal was not reached");
					}),
				]);
				const journal = [
					{ step: "new-consumer", request: { codecConfigurationId: s.id } },
				];
				await expect(
					foreign.encodingJob.create({
						data: {
							name: "New consumer",
							plan: {
								bitmovin: { accountId: b.id },
								codecConfigurationId: s.id,
							},
						},
					}),
				).rejects.toThrow();
				await expect(
					foreign.encodingJob.update({
						where: { id: unreferenced.id },
						data: { stepLog: journal },
					}),
				).rejects.toThrow();
				await expect(
					foreign.liveChannel.update({
						where: { id: channel.id },
						data: { plan: { bitmovin: { accountId: b.id }, outputs: [s.id] } },
					}),
				).rejects.toThrow();
				await expect(
					foreign.liveChannelRun.update({
						where: { id: run.id },
						data: { stepLog: journal },
					}),
				).rejects.toThrow();
				await expect(
					foreign.encodingJob.create({
						data: {
							name: "Isolated true peer",
							plan: {
								bitmovin: { accountId: separate.id },
								codecConfigurationId: s.id,
							},
						},
					}),
				).resolves.toBeTruthy();
				await expect(
					foreign.encodingJob.update({
						where: { id: unreferenced.id },
						data: { stepLog: [] },
					}),
				).resolves.toBeTruthy();
			} finally {
				resume();
			}
			expect((await first).status).toBe(200);
		});
		it("waits for an unrelated short publication and sends the original confirmed removal", async () => {
			const s = await seed();
			wire(s);
			const inserted = Promise.withResolvers<void>(),
				release = Promise.withResolvers<void>();
			const writer = foreign.$transaction(async (tx) => {
				await tx.encodingJob.create({
					data: {
						name: "Unrelated writer",
						plan: { bitmovin: { accountId: b.id } },
					},
				});
				inserted.resolve();
				await release.promise;
			});
			await Promise.race([
				inserted.promise,
				writer.then(() => {
					throw new Error("Unrelated writer did not insert");
				}),
			]);
			const removal = submit(s);
			const monitor = async () => {
				for (let i = 0; i < 150; i++) {
					const [row] = await admin.$queryRaw<
						{ waiting: boolean }[]
					>`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%bitovp_resource_exclusive%') AS waiting`;
					if (row?.waiting) return;
					await wait(5);
				}
				throw new Error("Removal did not wait for the existing writer");
			};
			try {
				await Promise.race([
					monitor(),
					removal.then(() => {
						throw new Error(
							"Removal refused or sent before publication completed",
						);
					}),
				]);
			} finally {
				release.resolve();
				await writer;
			}
			expect((await removal).status).toBe(200);
		});
		it("offers read-only access to a stopped Live run and sends no provider removal", async () => {
			const s = await seed(own, a, defaultContract, undefined, true);
			if (!s.channelId) throw new Error("Live fixture missing");
			const index = await listLive(new Request("http://fixture/resources"), {
				params: Promise.resolve({ id: s.channelId, runId: s.sourceId }),
			});
			expect(await index.json()).toMatchObject({
				canRemove: false,
				resources: expect.arrayContaining([
					expect.objectContaining({ id: s.id }),
				]),
			});
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
		});
		it("withholds Live deletion even after confirmation for the current encoder", async () => {
			const s = await seed(own, a, defaultContract, undefined, true);
			if (!s.channelId) throw new Error("Live fixture missing");
			const encoder = randomUUID();
			await own.liveChannel.update({
				where: { id: s.channelId },
				data: {
					status: "ERROR",
					error: "Unknown encoder status",
					bitmovinEncodingId: encoder,
					encoderStoppedConfirmedFor: randomUUID(),
				},
			});
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
			await own.liveChannel.update({
				where: { id: s.channelId },
				data: { encoderStoppedConfirmedFor: encoder },
			});
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
		});
		it("keeps an output for future publication and protects a stopped run during publication", async () => {
			const contract = contracts.find((c) => c.kind === "CREATE_OUTPUT_S3");
			if (!contract) throw new Error("Missing S3 output fixture");
			const source = await seed(own, a, contract, undefined, true);
			if (!source.channelId) throw new Error("Missing Live channel");
			const step = "output:archive";
			const stepLog = JSON.parse(
				JSON.stringify(
					source.steps.map((entry) =>
						entry.step === "selected" ? { ...entry, step } : entry,
					),
				),
			);
			await own.liveChannel.update({
				where: { id: source.channelId },
				data: { stepLog },
			});
			await own.liveChannelRun.update({
				where: { id: source.sourceId },
				data: { stepLog },
			});
			expect((await submit(source, "remove", { step })).status).toBe(409);
			const other = await seed(own, a, defaultContract, undefined, true);
			if (!other.channelId) throw new Error("Missing second channel");
			await own.liveChannel.update({
				where: { id: other.channelId },
				data: {
					liveToVod: { status: "RUNNING", outputKey: "archive", manifests: [] },
				},
			});
			expect((await submit(other)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
		});
		it("refuses resource removal while a stopped channel still has a publisher or a current run effect", async () => {
			const s = await seed(own, a, defaultContract, undefined, true);
			if (!s.channelId) throw new Error("Live fixture missing");
			const publisher = await own.feederSession.create({
				data: {
					liveChannelId: s.channelId,
					sourceCredentialId: randomUUID(),
					sourceBucket: "local",
					sourceKey: "sample",
					protocol: "RTMP",
					target: {},
					status: "ERROR",
					pid: 31321,
					ownerHost: "local-fixture",
				},
			});
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
			await own.feederSession.delete({ where: { id: publisher.id } });
			const claim = await own.liveEffectClaim.create({
				data: {
					liveChannelId: s.channelId,
					liveChannelRunId: s.sourceId,
					providerEncodingId: randomUUID(),
					action: "STOP",
					state: "DISPATCHING",
					idempotencyKey: randomUUID(),
					token: randomUUID(),
					ownerId: "fixture",
					generation: 1,
					expiresAt: new Date(Date.now() + 60000),
				},
			});
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
			await own.liveEffectClaim.delete({ where: { id: claim.id } });
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
		});
		it("an in-flight reference publication wins before a competing removal can send", async () => {
			const s = await seed();
			const entered = Promise.withResolvers<void>(),
				resume = Promise.withResolvers<void>();
			const writer = foreign.$transaction(async (tx) => {
				await tx.encodingJob.create({
					data: {
						name: "Child",
						plan: { bitmovin: { accountId: b.id }, existingId: s.id },
					},
				});
				entered.resolve();
				await resume.promise;
			});
			try {
				await Promise.race([
					entered.promise,
					writer.then(() => {
						throw new Error("Publisher stopped before reservation");
					}),
				]);
				expect((await submit(s)).status).toBe(409);
				expect(send).not.toHaveBeenCalled();
			} finally {
				resume.resolve();
				await writer;
			}
			expect((await submit(s)).status).toBe(409);
			expect(send).not.toHaveBeenCalled();
		});
		it("protects the original account until an uncertain removal is resolved and permits safe credential maintenance", async () => {
			const original = await account(own, upstream);
			const s = await seed(own, original);
			wire(s, async () => {
				throw new Error("lost response");
			});
			expect((await submit(s)).status).toBe(502);
			await expect(
				own.bitmovinAccount.update({
					where: { id: original.id },
					data: { tenantOrgId: randomUUID() },
				}),
			).rejects.toThrow();
			await expect(
				own.bitmovinAccount.delete({ where: { id: original.id } }),
			).rejects.toThrow();
			await expect(
				own.bitmovinAccount.update({
					where: { id: original.id },
					data: {
						label: "Updated",
						encryptedApiKey: await cipher.encrypt(
							"replacement-key",
							`bitmovin-account:${original.id}`,
						),
					},
				}),
			).resolves.toMatchObject({
				resourceScopeVersion: original.resourceScopeVersion,
			});
			send.mockImplementation(async () =>
				Response.json(
					{ status: "ERROR", data: { code: 1001, message: "not found" } },
					{ status: 404 },
				),
			);
			expect((await submit(s, "verify")).status).toBe(200);
			await expect(
				own.bitmovinAccount.delete({ where: { id: original.id } }),
			).resolves.toBeTruthy();
		});
		it("retains an uncertain DELETE through a lost response, blocks competing retries and source erasure, and verifies absence without resending", async () => {
			const s = await seed();
			let entered!: () => void, resume!: () => void;
			const seen = new Promise<void>((r) => {
				entered = r;
			});
			const release = new Promise<void>((r) => {
				resume = r;
			});
			wire(s, async () => {
				entered();
				await release;
				throw new Error("lost test response");
			});
			const original = submit(s);
			try {
				await Promise.race([
					seen,
					original.then(() => {
						throw new Error("Provider boundary was not reached");
					}),
				]);
				expect((await submit(s)).status).toBe(409);
				expect(
					(
						await own.encodingJob.updateMany({
							where: { id: s.sourceId },
							data: { status: "QUEUED" },
						})
					).count,
				).toBe(0);
				const fk = await own.encodingJob
					.delete({ where: { id: s.sourceId } })
					.catch((e: unknown) => e);
				expect(fk).toMatchObject({
					code: "P2003",
					meta: { constraint: "EncodingResourceRemoval_pendingJob_fkey" },
				});
				expect(routeError(fk).status).toBe(409);
			} finally {
				resume();
			}
			expect((await original).status).toBe(502);
			wire(s);
			expect(await (await submit(s, "verify")).json()).toMatchObject({
				state: "UNKNOWN",
				disposition: "present",
			});
			send.mockImplementation(async () =>
				Response.json(
					{ status: "ERROR", data: { code: 1001, message: "not found" } },
					{ status: 404 },
				),
			);
			expect(await (await submit(s, "verify")).json()).toMatchObject({
				state: "REMOVED",
				disposition: "absent",
			});
			expect(
				(
					await own.encodingJob.updateMany({
						where: { id: s.sourceId },
						data: { status: "QUEUED" },
					})
				).count,
			).toBe(0);
			await expect(
				own.encodingJob.delete({ where: { id: s.sourceId } }),
			).resolves.toBeTruthy();
		});
	},
);
