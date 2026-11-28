import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/lib/server/context", () => ({
	getServerContext: async () => ({
		tenant: { role: "ADMIN", isImpersonating: false },
		prisma: {
			$transaction: async <T>(
				run: (tx: {
					$queryRaw: () => Promise<{ acquired: boolean }[]>;
					dnsMappingWriteFence: {
						createMany: () => Promise<{ count: number }>;
						deleteMany: () => Promise<{ count: number }>;
					};
				}) => Promise<T>,
			) =>
				run({
					$queryRaw: async () => [{ acquired: true }],
					dnsMappingWriteFence: {
						createMany: async () => ({ count: 1 }),
						deleteMany: async () => ({ count: 1 }),
					},
				}),
		},
		bitmovinAccounts: {
			get: async () => ({ tenantOrgId: "sdk-tenant" }),
			revealApiKey: async () => "test-only",
		},
	}),
}));
const { audit } = vi.hoisted(() => ({ audit: vi.fn() }));
vi.mock("@/lib/server/audit", () => ({ writeAuditLog: audit }));

import { DELETE } from "./route";

const account = "aefbf9bf-1472-465c-9a72-5a0d15b2f20e";
const encoding = "08ce94b8-1656-4a1d-9dfa-3564f16ff8b3";
const mapping = "922ca6a2-53b5-4f2b-a3c0-05808af4198c";
const send = vi.fn();
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	send.mockReset();
	audit.mockClear();
});

function remove(confirmMappingIds = [mapping]) {
	return DELETE(
		new Request("https://example.test/api/live/dns-mappings", {
			method: "DELETE",
			body: JSON.stringify({
				bitmovinAccountId: account,
				encodingId: encoding,
				confirmMappingIds,
			}),
		}),
	);
}

function ok(result: unknown) {
	return Response.json({ status: "SUCCESS", data: { result } });
}

it("deletes only the confirmed DNS mapping IDs after checking the full list", async () => {
	vi.stubGlobal("fetch", send);
	send.mockResolvedValueOnce(
		ok({
			totalCount: 1,
			offset: 0,
			items: [{ id: mapping, encodingId: encoding }],
		}),
	);
	send.mockResolvedValueOnce(ok({ id: mapping }));
	const res = await remove();
	expect(res.status, await res.clone().text()).toBe(200);
	expect(await res.json()).toEqual({ ids: [mapping], unresolvedIds: [] });
	expect(
		send.mock.calls.map(([url, init]) => [init.method, new URL(url).pathname]),
	).toEqual([
		["GET", `/v1/encoding/live/encodings/${encoding}/dns-mappings`],
		[
			"DELETE",
			`/v1/encoding/live/encodings/${encoding}/dns-mappings/${mapping}`,
		],
	]);
	expect(
		new Headers(send.mock.calls[1]?.[1].headers).get("X-Tenant-Org-Id"),
	).toBe("sdk-tenant");
	expect(audit).toHaveBeenCalledOnce();
	expect(audit.mock.calls[0]?.[1]).toMatchObject({
		method: "DELETE",
		path: `/encoding/live/encodings/${encoding}/dns-mappings/${mapping}`,
		statusCode: 200,
		response: { id: mapping },
	});
});

it.each([
	{ totalCount: 2, offset: 0, items: [{ id: mapping, encodingId: encoding }] },
	{ totalCount: 1, offset: 0, items: [{ id: mapping, encodingId: account }] },
	{ totalCount: 1, offset: 0, items: [{ id: account, encodingId: encoding }] },
])("does not send a delete for a changed or incomplete list", async (list) => {
	vi.stubGlobal("fetch", send);
	send.mockResolvedValueOnce(ok(list));
	expect((await remove()).status).toBe(409);
	expect(send).toHaveBeenCalledOnce();
});

it("reports only confirmed IDs with an unresolved removal when the provider reply differs", async () => {
	vi.stubGlobal("fetch", send);
	send.mockResolvedValueOnce(
		ok({
			totalCount: 1,
			offset: 0,
			items: [{ id: mapping, encodingId: encoding }],
		}),
	);
	send.mockResolvedValueOnce(ok({ id: account }));
	const res = await remove();
	expect(res.status).toBe(207);
	expect(await res.json()).toEqual({ ids: [], unresolvedIds: [mapping] });
	expect(new URL(send.mock.calls[1]?.[0]).pathname).toBe(
		`/v1/encoding/live/encodings/${encoding}/dns-mappings/${mapping}`,
	);
	expect(audit).toHaveBeenCalledOnce();
	expect(audit.mock.calls[0]?.[1]).toMatchObject({
		method: "DELETE",
		path: `/encoding/live/encodings/${encoding}/dns-mappings/${mapping}`,
		statusCode: 502,
		error: expect.any(String),
	});
});

it("retains verified per-ID results when the legacy batch reaches the deadline", async () => {
	const other = "5fed2d8e-8904-4260-9162-d7ca705829a6";
	vi.stubGlobal("fetch", send);
	send.mockResolvedValueOnce(
		ok({
			totalCount: 2,
			offset: 0,
			items: [mapping, other].map((id) => ({ id, encodingId: encoding })),
		}),
	);
	send.mockImplementationOnce(async () => {
		vi.spyOn(performance, "now").mockReturnValue(performance.now() + 16_000);
		return ok({ id: mapping });
	});
	const response = await remove([mapping, other]);
	expect(response.status).toBe(207);
	expect(await response.json()).toEqual({
		ids: [mapping],
		unresolvedIds: [other],
	});
	expect(send.mock.calls.map(([, init]) => init.method)).toEqual([
		"GET",
		"DELETE",
	]);
});
