import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const writeAuditLog = vi.fn();

const mappingDelete = vi.fn();

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: { role: "OPERATOR", isImpersonating: false },
		prisma: {
			$transaction: async <T>(run: (tx: unknown) => Promise<T>) =>
				run({
					$queryRaw: async () => [{ id: ACCOUNT_ID, reserved: true }],
					$executeRaw: async () => 1,
				}),
			dnsMappingWriteFence: { deleteMany: async () => ({ count: 1 }) },
		},
		bitmovinAccounts: {
			revealForEncoding: async () => ({
				apiKey: "test-only",
				tenantOrgId: null,
				resourceScopeVersion: ACCOUNT_ID,
			}),
		},
	}),
}));

vi.mock("@/lib/server/audit", () => ({
	writeAuditLog: (...args: unknown[]) => writeAuditLog(...args),
}));

import { DELETE } from "./route";

const ACCOUNT_ID = "3f1f0e8e-2c5b-4a4e-9a64-0f6f4d2c9b11";
const ENCODING_ID = "11112222-3333-4444-8555-666677778888";
const MAPPING_ID = "22223333-4444-4555-8666-777788889999";

const params = { params: Promise.resolve({ id: MAPPING_ID }) };

function deleteRequest(qs: string): Request {
	return new Request(`http://test/api/live/dns-mappings/${MAPPING_ID}?${qs}`, {
		method: "DELETE",
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		const path = new URL(url).pathname;
		let result: unknown;
		if (
			init.method === "GET" &&
			path === `/v1/encoding/encodings/${ENCODING_ID}`
		)
			result = { id: ENCODING_ID };
		else if (
			init.method === "DELETE" &&
			path ===
				`/v1/encoding/live/encodings/${ENCODING_ID}/dns-mappings/${MAPPING_ID}`
		)
			result = await mappingDelete(ENCODING_ID, MAPPING_ID);
		else throw new Error("Unexpected provider request");
		return result instanceof Response
			? result
			: Response.json({ status: "SUCCESS", data: { result } });
	});
});
afterEach(() => vi.unstubAllGlobals());

describe("DELETE /api/live/dns-mappings/[id]", () => {
	it("400s without encodingId — the SDK delete has no account-level form", async () => {
		const res = await DELETE(
			deleteRequest(`bitmovinAccountId=${ACCOUNT_ID}`),
			params,
		);
		expect(res.status).toBe(400);
		expect(mappingDelete).not.toHaveBeenCalled();
	});

	it("deletes with the (encodingId, id) pair and audits", async () => {
		mappingDelete.mockResolvedValueOnce({ id: MAPPING_ID });
		const res = await DELETE(
			deleteRequest(
				`bitmovinAccountId=${ACCOUNT_ID}&encodingId=${ENCODING_ID}`,
			),
			params,
		);
		expect(res.status).toBe(200);
		expect(mappingDelete).toHaveBeenCalledWith(ENCODING_ID, MAPPING_ID);
		const entry = writeAuditLog.mock.calls[0]?.[1] as Record<string, unknown>;
		expect(entry.path).toBe(
			`/encoding/live/encodings/${ENCODING_ID}/dns-mappings/${MAPPING_ID}`,
		);
	});

	it("passes through a 404 for a mapping that is already gone", async () => {
		mappingDelete.mockResolvedValueOnce(
			Response.json(
				{ status: "ERROR", data: { message: "DNS mapping not found" } },
				{ status: 404 },
			),
		);
		const res = await DELETE(
			deleteRequest(
				`bitmovinAccountId=${ACCOUNT_ID}&encodingId=${ENCODING_ID}`,
			),
			params,
		);
		expect(res.status).toBe(404);
	});
});
