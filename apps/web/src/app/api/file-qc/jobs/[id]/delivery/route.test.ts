import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import fc from "fast-check";
import { beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
	context: vi.fn(),
	enabled: vi.fn(),
	inspect: vi.fn(),
	audit: vi.fn(),
	resolve: vi.fn(),
	get: vi.fn(),
	head: vi.fn(),
	dispose: vi.fn(),
}));
vi.mock("@/lib/server/rate-limit", () => ({
	createFixedWindowLimiter: () => ({ refusal: async () => undefined }),
}));
vi.mock("@/lib/server/context", () => ({ getServerContext: m.context }));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: m.enabled,
}));
vi.mock("@/lib/server/storage", () => ({
	fileQcBrowserForCredentialId: m.resolve,
}));
vi.mock("@bitovp/db", async (orig) => ({
	...(await orig<object>()),
	readFileQcDownload: m.inspect,
}));

import { POST } from "./route";

const org = "11111111-1111-4111-8111-111111111111",
	id = "22222222-2222-4222-8222-222222222222",
	inputId = "33333333-3333-4333-8333-333333333333";
const data = Buffer.from("fixture");
const sha256 = createHash("sha256").update(data).digest("hex");
const output = {
	organizationId: org,
	id,
	credentialId: "cred",
	namespaceId: "https://origin.invalid",
	bucket: "internal",
	key: "delivery.mp4",
	size: data.length,
	sha256,
	versionId: "o",
	etag: "output",
};
const input = {
	...output,
	id: inputId,
	key: "source.mp4",
	versionId: "i",
	etag: "input",
	size: 27,
	sha256: "0".repeat(64),
};
const pair = { input, output, receipt: "c".repeat(64) };
const tenant = {
	organizationId: org,
	role: "OPERATOR",
	actorUserId: "operator",
	effectiveUserId: "operator",
	actor: "user:operator",
	payload: { mode: "users" },
	isImpersonating: false,
};
const prisma = { auditLog: { create: m.audit } };
const body = {
	organizationId: org,
	action: "DOWNLOAD",
	inputId,
	sha256,
	size: data.length,
};
const request = (extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
	POST(
		new Request(`https://example.org/api/file-qc/jobs/${id}/delivery`, {
			method: "POST",
			body: JSON.stringify({ ...body, ...extra }),
			signal,
		}),
		{ params: Promise.resolve({ id }) },
	);
beforeEach(() => {
	vi.resetAllMocks();
	m.context.mockReturnValue({ tenant, prisma });
	m.enabled.mockReturnValue(null);
	m.inspect.mockResolvedValue(pair);
	m.resolve.mockImplementation(() => ({
		provider: "GENERIC_S3",
		namespaceId: output.namespaceId,
		browser: { getObject: m.get, headObject: m.head, dispose: m.dispose },
	}));
	m.head.mockImplementation(async ({ key }) =>
		key === input.key ? input : output,
	);
	m.get.mockImplementation(async () =>
		Readable.from([data.subarray(0, 2), data.subarray(2)]),
	);
	m.audit.mockResolvedValue({});
});

it("streams only the measured output version and rechecks both files before commit", async () => {
	const response = await request();
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("application/octet-stream");
	expect(response.headers.get("cache-control")).toContain("no-store");
	expect(response.headers.get("content-length")).toBe(String(data.length));
	const receipt = response.headers.get("x-qc-receipt");
	expect(receipt).toMatch(/^[0-9a-f]{64}$/);
	expect(Buffer.from(await response.arrayBuffer())).toEqual(data);
	expect(m.get).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			key: output.key,
			bucket: output.bucket,
			expect: { etag: "output", versionId: "o" },
			expectSize: data.length,
		}),
	);
	expect(m.dispose).toHaveBeenCalledTimes(2);
	expect(m.inspect).toHaveBeenCalledWith(prisma, id, inputId);
	const confirm = { action: "CONFIRM", receipt };
	const ack = await request(confirm);
	expect(ack.status).toBe(200);
	expect(await ack.json()).toEqual({ authorized: true, receipt });
	expect(m.get).toHaveBeenCalledTimes(1);
	expect(m.head).toHaveBeenCalledTimes(4);
	expect(m.audit).toHaveBeenCalledTimes(2);
	expect(JSON.stringify(m.audit.mock.calls)).not.toContain("delivery.mp4");
	expect(JSON.stringify(m.audit.mock.calls)).not.toContain("origin.invalid");
	m.inspect.mockResolvedValue({ ...pair, receipt: "1".repeat(64) });
	expect((await request(confirm)).status).toBe(409);
	m.inspect.mockResolvedValue(null);
	expect((await request(confirm)).status).toBe(409);
	expect(m.get).toHaveBeenCalledTimes(1);
});
it.each([
	{ role: "VIEWER" },
	{ isImpersonating: true },
	{ effectiveUserId: "other" },
	{ payload: undefined },
	{ payload: { mode: "password" } },
	{ organizationId: inputId },
])("refuses the wrong operator scope %j before lookup", async (changes) => {
	m.context.mockReturnValue({ tenant: { ...tenant, ...changes }, prisma });
	expect((await request()).status).toBe(403);
	expect(m.inspect).not.toHaveBeenCalled();
	expect(m.resolve).not.toHaveBeenCalled();
});
it("rejects unbound, oversized or cross-tenant requests", async () => {
	for (const extra of [
		{ size: 0 },
		{ size: 2 ** 32 + 1 },
		{ inputId: id },
		{ bucket: "outside" },
		{ action: "CONFIRM" },
		{ receipt: "0".repeat(64) },
	])
		expect((await request(extra)).status).toBe(400);
	expect((await request({ size: 8 })).status).toBe(412);
	expect((await request({ sha256: "2".repeat(64) })).status).toBe(412);
	m.inspect.mockResolvedValue({
		...pair,
		input: { ...input, organizationId: id },
	});
	expect((await request()).status).toBe(409);
	expect(m.resolve).not.toHaveBeenCalled();
});
it("rejects missing evidence, reviewed-again reports and a failed audit before any object bytes", async () => {
	m.inspect.mockResolvedValueOnce(null);
	expect((await request()).status).toBe(409);
	m.inspect.mockResolvedValueOnce(pair).mockResolvedValueOnce(null);
	expect((await request()).status).toBe(409);
	m.audit.mockRejectedValueOnce(new Error("omitted"));
	expect((await request()).status).toBeGreaterThanOrEqual(500);
	expect(m.get).not.toHaveBeenCalled();
});
it("PBT refuses every altered immutable selector on either side", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.boolean(),
			fc.constantFrom("size", "versionId", "etag", "generation"),
			async (left, field) => {
				m.head.mockImplementation(async ({ key }) => {
					const actual = key === input.key ? input : output;
					return (actual === input) === left
						? {
								...actual,
								[field]: field === "size" ? actual.size + 1 : "another",
							}
						: actual;
				});
				expect((await request()).status).toBe(412);
			},
		),
		{ numRuns: 45 },
	);
	expect(m.get).not.toHaveBeenCalled();
});
it("withholds the last bytes of short, excess or substituted media and disposes the stream", async () => {
	for (const wrong of [
		Buffer.alloc(0),
		data.subarray(0, 3),
		Buffer.alloc(data.length),
		Buffer.concat([data, Buffer.of(1)]),
	]) {
		m.get.mockResolvedValueOnce(Readable.from([wrong]));
		const res = await request();
		await expect(res.arrayBuffer()).rejects.toThrow();
	}
	expect(m.dispose).toHaveBeenCalledTimes(8);
});
it("closes an abandoned download and never opens a canceled transfer", async () => {
	const abort = new AbortController();
	const stream = new Readable({ read() {} });
	m.get.mockResolvedValueOnce(stream);
	const res = await request({}, abort.signal);
	abort.abort();
	await expect(res.arrayBuffer()).rejects.toThrow();
	expect(stream.destroyed).toBe(true);
	expect(m.dispose).toHaveBeenCalledTimes(2);
	expect((await request({}, abort.signal)).status).toBe(408);
	expect(m.get).toHaveBeenCalledTimes(1);
});
