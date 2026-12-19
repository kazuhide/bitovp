import { redactSecrets } from "@bitovp/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getAccount = vi.fn();
const revealForEncoding = vi.fn();
const bindings = vi.fn();
const revealApiKey = vi.fn();
/** Records what would actually LAND IN THE DB ROW. */
const persistedAudit = vi.fn();

const keysGet = vi.fn();
const keysCreate = vi.fn();
const keysList = vi.fn();

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		bitmovinAccounts: { get: getAccount, revealApiKey, revealForEncoding },
	}),
}));

/**
 * The audit mock reproduces `packages/db`'s writer faithfully: it pipes
 * request/response/error through the REAL `redactSecrets` before recording, so
 * these tests assert what is persisted, not what the route handed over.
 */
vi.mock("@/lib/server/audit", () => ({
	writeAuditLog: (_ctx: unknown, entry: Record<string, unknown>) => {
		persistedAudit({
			...entry,
			...(entry.request !== undefined
				? { request: redactSecrets(entry.request) }
				: {}),
			...(entry.response !== undefined
				? { response: redactSecrets(entry.response) }
				: {}),
			...(entry.error !== undefined
				? { error: redactSecrets(entry.error) }
				: {}),
		});
		return Promise.resolve();
	},
}));

vi.mock("@bitmovin/api-sdk", () => {
	class Resource {
		constructor(obj?: Record<string, unknown>) {
			Object.assign(this, obj);
		}
	}
	return {
		default: class MockBitmovinApi {
			constructor(config: unknown) {
				bindings(config);
			}
			encoding = {
				live: {
					streamKeys: {
						get: keysGet,
						create: keysCreate,
						list: keysList,
						delete: vi.fn(),
						actions: { unassign: vi.fn() },
					},
				},
			};
		},
		StreamKey: Resource,
	};
});

import { GET, POST } from "./route";

const ACCOUNT_ID = "3f1f0e8e-2c5b-4a4e-9a64-0f6f4d2c9b11";
const ENCODING_ID = "11112222-3333-4444-8555-666677778888";
const SECRET_VALUE = "sk-live-DO-NOT-PERSIST";

