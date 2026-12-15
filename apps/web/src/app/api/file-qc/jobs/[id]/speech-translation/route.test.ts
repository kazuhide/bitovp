import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	ctx: vi.fn(),
	flag: vi.fn(),
	job: vi.fn(),
	transport: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({ getServerContext: mocks.ctx }));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: mocks.flag,
}));

import { POST } from "./route";

const id = "12121212-1212-4121-8121-121212121212";
const org = "56565656-5656-4565-8565-565656565656";
const input = {
	segments: [{ number: 15, text: "Not yet." }],
	targetLanguage: "ja",
};
function run(body: unknown = input) {
	return POST(
		new Request("https://example.org", {
			method: "POST",
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ id }) },
	);
}
function context(role: string, impersonating = false) {
	mocks.ctx.mockReturnValue({
		tenant: {
			organizationId: org,
			actor: "tester",
			role,
			isImpersonating: impersonating,
		},
		prisma: { fileQcJob: { findUnique: mocks.job } },
	});
}
function result(number = 15, model = "installed") {
	return Response.json({
		model,
		choices: [
			{
				finish_reason: "stop",
				message: {
					content: JSON.stringify({
						translations: [{ number, translation: "まだです。" }],
					}),
				},
			},
		],
	});
}
beforeEach(() => {
	vi.clearAllMocks();
	context("OPERATOR");
	mocks.flag.mockReturnValue(null);
	mocks.job.mockReturnValue({ status: "FINISHED", mode: "FULL" });
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "http://127.0.0.1:11445/v1");
	vi.stubEnv("BITOVP_AISA_TRANSLATION_MODEL", "installed");
	vi.stubGlobal("fetch", mocks.transport);
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});
it("uses only a full report owned by the current organization; verifies an exact ordered response with no cache", async () => {
	mocks.transport.mockResolvedValueOnce(result());
	const r = await run();
	expect(r.status).toBe(200);
	expect(mocks.job).toHaveBeenCalledWith(
		expect.objectContaining({ where: { id, organizationId: org } }),
	);
	expect(mocks.transport).toHaveBeenCalledWith(
		"http://127.0.0.1:11445/v1/chat/completions",
		expect.objectContaining({ redirect: "error", cache: "no-store" }),
	);
	expect(r.headers.get("cache-control")).toContain("no-store");
	expect(await r.json()).toEqual({
		model: "installed",
		translations: [{ number: 15, translation: "まだです。" }],
	});
});
it("blocks viewers, impersonation, disabled QC and missing reports before inference", async () => {
	context("VIEWER");
	expect((await run()).status).toBe(403);
	context("ADMIN", true);
	expect((await run()).status).toBe(403);
	context("OPERATOR");
	mocks.flag.mockReturnValueOnce(new Response(null, { status: 404 }));
	expect((await run()).status).toBe(404);
	mocks.job.mockReturnValueOnce(null);
	expect((await run()).status).toBe(404);
	expect(mocks.transport).not.toHaveBeenCalled();
});
it("bounds input, denies overrides and rejects remote and absent configuration", async () => {
	expect((await run("x".repeat(16384))).status).toBe(413);
	expect((await run({ ...input, model: "override" })).status).toBe(400);
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "https://example.org/v1");
	expect((await run()).status).toBe(503);
	vi.stubEnv("BITOVP_AISA_TRANSLATION_BASE_URL", "");
	expect((await run()).status).toBe(503);
	expect(mocks.transport).not.toHaveBeenCalled();
});
it("rejects mismatched identity, surplus response bytes and numbering without returning speech", async () => {
	for (const mock of [
		result(14),
		result(15, "other"),
		new Response("x".repeat(131073)),
	]) {
		mocks.transport.mockResolvedValueOnce(mock);
		const r = await run();
		expect(r.status).toBe(503);
		expect(await r.text()).not.toMatch(/Not yet|まだです/);
	}
});
