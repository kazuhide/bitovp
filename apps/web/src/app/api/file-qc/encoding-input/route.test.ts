import { TENANT_ORGANIZATION } from "@bitovp/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const mock = vi.hoisted(() => ({
	server: vi.fn(),
	read: vi.fn(),
	storage: vi.fn(),
	head: vi.fn(),
	dispose: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({ getServerContext: mock.server }));
vi.mock("@/lib/server/storage", () => ({
	fileQcBrowserForCredentialId: mock.storage,
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	readIntakeQc: mock.read,
}));
const organizationId = "00000000-0000-4000-8000-000000000010";
const reportId = "00000000-0000-4000-8000-00000000000a";
const selection = { reportId, targetDigest: "a".repeat(64) };
const source = {
	credentialId: "00000000-0000-4000-8000-00000000000b",
	kind: "GENERIC_S3",
	bucket: "private",
	objectKey: "film/source.mp4",
};
const identity = { etag: '"fixed"', versionId: "pinned" };
const locator = {
	namespaceId: "https://storage.example.test",
	provider: "GENERIC_S3",
	bucket: source.bucket,
	key: source.objectKey,
};
const { credentialId, bucket, objectKey: key } = source;
const context = {
	tenant: { role: "OPERATOR", organizationId, isImpersonating: false },
	prisma: {
		[TENANT_ORGANIZATION]: organizationId,
		appSetting: { findUnique: vi.fn() },
	},
};
const submit = (body: unknown = source) =>
	POST(
		new Request("https://example.test/api/file-qc/encoding-input", {
			method: "POST",
			body: JSON.stringify(body),
		}),
	);
beforeEach(() => {
	vi.stubEnv("BITOVP_CAPTURE_INPUT_BASE_URL", "https://capture.example.test");
	vi.stubEnv(
		"BITOVP_CAPTURE_INPUT_SECRET",
		"test-key-for-input-gateway-of-at-least-thirty-two-chars",
	);
	context.prisma.appSetting.findUnique.mockResolvedValue({
		value: { qcVmaf: true },
	});
	mock.server.mockReturnValue(context);
	mock.read.mockResolvedValue({
		status: "PASSED",
		reportId,
		selection,
		binding: {
			...locator,
			storage: { credentialId, bucket, key, size: 42, expect: identity },
		},
	});
	mock.storage.mockResolvedValue({
		...locator,
		browser: { headObject: mock.head, dispose: mock.dispose },
	});
	mock.head.mockResolvedValue({ ...identity, size: 42 });
});
afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllEnvs();
});
describe("input QC preflight", () => {
	it("canonicalizes credential UUIDs without folding storage keys or disclosing object selectors", async () => {
		const response = await submit({
			...source,
			credentialId: credentialId.toUpperCase(),
		});
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(await response.json()).toEqual({
			status: "PASSED",
			reportId,
			selection,
		});
		expect(mock.read).toHaveBeenCalledWith(context.prisma, source, undefined);
		expect(mock.storage).toHaveBeenCalledWith(context, credentialId, locator);
		expect(mock.head).toHaveBeenCalledWith({ bucket, key });
		expect(mock.dispose).toHaveBeenCalledOnce();
	});
	it("requires operator access, matching tenant, QC and a configured gateway before checking the object", async () => {
		for (const tenant of [
			{ role: "VIEWER", organizationId },
			{ ...context.tenant, isImpersonating: true },
			undefined,
		]) {
			mock.server.mockReturnValueOnce({ ...context, tenant });
			expect((await submit()).status).toBe(403);
		}
		mock.server.mockReturnValueOnce({
			...context,
			tenant: { ...context.tenant, organizationId: reportId },
		});
		expect(await (await submit()).json()).toEqual({ status: "UNAVAILABLE" });
		context.prisma.appSetting.findUnique.mockResolvedValueOnce({
			value: { qcVmaf: false },
		});
		expect((await submit()).status).toBe(404);
		vi.stubEnv("BITOVP_CAPTURE_INPUT_SECRET", "");
		expect(await (await submit()).json()).toEqual({
			status: "GATEWAY_UNAVAILABLE",
		});
		expect(mock.read).not.toHaveBeenCalled();
		expect(mock.storage).not.toHaveBeenCalled();
	});
	it("rejects ambiguous keys, staging locations, unsupported providers, and client-selected versions", async () => {
		for (const patch of [
			{ objectKey: "../other" },
			{ objectKey: "film//source.mp4" },
			{ objectKey: "bitovp-file-qc-staging/job/file.mp4" },
			{ kind: "FTP" },
			{ reportId },
			{ versionId: "pinned" },
		])
			expect((await submit({ ...source, ...patch })).status).toBe(400);
		expect(mock.read).not.toHaveBeenCalled();
	});
	it("does not fall back from incomplete or changed evidence to an older pass", async () => {
		mock.read.mockResolvedValueOnce({ status: "INCOMPLETE", reportId });
		expect(await (await submit()).json()).toEqual({
			status: "INCOMPLETE",
			reportId,
		});
		expect(mock.storage).not.toHaveBeenCalled();
		for (const patch of [
			{ versionId: "new" },
			{ etag: '"new"' },
			{ size: 41 },
			{ generation: "foreign" },
		]) {
			mock.head.mockResolvedValueOnce({ ...identity, size: 42, ...patch });
			expect(await (await submit()).json()).toEqual({
				status: "CHANGED",
				reportId,
			});
		}
		mock.head.mockRejectedValueOnce(new Error("private storage error"));
		const unavailable = await submit();
		expect(unavailable.status).toBe(503);
		expect(await unavailable.text()).not.toContain("private storage error");
		expect(mock.dispose).toHaveBeenCalledTimes(5);
	});
});