function postRequest(body: unknown): Request {
	return new Request("http://test/api/live/stream-keys", {
		method: "POST",
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	getAccount.mockResolvedValue({ id: ACCOUNT_ID, tenantOrgId: null });
	revealApiKey.mockResolvedValue("bm-api-key");
	revealForEncoding.mockResolvedValue({
		apiKey: "bound-key",
		tenantOrgId: "bound-org",
	});
});

describe("redaction contract for stream-key material", () => {
	it("SENSITIVE_SUFFIX covers `streamKey` but NOT `value` — hence the explicit strip", () => {
		// The standby-pool ingest points name it `streamKey`: the redactSecrets
		// backstop masks it on its own.
		expect(
			redactSecrets({ ingestPoints: [{ streamKey: SECRET_VALUE }] }),
		).toEqual({ ingestPoints: [{ streamKey: "[REDACTED]" }] });
		// StreamKey names the same material `value`, which the backstop does NOT
		// catch — so this route must strip it from audit snapshots itself.
		expect(redactSecrets({ value: SECRET_VALUE })).toEqual({
			value: SECRET_VALUE,
		});
	});
});

describe("GET /api/live/stream-keys", () => {
	it("preserves a throttled lookup's retry interval without leaking provider errors", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValue(
					new Response(null, { status: 429, headers: { "Retry-After": "42" } }),
				),
		);
		try {
			keysList.mockImplementationOnce(async () => {
				const fetchOnce = bindings.mock.calls.at(-1)?.[0].fetch;
				await fetchOnce("https://example.org");
				await expect(fetchOnce("https://example.org")).rejects.toThrow();
				throw new Error(SECRET_VALUE);
			});
			const res = await GET(
				new Request(
					`http://test/api/live/stream-keys?bitmovinAccountId=${ACCOUNT_ID}`,
				),
			);
			expect(res.status).toBe(429);
			expect(res.headers.get("Cache-Control")).toBe("no-store");
			expect(res.headers.get("Retry-After")).toBe("42");
			expect(await res.text()).not.toContain(SECRET_VALUE);
			expect(fetch).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("clamps limit to 100 (C6)", async () => {
		keysList.mockResolvedValueOnce({ totalCount: 0, items: [] });
		const res = await GET(
			new Request(
				`http://test/api/live/stream-keys?bitmovinAccountId=${ACCOUNT_ID}&limit=1000`,
			),
		);
		expect(res.status).toBe(200);
		expect(keysList).toHaveBeenCalledWith({ offset: 0, limit: 100 });
	});

	it("forwards the SDK's type/status/assignedEncodingId filters", async () => {
		keysList.mockResolvedValueOnce({ totalCount: 0, items: [] });
		await GET(
			new Request(
				`http://test/api/live/stream-keys?bitmovinAccountId=${ACCOUNT_ID}&type=RESERVED&status=ASSIGNED&assignedEncodingId=${ENCODING_ID}`,
			),
		);
		expect(keysList).toHaveBeenCalledWith({
			offset: 0,
			limit: 25,
			type: "RESERVED",
			status: "ASSIGNED",
			assignedEncodingId: ENCODING_ID,
		});
	});

	it("400s an out-of-enum status filter", async () => {
		const res = await GET(
			new Request(
				`http://test/api/live/stream-keys?bitmovinAccountId=${ACCOUNT_ID}&status=PENDING`,
			),
		);
		expect(res.status).toBe(400);
		expect(keysList).not.toHaveBeenCalled();
	});

	it("withholds the key VALUE from the list and drops unknown fields", async () => {
		keysList.mockResolvedValueOnce({
			totalCount: 1,
			items: [
				{
					id: "key-1",
					value: SECRET_VALUE,
					status: "UNASSIGNED",
					type: "RESERVED",
					internalTrace: "leak-me",
				},
			],
		});
		const res = await GET(
			new Request(
				`http://test/api/live/stream-keys?bitmovinAccountId=${ACCOUNT_ID}`,
			),
		);
		const body = JSON.stringify(await res.json());
		// The LIST withholds `value` (review catch M6): a list would otherwise
		// hand out up to 100 live ingest credentials on one unauthenticated,
		// unaudited GET. Metadata still comes through; unknown fields are
		// dropped by the allowlist.
		expect(body).not.toContain(SECRET_VALUE);
		expect(body).toContain("UNASSIGNED");
		expect(body).toContain("RESERVED");
		expect(body).not.toContain("internalTrace");
	});

	it("404s an unknown Bitmovin account", async () => {
		revealForEncoding.mockResolvedValueOnce(null);
		const res = await GET(
			new Request(
				`http://test/api/live/stream-keys?bitmovinAccountId=${ACCOUNT_ID}`,
			),
		);
		expect(res.status).toBe(404);
	});
});

describe("POST /api/live/stream-keys", () => {
	it("rejects a too-short or unsafely-charactered manual value", async () => {
		for (const value of ["short", "has spaces here", "slash/es"]) {
			const res = await POST(
				postRequest({ bitmovinAccountId: ACCOUNT_ID, streamKey: { value } }),
			);
			expect(res.status).toBe(400);
		}
		expect(keysCreate).not.toHaveBeenCalled();
	});

	it("rejects an out-of-enum type and an unknown field (strict)", async () => {
		for (const streamKey of [{ type: "PERMANENT" }, { unexpected: 1 }]) {
			const res = await POST(
				postRequest({ bitmovinAccountId: ACCOUNT_ID, streamKey }),
			);
			expect(res.status).toBe(400);
		}
	});

	it("creates a Bitmovin-generated key and NEVER persists its value in the audit row", async () => {
		keysCreate.mockResolvedValueOnce({
			id: "key-1",
			name: "studio-a",
			value: SECRET_VALUE,
			status: "UNASSIGNED",
			type: "RESERVED",
		});
		const res = await POST(
			postRequest({
				bitmovinAccountId: ACCOUNT_ID,
				streamKey: { name: "studio-a", type: "RESERVED" },
			}),
		);
		expect(res.status).toBe(201);
		expect(keysCreate).toHaveBeenCalledWith(
			expect.objectContaining({ name: "studio-a", type: "RESERVED" }),
		);
		// The caller DOES get the value — it is the ingest credential.
		expect(JSON.stringify(await res.json())).toContain(SECRET_VALUE);

		const entry = persistedAudit.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(entry.path).toBe("/encoding/live/stream-keys");
		expect(entry.statusCode).toBe(201);
		expect(JSON.stringify(entry)).not.toContain(SECRET_VALUE);
		expect(entry.response).toEqual(
			expect.objectContaining({ id: "key-1", status: "UNASSIGNED" }),
		);
		expect(entry.response).not.toHaveProperty("value");
	});

	it("records a MANUAL value as a presence flag only", async () => {
		keysCreate.mockResolvedValueOnce({
			id: "key-2",
			value: SECRET_VALUE,
			status: "UNASSIGNED",
		});
		const res = await POST(
			postRequest({
				bitmovinAccountId: ACCOUNT_ID,
				streamKey: { value: SECRET_VALUE },
			}),
		);
		expect(res.status).toBe(201);
		expect(keysCreate).toHaveBeenCalledWith(
			expect.objectContaining({ value: SECRET_VALUE }),
		);
		const entry = persistedAudit.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(JSON.stringify(entry)).not.toContain(SECRET_VALUE);
		expect(entry.request).toEqual({ valueProvided: true });
	});

	it("surfaces a curated upstream 409 (duplicate key value), still audited", async () => {
		keysCreate.mockRejectedValueOnce(
			Object.assign(new Error(`body: {"value":"${SECRET_VALUE}"}`), {
				httpStatusCode: 409,
				shortMessage: "Stream key value already exists",
			}),
		);
		const res = await POST(
			postRequest({
				bitmovinAccountId: ACCOUNT_ID,
				streamKey: { value: SECRET_VALUE },
			}),
		);
		expect(res.status).toBe(409);
		const body = JSON.stringify(await res.json());
		expect(body).toContain("Stream key value already exists");
		expect(body).not.toContain(SECRET_VALUE);
		const entry = persistedAudit.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(JSON.stringify(entry)).not.toContain(SECRET_VALUE);
	});
});

describe("live wizard key metadata", () => {
	const reserve = {
		mode: "reserveForLive",
		bitmovinAccountId: ACCOUNT_ID,
		name: "Camera",
	};
	const inspect = {
		mode: "inspectForLive",
		bitmovinAccountId: ACCOUNT_ID,
		streamKeyId: ENCODING_ID,
	};
	const item = {
		id: ENCODING_ID,
		type: "RESERVED",
		name: "Camera",
		status: "UNASSIGNED",
	};
	it("asks for a random value and returns metadata only", async () => {
		keysCreate.mockResolvedValueOnce({
			...item,
			value: SECRET_VALUE,
			description: SECRET_VALUE,
		});
		const response = await POST(postRequest(reserve));
		expect(response.status).toBe(201);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual(item);
		expect(keysCreate).toHaveBeenCalledWith({
			name: "Camera",
			type: "RESERVED",
		});
		expect(persistedAudit).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(persistedAudit.mock.calls)).not.toContain(
			SECRET_VALUE,
		);
	});
	it("looks up a single reservation without exposing it or reserving another", async () => {
		keysGet.mockResolvedValueOnce({
			...item,
			value: SECRET_VALUE,
			description: SECRET_VALUE,
		});
		const response = await POST(postRequest(inspect));
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual(item);
		expect(keysCreate).not.toHaveBeenCalled();
		keysGet.mockResolvedValueOnce({ ...item, id: ACCOUNT_ID });
		expect((await POST(postRequest(inspect))).status).toBe(502);
	});
	it.each([
		{ ...reserve, name: "  " },
		{ ...reserve, name: "a\rb" },
		{ ...reserve, name: "b".repeat(257) },
		{ ...reserve, value: SECRET_VALUE },
		{ ...reserve, streamKey: { value: SECRET_VALUE } },
		{ ...inspect, type: "TEMPORARY" },
		{ ...inspect, mode: "not-known" },
	])("rejects ambiguous or invalid wizard bodies", async (body) => {
		expect((await POST(postRequest(body))).status).toBe(400);
		expect(keysCreate).not.toHaveBeenCalled();
		expect(keysGet).not.toHaveBeenCalled();
	});
	it("never echoes provider errors or retries an ambiguous creation", async () => {
		keysCreate.mockRejectedValueOnce({
			httpStatusCode: 429,
			shortMessage: SECRET_VALUE,
		});
		const response = await POST(postRequest(reserve));
		expect(response.status).toBe(502);
		expect(bindings).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: "bound-key",
				tenantOrgId: "bound-org",
			}),
		);
		expect(getAccount).not.toHaveBeenCalled();
		expect(revealApiKey).not.toHaveBeenCalled();
		expect(await response.text()).not.toContain(SECRET_VALUE);
		expect(JSON.stringify(persistedAudit.mock.calls)).not.toContain(
			SECRET_VALUE,
		);
		expect(keysCreate).toHaveBeenCalledTimes(1);
	});
});
